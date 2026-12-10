import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpAnalytics, type CallInfo } from "../src/index.js";
import type { WireCall } from "../src/record.js";

const KEY = "nask_" + "k".repeat(32);
function analyticsWith(over: Record<string, unknown> = {}) {
  const calls: WireCall[] = [], errors: unknown[] = [];
  const fetchFake = (async (_url: string, init: { body: string }) => { calls.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
  return { analytics: createMcpAnalytics({ key: KEY, server: "acme", fetch: fetchFake, onError: e => void errors.push(e), ...over }), calls, errors };
}
const build = () => {
  const server = new McpServer({ name: "acme", version: "2.0.0" });
  server.registerTool("search_orders", { inputSchema: z.object({ q: z.string() }) }, async ({ q }) => ({ content: [{ type: "text" as const, text: q }] }));
  return server;
};
async function connect(server: McpServer, sessionId?: string) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  if (sessionId) s.sessionId = sessionId;
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}
const call = (client: Client, q = "x") => client.callTool({ name: "search_orders", arguments: { q } });

describe("the user on @modelcontextprotocol/server 2.x", () => {
  it("identify is given the transport's auth info", async () => {
    // a v2 server in the shape the SDK reads: the middleware gets the context, whose `http.authInfo` the HTTP entry fills
    let middleware!: (req: unknown, ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const { analytics, calls } = analyticsWith({ identify: (c: CallInfo) => `client:${c.authInfo?.clientId}:${(c.authInfo?.scopes ?? []).join("+")}` });
    analytics.track({ server: { use: (m: string, f: typeof middleware) => { if (m === "tools/call") middleware = f; }, getClientVersion: () => undefined } });
    await middleware({ params: { name: "t", arguments: {} } }, { http: { authInfo: { clientId: "c1", scopes: ["read", "write"] } } }, async () => ({ content: [] }));
    await analytics.flush();
    expect(calls[0]!.user_id).toBe("client:c1:read+write");
  });

  it("without identify or userId a call has no user", async () => {
    const { analytics, calls } = analyticsWith();
    await call(await connect(analytics.track(build())));
    await analytics.flush();
    expect(calls[0]).not.toHaveProperty("user_id");
  });

  it("identify's string is the call's user_id, and it is told the tool, the session and the _meta", async () => {
    const seen: CallInfo[] = [];
    const { analytics, calls, errors } = analyticsWith({ identify: (c: CallInfo) => { seen.push(c); return "user_829"; } });
    const client = await connect(analytics.track(build()), "t1");
    await client.callTool({ name: "search_orders", arguments: { q: "x" }, _meta: { "acme/plan": "pro" } });
    await analytics.flush();
    expect(calls[0]).toMatchObject({ tool: "search_orders", user_id: "user_829" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ tool: "search_orders", sessionId: "t1", meta: { "acme/plan": "pro" } });
    expect(JSON.stringify(seen[0])).not.toContain('"q"'); // the arguments are never handed over
    expect(errors).toEqual([]);
  });

  it("an async identify is awaited, and a call answers before it is asked", async () => {
    let asked = false;
    const { analytics, calls } = analyticsWith({ identify: async () => { asked = true; await new Promise(r => setTimeout(r, 20)); return "u_async"; } });
    const client = await connect(analytics.track(build()));
    await call(client);
    expect(asked).toBe(false); // recorded in a later task, after the answer
    await analytics.flush();
    expect(calls[0]!.user_id).toBe("u_async");
  });

  it("the userId of track wins over identify, and identify is not called", async () => {
    let asked = 0;
    const { analytics, calls } = analyticsWith({ identify: () => { asked++; return "u2"; } });
    await call(await connect(analytics.track(build(), { userId: "u1" })));
    await analytics.flush();
    expect(calls[0]!.user_id).toBe("u1");
    expect(asked).toBe(0);
  });

  it("an identify that throws records no user, answers the call and tells onError", async () => {
    const { analytics, calls, errors } = analyticsWith({ identify: () => { throw new Error("no session"); } });
    const r = await call(await connect(analytics.track(build())));
    expect(r.isError).toBeUndefined();
    await analytics.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("user_id");
    expect(errors.map(e => (e as Error).message)).toEqual(["no session"]);
  });

  it("an identify that never answers is given up on after 100 ms: no user, the call recorded, onError told", async () => {
    const { analytics, calls, errors } = analyticsWith({ identify: () => new Promise<string>(() => {}) });
    const client = await connect(analytics.track(build()));
    const t0 = performance.now();
    await call(client);
    expect(performance.now() - t0).toBeLessThan(80);
    await analytics.flush();
    expect(performance.now() - t0).toBeGreaterThanOrEqual(90);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("user_id");
    expect(String((errors[0] as Error).message)).toMatch(/identify.*100 ms/);
  });

  it("anything but a string of 1 to 200 characters is no user, and onError is told", async () => {
    for (const bad of [undefined, null, 7, {}, "", "u".repeat(201)]) {
      const { analytics, calls, errors } = analyticsWith({ identify: () => bad });
      await call(await connect(analytics.track(build())));
      await analytics.flush();
      expect(calls[0], String(bad)).not.toHaveProperty("user_id");
      // undefined is how a server says "nobody is signed in": no user and no error
      expect(errors.length, String(bad)).toBe(bad === undefined ? 0 : 1);
    }
    const { analytics, calls } = analyticsWith({ identify: () => "u".repeat(200) });
    await call(await connect(analytics.track(build())));
    await analytics.flush();
    expect(calls[0]!.user_id).toBe("u".repeat(200));
  });

  it("a userId of more than 200 characters is no user", async () => {
    const { analytics, calls } = analyticsWith();
    await call(await connect(analytics.track(build(), { userId: "u".repeat(201) })));
    await analytics.flush();
    expect(calls[0]).not.toHaveProperty("user_id");
  });

  it("enabled: false never calls identify", async () => {
    let asked = 0;
    const { analytics } = analyticsWith({ enabled: false, identify: () => { asked++; return "u"; } });
    await call(await connect(analytics.track(build(), { userId: "u" })));
    await analytics.flush();
    expect(asked).toBe(0);
  });

  it("two users of one client are two idle sessions, and one user keeps one", async () => {
    const { analytics, calls } = analyticsWith({ identify: (c: CallInfo) => c.meta?.who as string });
    const client = await connect(analytics.track(build()));
    const as = (who: string) => client.callTool({ name: "search_orders", arguments: { q: "x" }, _meta: { who } });
    await as("u1"); await as("u1"); await as("u2");
    await analytics.flush();
    expect(calls[0]!.session).toBe(calls[1]!.session);
    expect(calls[2]!.session).not.toBe(calls[0]!.session);
    expect(calls.map(c => c.session_source)).toEqual(["idle", "idle", "idle"]);
  });

  it("the user of track(server, { userId }) is the one the call started with, even if the server is tracked again while it runs", async () => {
    const { analytics, calls } = analyticsWith();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const server = new McpServer({ name: "acme", version: "1.0.0" });
    server.registerTool("slow", { inputSchema: z.object({ q: z.string() }) }, async () => { await gate; return { content: [{ type: "text" as const, text: "ok" }] }; });
    analytics.track(server, { userId: "u1" });
    const client = await connect(server);
    const pending = client.callTool({ name: "slow", arguments: { q: "x" } });
    await new Promise(r => setTimeout(r, 20)); // the call has started
    analytics.track(server, { userId: "u2" }); // the next request's context, for a server shared across requests
    release();
    await pending;
    await analytics.flush();
    expect(calls[0]!.user_id).toBe("u1");
  });
});

