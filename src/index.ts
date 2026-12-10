/**
 * Analytics for an MCP server, read by the developer's own agent: which tools get called, how they end, how long they
 * take, which clients call them. A call's record holds the tool, the outcome, the duration, the argument keys and the
 * size of the result; never an argument value or result text. With `intent` or `feedback` on (both off by default) a call also
 * carries one scrubbed sentence of what the user wanted. With `identify` or `userId` a call carries the id your server gives its user, as it
 * gave it: nothing is derived from it, and nothing else about the user is read. Records are queued and posted in batches, off the call's
 * path, to nextanalytica's `POST /m`.
 */
import { hook } from "./hooks.js";
import { buildCall, checkCall } from "./record.js";
import { createSender, VERSION, type FlushOptions } from "./sender.js";
import { clientOf, sessionOf } from "./session.js";
import { uuidv7 } from "./uuid.js";

export { VERSION };

const IDENTIFY_MS = 100;

export interface McpAnalyticsOptions {
  /** The project's server key (nask_…), from make_server_key or Settings. */
  key: string;
  /** Your MCP server's name, as reports show it (mcp_server). 1 to 100 characters. */
  server: string;
  /** Your server's version (mcp_release); dropped when it isn't a release label. */
  serverVersion?: string;
  /** Where to send. Default "https://t.nextanalytica.app/m"; a self-hosted install passes its own. */
  endpoint?: string;
  /** false sends nothing and changes nothing (tests, local runs). Default true. */
  enabled?: boolean;
  /**
   * Opt in to intent. Every tool's input schema gets an optional `telemetry: { purpose }` property that asks the calling agent
   * what the user wants, generalized, in English. The SDK takes it out of the arguments before your handler runs (the handler
   * and a strict schema never see it) and sends the sentence, scrubbed of emails, phone and card numbers and keys, and cut to 200
   * characters, as the call's intent. Default false.
   */
  intent?: boolean;
  /**
   * Opt in to feedback. Adds a `send_feedback` tool, `{ missing: string }` (at most 300 characters), that answers "Noted, thank
   * you." Its call is recorded with the scrubbed text as the intent. A tool of your own with that name is left alone. Default false.
   */
  feedback?: boolean;
  /**
   * Opt in to a user id. Called for every call, after it has been answered, with what the call is: the tool, the transport
   * session id, the request's `_meta` and the transport's auth info (`clientId`, `scopes`, `extra`); never the arguments or the
   * result. Return the id your server knows the user by, the same string you pass to the site's `identify`, 1 to 200 characters;
   * return nothing for a call nobody made. It may be async; one that has not answered in 100 ms is given up on and the call
   * is recorded without a user. A `userId` given to `track` wins and this is not called. Default: no user id.
   */
  identify?: (call: CallInfo) => string | undefined | Promise<string | undefined>;
  /** Called with every swallowed failure (send refused, timeout, a call dropped). Default: nothing. */
  onError?: (error: unknown) => void;
  /** For tests. Default globalThis.fetch. */
  fetch?: typeof fetch;
}

/** What `identify` is told about a call. The arguments and the result are never in it. */
export interface CallInfo {
  tool: string;
  /** The transport's session id, when the transport has one. */
  sessionId?: string;
  /** The request's `_meta`. */
  meta?: Record<string, unknown>;
  /** What the transport knows of the caller: `clientId`, `scopes`, `token`, `extra`; whatever your auth put there. */
  authInfo?: { clientId?: string; scopes?: string[]; [key: string]: unknown };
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
  /**
   * The user this request is for (1 to 200 characters), when the request is where you know it. Wins over `identify`. It is read when a
   * call starts, from the latest `track` of the server, so it needs a server per request; a server shared by requests uses `identify`.
   */
  userId?: string;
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
  /** The user of a call: `userId` of `track`, else what `identify` returns within 100 ms. Anything else is no user, and `onError` is told. */
  const userOf = async (given: unknown, info: CallInfo): Promise<string | undefined> => {
    try {
      let value = given;
      if (value === undefined && options.identify) {
        let handle: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => { handle = globalThis.setTimeout(() => reject(new Error(`mcp-analytics: identify did not answer in ${IDENTIFY_MS} ms; the call was recorded without a user`)), IDENTIFY_MS); (handle as { unref?: () => void } | undefined)?.unref?.(); });
        try { value = await Promise.race([Promise.resolve().then(() => options.identify!(info)), late]); } finally { clearTimeout(handle); }
      }
      if (value === undefined) return undefined;
      if (typeof value === "string" && value.length >= 1 && value.length <= 200) return value;
      throw new Error("mcp-analytics: a user id must be a string of 1 to 200 characters; the call was recorded without a user");
    } catch (e) { report(e); return undefined; }
  };
  // Recordings deferred by `later` and not yet done; `drained` are the flushes waiting for them.
  let pending = 0;
  const drained: (() => void)[] = [];
  const later = (fn: () => void | Promise<void>) => { (globalThis.setTimeout(fn, 0) as { unref?: () => void } | undefined)?.unref?.(); };
  /** `send` once no recording is pending; the wait and the send share `timeoutMs`. With nothing pending it starts at once. */
  const settle = (flushOptions: FlushOptions | undefined, send: (o: FlushOptions | undefined) => Promise<void>): Promise<void> => {
    if (pending === 0) return send(flushOptions);
    const given = flushOptions?.timeoutMs, total = typeof given === "number" && Number.isFinite(given) && given >= 0 ? given : 5_000, start = Date.now();
    let handle: ReturnType<typeof setTimeout> | undefined;
    const timeUp = new Promise<void>(resolve => { handle = globalThis.setTimeout(resolve, total); (handle as { unref?: () => void } | undefined)?.unref?.(); });
    return Promise.race([new Promise<void>(resolve => drained.push(resolve)), timeUp])
      .then(() => { clearTimeout(handle); return send({ timeoutMs: Math.max(0, total - (Date.now() - start)) }); });
  };
  // The latest context of each tracked server, read when a call starts (a server is hooked once, however often it is tracked).
  const contexts = new WeakMap<object, TrackContext | undefined>();

  return {
    track(server, context) {
      contexts.set(server, context);
      hook(server, (settled, ctx) => {
        if (!enabled) return;
        // The time, the duration (in `settled`) and the request's context are taken now; everything else, including the one
        // JSON.stringify that sizes the result, runs in a later task (`setTimeout(…, 0)`): after the call has been answered. A
        // flush or a shutdown waits for the recordings still pending, then sends.
        const now = Date.now(), request = ctx.context as TrackContext | undefined;
        pending++;
        later(async () => {
          try {
            const user = await userOf(request?.userId, { tool: settled.tool, sessionId: ctx.sessionId, meta: ctx.meta, authInfo: ctx.authInfo as CallInfo["authInfo"] });
            const client = clientOf(ctx.initialize, ctx.meta, request?.userAgent);
            const call = buildCall(settled, { id: uuidv7(now), ts: now, server: options.server, serverVersion: options.serverVersion, client, userId: user,
              session: sessionOf({ transport: ctx.sessionId, meta: ctx.meta, client: client.client, userAgent: request?.userAgent, sessionKey: request?.sessionKey, salt: request?.sessionKey ? saltOf() : undefined, user, now }, idle) });
            if (checkCall(call)) sender.add(call);
            else report(new Error("mcp-analytics: a call broke the edge's rules and was dropped (server 1 to 100 characters, tool name A-Z a-z 0-9 _ . / -)"));
          } catch (e) { report(e); } finally { if (--pending === 0) for (const done of drained.splice(0)) done(); }
        });
      }, { intent: enabled && options.intent === true, feedback: enabled && options.feedback === true }, () => contexts.get(server));
      return server;
    },
    flush: options => settle(options, o => sender.flush(o)),
    shutdown: options => settle(options, o => sender.stop(o)),
  };
}
