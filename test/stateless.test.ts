/** A stateless server: a new server per request, so the `initialize` that names the client never reaches the server that answers a call. */
import { describe, expect, it } from "vitest";
import { createMcpAnalytics } from "../src/index.js";
import type { WireCall } from "../src/record.js";

const KEY = "nask_" + "k".repeat(32);

function tracker() {
  const sent: WireCall[] = [], bodies: string[] = [], errors: unknown[] = [];
  const fetchFake = (async (_url: string, init: { body: string }) => { bodies.push(init.body); sent.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
  return { analytics: createMcpAnalytics({ key: KEY, server: "acme", fetch: fetchFake, onError: e => void errors.push(e) }), sent, bodies, errors };
}

/** A server in the shape of a v2 McpServer that never saw an `initialize`: the middleware is all the SDK needs from it. */
function statelessServer() {
  let middleware!: (req: unknown, ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
  const server = { server: { use: (_m: string, f: typeof middleware) => { middleware = f; }, getClientVersion: () => undefined } };
  const call = (name = "search_orders", ctx: unknown = {}) => middleware({ params: { name, arguments: { q: "x" } } }, ctx, async () => ({ content: [] }));
  return { server, call };
}

describe("track(server, context): the session from a key", () => {
  it("two requests with one key share a session with source key; another key gets another", async () => {
    const { analytics, sent } = tracker();
    for (const sessionKey of ["conn-1", "conn-1", "conn-2"]) {
      const s = statelessServer();
      analytics.track(s.server, { userAgent: "claude-code/2.1.0", sessionKey });
      await s.call();
    }
    await analytics.flush();
    expect(sent).toHaveLength(3);
    expect(sent.map(c => c.session_source)).toEqual(["key", "key", "key"]);
    expect(sent[0]!.session).toBe(sent[1]!.session);
    expect(sent[2]!.session).not.toBe(sent[0]!.session);
  });

  it("the raw key is nowhere in what is sent", async () => {
    const { analytics, bodies } = tracker();
    const s = statelessServer(), raw = "7d6c0b1e-agent-key-id";
    analytics.track(s.server, { sessionKey: raw });
    await s.call();
    await analytics.flush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain(raw);
  });

  it("another process (another createMcpAnalytics) makes another id from the same key", async () => {
    const a = tracker(), b = tracker();
    for (const t of [a, b]) {
      const s = statelessServer();
      t.analytics.track(s.server, { sessionKey: "conn-1" });
      await s.call();
      await t.analytics.flush();
    }
    expect(a.sent[0]!.session).not.toBe(b.sent[0]!.session);
  });

  it("without a key, the call falls back to idle, keyed by the client and the User-Agent", async () => {
    const { analytics, sent } = tracker();
    for (const userAgent of ["claude-code/2.1.0", "claude-code/2.1.0", "cursor/0.4"]) {
      const s = statelessServer();
      analytics.track(s.server, { userAgent });
      await s.call();
    }
    await analytics.flush();
    expect(sent.map(c => c.session_source)).toEqual(["idle", "idle", "idle"]);
    expect(sent[0]!.session).toBe(sent[1]!.session);
    expect(sent[2]!.session).not.toBe(sent[0]!.session);
  });
});

describe("track(server, context): the client from the request", () => {
  it("records the client the User-Agent names, with client_source user_agent", async () => {
    const { analytics, sent } = tracker();
    const s = statelessServer();
    analytics.track(s.server, { userAgent: "Claude-Code/2.1.0 (darwin)" });
    await s.call();
    await analytics.flush();
    expect(sent[0]).toMatchObject({ client: "claude-code", client_version: "2.1.0", client_source: "user_agent" });
  });

  it("a generic HTTP library User-Agent leaves client_source none", async () => {
    const { analytics, sent } = tracker();
    const s = statelessServer();
    analytics.track(s.server, { userAgent: "node" });
    await s.call();
    await analytics.flush();
    expect(sent[0]).toMatchObject({ client_source: "none" });
    expect(sent[0]).not.toHaveProperty("client");
  });

  it("the client's own initialize still wins over the User-Agent", async () => {
    const { analytics, sent } = tracker();
    let middleware!: (req: unknown, ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const server = { server: { use: (_m: string, f: typeof middleware) => { middleware = f; }, getClientVersion: () => ({ name: "cursor", version: "2.3.1" }) } };
    analytics.track(server, { userAgent: "claude-code/2.1.0" });
    await middleware({ params: { name: "t", arguments: {} } }, {}, async () => ({ content: [] }));
    await analytics.flush();
    expect(sent[0]).toMatchObject({ client: "cursor", client_source: "initialize" });
  });

  it("a server tracked with no context records as before", async () => {
    const { analytics, sent } = tracker();
    const s = statelessServer();
    analytics.track(s.server);
    await s.call();
    await analytics.flush();
    expect(sent[0]).toMatchObject({ client_source: "none", session_source: "idle" });
  });
});
