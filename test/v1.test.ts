import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMcpAnalytics } from "../src/index.js";
import type { WireCall } from "../src/record.js";

const KEY = "nask_" + "k".repeat(32);
function analyticsWith(over: Record<string, unknown> = {}) {
  const calls: WireCall[] = [], errors: unknown[] = [];
  const fetchFake = (async (_url: string, init: { body: string }) => { calls.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
  const analytics = createMcpAnalytics({ key: KEY, server: "acme", serverVersion: "1.4.0", fetch: fetchFake, onError: e => void errors.push(e), ...over });
  return { analytics, calls, errors };
}
function build() {
  const server = new McpServer({ name: "acme", version: "1.4.0" });
  server.registerTool("search_orders", { inputSchema: { q: z.string(), limit: z.number().optional() } }, async ({ q }) => ({ content: [{ type: "text", text: q }] }));
  server.registerTool("bad", { inputSchema: {} }, async () => ({ isError: true, content: [{ type: "text", text: "no" }] }));
  server.registerTool("boom", { inputSchema: {} }, async () => { throw new Error("boom"); });
  return server;
}
async function connect(server: McpServer) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}
const outcomeOf = (p: Promise<unknown>) => p.then(result => ({ result }), (e: Error & { code?: number }) => ({ error: e.message, code: e.code }));

describe("@modelcontextprotocol/sdk 1.x", () => {
  it("records one call per tools/call with the tool, keys and outcome", async () => {
    const { analytics, calls } = analyticsWith();
    const client = await connect(analytics.track(build()));
    await client.callTool({ name: "search_orders", arguments: { q: "x", limit: 2 } });
    await analytics.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool: "search_orders", ok: true, args_keys: ["limit", "q"], server: "acme", server_version: "1.4.0", client: "test-client",
      client_version: "1.0.0", client_source: "initialize", session_source: "idle" });
    expect(calls[0]).not.toHaveProperty("user_id");
    expect(calls[0]).not.toHaveProperty("error_kind");
    expect(calls[0]!.duration_ms).toBeGreaterThanOrEqual(0);
    expect(calls[0]!.result_size).toBe(Buffer.byteLength(JSON.stringify([{ type: "text", text: "x" }])));
    expect(JSON.stringify(calls)).not.toContain('"text"');
  });

  it("records how a call failed and rethrows it unchanged", async () => {
    const plain = await connect(build());
    const { analytics, calls } = analyticsWith();
    const tracked = await connect(analytics.track(build()));
    const asks = ["bad", "boom", "no_such_tool"].map(name => ({ name, arguments: {} }));
    const before: Awaited<ReturnType<typeof outcomeOf>>[] = [], after: typeof before = [];
    for (const a of asks) before.push(await outcomeOf(plain.callTool(a)));
    for (const a of asks) after.push(await outcomeOf(tracked.callTool(a)));
    expect(after).toEqual(before);
    await analytics.flush();
    // Assumption 3, read from the uninstrumented server: what the client gets from a throw and from an unknown tool decides the kind.
    const kind = (o: (typeof before)[number]) => ("result" in o ? ((o.result as { isError?: boolean }).isError ? "tool_error" : undefined) : o.code !== undefined ? "protocol_error" : "exception");
    expect(calls.map(c => [c.tool, c.ok, c.error_kind])).toEqual([["bad", false, "tool_error"], ["boom", false, kind(before[1]!)], ["no_such_tool", false, kind(before[2]!)]]);
    // What the pinned 1.32.2 does today: a throw and an unknown tool both come back as isError results.
    expect(calls.map(c => c.error_kind)).toEqual(["tool_error", "tool_error", "tool_error"]);
    expect(calls[0]!.result_size).toBeGreaterThan(0);
  });

  it("track() before any tool throws, and the server still works after a tool is registered", async () => {
    const { analytics, calls } = analyticsWith();
    const server = new McpServer({ name: "acme", version: "1.4.0" });
    expect(() => analytics.track(server)).toThrow("mcp-analytics: register a tool before track(): the server has no tools/call handler yet");
    server.registerTool("ping", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "pong" }] }));
    expect(analytics.track(server)).toBe(server);
    const client = await connect(server);
    expect((await client.callTool({ name: "ping", arguments: {} })).isError).toBeUndefined();
    await analytics.flush();
    expect(calls.map(c => c.tool)).toEqual(["ping"]);
  });

  it("refuses something that is not an McpServer", () => {
    const { analytics } = analyticsWith();
    for (const s of [{}, { server: {} }, { server: { _requestHandlers: {} } }]) expect(() => analytics.track(s)).toThrow("mcp-analytics: not an McpServer from @modelcontextprotocol/sdk 1.x or @modelcontextprotocol/server 2.x");
  });

  it("tracking twice records once", async () => {
    const { analytics, calls } = analyticsWith();
    const server = build();
    analytics.track(server);
    analytics.track(server);
    const client = await connect(server);
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    await analytics.flush();
    expect(calls).toHaveLength(1);
  });

  it("a hanging edge never delays a call", async () => {
    const started: unknown[] = [];
    let settled = false;
    const hang = ((url: string) => { started.push(url); return new Promise<Response>(() => {}).finally(() => { settled = true; }); }) as unknown as typeof fetch;
    const { analytics } = analyticsWith({ fetch: hang });
    const client = await connect(analytics.track(build()));
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    void analytics.flush(); // waits for the call's recording (a later task), then sends
    await vi.waitFor(() => expect(started).toHaveLength(1));
    expect(settled).toBe(false);
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      await client.callTool({ name: "search_orders", arguments: { q: "x" } });
      expect(performance.now() - t0).toBeLessThan(50);
    }
    expect(settled).toBe(false);
  });

  it("a server that never saw initialize records no client", async () => {
    const { analytics, calls } = analyticsWith();
    const server = analytics.track(build());
    const [c, s] = InMemoryTransport.createLinkedPair();
    await server.connect(s);
    const answer = new Promise<JSONRPCMessage>(resolve => { c.onmessage = resolve; });
    await c.start();
    await c.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_orders", arguments: { q: "x" } } });
    const reply = (await answer) as { result?: unknown; error?: { message: string } };
    expect(reply.error, JSON.stringify(reply)).toBeUndefined();
    await analytics.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ client_source: "none", tool: "search_orders", ok: true });
    expect(calls[0]).not.toHaveProperty("client");
  });

  it("the transport's session id is the session", async () => {
    const { analytics, calls } = analyticsWith();
    const server = analytics.track(build());
    const [c, s] = InMemoryTransport.createLinkedPair();
    s.sessionId = "t1";
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(s), client.connect(c)]);
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    await analytics.flush();
    expect(calls[0]).toMatchObject({ session: "t1", session_source: "transport" });
  });

  it("enabled: false sends nothing and changes nothing", async () => {
    const { analytics, calls } = analyticsWith({ enabled: false });
    const client = await connect(analytics.track(build()));
    expect((await client.callTool({ name: "search_orders", arguments: { q: "x" } })).isError).toBeUndefined();
    await analytics.flush();
    expect(calls).toEqual([]);
  });

  it("a call the edge would refuse is dropped and reported, never sent", async () => {
    const { analytics, calls, errors } = analyticsWith();
    const server = new McpServer({ name: "acme", version: "1.4.0" });
    server.registerTool("has space", { inputSchema: {} }, async () => ({ content: [] }));
    server.registerTool("fine", { inputSchema: {} }, async () => ({ content: [] }));
    const client = await connect(analytics.track(server));
    await client.callTool({ name: "has space", arguments: {} });
    await client.callTool({ name: "fine", arguments: {} });
    await analytics.flush();
    expect(calls.map(c => c.tool)).toEqual(["fine"]);
    expect(errors).toHaveLength(1);
  });

  it("a throwing onError never reaches the call", async () => {
    const { analytics } = analyticsWith({ server: "", onError: () => { throw new Error("loud"); } });
    const client = await connect(analytics.track(build()));
    expect((await client.callTool({ name: "search_orders", arguments: { q: "x" } })).isError).toBeUndefined();
    await analytics.flush();
  });

  it("shutdown flushes", async () => {
    const { analytics, calls } = analyticsWith();
    const client = await connect(analytics.track(build()));
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    await analytics.shutdown();
    expect(calls).toHaveLength(1);
  });
});
