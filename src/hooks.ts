/**
 * Hooks `tools/call` on an MCP server and reports what each call did to `onCall`, after the inner handler settles. The
 * wrapper returns the handler's result or rethrows its error as it was; reporting never throws into the call.
 *   - @modelcontextprotocol/server 2.x: `server.server.use("tools/call", middleware)`, the SDK's request middleware.
 *   - @modelcontextprotocol/sdk 1.x: the `tools/call` entry of `server.server._requestHandlers`, a private Map, replaced
 *     by a wrapper around the entry in place (calling `setRequestHandler` again would let a server that routes a re-set
 *     handler to itself call the wrapper forever).
 * No type from either SDK is imported: both are optional peers, and a server is read by its shape.
 */
import type { Settled } from "./record.js";

export type OnCall = (s: Settled, ctx: { sessionId?: string; meta?: Record<string, unknown>; initialize?: { name?: string; version?: string } }) => void;

const NOT_A_SERVER = "mcp-analytics: not an McpServer from @modelcontextprotocol/sdk 1.x or @modelcontextprotocol/server 2.x";
const NO_TOOLS = "mcp-analytics: register a tool before track(): the server has no tools/call handler yet";

type Json = Record<string, unknown>;
type Inner = { getClientVersion?: () => { name?: string; version?: string } | undefined };
const tracked = new WeakSet<object>();

/** v2 `use()`, else the v1 map, else throws. A server already hooked is left alone. */
export function hook(server: object, onCall: OnCall): void {
  if (tracked.has(server)) return;
  const inner = (server as { server?: Inner & { use?: unknown; _requestHandlers?: unknown } }).server;
  if (typeof inner?.use === "function") {
    const use = inner.use as (method: string, middleware: unknown) => void;
    use.call(inner, "tools/call", async (request: unknown, ctx: unknown, next: (r: unknown, c: unknown) => Promise<unknown>) => {
      const watch = start(inner, request, onCall, () => {
        const c = (ctx ?? {}) as { sessionId?: string; mcpReq?: { _meta?: Json; envelope?: Json } };
        return { sessionId: c.sessionId, meta: { ...paramsOf(request)?._meta as Json | undefined, ...c.mcpReq?._meta, ...c.mcpReq?.envelope } };
      });
      let result: unknown;
      try { result = await next(request, ctx); } catch (error) { watch({ error }); throw error; }
      watch({ result });
      return result;
    });
  } else if (inner?._requestHandlers instanceof Map) {
    const handlers = inner._requestHandlers as Map<string, (request: unknown, extra?: unknown) => unknown>;
    const handler = handlers.get("tools/call");
    if (!handler) throw new Error(NO_TOOLS);
    handlers.set("tools/call", async (request, extra) => {
      const watch = start(inner, request, onCall, () => ({ sessionId: (extra as { sessionId?: string } | undefined)?.sessionId, meta: paramsOf(request)?._meta as Json | undefined }));
      let result: unknown;
      try { result = await handler(request, extra); } catch (error) { watch({ error }); throw error; }
      watch({ result });
      return result;
    });
  } else throw new Error(NOT_A_SERVER);
  tracked.add(server);
}

const paramsOf = (request: unknown) => (request as { params?: Json } | null | undefined)?.params;

/**
 * Takes the time before the inner call; the function it returns reports the call once it has settled. Everything it reads
 * from the request and the context is read inside its `try`, so a missing or odd value never reaches the call.
 */
function start(inner: Inner, request: unknown, onCall: OnCall, read: () => { sessionId?: string; meta?: Json }) {
  const startedAt = performance.now();
  return (end: { result?: unknown; error?: unknown }) => {
    const endedAt = performance.now();
    try {
      const params = paramsOf(request);
      const settled: Settled = { tool: typeof params?.name === "string" ? params.name : "", args: params?.arguments, startedAt, endedAt, ...("error" in end ? { error: end.error } : { result: end.result as Settled["result"] }) };
      onCall(settled, { ...read(), initialize: inner.getClientVersion?.() });
    } catch { /* reporting a call must never reach it */ }
  };
}
