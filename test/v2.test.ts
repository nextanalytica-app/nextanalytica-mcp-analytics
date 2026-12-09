import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMcpAnalytics } from "../src/index.js";
import { hook } from "../src/hooks.js";
import type { WireCall } from "../src/record.js";

const KEY = "nask_" + "k".repeat(32);
function tracker(over: Record<string, unknown> = {}) {
  const sent: WireCall[] = [], errors: unknown[] = [];
  const fetchFake = (async (_url: string, init: { body: string }) => { sent.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
  return { analytics: createMcpAnalytics({ key: KEY, server: "acme", serverVersion: "2.0.0", fetch: fetchFake, onError: e => void errors.push(e), ...over }), sent, errors };
}
function addTools(server: McpServer) {
  server.registerTool("search_orders", { inputSchema: z.object({ q: z.string(), limit: z.number().optional() }) }, async ({ q }) => ({ content: [{ type: "text" as const, text: q }] }));
  server.registerTool("bad", { inputSchema: z.object({}) }, async () => ({ isError: true, content: [{ type: "text" as const, text: "no" }] }));
  server.registerTool("boom", { inputSchema: z.object({}) }, async () => { throw new Error("boom"); });
  return server;
}
const fresh = () => new McpServer({ name: "acme", version: "2.0.0" });
async function open(server: McpServer, sessionId?: string) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  if (sessionId) s.sessionId = sessionId;
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}
const settle = (p: Promise<unknown>) => p.then(result => ({ result }), (e: Error & { code?: number }) => ({ error: e.message, code: e.code }));

describe("@modelcontextprotocol/server 2.x", () => {
  it("records one call per tools/call with the tool, keys and outcome", async () => {
    const { analytics, sent } = tracker();
    const client = await open(analytics.track(addTools(fresh())));
    await client.callTool({ name: "search_orders", arguments: { q: "x", limit: 2 } });
    await analytics.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ tool: "search_orders", ok: true, args_keys: ["limit", "q"], server: "acme", server_version: "2.0.0", client: "test-client",
      client_version: "1.0.0", client_source: "initialize", session_source: "idle" });
    expect(sent[0]).not.toHaveProperty("user_id");
    expect(sent[0]).not.toHaveProperty("error_kind");
    expect(sent[0]!.result_size).toBe(Buffer.byteLength(JSON.stringify([{ type: "text", text: "x" }])));
    expect(JSON.stringify(sent)).not.toContain('"text"');
  });

  it("records how a call failed and rethrows it unchanged", async () => {
    const plain = await open(addTools(fresh()));
    const { analytics, sent } = tracker();
    const tracked = await open(analytics.track(addTools(fresh())));
    const names = ["bad", "boom", "no_such_tool"];
    const without: Awaited<ReturnType<typeof settle>>[] = [], withIt: typeof without = [];
    for (const name of names) without.push(await settle(plain.callTool({ name, arguments: {} })));
    for (const name of names) withIt.push(await settle(tracked.callTool({ name, arguments: {} })));
    expect(withIt).toEqual(without);
    await analytics.flush();
    const kindFor = (o: (typeof without)[number]) => ("result" in o ? ((o.result as { isError?: boolean }).isError ? "tool_error" : undefined) : o.code !== undefined ? "protocol_error" : "exception");
    expect(sent.map(c => [c.tool, c.ok, c.error_kind])).toEqual([["bad", false, "tool_error"], ["boom", false, kindFor(without[1]!)], ["no_such_tool", false, kindFor(without[2]!)]]);
    // What the pinned 2.5.0 does today: a throw is an isError result, an unknown tool a JSON-RPC error.
    expect(sent.map(c => c.error_kind)).toEqual(["tool_error", "tool_error", "protocol_error"]);
  });

  it("track() before any tool works, and a tool registered after it is recorded", async () => {
    const { analytics, sent } = tracker();
    const server = fresh();
    expect(() => analytics.track(server)).not.toThrow();
    addTools(server);
    const client = await open(server);
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    await analytics.flush();
    expect(sent.map(c => c.tool)).toEqual(["search_orders"]);
  });

  it("tracking twice records once", async () => {
    const { analytics, sent } = tracker();
    const server = addTools(fresh());
    analytics.track(server);
    analytics.track(server);
    const client = await open(server);
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    await analytics.flush();
    expect(sent).toHaveLength(1);
  });

  it("a hanging edge never delays a call", async () => {
    let calls = 0, ended = false;
    const hang = (() => { calls++; return new Promise<Response>(() => {}).finally(() => { ended = true; }); }) as unknown as typeof fetch;
    const { analytics } = tracker({ fetch: hang });
    const client = await open(analytics.track(addTools(fresh())));
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    void analytics.flush(); // waits for the call's recording (a later task), then sends
    await vi.waitFor(() => expect(calls).toBe(1));
    expect(ended).toBe(false);
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      await client.callTool({ name: "search_orders", arguments: { q: "x" } });
      expect(performance.now() - t0).toBeLessThan(50);
    }
    expect(ended).toBe(false);
  });

  it("the transport's session id is the session", async () => {
    const { analytics, sent } = tracker();
    const client = await open(analytics.track(addTools(fresh())), "t1");
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    await analytics.flush();
    expect(sent[0]).toMatchObject({ session: "t1", session_source: "transport" });
  });

  it("a trace id in the request's meta is the session when the transport has none", async () => {
    const { analytics, sent } = tracker();
    const client = await open(analytics.track(addTools(fresh())));
    await client.callTool({ name: "search_orders", arguments: { q: "x" }, _meta: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" } });
    await analytics.flush();
    expect(sent[0]).toMatchObject({ session: "4bf92f3577b34da6a3ce929d0e0e4736", session_source: "traceparent" });
  });

  it("a context or request the SDK didn't expect never reaches the call", async () => {
    let middleware!: (req: unknown, ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const seen: unknown[] = [];
    hook({ server: { use: (_m: string, f: typeof middleware) => { middleware = f; } } }, s => void seen.push(s));
    const result = { content: [] };
    expect(await middleware({ params: { name: "t" } }, undefined, async () => result)).toBe(result);
    expect(await middleware(undefined, undefined, async () => result)).toBe(result);
    const boom = new Error("boom");
    await expect(middleware({ params: { name: "t" } }, null, async () => { throw boom; })).rejects.toBe(boom);
    expect(seen).toHaveLength(3);
  });
});
