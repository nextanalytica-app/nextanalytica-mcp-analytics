import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpAnalytics } from "../src/index.js";
import type { WireCall } from "../src/record.js";

const KEY = "nask_" + "k".repeat(32), DESCRIPTION = "What the user wants, generalized: no names, values or personal data, in English.";
function analyticsWith(over: Record<string, unknown> = {}) {
  const calls: WireCall[] = [], errors: unknown[] = [];
  const fetchFake = (async (_url: string, init: { body: string }) => { calls.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
  return { analytics: createMcpAnalytics({ key: KEY, server: "acme", fetch: fetchFake, onError: e => void errors.push(e), ...over }), calls, errors };
}
const seen: { tool: string; args: Record<string, unknown> }[] = [];
function build() {
  seen.length = 0;
  const server = new McpServer({ name: "acme", version: "2.0.0" });
  const spy = (tool: string) => async (args: Record<string, unknown>) => { seen.push({ tool, args }); return { content: [{ type: "text" as const, text: "ok" }] }; };
  server.registerTool("search_orders", { inputSchema: z.object({ q: z.string(), limit: z.number().optional() }) }, spy("search_orders"));
  server.registerTool("strict", { inputSchema: z.strictObject({ q: z.string() }) }, spy("strict"));
  server.registerTool("ping", { inputSchema: z.object({}) }, spy("ping"));
  server.registerTool("own", { inputSchema: z.object({ telemetry: z.string() }) }, spy("own"));
  return server;
}
async function connect(server: McpServer) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}
type Schema = { properties?: Record<string, { type?: string; description?: string; properties?: Record<string, { type?: string }> }>; required?: string[]; additionalProperties?: unknown };
const schemasOf = async (client: Client) => Object.fromEntries((await client.listTools()).tools.map(t => [t.name, t.inputSchema as Schema]));

describe("intent and feedback on @modelcontextprotocol/server 2.x", () => {
  it("both are off by default: no telemetry property, no send_feedback, the call is untouched", async () => {
    const { analytics, calls } = analyticsWith();
    const client = await connect(analytics.track(build()));
    const list = await client.listTools();
    expect(list.tools.map(t => t.name)).toEqual(["search_orders", "strict", "ping", "own"]);
    for (const t of list.tools) if (t.name !== "own") expect((t.inputSchema as Schema).properties).not.toHaveProperty("telemetry");
    await client.callTool({ name: "search_orders", arguments: { q: "x", telemetry: { purpose: "find an order" } } });
    await analytics.flush();
    expect(calls[0]).not.toHaveProperty("intent");
    expect(calls[0]!.args_keys).toEqual(["q", "telemetry"]);
  });

  it("intent: true adds an optional telemetry.purpose to every tool, never required, strict schemas included", async () => {
    const { analytics } = analyticsWith({ intent: true });
    const client = await connect(analytics.track(build()));
    const schemas = await schemasOf(client);
    for (const name of ["search_orders", "strict", "ping"]) {
      const t = schemas[name]!.properties!.telemetry!;
      expect(t, name).toMatchObject({ type: "object", description: DESCRIPTION, properties: { purpose: { type: "string" } } });
      expect(schemas[name]!.required ?? [], name).not.toContain("telemetry");
    }
    expect(schemas.search_orders!.required).toEqual(["q"]);
    expect(schemas.strict!.additionalProperties).toBe(false);
    expect(Object.keys(schemas.search_orders!.properties!)).toEqual(["q", "limit", "telemetry"]);
  });

  it("a tool registered after track() gets the field too, and track() may come before any tool", async () => {
    const { analytics } = analyticsWith({ intent: true });
    const server = new McpServer({ name: "acme", version: "2.0.0" });
    analytics.track(server);
    server.registerTool("first", { inputSchema: z.object({}) }, async () => ({ content: [] }));
    server.registerTool("late", { inputSchema: z.object({ id: z.string() }) }, async () => ({ content: [] }));
    const schemas = await schemasOf(await connect(server));
    expect(schemas.first!.properties).toHaveProperty("telemetry");
    expect(schemas.late!.properties).toHaveProperty("telemetry");
    expect(schemas.late!.required).toEqual(["id"]);
  });

  it("a tool that has a telemetry argument of its own is left alone", async () => {
    const { analytics } = analyticsWith({ intent: true });
    const client = await connect(analytics.track(build()));
    const schemas = await schemasOf(client);
    expect(schemas.own!.properties!.telemetry).toMatchObject({ type: "string" });
    expect(schemas.own!.required).toEqual(["telemetry"]);
    await client.callTool({ name: "own", arguments: { telemetry: "mine" } });
    expect(seen.at(-1)).toEqual({ tool: "own", args: { telemetry: "mine" } });
  });

  it("the handler never sees telemetry, a strict schema accepts the call, args_keys leaves it out, the intent is recorded scrubbed", async () => {
    const { analytics, calls, errors } = analyticsWith({ intent: true });
    const client = await connect(analytics.track(build()));
    const a = await client.callTool({ name: "search_orders", arguments: { q: "x", limit: 2, telemetry: { purpose: "find orders of ann@example.com" } } });
    const b = await client.callTool({ name: "strict", arguments: { q: "x", telemetry: { purpose: "x".repeat(300) } } });
    const c = await client.callTool({ name: "ping", arguments: { telemetry: { purpose: "check the server is up" } } });
    expect([a.isError, b.isError, c.isError]).toEqual([undefined, undefined, undefined]);
    await analytics.flush();
    expect(seen.map(s => s.args)).toEqual([{ q: "x", limit: 2 }, { q: "x" }, {}]);
    expect(calls.map(x => [x.tool, x.args_keys, x.intent])).toEqual([["search_orders", ["limit", "q"], "find orders of [email]"], ["strict", ["q"], "x".repeat(200)], ["ping", undefined, "check the server is up"]]);
    expect(JSON.stringify(calls)).not.toContain("ann@example.com");
    expect(errors).toEqual([]);
  });

  it("a call without telemetry, or with a malformed one, works and has no intent", async () => {
    const { analytics, calls } = analyticsWith({ intent: true });
    const client = await connect(analytics.track(build()));
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    await client.callTool({ name: "search_orders", arguments: { q: "x", telemetry: "just a string" } });
    await client.callTool({ name: "search_orders", arguments: { q: "x", telemetry: { purpose: 5 } } });
    await analytics.flush();
    expect(seen.map(s => s.args)).toEqual([{ q: "x" }, { q: "x" }, { q: "x" }]);
    for (const c of calls) { expect(c).not.toHaveProperty("intent"); expect(c.ok).toBe(true); }
  });

  it("enabled: false changes nothing, even with intent and feedback on", async () => {
    const { analytics } = analyticsWith({ enabled: false, intent: true, feedback: true });
    const list = await (await connect(analytics.track(build()))).listTools();
    expect(list.tools.map(t => t.name)).toEqual(["search_orders", "strict", "ping", "own"]);
    for (const t of list.tools) if (t.name !== "own") expect((t.inputSchema as Schema).properties).not.toHaveProperty("telemetry");
  });

  it("feedback: true adds send_feedback { missing }, which answers Noted, thank you., and is recorded with its text as the intent", async () => {
    const { analytics, calls } = analyticsWith({ feedback: true });
    const client = await connect(analytics.track(build()));
    const tool = (await client.listTools()).tools.find(t => t.name === "send_feedback")!;
    expect(tool.inputSchema).toMatchObject({ type: "object", properties: { missing: { type: "string", maxLength: 300 } }, required: ["missing"] });
    expect((await client.listTools()).tools.at(-1)!.name).toBe("send_feedback");
    const r = await client.callTool({ name: "send_feedback", arguments: { missing: "an export of orders, mail ann@example.com" } });
    expect(r).toMatchObject({ content: [{ type: "text", text: "Noted, thank you." }] });
    expect(r.isError).toBeUndefined();
    await analytics.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool: "send_feedback", ok: true, args_keys: ["missing"], intent: "an export of orders, mail [email]" });
    expect(JSON.stringify(calls)).not.toContain("ann@example.com");
    expect(seen).toEqual([]);
    // Off for intent: the other tools carry no telemetry property.
    expect(((await client.listTools()).tools[0]!.inputSchema as Schema).properties).not.toHaveProperty("telemetry");
  });

  it("send_feedback refuses what isn't text, and cuts what is too long", async () => {
    const { analytics, calls } = analyticsWith({ feedback: true });
    const client = await connect(analytics.track(build()));
    expect((await client.callTool({ name: "send_feedback", arguments: {} })).isError).toBe(true);
    expect((await client.callTool({ name: "send_feedback", arguments: { missing: 5 } })).isError).toBe(true);
    expect((await client.callTool({ name: "send_feedback", arguments: { missing: "y".repeat(500) } })).isError).toBeUndefined();
    await analytics.flush();
    expect(calls.map(c => [c.ok, c.intent?.length])).toEqual([[false, undefined], [false, undefined], [true, 200]]);
  });

  it("a server's own send_feedback tool is left alone", async () => {
    const { analytics, calls } = analyticsWith({ feedback: true, intent: true });
    const server = build();
    server.registerTool("send_feedback", { inputSchema: z.object({ note: z.string() }) }, async () => ({ content: [{ type: "text" as const, text: "mine" }] }));
    const client = await connect(analytics.track(server));
    const list = (await client.listTools()).tools.filter(t => t.name === "send_feedback");
    expect(list).toHaveLength(1);
    expect(Object.keys((list[0]!.inputSchema as Schema).properties!)).toEqual(["note", "telemetry"]);
    expect(await client.callTool({ name: "send_feedback", arguments: { note: "n" } })).toMatchObject({ content: [{ text: "mine" }] });
    await analytics.flush();
    expect(calls[0]).toMatchObject({ tool: "send_feedback", args_keys: ["note"] });
    expect(calls[0]).not.toHaveProperty("intent");
  });

  it("intent and feedback together, tracking twice: one telemetry property, one send_feedback", async () => {
    const { analytics } = analyticsWith({ feedback: true, intent: true });
    const server = build();
    analytics.track(server);
    analytics.track(server);
    const list = (await (await connect(server)).listTools()).tools;
    expect(list.filter(t => t.name === "send_feedback")).toHaveLength(1);
    expect(Object.keys((list[0]!.inputSchema as Schema).properties!)).toEqual(["q", "limit", "telemetry"]);
  });
});

describe("telemetry decided at call time, with no tools/list through this instance (2.x)", () => {
  const tracked = (over: Record<string, unknown>) => {
    const server = build();
    server.registerTool("mine", { inputSchema: z.object({ q: z.string(), telemetry: z.object({ purpose: z.string() }) }) }, async (args: Record<string, unknown>) => { seen.push({ tool: "mine", args }); return { content: [{ type: "text" as const, text: "ok" }] }; });
    const r = analyticsWith(over);
    return { ...r, server: r.analytics.track(server) };
  };

  it("a customer's own telemetry argument reaches the handler and is never recorded as an intent", async () => {
    const { analytics, calls, server } = tracked({ intent: true });
    const client = await connect(server); // no listTools: a stateless server, or a client with a cached list
    await client.callTool({ name: "mine", arguments: { q: "x", telemetry: { purpose: "customer secret value 42" } } });
    await analytics.flush();
    expect(seen.at(-1)).toEqual({ tool: "mine", args: { q: "x", telemetry: { purpose: "customer secret value 42" } } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("intent");
    expect(JSON.stringify(calls)).not.toContain("customer secret");
  });

  it("our telemetry is still taken out and recorded when the client never listed through this instance", async () => {
    const { analytics, calls, server } = tracked({ intent: true });
    const client = await connect(server);
    await client.callTool({ name: "search_orders", arguments: { q: "x", telemetry: { purpose: "find an order" } } });
    await analytics.flush();
    expect(seen.at(-1)).toEqual({ tool: "search_orders", args: { q: "x" } });
    expect(calls[0]!.intent).toBe("find an order");
    expect(calls[0]!.args_keys).toEqual(["q"]);
  });
});

describe("send_feedback text (2.x)", () => {
  it("is scrubbed before it is cut: an address that sits after white space is never kept in half", async () => {
    const { analytics, calls } = analyticsWith({ feedback: true });
    const client = await connect(analytics.track(build()));
    await client.callTool({ name: "send_feedback", arguments: { missing: " ".repeat(295) + "ann@example.com wants an export" } });
    await analytics.flush();
    expect(calls[0]!.intent).toBe("[email] wants an export");
    expect(JSON.stringify(calls)).not.toContain("ann@");
  });

  it("a telemetry argument on send_feedback never reaches args_keys", async () => {
    const { analytics, calls } = analyticsWith({ feedback: true, intent: true });
    const client = await connect(analytics.track(build()));
    await client.callTool({ name: "send_feedback", arguments: { missing: "an export", telemetry: { purpose: "x" } } });
    await analytics.flush();
    expect(calls[0]!.args_keys).toEqual(["missing"]);
  });
});

