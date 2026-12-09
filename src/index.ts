/**
 * Analytics for an MCP server, read by the developer's own agent: which tools get called, how they end, how long they
 * take, which clients call them. A call's record holds the tool, the outcome, the duration, the argument keys and the
 * size of the result; never an argument value or result text. Records are queued and posted in batches, off the call's
 * path, to nextanalytica's `POST /m`.
 */
import { hook } from "./hooks.js";
import { buildCall, checkCall } from "./record.js";
import { createSender, VERSION, type FlushOptions } from "./sender.js";
import { clientOf, sessionOf } from "./session.js";
import { uuidv7 } from "./uuid.js";

export { VERSION };

export interface McpAnalyticsOptions {
  /** The project's server key (nask_…), from make_server_key or Settings. */
  key: string;
  /** Your MCP server's name, as reports show it (mcp_server). 1 to 100 characters. */
  server: string;
  /** Your server's version (mcp_release); dropped when it isn't a release label. */
  serverVersion?: string;
  /** Where to send. Default "https://t.nextanalytica.app/m"; a self-hosted install passes its own. */
  endpoint?: string;
  /** false sends nothing (tests, local runs). Default true. */
  enabled?: boolean;
  /** Called with every swallowed failure (send refused, timeout, a call dropped). Default: nothing. */
  onError?: (error: unknown) => void;
  /** For tests. Default globalThis.fetch. */
  fetch?: typeof fetch;
}

/** What a stateless server knows about the request it is answering. */
export interface TrackContext {
  /**
   * The request's `User-Agent` header. When the client never reached this server's `initialize` (nor sent its info in
   * `_meta`), the first product token names the client (`client_source: "user_agent"`); a generic HTTP library gives none.
   */
  userAgent?: string;
  /**
   * Something that tells one connection from another and is not a person's id: an agent key's id, an OAuth family, a
   * connection id. With no transport session id and no traceparent it makes the session id: a keyed hash under a salt
   * made when `createMcpAnalytics` ran, so the same key gives the same session within the process and renewed after 30
   * minutes without a call. The key itself is never sent; it is held in memory only while the server is tracked. No id outlives the process.
   */
  sessionKey?: string;
}

export interface McpAnalytics {
  /**
   * Hooks tools/call on a v1 or v2 McpServer and returns the same server. Throws only for a server it can't hook.
   * A server that answers each request with a new server (stateless) calls this once per request and passes that
   * request's `context`; a server that lives across requests calls it once, with none.
   */
  track<S extends object>(server: S, context?: TrackContext): S;
  /**
   * Sends what is queued now. In a serverless handler: waitUntil(analytics.flush()). Resolves when the queue is sent or
   * `timeoutMs` (default 5000) is up, whichever comes first. Never rejects, and never holds a process open.
   */
  flush(options?: FlushOptions): Promise<void>;
  /** flush(), then stops the timer; takes the same `timeoutMs`. Never rejects. */
  shutdown(options?: FlushOptions): Promise<void>;
}

export function createMcpAnalytics(options: McpAnalyticsOptions): McpAnalytics {
  const report = (e: unknown) => { try { options.onError?.(e); } catch { /* the developer's handler must not break the SDK */ } };
  const send = options.fetch ?? ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => globalThis.fetch(input, init));
  const sender = createSender({ key: options.key, endpoint: options.endpoint ?? "https://t.nextanalytica.app/m", fetch: send, onError: report, sdk: `ts/${VERSION}` });
  const idle = new Map<string, { id: string; last: number }>();
  // Keys session ids made from a `sessionKey`: 32 random bytes per instance, never sent. Made on the first call that has a key
  // (some runtimes refuse random values in global scope), from the platform's cryptographic source only: without one there is
  // no salt, and a keyed call falls back to the idle guess.
  let salt: Uint8Array | undefined, saltTried = false;
  const saltOf = (): Uint8Array | undefined => {
    if (!saltTried) {
      saltTried = true;
      try { const c = (globalThis as { crypto?: { getRandomValues?: <T extends Uint8Array>(a: T) => T } }).crypto; if (c?.getRandomValues) salt = c.getRandomValues(new Uint8Array(32)); } catch { /* no salt */ }
    }
    return salt;
  };
  const enabled = options.enabled !== false;
  // Recordings deferred by `later` and not yet done; `drained` are the flushes waiting for them.
  let pending = 0;
  const drained: (() => void)[] = [];
  const later = (fn: () => void) => { (globalThis.setTimeout(fn, 0) as { unref?: () => void } | undefined)?.unref?.(); };
  /** `send` once no recording is pending; the wait and the send share `timeoutMs`. With nothing pending it starts at once. */
  const settle = (flushOptions: FlushOptions | undefined, send: (o: FlushOptions | undefined) => Promise<void>): Promise<void> => {
    if (pending === 0) return send(flushOptions);
    const given = flushOptions?.timeoutMs, total = typeof given === "number" && Number.isFinite(given) && given >= 0 ? given : 5_000, start = Date.now();
    let handle: ReturnType<typeof setTimeout> | undefined;
    const timeUp = new Promise<void>(resolve => { handle = globalThis.setTimeout(resolve, total); (handle as { unref?: () => void } | undefined)?.unref?.(); });
    return Promise.race([new Promise<void>(resolve => drained.push(resolve)), timeUp])
      .then(() => { clearTimeout(handle); return send({ timeoutMs: Math.max(0, total - (Date.now() - start)) }); });
  };
  // The latest context of each tracked server, read when its call settles (a server is hooked once, however often it is tracked).
  const contexts = new WeakMap<object, TrackContext | undefined>();

  return {
    track(server, context) {
      contexts.set(server, context);
      hook(server, (settled, ctx) => {
        if (!enabled) return;
        // The time, the duration (in `settled`) and the request's context are taken now; everything else, including the one
        // JSON.stringify that sizes the result, runs in a later task (`setTimeout(…, 0)`): after the call has been answered. A
        // flush or a shutdown waits for the recordings still pending, then sends.
        const now = Date.now(), request = contexts.get(server);
        pending++;
        later(() => {
          try {
            const client = clientOf(ctx.initialize, ctx.meta, request?.userAgent);
            const call = buildCall(settled, { id: uuidv7(now), ts: now, server: options.server, serverVersion: options.serverVersion, client,
              session: sessionOf({ transport: ctx.sessionId, meta: ctx.meta, client: client.client, userAgent: request?.userAgent, sessionKey: request?.sessionKey, salt: request?.sessionKey ? saltOf() : undefined, now }, idle) });
            if (checkCall(call)) sender.add(call);
            else report(new Error("mcp-analytics: a call broke the edge's rules and was dropped (server 1 to 100 characters, tool name A-Z a-z 0-9 _ . / -)"));
          } catch (e) { report(e); } finally { if (--pending === 0) for (const done of drained.splice(0)) done(); }
        });
      });
      return server;
    },
    flush: options => settle(options, o => sender.flush(o)),
    shutdown: options => settle(options, o => sender.stop(o)),
  };
}
