import { describe, expect, it } from "vitest";
import { createMcpAnalytics } from "../src/index.js";
import type { WireCall } from "../src/record.js";

const KEY = "nask_" + "k".repeat(32);

function tracker() {
  const sent: WireCall[] = [], errors: unknown[] = [];
  const fetchFake = (async (_url: string, init: { body: string }) => { sent.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
  return { analytics: createMcpAnalytics({ key: KEY, server: "acme", fetch: fetchFake, onError: e => void errors.push(e) }), sent, errors };
}
function fakeServer() {
  let middleware!: (req: unknown, ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
  return { server: { server: { use: (_m: string, f: typeof middleware) => { middleware = f; }, getClientVersion: () => undefined } }, call: (next: () => Promise<unknown>) => middleware({ params: { name: "t", arguments: {} } }, {}, next) };
}
/** A content whose JSON text is `"x"`, counting how often and from where it is written. */
function counted() {
  const stacks: string[] = [];
  return { stacks, content: [{ toJSON() { stacks.push(new Error().stack ?? ""); return "x"; } }] };
}

describe("recording is off the call path", () => {
  it("the result is not measured when the wrapped handler has resolved, and is when the call is flushed", async () => {
    const { analytics, sent } = tracker(), s = fakeServer(), c = counted();
    analytics.track(s.server);
    await s.call(async () => ({ content: c.content }));
    expect(c.stacks).toHaveLength(0); // nothing was written as JSON on the way back
    await analytics.flush(); // in the same turn as the result: it still sends this call
    expect(c.stacks).toHaveLength(1); // one stringify, no more
    expect(c.stacks[0]).not.toMatch(/hooks\.ts/);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.result_size).toBe(Buffer.byteLength(JSON.stringify(["x"])));
  });

  it("a shutdown in the same turn sends the call too", async () => {
    const { analytics, sent } = tracker(), s = fakeServer();
    analytics.track(s.server);
    await s.call(async () => ({ content: [] }));
    await analytics.shutdown();
    expect(sent).toHaveLength(1);
  });

  it("a flush with a time limit doesn't wait past it for a recording", async () => {
    const { analytics } = tracker(), s = fakeServer();
    analytics.track(s.server);
    await s.call(async () => ({ content: [] }));
    const t = Date.now();
    await analytics.flush({ timeoutMs: 1_000 });
    expect(Date.now() - t).toBeLessThan(900);
  });

  it("a content that can't be written as JSON has no size and the call is still recorded", async () => {
    const { analytics, sent, errors } = tracker(), s = fakeServer();
    analytics.track(s.server);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    await s.call(async () => ({ content: [loop] }));
    await analytics.flush();
    expect(errors).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("result_size");
  });

  it("the call's time is taken when it settles, not when it is recorded", async () => {
    const { analytics, sent } = tracker(), s = fakeServer();
    analytics.track(s.server);
    const before = Date.now();
    await s.call(async () => ({ content: [] }));
    const after = Date.now();
    await new Promise(r => setTimeout(r, 60));
    await analytics.flush();
    expect(sent[0]!.ts).toBeGreaterThanOrEqual(before);
    expect(sent[0]!.ts).toBeLessThanOrEqual(after);
  });
});
