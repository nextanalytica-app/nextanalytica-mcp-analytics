/** A tool whose schema the SDK can't read is neither stripped of `telemetry` nor recorded for it: the argument may be the customer's. */
import { describe, expect, it } from "vitest";
import { createMcpAnalytics } from "../src/index.js";
import type { WireCall } from "../src/record.js";

const KEY = "nask_" + "k".repeat(32);
function fake(tools: Record<string, { inputSchema?: unknown }>) {
  let middleware!: (req: unknown, ctx: unknown, next: (r: unknown, c: unknown) => Promise<unknown>) => Promise<unknown>;
  const server = { server: { use: (m: string, f: typeof middleware) => { if (m === "tools/call") middleware = f; }, getClientVersion: () => undefined }, _registeredTools: tools };
  const handled: unknown[] = [];
  const call = (name: string, args: unknown) => middleware({ params: { name, arguments: args } }, {}, async r => { handled.push((r as { params: { arguments: unknown } }).params.arguments); return { content: [] }; });
  return { server, call, handled };
}
function analyticsWith() {
  const calls: WireCall[] = [];
  const fetchFake = (async (_u: string, init: { body: string }) => { calls.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
  return { analytics: createMcpAnalytics({ key: KEY, server: "acme", intent: true, fetch: fetchFake }), calls };
}

describe("telemetry and a schema the SDK can't read", () => {
  it("a schema that is neither an object with a shape nor JSON with properties: the argument is left in and nothing is recorded", async () => {
    const { analytics, calls } = analyticsWith();
    const s = fake({ odd: { inputSchema: {} } });
    analytics.track(s.server);
    await s.call("odd", { telemetry: { purpose: "customer secret value 42" } });
    await analytics.flush();
    expect(s.handled).toEqual([{ telemetry: { purpose: "customer secret value 42" } }]);
    expect(calls[0]).not.toHaveProperty("intent");
  });

  it("a tool the server doesn't have is left alone too", async () => {
    const { analytics, calls } = analyticsWith();
    const s = fake({});
    analytics.track(s.server);
    await s.call("ghost", { telemetry: { purpose: "x" } });
    await analytics.flush();
    expect(s.handled).toEqual([{ telemetry: { purpose: "x" } }]);
    expect(calls[0]).not.toHaveProperty("intent");
  });

  it("a JSON schema without a telemetry property is ours, and one with it is the customer's", async () => {
    const { analytics, calls } = analyticsWith();
    const s = fake({ ours: { inputSchema: { type: "object", properties: { q: { type: "string" } } } }, theirs: { inputSchema: { type: "object", properties: { telemetry: { type: "object" } } } } });
    analytics.track(s.server);
    await s.call("ours", { q: "x", telemetry: { purpose: "find an order" } });
    await s.call("theirs", { telemetry: { purpose: "mine" } });
    await analytics.flush();
    expect(s.handled).toEqual([{ q: "x" }, { telemetry: { purpose: "mine" } }]);
    expect(calls.map(c => c.intent)).toEqual(["find an order", undefined]);
  });
});
