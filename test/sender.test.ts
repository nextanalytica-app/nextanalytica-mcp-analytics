import { describe, expect, it, vi } from "vitest";
import type { WireCall } from "../src/record.js";
import { readFileSync } from "node:fs";
import { MAX_BYTES, MAX_CALLS, MAX_QUEUE, VERSION, createSender, cut } from "../src/sender.js";

const KEY = "nask_" + "k".repeat(32), URL = "https://t.example/m";
const id = (n: number) => `0193c4a2-7b1e-7c3d-9f00-${String(n).padStart(12, "0")}`;
const call = (n: number, o: Partial<WireCall> = {}): WireCall => ({ id: id(n), ts: 1_765_280_000_000 + n, server: "acme", tool: "ping", ok: true, duration_ms: 3, client_source: "none", session_source: "idle", ...o });
// The most a call can weigh, about 2.7 KB: three-byte characters in every free-text field.
const heavy = (n: number): WireCall => call(n, { server: "€".repeat(100), session: "ж".repeat(200), client: "€".repeat(100), client_version: "€".repeat(64),
  args_keys: Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, "0")}${"k".repeat(62)}`) });

interface Req { url: string; init: RequestInit & { headers: Record<string, string> }; body: { sdk: string; calls: WireCall[] } }
function setup(answer: (n: number) => Promise<Response> | Response = () => new Response(null, { status: 202 })) {
  const requests: Req[] = [], errors: unknown[] = [], timers: { fn: () => void; ms: number; unref: ReturnType<typeof vi.fn> }[] = [];
  const fetchFake = (async (url: string, init: Req["init"]) => { requests.push({ url, init, body: JSON.parse(init.body as string) }); return answer(requests.length); }) as unknown as typeof fetch;
  const setTimeoutFake = ((fn: () => void, ms: number) => { const t = { fn, ms, unref: vi.fn() }; timers.push(t); return t; }) as unknown as typeof setTimeout;
  const sender = createSender({ key: KEY, endpoint: URL, fetch: fetchFake, onError: e => void errors.push(e), setTimeout: setTimeoutFake });
  const fire = (ms: number) => { const t = timers.filter(x => x.ms === ms).pop(); expect(t, `a timer of ${ms} ms`).toBeDefined(); t!.fn(); };
  const waitTimer = (ms: number) => vi.waitFor(() => expect(timers.some(x => x.ms === ms)).toBe(true));
  return { sender, requests, errors, timers, fire, waitTimer };
}
const tick = () => new Promise<void>(r => setTimeout(r, 5));
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("sender", () => {
  it("sends 50 at once", async () => {
    const { sender, requests } = setup();
    for (let i = 0; i < 50; i++) sender.add(call(i));
    await sender.flush();
    expect(requests).toHaveLength(1);
    const r = requests[0]!;
    expect(r.url).toBe(URL);
    expect(r.init.method).toBe("POST");
    expect(r.init.headers).toEqual({ authorization: `Bearer ${KEY}`, "content-type": "application/json" });
    expect(r.body.sdk).toBe("ts/0.1.1");
    expect(r.body.calls).toHaveLength(50);
    expect(Object.keys(r.body)).toEqual(["sdk", "calls"]);
  });

  it("cuts batches by bytes", async () => {
    const { sender, requests, errors } = setup();
    const calls = Array.from({ length: 50 }, (_, i) => heavy(i));
    for (const c of calls) sender.add(c);
    await sender.flush();
    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (const r of requests) {
      expect(bytes(r.init.body as string)).toBeLessThanOrEqual(65_536);
      expect(r.body.calls.length).toBeLessThanOrEqual(50);
    }
    expect(requests.flatMap(r => r.body.calls.map(c => c.id)).sort()).toEqual(calls.map(c => c.id).sort());
    expect(errors).toEqual([]);
  });

  it("cut packs greedily in order", () => {
    const calls = Array.from({ length: 50 }, (_, i) => heavy(i));
    const bodies = cut("ts/0.1.0", calls);
    const parsed = bodies.map(b => JSON.parse(b) as { calls: WireCall[] });
    expect(parsed.flatMap(p => p.calls)).toEqual(calls);
    bodies.forEach((b, i) => {
      expect(bytes(b)).toBeLessThanOrEqual(MAX_BYTES);
      if (i < bodies.length - 1) {
        const next = parsed[i + 1]!.calls[0]!;
        const grown = JSON.stringify({ sdk: "ts/0.1.0", calls: [...parsed[i]!.calls, next] });
        expect(parsed[i]!.calls.length === MAX_CALLS || bytes(grown) > MAX_BYTES).toBe(true);
      }
    });
  });

  it("cut stops at 50 calls even when the bytes allow more", () => {
    const bodies = cut("ts/0.1.0", Array.from({ length: 120 }, (_, i) => call(i)));
    expect(bodies.map(b => (JSON.parse(b) as { calls: unknown[] }).calls.length)).toEqual([50, 50, 20]);
    expect(cut("ts/0.1.0", [])).toEqual([]);
  });

  it("a single largest call fits", () => {
    const widest = call(1, { server: "€".repeat(100), server_version: "v".repeat(80), tool: "t".repeat(128), client: "€".repeat(100), client_version: "€".repeat(64),
      session: "€".repeat(200), args_keys: Array.from({ length: 20 }, () => "k".repeat(64)), result_size: 4_294_967_295, duration_ms: 3_600_000, ok: false, error_kind: "protocol_error",
      client_source: "initialize", session_source: "transport" });
    const bodies = cut("ts/0.1.0", [widest]);
    expect(bodies).toHaveLength(1);
    expect(bytes(bodies[0]!)).toBeLessThan(8_192);
  });

  it("sends after 5 seconds, by the timer alone", async () => {
    const { sender, requests, timers, fire } = setup();
    for (let i = 0; i < 3; i++) sender.add(call(i));
    expect(requests).toHaveLength(0);
    expect(timers.map(t => t.ms)).toEqual([5_000]);
    fire(5_000);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.body.calls).toHaveLength(3);
    await vi.waitFor(() => expect(sender.queued()).toBe(0));
  });

  it("a call that arrives during an open send waits for the timer or for 50", async () => {
    let release!: (r: Response) => void;
    const { sender, requests, timers, fire } = setup(n => (n === 1 ? new Promise<Response>(r => (release = r)) : new Response(null, { status: 202 })));
    for (let i = 0; i < 50; i++) sender.add(call(i));
    await tick();
    expect(requests).toHaveLength(1);
    sender.add(call(100));
    sender.add(call(101));
    release(new Response(null, { status: 202 }));
    await tick();
    expect(requests).toHaveLength(1); // the two wait: not 50, and the timer has not fired
    expect(sender.queued()).toBe(2);
    expect(timers.some(t => t.ms === 5_000)).toBe(true);
    fire(5_000);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]!.body.calls.map(c => c.id)).toEqual([id(100), id(101)]);
  });

  it("50 that arrive during an open send go out when it ends", async () => {
    let release!: (r: Response) => void;
    const { sender, requests } = setup(n => (n === 1 ? new Promise<Response>(r => (release = r)) : new Response(null, { status: 202 })));
    for (let i = 0; i < 50; i++) sender.add(call(i));
    await tick();
    for (let i = 100; i < 150; i++) sender.add(call(i));
    release(new Response(null, { status: 202 }));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]!.body.calls).toHaveLength(50);
  });

  it("a flush sends what was queued when it was called, not what arrives later", async () => {
    let release!: (r: Response) => void;
    const { sender, requests } = setup(n => (n === 1 ? new Promise<Response>(r => (release = r)) : new Response(null, { status: 202 })));
    sender.add(call(1));
    const done = sender.flush();
    sender.add(call(2));
    release(new Response(null, { status: 202 }));
    await done;
    expect(requests.flatMap(r => r.body.calls.map(c => c.id))).toEqual([id(1)]);
    expect(sender.queued()).toBe(1);
  });

  it("a sender never sends or reports on the add's own path", async () => {
    const { sender, requests, errors } = setup(() => new Promise<Response>(() => {}));
    for (let i = 0; i < 50; i++) sender.add(call(i));
    expect(requests).toHaveLength(0);
    await tick();
    expect(requests).toHaveLength(1);
    for (let i = 100; i < 1_101; i++) sender.add(call(i));
    expect(errors).toHaveLength(0);
    await tick();
    expect(errors).toHaveLength(1);
  });

  it("keeps at most 1000 calls and drops the oldest waiting one", async () => {
    let release!: (r: Response) => void;
    const { sender, requests, errors } = setup(n => (n === 1 ? new Promise<Response>(r => (release = r)) : new Response(null, { status: 202 })));
    for (let i = 0; i < 50; i++) sender.add(call(i));
    await tick();
    expect(requests).toHaveLength(1);
    for (let i = 100; i < 1_099; i++) sender.add(call(i)); // 999 waiting
    expect(sender.queued()).toBe(999);
    sender.add(call(1_099));
    sender.add(call(1_100)); // 1001: the oldest waiting call, 100, goes
    expect(MAX_QUEUE).toBe(1_000);
    expect(sender.queued()).toBe(1_000);
    await tick();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain("dropped 1");
    release(new Response(null, { status: 202 }));
    await sender.flush();
    const sent = requests.flatMap(r => r.body.calls.map(c => c.id));
    expect(sent).not.toContain(id(100));
    expect(sent).toContain(id(101));
    expect(sent).toContain(id(1_100));
    expect(sent).toHaveLength(50 + 1_000);
  });

  it("retries a 503 once, one second later, with the same body, then drops", async () => {
    const { sender, requests, errors, waitTimer, fire } = setup(() => new Response(null, { status: 503 }));
    sender.add(call(1));
    const done = sender.flush();
    await waitTimer(1_000);
    expect(requests).toHaveLength(1);
    fire(1_000);
    await done;
    expect(requests).toHaveLength(2);
    expect(requests[1]!.init.body).toBe(requests[0]!.init.body);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain("503");
    expect(sender.queued()).toBe(0);
  });

  it("a 503 then a 202 sends twice and reports nothing", async () => {
    const { sender, requests, errors, waitTimer, fire } = setup(n => new Response(null, { status: n === 1 ? 503 : 202 }));
    sender.add(call(1));
    const done = sender.flush();
    await waitTimer(1_000);
    fire(1_000);
    await done;
    expect(requests).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it("a 429 and a network error are retried too", async () => {
    for (const first of [() => new Response(null, { status: 429 }), () => { throw new TypeError("fetch failed"); }]) {
      const { sender, requests, errors, waitTimer, fire } = setup(n => (n === 1 ? first() : new Response(null, { status: 202 })));
      sender.add(call(1));
      const done = sender.flush();
      await waitTimer(1_000);
      fire(1_000);
      await done;
      expect(requests).toHaveLength(2);
      expect(errors).toEqual([]);
    }
  });

  it("a 400 says the endpoint may be older than this SDK, once per instance", async () => {
    const { sender, errors } = setup(() => new Response(null, { status: 400 }));
    sender.add(call(1));
    await sender.flush();
    sender.add(call(2));
    await sender.flush();
    expect(errors).toHaveLength(2);
    expect((errors[0] as Error).message).toContain("(is the endpoint older than this SDK?)");
    expect((errors[1] as Error).message).not.toContain("older than this SDK");
  });

  it("a 400 is not retried", async () => {
    const { sender, requests, errors, timers } = setup(() => new Response(null, { status: 400 }));
    sender.add(call(1));
    await sender.flush();
    expect(requests).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(timers.filter(t => t.ms === 1_000)).toEqual([]);
  });

  it("flush never rejects", async () => {
    const { sender, errors, waitTimer, fire } = setup(() => { throw new Error("down"); });
    sender.add(call(1));
    const done = sender.flush();
    await waitTimer(1_000);
    fire(1_000);
    await expect(done).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    await expect(sender.stop()).resolves.toBeUndefined();
  });

  it("a request has a 3 second timeout", async () => {
    const { sender, requests } = setup();
    sender.add(call(1));
    await sender.flush();
    expect((requests[0]!.init as { signal?: AbortSignal }).signal).toBeInstanceOf(AbortSignal);
  });

  it("a timer that doesn't hold the process open", async () => {
    const { sender, timers, waitTimer, fire } = setup(() => new Response(null, { status: 503 }));
    sender.add(call(1));
    expect(timers[0]!.unref).toHaveBeenCalled();
    const done = sender.flush();
    await waitTimer(1_000);
    expect(timers.find(t => t.ms === 1_000)!.unref).toHaveBeenCalled();
    fire(1_000);
    await done;
  });

  it("a send that comes while one is open waits, and nothing is lost or doubled", async () => {
    let release!: (r: Response) => void;
    const { sender, requests } = setup(n => (n === 1 ? new Promise<Response>(r => (release = r)) : new Response(null, { status: 202 })));
    for (let i = 0; i < 50; i++) sender.add(call(i));
    await tick();
    for (let i = 50; i < 100; i++) sender.add(call(i));
    expect(requests).toHaveLength(1);
    const done = sender.flush();
    release(new Response(null, { status: 202 }));
    await done;
    expect(requests.flatMap(r => r.body.calls.map(c => c.id)).sort()).toEqual(Array.from({ length: 100 }, (_, i) => id(i)).sort());
  });

  it("stop sends what is queued", async () => {
    const { sender, requests } = setup();
    sender.add(call(1));
    await sender.stop();
    expect(requests).toHaveLength(1);
  });
});

describe("a 202 that accepted none", () => {
  const none = () => new Response(JSON.stringify({ accepted: 0 }), { status: 202, headers: { "content-type": "application/json" } });
  it("calls onError once per instance, not per batch, and doesn't retry", async () => {
    const { sender, requests, errors, timers } = setup(none);
    sender.add(call(1));
    await sender.flush();
    sender.add(call(2));
    await sender.flush();
    expect(requests).toHaveLength(2); // never a retry
    expect(timers.filter(t => t.ms === 1_000)).toEqual([]);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("mcp-analytics: nextanalytica accepted none of the calls: is the project live, and is this machine's clock right? (check_setup says)");
  });
  it("reads no more than 1 KB of the answer, with or without a content-length", async () => {
    const pad = "x".repeat(5_000);
    const { sender, errors } = setup(() => new Response(`{"accepted":0,"pad":"${pad}"}`, { status: 202 }));
    sender.add(call(1));
    await sender.flush();
    expect(errors).toEqual([]);
  });
  it("cancels the answer's body on a path that doesn't read it", async () => {
    const cancelled: number[] = [];
    const stream = (n: number) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"accepted":0}')); if (n === 1) c.close(); }, cancel() { cancelled.push(n); } }), { status: 202 });
    const { sender, errors } = setup(n => stream(n));
    sender.add(call(1));
    await sender.flush(); // read: told
    sender.add(call(2));
    await sender.flush(); // already told: not read, so cancelled
    expect(errors).toHaveLength(1);
    expect(cancelled).toContain(2);
  });
  it("says nothing when the edge accepted some, or answered without a body", async () => {
    for (const answer of [() => new Response(JSON.stringify({ accepted: 1 }), { status: 202 }), () => new Response(null, { status: 202 }), () => new Response("not json", { status: 202 }), () => new Response("{}", { status: 202 })]) {
      const { sender, errors } = setup(answer);
      sender.add(call(1));
      await sender.flush();
      expect(errors).toEqual([]);
    }
  });
  it("a body the edge couldn't have sent (a number, null) is not a complaint", async () => {
    for (const body of ["0", "null", '"accepted"', '{"accepted":"0"}']) {
      const { sender, errors } = setup(() => new Response(body, { status: 202 }));
      sender.add(call(1));
      await sender.flush();
      expect(errors, body).toEqual([]);
    }
  });
});

describe("flush and stop with a time limit", () => {
  const hung = () => new Promise<Response>(() => {});
  it("flush resolves when the time is up, though the send hasn't ended", async () => {
    const { sender } = setup(hung);
    sender.add(call(1));
    const t = Date.now();
    await expect(sender.flush({ timeoutMs: 40 })).resolves.toBeUndefined();
    expect(Date.now() - t).toBeLessThan(1_000);
  });
  it("stop too", async () => {
    const { sender } = setup(hung);
    sender.add(call(1));
    await expect(sender.stop({ timeoutMs: 40 })).resolves.toBeUndefined();
  });
  it("resolves at once when the queue is sent, without waiting for the limit", async () => {
    const { sender, requests } = setup();
    sender.add(call(1));
    const t = Date.now();
    await sender.flush({ timeoutMs: 60_000 });
    expect(requests).toHaveLength(1);
    expect(Date.now() - t).toBeLessThan(1_000);
  });
  it("the limit's own timer never keeps a process alive", async () => {
    const real = globalThis.setTimeout, made: { ms: number; unref: ReturnType<typeof vi.fn> }[] = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const handle = real(fn, ms), unref = vi.fn(() => handle.unref());
      made.push({ ms: ms ?? 0, unref });
      return Object.assign(handle, { unref });
    }) as unknown as typeof setTimeout);
    try {
      const { sender } = setup();
      sender.add(call(1));
      await sender.flush({ timeoutMs: 12_345 });
      const limit = made.find(m => m.ms === 12_345);
      expect(limit, "a timer of the limit").toBeDefined();
      expect(limit!.unref).toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
  it("the default limit is 5 seconds", async () => {
    const real = globalThis.setTimeout, ms: number[] = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, t?: number) => { ms.push(t ?? 0); return real(fn, t); }) as unknown as typeof setTimeout);
    try {
      const { sender } = setup();
      sender.add(call(1));
      await sender.flush();
      expect(ms).toContain(5_000);
    } finally { spy.mockRestore(); }
  });
  it("a limit that isn't a number of milliseconds is the default, not a hang or a throw", async () => {
    for (const timeoutMs of [Number.NaN, -1, "soon" as unknown as number]) {
      const { sender, requests } = setup();
      sender.add(call(1));
      await expect(sender.flush({ timeoutMs })).resolves.toBeUndefined();
      expect(requests).toHaveLength(1);
    }
  });
});

it("the sdk field names the version in package.json", () => {
  const pkg = JSON.parse(readFileSync(new globalThis.URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(VERSION).toBe(pkg.version);
});
