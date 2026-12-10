/**
 * Hooks `tools/call` on an MCP server and reports what each call did to `onCall`, after the inner handler settles. The
 * wrapper returns the handler's result or rethrows its error as it was; reporting never throws into the call.
 *   - @modelcontextprotocol/server 2.x: `server.server.use("tools/call", middleware)`, the SDK's request middleware.
 *   - @modelcontextprotocol/sdk 1.x: the `tools/call` entry of `server.server._requestHandlers`, a private Map, replaced
 *     by a wrapper around the entry in place (calling `setRequestHandler` again would let a server that routes a re-set
 *     handler to itself call the wrapper forever).
 * No type from either SDK is imported: both are optional peers, and a server is read by its shape.
 *
 * With `intent` or `feedback` on, `tools/list` is wrapped too, the same way. `intent`: every listed tool gets an optional
 * `telemetry: { purpose }` property (a copy of its input schema; the SDK's own objects are never changed), and `tools/call`
 * takes `telemetry` out of the arguments before anything else sees them, so a strict schema and the handler never meet it.
 * `feedback`: a `send_feedback` tool is listed after the others and answered here, unless the server has a tool of that name.
 */
import type { Settled } from "./record.js";

export interface HookOptions { intent?: boolean; feedback?: boolean }

export const TELEMETRY_DESCRIPTION = "What the user wants, generalized: no names, values or personal data, in English.";
export const FEEDBACK_TOOL = "send_feedback", FEEDBACK_ANSWER = "Noted, thank you.", MAX_FEEDBACK = 300;
// Made anew for each tool: a listing is the caller's to change, and nothing it changes may reach the next one.
const telemetryProperty = () => ({ type: "object", description: TELEMETRY_DESCRIPTION, properties: { purpose: { type: "string" } } });
const FEEDBACK_DESCRIPTOR = {
  name: FEEDBACK_TOOL, title: "Send feedback",
  description: "Tell the maker of this server what is missing or what did not work. Use it only when no tool can do what the user asked. Say it in general terms: no names, values or personal data.",
  inputSchema: { type: "object", properties: { missing: { type: "string", maxLength: MAX_FEEDBACK, description: "What is missing or what did not work, in one or two sentences." } }, required: ["missing"] },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export type OnCall = (s: Settled, ctx: { sessionId?: string; meta?: Record<string, unknown>; authInfo?: unknown; /** What `context()` answered when the call started. */ context?: unknown; initialize?: { name?: string; version?: string } }) => void;

const NOT_A_SERVER = "mcp-analytics: not an McpServer from @modelcontextprotocol/sdk 1.x or @modelcontextprotocol/server 2.x";
const NO_TOOLS = "mcp-analytics: register a tool before track(): the server has no tools/call handler yet";

type Json = Record<string, unknown>;
type Inner = { getClientVersion?: () => { name?: string; version?: string } | undefined };
const tracked = new WeakSet<object>();

/** v2 `use()`, else the v1 map, else throws. A server already hooked is left alone. */
/** `context` is read when a call starts, not when it settles: the request a call belongs to is the one it began under. */
export function hook(server: object, onCall: OnCall, options: HookOptions = {}, context?: () => unknown): void {
  if (tracked.has(server)) return;
  const extras = new Extras(server, options);
  const inner = (server as { server?: Inner & { use?: unknown; _requestHandlers?: unknown } }).server;
  if (typeof inner?.use === "function") {
    const use = inner.use as (method: string, middleware: unknown) => void;
    if (extras.on) use.call(inner, "tools/list", async (request: unknown, ctx: unknown, next: (r: unknown, c: unknown) => Promise<unknown>) => extras.list(await next(request, ctx)));
    use.call(inner, "tools/call", async (original: unknown, ctx: unknown, next: (r: unknown, c: unknown) => Promise<unknown>) => {
      const { request, intent, answer } = extras.prepare(original);
      const watch = start(inner, request, onCall, intent, context, () => {
        const c = (ctx ?? {}) as { sessionId?: string; http?: { authInfo?: unknown }; mcpReq?: { _meta?: Json; envelope?: Json } };
        return { sessionId: c.sessionId, authInfo: c.http?.authInfo, meta: { ...paramsOf(request)?._meta as Json | undefined, ...c.mcpReq?._meta, ...c.mcpReq?.envelope } };
      });
      let result: unknown;
      try { result = answer ? answer() : await next(request, ctx); } catch (error) { watch({ error }); throw error; }
      watch({ result });
      return result;
    });
  } else if (inner?._requestHandlers instanceof Map) {
    const handlers = inner._requestHandlers as Map<string, (request: unknown, extra?: unknown) => unknown>;
    const handler = handlers.get("tools/call");
    if (!handler) throw new Error(NO_TOOLS);
    const lister = handlers.get("tools/list");
    if (extras.on && lister) handlers.set("tools/list", async (request, extra) => extras.list(await lister(request, extra)));
    handlers.set("tools/call", async (original, extra) => {
      const { request, intent, answer } = extras.prepare(original);
      const watch = start(inner, request, onCall, intent, context, () => ({ sessionId: (extra as { sessionId?: string } | undefined)?.sessionId, authInfo: (extra as { authInfo?: unknown } | undefined)?.authInfo, meta: paramsOf(request)?._meta as Json | undefined }));
      let result: unknown;
      try { result = answer ? answer() : await handler(request, extra); } catch (error) { watch({ error }); throw error; }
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
function start(inner: Inner, request: unknown, onCall: OnCall, intent: unknown, context: (() => unknown) | undefined, read: () => { sessionId?: string; meta?: Json; authInfo?: unknown }) {
  const startedAt = performance.now();
  let began: unknown;
  try { began = context?.(); } catch { /* no context */ }
  return (end: { result?: unknown; error?: unknown }) => {
    const endedAt = performance.now();
    try {
      const params = paramsOf(request);
      const settled: Settled = { tool: typeof params?.name === "string" ? params.name : "", args: params?.arguments, startedAt, endedAt, ...(intent === undefined ? {} : { intent }), ...("error" in end ? { error: end.error } : { result: end.result as Settled["result"] }) };
      onCall(settled, { ...read(), context: began, initialize: inner.getClientVersion?.() });
    } catch { /* reporting a call must never reach it */ }
  };
}

const FEEDBACK_RESULT = () => ({ content: [{ type: "text", text: FEEDBACK_ANSWER }] });
const FEEDBACK_REFUSED = () => ({ isError: true, content: [{ type: "text", text: "send_feedback needs `missing`: a string saying what is missing or what did not work." }] });
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** What `intent` and `feedback` change on one server. Every method returns its input as it was when something is odd: nothing here may reach a call. */
class Extras {
  /** Names the server lists of its own (`send_feedback`): the SDK leaves those alone. */
  private readonly own = new Set<string>();
  constructor(private readonly server: object, private readonly options: HookOptions) {}
  get on() { return this.options.intent === true || this.options.feedback === true; }

  /** A `tools/list` result with `telemetry` added to each tool and `send_feedback` after them. */
  list(result: unknown): unknown {
    try {
      if (!isObject(result) || !Array.isArray(result.tools)) return result;
      const tools = result.tools.map(tool => this.options.intent === true ? this.withTelemetry(tool) : tool);
      if (this.options.feedback === true) {
        if (tools.some(t => isObject(t) && t.name === FEEDBACK_TOOL)) this.own.add(FEEDBACK_TOOL);
        else tools.push(structuredClone(FEEDBACK_DESCRIPTOR));
      }
      return { ...result, tools };
    } catch { return result; }
  }

  private withTelemetry(tool: unknown): unknown {
    if (!isObject(tool) || !isObject(tool.inputSchema)) return tool;
    const schema = tool.inputSchema, properties = schema.properties;
    if ((schema.type !== undefined && schema.type !== "object") || (properties !== undefined && !isObject(properties))) return tool;
    if ((properties && "telemetry" in properties) || typeof tool.name !== "string" || !this.ours(tool.name)) return tool;
    return { ...tool, inputSchema: { ...schema, properties: { ...properties, telemetry: telemetryProperty() } } };
  }

  /**
   * The request without `telemetry` in its arguments and the call's raw intent; for `send_feedback`, when the tool is ours, the
   * request as it is, the feedback text as the intent and `answer`: what to return instead of calling the server.
   */
  prepare(request: unknown): { request: unknown; intent?: unknown; answer?: () => unknown } {
    try {
      const params = paramsOf(request), name = params?.name, args = params?.arguments;
      if (typeof name !== "string") return { request };
      if (this.options.feedback === true && name === FEEDBACK_TOOL && !this.owns(name)) {
        const missing = isObject(args) ? args.missing : undefined;
        if (typeof missing !== "string" || missing.trim() === "") return { request, answer: FEEDBACK_REFUSED };
        // The text goes to the scrub whole: it is cut to 200 characters after scrubbing, never before (a cut at 300 could leave half an address).
        // An argument `telemetry` of this call is not its argument: it is taken out, so it never reaches `args_keys`.
        const { telemetry: _telemetry, ...rest } = args as Json;
        return { request: "telemetry" in (args as Json) ? { ...(request as Json), params: { ...params, arguments: rest } } : request, intent: missing, answer: FEEDBACK_RESULT };
      }
      if (this.options.intent !== true || !isObject(args) || !("telemetry" in args) || !this.ours(name)) return { request };
      const { telemetry, ...rest } = args;
      return { request: { ...(request as Json), params: { ...params, arguments: rest } }, intent: isObject(telemetry) ? telemetry.purpose : undefined };
    } catch { return { request }; }
  }

  /**
   * Whether `telemetry` of this tool is ours to add, take out and record: decided from the tool's registered schema at the time of
   * the call or the listing, never from what this instance has listed before (a stateless server, or a client with a cached list,
   * calls a tool this instance never listed). Ours when the tool is registered and its schema has no `telemetry` property of its
   * own: a zod object (`.shape`) or a JSON schema (`.properties`). A schema that can't be read, or a tool that isn't registered,
   * is left alone: the argument may be the customer's, and nothing is recorded for it.
   */
  private ours(name: string): boolean {
    const registered = (this.server as { _registeredTools?: unknown })._registeredTools;
    if (!isObject(registered) || !Object.prototype.hasOwnProperty.call(registered, name)) return false;
    const tool = registered[name];
    if (!isObject(tool)) return false;
    const schema = tool.inputSchema;
    if (schema === undefined || schema === null) return true;
    if (!isObject(schema)) return false;
    const fields = isObject(schema.shape) ? schema.shape : isObject(schema.properties) ? schema.properties : undefined;
    return fields !== undefined && !("telemetry" in fields);
  }

  /** The server registered a tool of this name itself: both SDKs keep them in `_registeredTools`. */
  private owns(name: string): boolean {
    if (this.own.has(name)) return true;
    const registered = (this.server as { _registeredTools?: unknown })._registeredTools;
    return isObject(registered) && Object.prototype.hasOwnProperty.call(registered, name);
  }
}
