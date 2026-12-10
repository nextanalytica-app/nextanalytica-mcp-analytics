/** Which session and which client a call belongs to, and how the SDK knows. */
import { hmacSha256, toHex } from "./hmac.js";
import { uuidv7 } from "./uuid.js";

export interface SessionInfo { session: string; session_source: "transport" | "traceparent" | "key" | "idle" }
export interface ClientInfo { client?: string; client_version?: string; client_source: "initialize" | "meta" | "user_agent" | "none" }

const IDLE_MS = 30 * 60_000, MAX_IDLE = 1_000;
const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;
const CLIENT_INFO_META = "io.modelcontextprotocol/clientInfo";

/**
 * First match wins: the transport's session id; the trace id of `_meta.traceparent`; an id made from the caller's
 * `sessionKey`; else a guess: an id the SDK makes for the client and User-Agent, renewed after 30 minutes without a call.
 * `idle` is the caller's map. The guess is made per user: two users of one client are two sessions.
 *
 * The key never leaves this function. The id is the HMAC-SHA256 of the key (and of the time its period began) under
 * `salt`, 32 random bytes made once per instance, never sent. The map holds the HMAC, not the key. The
 * salt changes with every process and the id with every idle period, so an id can't be joined to a person across
 * restarts or days.
 */
export function sessionOf(o: { transport?: string; meta?: Record<string, unknown>; client?: string; userAgent?: string; sessionKey?: string; salt?: Uint8Array; user?: string; now: number },
  idle: Map<string, { id: string; last: number }>): SessionInfo {
  if (typeof o.transport === "string" && o.transport) return { session: o.transport.slice(0, 200), session_source: "transport" };
  const trace = typeof o.meta?.traceparent === "string" ? TRACEPARENT.exec(o.meta.traceparent)?.[1] : undefined;
  if (trace && /[1-9a-f]/.test(trace)) return { session: trace, session_source: "traceparent" };
  const keyed = typeof o.sessionKey === "string" && o.sessionKey !== "" && o.salt !== undefined;
  const mapKey = keyed ? `k:${toHex(hmacSha256(o.salt!, utf8(o.sessionKey!)))}` : `i:${o.client ?? ""}\n${(o.userAgent ?? "").slice(0, 200)}\n${o.user ?? ""}`;
  const known = idle.get(mapKey);
  const entry = known && o.now - known.last <= IDLE_MS ? known : { id: keyed ? idOf(hmacSha256(o.salt!, utf8(`${o.sessionKey}\n${o.now}`))) : uuidv7(o.now), last: o.now };
  entry.last = o.now;
  idle.delete(mapKey);
  idle.set(mapKey, entry);
  if (idle.size > MAX_IDLE) prune(idle, o.now);
  return { session: entry.id, session_source: keyed ? "key" : "idle" };
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/** The first 16 bytes of a MAC as a UUID (version 4, variant 1): the shape of every other session id, with nothing in it but the MAC. */
function idOf(mac: Uint8Array): string {
  const b = mac.slice(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = toHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Client names come from the network: keep the map bounded. Expired ids go first, then the longest unused.
function prune(idle: Map<string, { id: string; last: number }>, now: number): void {
  for (const [k, v] of idle) if (now - v.last > IDLE_MS) idle.delete(k);
  for (const k of idle.keys()) { if (idle.size <= MAX_IDLE) break; idle.delete(k); }
}

// Generic HTTP libraries name the transport, not the client: a User-Agent that is only one of these is no client.
const GENERIC_AGENTS = new Set(["node", "undici", "node-fetch", "axios", "python-requests", "python-httpx", "go-http-client", "curl", "okhttp",
  "bun", "deno", "python", "python-urllib", "aiohttp", "got", "reqwest", "java", "apache-httpclient", "electron", "mozilla"]);
// A name is followed by `/`, white space or the end, so an address or a `name=value` is no client; a version holds only these
// characters, so what follows it (`;user=…`, `,token=…`) is never kept: nothing personal reaches `client` or `client_version`.
const PRODUCT = /^([A-Za-z0-9._-]+)(?=\/|\s|$)(?:\/([A-Za-z0-9._+-]{1,64}))?/;

/** The client a User-Agent names: its first product token, `name/version`; none for a generic HTTP library or for input it can't read. */
export function clientFromUserAgent(userAgent: string | undefined): { client: string; client_version?: string } | undefined {
  if (typeof userAgent !== "string") return undefined;
  const m = PRODUCT.exec(userAgent.trimStart());
  if (!m) return undefined;
  const client = m[1]!.toLowerCase();
  if (GENERIC_AGENTS.has(client)) return undefined;
  const out: { client: string; client_version?: string } = { client: client.slice(0, 100) };
  if (m[2]) out.client_version = m[2].slice(0, 64);
  return out;
}

/** The client from the connection's `initialize`, else from the request's `_meta` client info, else from its User-Agent, else none. */
export function clientOf(initialize: { name?: string; version?: string } | undefined, meta: Record<string, unknown> | undefined, userAgent?: string): ClientInfo {
  const named = (v: unknown, source: "initialize" | "meta"): ClientInfo | undefined => {
    const i = v as { name?: unknown; version?: unknown } | null | undefined;
    if (!i || typeof i !== "object" || typeof i.name !== "string" || !i.name) return undefined;
    const out: ClientInfo = { client: i.name.slice(0, 100), client_source: source };
    if (typeof i.version === "string" && i.version) out.client_version = i.version.slice(0, 64);
    return out;
  };
  const agent = clientFromUserAgent(userAgent);
  return named(initialize, "initialize") ?? named(meta?.[CLIENT_INFO_META], "meta") ?? (agent ? { ...agent, client_source: "user_agent" } : { client_source: "none" });
}
