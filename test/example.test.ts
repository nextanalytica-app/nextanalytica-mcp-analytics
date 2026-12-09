import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { build } from "../examples/server.js";
import { createMcpAnalytics } from "../src/index.js";
import type { WireCall } from "../src/record.js";

describe("the example server", () => {
  it("answers its two tools and records them", async () => {
    const sent: WireCall[] = [];
    const fetchFake = (async (_url: string, init: { body: string }) => { sent.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
    const analytics = createMcpAnalytics({ key: "nask_" + "k".repeat(32), server: "example", fetch: fetchFake });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([build(analytics).connect(s), client.connect(c)]);
    const sum = await client.callTool({ name: "add", arguments: { a: 2, b: 3 } });
    expect(sum.content).toEqual([{ type: "text", text: "5" }]);
    const failed = await client.callTool({ name: "flaky", arguments: { fail: true } });
    expect(failed.isError).toBe(true);
    await analytics.flush();
    expect(sent.map(c => [c.tool, c.ok, c.error_kind])).toEqual([["add", true, undefined], ["flaky", false, "tool_error"]]);
    expect(sent[0]!.args_keys).toEqual(["a", "b"]);
  });
});
