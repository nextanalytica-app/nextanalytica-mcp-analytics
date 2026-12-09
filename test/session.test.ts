import { describe, expect, it } from "vitest";
import { clientFromUserAgent, clientOf, sessionOf } from "../src/session.js";

const MIN = 60_000, T0 = 1_765_280_000_000;
const TP = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

describe("sessionOf", () => {
  it("the transport's id wins", () => {
    expect(sessionOf({ transport: "t1", meta: { traceparent: TP }, client: "cursor", now: T0 }, new Map())).toEqual({ session: "t1", session_source: "transport" });
  });
  it("a long transport id is cut to the edge's 200 characters", () => {
    expect(sessionOf({ transport: "t".repeat(300), now: T0 }, new Map()).session).toHaveLength(200);
  });
  it("the trace id of a traceparent is next", () => {
    expect(sessionOf({ meta: { traceparent: TP }, now: T0 }, new Map())).toEqual({ session: "4bf92f3577b34da6a3ce929d0e0e4736", session_source: "traceparent" });
  });
  it.each(["nope", "00-4bf92f35-00f067aa0ba902b7-01", `00-${"0".repeat(32)}-00f067aa0ba902b7-01`, 7])("a malformed traceparent (%s) falls to idle", tp => {
    expect(sessionOf({ meta: { traceparent: tp }, client: "c", now: T0 }, new Map()).session_source).toBe("idle");
  });
  it("idle: calls under 30 minutes apart from one client share an id, a longer gap makes a new one", () => {
    const idle = new Map(), key = { client: "cursor" };
    const a = sessionOf({ ...key, now: T0 }, idle), b = sessionOf({ ...key, now: T0 + 29 * MIN }, idle), c = sessionOf({ ...key, now: T0 + 29 * MIN + 31 * MIN }, idle);
    expect(a.session_source).toBe("idle");
    expect(b.session).toBe(a.session);
    expect(c.session).not.toBe(a.session);
    expect(sessionOf({ ...key, now: T0 + 60 * MIN + 1 }, idle).session).toBe(c.session);
  });
  it("idle: another client gets another id", () => {
    const idle = new Map();
    const a = sessionOf({ client: "cursor", now: T0 }, idle).session;
    expect(sessionOf({ client: "claude-ai", now: T0 }, idle).session).not.toBe(a);
  });
  it("idle: without a client there is still one id", () => {
    const idle = new Map();
    expect(sessionOf({ now: T0 }, idle).session).toBe(sessionOf({ now: T0 + MIN }, idle).session);
  });
  it("idle: the map stays bounded however many clients call", () => {
    const idle = new Map();
    for (let i = 0; i < 5000; i++) sessionOf({ client: `c${i}`, now: T0 + i }, idle);
    expect(idle.size).toBeLessThanOrEqual(1000);
  });
});

describe("clientOf", () => {
  it("initialize first", () => {
    expect(clientOf({ name: "cursor", version: "2.3.1" }, { "io.modelcontextprotocol/clientInfo": { name: "other", version: "9" } }))
      .toEqual({ client: "cursor", client_version: "2.3.1", client_source: "initialize" });
  });
  it("then the request's meta", () => {
    expect(clientOf(undefined, { "io.modelcontextprotocol/clientInfo": { name: "claude-ai", version: "1.0" } })).toEqual({ client: "claude-ai", client_version: "1.0", client_source: "meta" });
  });
  it("else none, with no client", () => {
    const none = clientOf(undefined, {});
    expect(none).toEqual({ client_source: "none" });
    expect(none).not.toHaveProperty("client");
    expect(clientOf({}, { "io.modelcontextprotocol/clientInfo": "x" })).toEqual({ client_source: "none" });
  });
  it("cuts a name and a version to the edge's limits and leaves out an empty version", () => {
    const c = clientOf({ name: "n".repeat(150), version: "v".repeat(80) }, undefined);
    expect([c.client?.length, c.client_version?.length]).toEqual([100, 64]);
    expect(clientOf({ name: "x", version: "" }, undefined)).toEqual({ client: "x", client_source: "initialize" });
  });
});

describe("sessionOf with a session key", () => {
  const salt = new Uint8Array(32).fill(7), UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  it("the same key gives the same uuid-shaped id, source key", () => {
    const idle = new Map();
    const a = sessionOf({ sessionKey: "conn-1", salt, now: T0 }, idle), b = sessionOf({ sessionKey: "conn-1", salt, now: T0 + MIN }, idle);
    expect(a.session_source).toBe("key");
    expect(a.session).toMatch(UUIDISH);
    expect(b).toEqual(a);
  });
  it("another key, another id", () => {
    const idle = new Map();
    expect(sessionOf({ sessionKey: "conn-2", salt, now: T0 }, idle).session).not.toBe(sessionOf({ sessionKey: "conn-1", salt, now: T0 }, idle).session);
  });
  it("another salt (another process), another id for the same key", () => {
    const other = new Uint8Array(32).fill(8);
    expect(sessionOf({ sessionKey: "conn-1", salt, now: T0 }, new Map()).session).not.toBe(sessionOf({ sessionKey: "conn-1", salt: other, now: T0 }, new Map()).session);
  });
  it("is renewed after 30 minutes without a call, and not before", () => {
    const idle = new Map();
    const a = sessionOf({ sessionKey: "conn-1", salt, now: T0 }, idle), b = sessionOf({ sessionKey: "conn-1", salt, now: T0 + 29 * MIN }, idle);
    const c = sessionOf({ sessionKey: "conn-1", salt, now: T0 + 29 * MIN + 31 * MIN }, idle);
    expect(b.session).toBe(a.session);
    expect(c.session).not.toBe(a.session);
    expect(c.session).toMatch(UUIDISH);
  });
  it("the transport's id and a traceparent still win over the key", () => {
    expect(sessionOf({ transport: "t1", sessionKey: "conn-1", salt, now: T0 }, new Map())).toEqual({ session: "t1", session_source: "transport" });
    expect(sessionOf({ meta: { traceparent: TP }, sessionKey: "conn-1", salt, now: T0 }, new Map()).session_source).toBe("traceparent");
  });
  it("the raw key is nowhere in the id or in the map", () => {
    const idle = new Map(), raw = "agent-key-id-8c1f3a77";
    const { session } = sessionOf({ sessionKey: raw, salt, now: T0 }, idle);
    expect(session).not.toContain(raw);
    expect(JSON.stringify([...idle])).not.toContain(raw);
  });
  it("an empty key or no salt falls to idle", () => {
    expect(sessionOf({ sessionKey: "", salt, client: "c", now: T0 }, new Map()).session_source).toBe("idle");
    expect(sessionOf({ sessionKey: "conn-1", client: "c", now: T0 }, new Map()).session_source).toBe("idle");
  });
  it("the map stays bounded however many keys call", () => {
    const idle = new Map();
    for (let i = 0; i < 5000; i++) sessionOf({ sessionKey: `k${i}`, salt, now: T0 + i }, idle);
    expect(idle.size).toBeLessThanOrEqual(1000);
  });
});

describe("sessionOf: the idle fallback", () => {
  it("is keyed by client name and User-Agent together", () => {
    const idle = new Map();
    const a = sessionOf({ client: "claude-code", userAgent: "claude-code/2.1.0", now: T0 }, idle).session;
    expect(sessionOf({ client: "claude-code", userAgent: "claude-code/2.1.0", now: T0 + MIN }, idle).session).toBe(a);
    expect(sessionOf({ client: "claude-code", userAgent: "other/1.0", now: T0 + MIN }, idle).session).not.toBe(a);
    expect(sessionOf({ client: "claude-code", now: T0 + MIN }, idle).session).not.toBe(a);
  });
  it("two clients with no name and different User-Agents never share a session", () => {
    const idle = new Map();
    expect(sessionOf({ userAgent: "node", now: T0 }, idle).session).not.toBe(sessionOf({ userAgent: "python-requests/2.31", now: T0 }, idle).session);
  });
});

describe("clientFromUserAgent", () => {
  it("takes the first product token, name lowercased", () => {
    expect(clientFromUserAgent("Claude-Code/2.1.0 (darwin; arm64)")).toEqual({ client: "claude-code", client_version: "2.1.0" });
    expect(clientFromUserAgent("  cursor/0.45.1")).toEqual({ client: "cursor", client_version: "0.45.1" });
  });
  it("a token without a version is a name only", () => {
    expect(clientFromUserAgent("windsurf")).toEqual({ client: "windsurf" });
  });
  it("cuts a name to 100 characters and a version to 64", () => {
    const c = clientFromUserAgent(`${"n".repeat(150)}/${"9".repeat(80)}`);
    expect([c?.client?.length, c?.client_version?.length]).toEqual([100, 64]);
  });
  it.each(["node", "undici", "node-fetch/2.7.0", "Axios/1.6.0", "python-requests/2.31.0", "python-httpx/0.27", "Go-http-client/1.1", "curl/8.4.0", "okhttp/4.12.0"])(
    "a generic HTTP library (%s) names the transport, not the client", ua => {
      expect(clientFromUserAgent(ua)).toBeUndefined();
    });
  it("keeps nothing personal: the version stops at the first character a version doesn't hold", () => {
    expect(clientFromUserAgent("acme/1.0;user=jane@example.com")).toEqual({ client: "acme", client_version: "1.0" });
    expect(clientFromUserAgent("acme/1.0,token=sk_test_abc")).toEqual({ client: "acme", client_version: "1.0" });
    expect(clientFromUserAgent("claude-code/2.1.0 (darwin)")).toEqual({ client: "claude-code", client_version: "2.1.0" });
    expect(clientFromUserAgent("acme/1.0+build.5")).toEqual({ client: "acme", client_version: "1.0+build.5" });
  });
  it("a name must be followed by / a space or the end: an address is no client", () => {
    expect(clientFromUserAgent("jane.doe@example.com")).toBeUndefined();
    expect(clientFromUserAgent("jane;token=abc")).toBeUndefined();
    expect(clientFromUserAgent("acme next")).toEqual({ client: "acme" });
  });
  it("a browser or a runtime is no client", () => {
    expect(clientFromUserAgent("Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Cursor/0.45 Chrome/128 Electron/32 Safari/537.36")).toBeUndefined();
    for (const ua of ["Bun/1.1.30", "Deno/2.0.0", "Python/3.12 aiohttp/3.9", "python-urllib/3.12", "aiohttp/3.9", "got/14", "reqwest/0.12", "Java/21", "Apache-HttpClient/5.2", "Electron/32"])
      expect(clientFromUserAgent(ua), ua).toBeUndefined();
  });
  it.each([undefined, "", "   ", "(just a comment)", "/1.0", 7, null])("empty or unparsable input (%s) gives no client", ua => {
    expect(clientFromUserAgent(ua as string | undefined)).toBeUndefined();
  });
});

describe("clientOf with a User-Agent", () => {
  const META = { "io.modelcontextprotocol/clientInfo": { name: "claude-ai", version: "1.0" } };
  it("the User-Agent is the third source, after initialize and meta", () => {
    expect(clientOf({ name: "cursor", version: "2" }, META, "claude-code/2.1.0")).toMatchObject({ client: "cursor", client_source: "initialize" });
    expect(clientOf(undefined, META, "claude-code/2.1.0")).toMatchObject({ client: "claude-ai", client_source: "meta" });
    expect(clientOf(undefined, {}, "claude-code/2.1.0")).toEqual({ client: "claude-code", client_version: "2.1.0", client_source: "user_agent" });
  });
  it("a generic User-Agent leaves none", () => {
    expect(clientOf(undefined, {}, "node")).toEqual({ client_source: "none" });
    expect(clientOf(undefined, {}, undefined)).toEqual({ client_source: "none" });
  });
});
