/** The queue and the sends. Nothing here ever throws into the caller or waits for the network on its behalf. */
import { byteLength, type WireCall } from "./record.js";

/** The version of this package, kept equal to package.json's by a test. It is the SDK's name on the wire: "ts/" + VERSION. */
export const VERSION = "0.1.1";
export const MAX_CALLS = 50, MAX_BYTES = 65_536, MAX_QUEUE = 1_000;
const SEND_AFTER_MS = 5_000, TIMEOUT_MS = 3_000, RETRY_AFTER_MS = 1_000, FLUSH_LIMIT_MS = 5_000, MAX_ANSWER_BYTES = 1_024;

/** How long `flush` and `stop` may take in all. */
export interface FlushOptions { timeoutMs?: number }

/** The `accepted` count of the edge's 202 answer (`{ "accepted": 2 }`); undefined when the answer has none (an older edge, another endpoint). */
async function acceptedOf(res: Response): Promise<number | undefined> {
  try {
    const reader = res.body?.getReader();
    if (!reader) return undefined;
    // At most 1 KB is read, whatever the headers say; the rest of the body is cancelled.
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size <= MAX_ANSWER_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    if (size > MAX_ANSWER_BYTES) { void reader.cancel().catch(() => {}); return undefined; }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { all.set(c, at); at += c.length; }
    const answer = JSON.parse(new TextDecoder().decode(all)) as { accepted?: unknown } | null;
    return typeof answer?.accepted === "number" ? answer.accepted : undefined;
  } catch { return undefined; }
}

/** Gives up the body of an answer that isn't read, so its connection is freed. */
const cancelBody = (res: Response) => { try { void Promise.resolve(res.body?.cancel()).catch(() => {}); } catch { /* the body is not needed */ } };

/**
 * The request bodies for `calls`, in order. Greedy: a call starts the next body when this one would pass 50 calls or
 * 65,536 bytes of UTF-8. A call is bounded far below the cap (under 8 KB), so no body is ever one call over it.
 */
export function cut(sdk: string, calls: WireCall[]): string[] {
  return pack(sdk, calls).map(b => b.body);
}

function pack(sdk: string, calls: WireCall[]): { body: string; n: number }[] {
  const head = byteLength(`{"sdk":${JSON.stringify(sdk)},"calls":[`) + 2; // the opening and the closing `]}`
  const out: { body: string; n: number }[] = [];
  let group: WireCall[] = [], size = head;
  const close = () => { if (group.length) out.push({ body: JSON.stringify({ sdk, calls: group }), n: group.length }); group = []; size = head; };
  for (const call of calls) {
    const own = byteLength(JSON.stringify(call));
    if (group.length && (group.length >= MAX_CALLS || size + 1 + own > MAX_BYTES)) close();
    size += own + (group.length ? 1 : 0); // a comma between calls
    group.push(call);
  }
  close();
  return out;
}

export function createSender(o: { key: string; endpoint: string; fetch: typeof fetch; onError: (e: unknown) => void; sdk?: string;
  setTimeout?: typeof setTimeout }): { add(c: WireCall): void; flush(options?: FlushOptions): Promise<void>; stop(options?: FlushOptions): Promise<void>; queued(): number } {
  const sdk = o.sdk ?? `ts/${VERSION}`, timeout = o.setTimeout ?? globalThis.setTimeout;
  const headers = { authorization: `Bearer ${o.key}`, "content-type": "application/json" };
  const queue: WireCall[] = [];
  // The 5 second timer: `pending` while one is set, and a timer that fires after a `disarm` (a flush or a full batch) is ignored.
  let generation = 0, pending = false, busy: Promise<void> | undefined;
  const disarm = () => { generation++; pending = false; };

  const report = (e: unknown) => { try { o.onError(e); } catch { /* the caller's handler must not break the SDK */ } };
  // Timers never keep the process alive.
  const later = (fn: () => void, ms: number) => { (timeout(fn, ms) as { unref?: () => void } | undefined)?.unref?.(); };

  /** One attempt: null when the edge took it, else whether the failure is worth one more try. */
  async function attempt(body: string, n: number): Promise<{ retry: boolean; why: string } | null> {
    try {
      const res = await o.fetch(o.endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status >= 200 && res.status < 300) {
        // A 202 that took none of a non-empty batch (a project that isn't live, or a clock a day off): said once per instance, never retried.
        if (!toldNone && n > 0) {
          if ((await acceptedOf(res)) === 0) {
            toldNone = true;
            report(new Error("mcp-analytics: nextanalytica accepted none of the calls: is the project live, and is this machine's clock right? (check_setup says)"));
          }
        } else cancelBody(res);
        return null;
      }
      cancelBody(res);
      return { retry: res.status === 429 || res.status >= 500, why: `status ${res.status}` };
    } catch (e) {
      return { retry: true, why: e instanceof Error ? e.message : String(e) };
    }
  }
  let toldNone = false, toldOlder = false;

  async function post(body: string, n: number): Promise<void> {
    let failed = await attempt(body, n);
    if (failed?.retry) {
      await new Promise<void>(resolve => later(resolve, RETRY_AFTER_MS));
      failed = await attempt(body, n); // the same body, so the same ids: the table's key absorbs a call the first try did land
    }
    if (failed) {
      // A 400 means the endpoint refused the batch's shape: said once per instance, an endpoint that doesn't know this SDK's values would refuse every batch.
      const hint = failed.why === "status 400" && !toldOlder ? (toldOlder = true, " (is the endpoint older than this SDK?)") : "";
      report(new Error(`mcp-analytics: dropped ${n} call${n === 1 ? "" : "s"}: ${failed.why}${hint}`));
    }
  }

  // How many of the calls queued when a flush (or the 5 second timer) asked are still to go; a send that ends sends no
  // later arrival unless 50 are waiting, so a steady trickle is batched by the timer, not sent one by one.
  let quota = 0;

  async function run(): Promise<void> {
    try {
      while (queue.length && (queue.length >= MAX_CALLS || quota > 0)) {
        const first = pack(sdk, queue.slice(0, MAX_CALLS))[0]!;
        queue.splice(0, first.n);
        quota = Math.max(0, quota - first.n);
        await post(first.body, first.n);
      }
    } catch (e) { report(e); } finally {
      busy = undefined;
      quota = 0;
      if (queue.length && !pending) arm();
    }
  }

  // One send at a time; what is queued meanwhile waits for 50 or for the timer.
  const drain = () => busy ?? (queue.length ? (busy = run()) : Promise.resolve());
  /** Sends what is queued now (not what arrives later). */
  const sendNow = () => { quota = queue.length; return drain(); };
  const arm = () => {
    pending = true;
    const g = generation;
    later(() => { if (g === generation) { pending = false; void sendNow(); } }, SEND_AFTER_MS);
  };
  // Work for the sender's own bookkeeping runs after the tool call has returned, never on its path.
  const defer = (fn: () => void) => { (globalThis.setTimeout(fn, 0) as { unref?: () => void } | undefined)?.unref?.(); };
  let scheduled = false;

  // Resolves when the queue is sent or `timeoutMs` is up, whichever is first; never rejects. Its timer is the platform's own
  // (not the injected one) and never keeps the process alive; a send still open when the time is up ends on its own 3 second limit.
  const flush = async (options?: FlushOptions) => {
    const given = options?.timeoutMs, ms = typeof given === "number" && Number.isFinite(given) && given >= 0 ? given : FLUSH_LIMIT_MS;
    let handle: ReturnType<typeof setTimeout> | undefined;
    const timeUp = new Promise<void>(resolve => { handle = globalThis.setTimeout(resolve, ms); (handle as { unref?: () => void } | undefined)?.unref?.(); });
    try { disarm(); await Promise.race([sendNow(), timeUp]); } catch (e) { report(e); } finally { clearTimeout(handle); }
  };
  return {
    add(c) {
      queue.push(c);
      if (queue.length > MAX_QUEUE) { queue.shift(); defer(() => report(new Error("mcp-analytics: queue full, dropped 1 call"))); }
      if (queue.length >= MAX_CALLS) {
        if (!scheduled) { scheduled = true; defer(() => { scheduled = false; disarm(); void drain(); }); }
      } else if (!pending) arm();
    },
    flush,
    stop: flush,
    queued: () => queue.length,
  };
}
