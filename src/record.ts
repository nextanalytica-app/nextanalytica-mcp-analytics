/**
 * One call's record and the checks on it. The limits are the edge's (`POST /m`); a test in the monorepo proves the two
 * sides agree. A record holds the tool, the outcome, the duration, the argument keys and the size of the result, and, when the
 * developer turned it on, a scrubbed sentence of intent and the user id the developer gave: never an argument value, never result text.
 */
import { MAX_INTENT, scrubIntent } from "./scrub.js";
import type { ClientInfo, SessionInfo } from "./session.js";

export const MAX_DURATION_MS = 3_600_000, MAX_RESULT_SIZE = 4_294_967_295, MAX_ARG_KEYS = 20;
const TOOL = /^[A-Za-z0-9_./-]{1,128}$/, ARG_KEY = /^[\w.$-]{1,64}$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RELEASE_LABEL = /^(?!marker:)[A-Za-z0-9._:+/@-]{1,80}$/;
export const ERROR_KINDS = ["tool_error", "protocol_error", "exception"], CLIENT_SOURCES = ["initialize", "meta", "user_agent", "none"], SESSION_SOURCES = ["transport", "traceparent", "key", "idle"];

export type ErrorKind = "tool_error" | "protocol_error" | "exception";

/** What the inner handler did: a result, or (when the key `error` is present) the value it rejected with. */
export interface Settled {
  tool: string; args: unknown; startedAt: number; endedAt: number;
  result?: { isError?: boolean; content?: unknown }; error?: unknown;
  /** The raw text of the call's intent (the `telemetry.purpose` argument, or a `send_feedback` text); scrubbed when the call is built. */
  intent?: unknown;
}

/** One call as `POST /m` takes it. `user_id` is the id the developer gave (`identify`, or `userId` of `track`); the SDK never makes one. */
export interface WireCall {
  id: string; ts: number; server: string; server_version?: string; tool: string; ok: boolean; error_kind?: ErrorKind; duration_ms: number;
  client?: string; client_version?: string; client_source: ClientInfo["client_source"]; session?: string; session_source: SessionInfo["session_source"];
  args_keys?: string[]; result_size?: number; intent?: string; user_id?: string;
}

const encoder = new TextEncoder();
export const byteLength = (s: string) => encoder.encode(s).length;

export function outcome(s: Settled): { ok: boolean; error_kind?: ErrorKind; duration_ms: number; result_size?: number } {
  const duration_ms = Math.min(MAX_DURATION_MS, Math.max(0, Math.floor(s.endedAt - s.startedAt)));
  if ("error" in s) {
    const code = (s.error as { code?: unknown } | null | undefined)?.code;
    return { ok: false, error_kind: typeof code === "number" ? "protocol_error" : "exception", duration_ms };
  }
  const out: { ok: boolean; error_kind?: ErrorKind; duration_ms: number; result_size?: number } = { ok: s.result?.isError !== true, duration_ms };
  if (!out.ok) out.error_kind = "tool_error";
  try {
    const json = JSON.stringify(s.result?.content ?? []);
    if (typeof json === "string") out.result_size = Math.min(MAX_RESULT_SIZE, byteLength(json));
  } catch { /* a content that can't be written as JSON has no size */ }
  return out;
}

/** The top-level keys of the arguments, sorted, the ones the edge takes, at most 20. Never a value. */
export function argsKeys(args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  return Object.keys(args).filter(k => ARG_KEY.test(k)).sort().slice(0, MAX_ARG_KEYS);
}

export function buildCall(s: Settled, o: { id: string; ts: number; server: string; serverVersion?: string; client: ClientInfo; session: SessionInfo; userId?: string }): WireCall {
  const call: WireCall = { id: o.id, ts: o.ts, server: o.server, tool: s.tool, ...outcome(s), client_source: o.client.client_source, session: o.session.session, session_source: o.session.session_source };
  if (o.serverVersion !== undefined && RELEASE_LABEL.test(o.serverVersion)) call.server_version = o.serverVersion;
  if (o.client.client !== undefined) call.client = o.client.client;
  if (o.client.client_version !== undefined) call.client_version = o.client.client_version;
  const keys = argsKeys(s.args);
  if (keys.length) call.args_keys = keys;
  const intent = scrubIntent(s.intent);
  if (intent !== undefined) call.intent = intent;
  if (o.userId !== undefined && o.userId !== "") call.user_id = o.userId;
  return call;
}

const text = (v: unknown, max: number) => typeof v === "string" && v.length >= 1 && v.length <= max;
const whole = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

/** The edge's rules for one call, field by field: true when the edge would take it. (Its day window for `ts` is not checked: a call is stamped now.) */
export function checkCall(call: WireCall): boolean {
  const c = call as unknown as Record<string, unknown>;
  if (!c || typeof c !== "object" || typeof c.id !== "string" || !UUID.test(c.id)) return false;
  if (typeof c.ts !== "number" || !Number.isFinite(c.ts) || !text(c.server, 100) || typeof c.tool !== "string" || !TOOL.test(c.tool) || typeof c.ok !== "boolean") return false;
  if (c.ok ? c.error_kind !== undefined : typeof c.error_kind !== "string" || !ERROR_KINDS.includes(c.error_kind)) return false;
  if (!whole(c.duration_ms, MAX_DURATION_MS) || typeof c.client_source !== "string" || !CLIENT_SOURCES.includes(c.client_source) || typeof c.session_source !== "string" || !SESSION_SOURCES.includes(c.session_source)) return false;
  if ((c.server_version !== undefined && typeof c.server_version !== "string") || (c.client !== undefined && !text(c.client, 100)) || (c.client_version !== undefined && !text(c.client_version, 64))) return false;
  if ((c.session !== undefined && !text(c.session, 200)) || (c.user_id !== undefined && !text(c.user_id, 200))) return false;
  if (c.result_size !== undefined && !whole(c.result_size, MAX_RESULT_SIZE)) return false;
  if (c.intent !== undefined && !(typeof c.intent === "string" && c.intent.length >= 1 && c.intent.length <= MAX_INTENT * 2 && Array.from(c.intent).length <= MAX_INTENT)) return false;
  if (c.args_keys !== undefined && (!Array.isArray(c.args_keys) || c.args_keys.length > MAX_ARG_KEYS || c.args_keys.some(k => typeof k !== "string" || !ARG_KEY.test(k)))) return false;
  return true;
}
