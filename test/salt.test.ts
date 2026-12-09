/** The salt of keyed sessions: made from the platform's cryptographic source, on the first call that has a key, or not at all. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { hmacSha256 } from "../src/hmac.js";
import { createMcpAnalytics } from "../src/index.js";
import type { WireCall } from "../src/record.js";

vi.mock("../src/hmac.js", async orig => { const m = await orig<typeof import("../src/hmac.js")>(); return { ...m, hmacSha256: vi.fn(m.hmacSha256) }; });

const KEY = "nask_" + "k".repeat(32);
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.mocked(hmacSha256).mockClear(); });

function tracker() {
  const sent: WireCall[] = [];
  const fetchFake = (async (_url: string, init: { body: string }) => { sent.push(...(JSON.parse(init.body) as { calls: WireCall[] }).calls); return new Response(null, { status: 202 }); }) as unknown as typeof fetch;
  return { analytics: createMcpAnalytics({ key: KEY, server: "acme", fetch: fetchFake }), sent };
}
async function oneCall(analytics: ReturnType<typeof createMcpAnalytics>, sessionKey?: string) {
  let middleware!: (req: unknown, ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
  const server = { server: { use: (_m: string, f: typeof middleware) => { middleware = f; }, getClientVersion: () => undefined } };
  analytics.track(server, { sessionKey });
  await middleware({ params: { name: "t", arguments: {} } }, {}, async () => ({ content: [] }));
  await analytics.flush();
}

describe("the salt", () => {
  it("createMcpAnalytics asks for no random values: some runtimes refuse them in global scope", () => {
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
    tracker();
    expect(spy).not.toHaveBeenCalled();
  });

  it("is made on the first call that has a key, once", async () => {
    const { analytics } = tracker();
    await oneCall(analytics);
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
    await oneCall(analytics, "conn-1");
    const keyed = spy.mock.calls.filter(([a]) => (a as Uint8Array).length === 32);
    expect(keyed).toHaveLength(1);
    await oneCall(analytics, "conn-2");
    expect(spy.mock.calls.filter(([a]) => (a as Uint8Array).length === 32)).toHaveLength(1);
  });

  it("with no cryptographic source there is no salt: a keyed call is idle and no HMAC runs", async () => {
    vi.stubGlobal("crypto", undefined);
    const { analytics, sent } = tracker();
    await oneCall(analytics, "conn-1");
    expect(sent[0]).toMatchObject({ session_source: "idle" });
    expect(hmacSha256).not.toHaveBeenCalled();
  });
});
