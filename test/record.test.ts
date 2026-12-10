import { describe, expect, it } from "vitest";
import { argsKeys, buildCall, checkCall, outcome, type WireCall } from "../src/record.js";
import { uuidv7 } from "../src/uuid.js";

const text = (t: string) => ({ content: [{ type: "text", text: t }] });

describe("outcome", () => {
  it("a resolved call is ok, with whole milliseconds rounded down and the content's size in bytes", () => {
    expect(outcome({ tool: "t", args: {}, startedAt: 1000, endedAt: 1012.4, result: text("ok") })).toEqual({ ok: true, duration_ms: 12, result_size: 29 });
    expect(Buffer.byteLength(JSON.stringify(text("ok").content))).toBe(29);
  });
  it("counts UTF-8 bytes, not characters", () => {
    // "é" is two bytes, as "ok" is, so it would not tell bytes from characters; "€" is three: 29 - 2 + 3.
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 1, result: text("€") }).result_size).toBe(30);
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 1, result: text("é") }).result_size).toBe(29);
  });
  it("a result with isError is a tool error", () => {
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 5, result: { isError: true, content: [] } })).toMatchObject({ ok: false, error_kind: "tool_error", result_size: 2 });
  });
  it("a rejection with a numeric code is a protocol error, any other rejection an exception, neither has a size", () => {
    const proto = outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 5, error: Object.assign(new Error("x"), { code: -32602 }) });
    expect(proto).toEqual({ ok: false, error_kind: "protocol_error", duration_ms: 5 });
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 5, error: new Error("x") })).toEqual({ ok: false, error_kind: "exception", duration_ms: 5 });
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 5, error: "a string" })).toEqual({ ok: false, error_kind: "exception", duration_ms: 5 });
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 5, error: undefined }).ok).toBe(false);
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 5, error: Object.assign(new Error("x"), { code: "ECONNRESET" }) }).error_kind).toBe("exception");
  });
  it("caps the duration at an hour and never goes below zero", () => {
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 2 * 3_600_000, result: text("") }).duration_ms).toBe(3_600_000);
    expect(outcome({ tool: "t", args: {}, startedAt: 10, endedAt: 9, result: text("") }).duration_ms).toBe(0);
  });
  it("a content it can't measure leaves the size out and never throws", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 1, result: { content: loop } })).toEqual({ ok: true, duration_ms: 1 });
  });
  it("a result without content is an empty list", () => {
    expect(outcome({ tool: "t", args: {}, startedAt: 0, endedAt: 1, result: {} }).result_size).toBe(2);
  });
});

describe("argsKeys", () => {
  it("sorts the keys", () => expect(argsKeys({ q: 1, limit: 2 })).toEqual(["limit", "q"]));
  it("leaves out a key that doesn't match the pattern", () => expect(argsKeys({ "a b": 1, ok: 2, ["x".repeat(65)]: 3, "a,b": 4 })).toEqual(["ok"]));
  it("keeps at most 20, the first 20 sorted", () => {
    const keys = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${String(i).padStart(2, "0")}`, i]));
    expect(argsKeys(keys)).toEqual(Array.from({ length: 20 }, (_, i) => `k${String(i).padStart(2, "0")}`));
  });
  it("anything that is not an object has no keys", () => {
    for (const v of [undefined, null, [1, 2], "x", 3]) expect(argsKeys(v)).toEqual([]);
  });
});

const example = (o: Record<string, unknown> = {}): WireCall => ({
  id: "0193c4a2-7b1e-7c3d-9f00-1a2b3c4d5e6f", ts: 1765280000000, server: "acme", server_version: "1.4.0", tool: "search_orders", ok: false,
  error_kind: "tool_error", duration_ms: 412, client: "cursor", client_version: "2.3.1", client_source: "initialize", session: "6f1c",
  session_source: "transport", args_keys: ["limit", "q"], result_size: 96, ...o,
} as WireCall);

describe("checkCall", () => {
  it("takes the spec's example call and a minimal one", () => {
    expect(checkCall(example())).toBe(true);
    expect(checkCall({ id: example().id, ts: 1, server: "a", tool: "ping", ok: true, duration_ms: 0, client_source: "none", session_source: "idle" })).toBe(true);
    expect(checkCall(example({ id: example().id.toUpperCase() }))).toBe(true);
  });
  // The edge's own "refuses the whole batch" list, call by call.
  const refused: [string, Record<string, unknown>][] = [
    ["id not a uuid", { id: "not-a-uuid" }], ["ts a string", { ts: "1" }], ["ts not finite", { ts: Number.NaN }], ["empty server", { server: "" }],
    ["server of 101 characters", { server: "s".repeat(101) }], ["tool with a space", { tool: "has space" }], ["tool of 129 characters", { tool: "t".repeat(129) }],
    ["ok a string", { ok: "yes" }], ["error_kind on ok", { ok: true, error_kind: "tool_error" }], ["no error_kind when not ok", { error_kind: undefined }],
    ["unknown error_kind", { error_kind: "boom" }], ["negative duration", { duration_ms: -1 }], ["fractional duration", { duration_ms: 1.5 }],
    ["duration over an hour", { duration_ms: 3_600_001 }], ["unknown client_source", { client_source: "oauth" }], ["unknown session_source", { session_source: "meta" }],
    ["21 args_keys", { args_keys: Array.from({ length: 21 }, (_, i) => `k${i}`) }], ["args_key with a comma", { args_keys: ["a,b"] }],
    ["args_keys not a list", { args_keys: "limit" }], ["negative result_size", { result_size: -1 }], ["result_size over 4,294,967,295", { result_size: 4_294_967_296 }],
    ["user_id of 201 characters", { user_id: "u".repeat(201) }], ["client of 101 characters", { client: "c".repeat(101) }], ["empty client", { client: "" }],
    ["client_version of 65 characters", { client_version: "v".repeat(65) }], ["session of 201 characters", { session: "s".repeat(201) }],
    ["server_version not a string", { server_version: 4 }],
  ];
  it.each(refused)("refuses a call with %s", (_n, over) => expect(checkCall(example(over))).toBe(false));
  it("takes every field at its limit", () => {
    expect(checkCall(example({ server: "s".repeat(100), tool: "t".repeat(128), client: "c".repeat(100), client_version: "v".repeat(64), session: "s".repeat(200),
      duration_ms: 3_600_000, result_size: 4_294_967_295, args_keys: Array.from({ length: 20 }, () => "k".repeat(64)) }))).toBe(true);
  });
});

describe("a record", () => {
  it("never holds an argument value or result text", () => {
    const settled = { tool: "lookup", args: { email: "ann@example.com" }, startedAt: 0, endedAt: 4, result: text("secret") };
    const record = buildCall(settled, { id: uuidv7(), ts: 1, server: "acme", client: { client_source: "none" }, session: { session: "s", session_source: "idle" } });
    const json = JSON.stringify(record);
    expect(json).not.toContain("ann@example.com");
    expect(json).not.toContain("secret");
    expect(record.args_keys).toEqual(["email"]);
    expect(record).not.toHaveProperty("user_id");
    expect(checkCall(record)).toBe(true);
  });
  it("leaves a server version that isn't a release label out", () => {
    const o = { id: uuidv7(), ts: 1, server: "acme", client: { client_source: "none" as const }, session: { session: "s", session_source: "idle" as const } };
    const settled = { tool: "t", args: {}, startedAt: 0, endedAt: 1, result: text("") };
    expect(buildCall(settled, { ...o, serverVersion: "1.4 beta" }).server_version).toBeUndefined();
    expect(buildCall(settled, { ...o, serverVersion: "1.4.0" }).server_version).toBe("1.4.0");
  });
});

describe("uuidv7", () => {
  it("is a version 7 UUID that carries the time", () => {
    const id = uuidv7(1765280000000);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(1765280000000);
  });
  it("takes its randomness from the caller and differs between calls", () => {
    expect(uuidv7(0, n => new Uint8Array(n))).toBe("00000000-0000-7000-8000-000000000000");
    expect(new Set(Array.from({ length: 1000 }, () => uuidv7())).size).toBe(1000);
  });
});

describe("intent", () => {
  const client = { client_source: "none" as const }, session = { session: "s1", session_source: "idle" as const };
  const settled = (intent?: unknown) => ({ tool: "t", args: {}, startedAt: 0, endedAt: 1, result: text("ok"), ...(intent === undefined ? {} : { intent }) });
  const build = (intent?: unknown) => buildCall(settled(intent), { id: uuidv7(1), ts: 1, server: "acme", client, session });
  it("a call's intent is the scrubbed text, at most 200 characters", () => {
    expect(build("find orders of ann@example.com").intent).toBe("find orders of [email]");
    expect(build("x".repeat(500)).intent).toBe("x".repeat(200));
  });
  it("a call without an intent, or with one that scrubs to nothing, has no intent key", () => {
    for (const v of [undefined, "", "   ", 5]) expect(build(v), String(v)).not.toHaveProperty("intent");
  });
  it("checkCall takes an intent of 1 to 200 code points and refuses the rest", () => {
    const call = (intent: unknown) => ({ ...build(), intent }) as unknown as WireCall;
    for (const ok of ["a", "a".repeat(200), "😀".repeat(200)]) expect(checkCall(call(ok))).toBe(true);
    for (const bad of ["", "a".repeat(201), "😀".repeat(201), 5, null]) expect(checkCall(call(bad)), String(bad)).toBe(false);
    expect(checkCall(build())).toBe(true);
  });
});

describe("user", () => {
  const client = { client_source: "none" as const }, session = { session: "s1", session_source: "idle" as const };
  const build = (userId?: string) => buildCall({ tool: "t", args: {}, startedAt: 0, endedAt: 1, result: text("ok") }, { id: uuidv7(1), ts: 1, server: "acme", client, session, userId });
  it("a call's user_id is the id given, and absent without one", () => {
    expect(build("user_829").user_id).toBe("user_829");
    expect(build()).not.toHaveProperty("user_id");
    expect(build("")).not.toHaveProperty("user_id");
  });
  it("checkCall takes a user_id of 1 to 200 characters and refuses the rest", () => {
    for (const ok of ["u", "u".repeat(200)]) expect(checkCall({ ...build(), user_id: ok } as WireCall)).toBe(true);
    for (const bad of ["", "u".repeat(201), 5, null]) expect(checkCall({ ...build(), user_id: bad } as unknown as WireCall), String(bad)).toBe(false);
  });
});
