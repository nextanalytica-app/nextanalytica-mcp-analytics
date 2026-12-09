/** A UUIDv7: 48 bits of the time in milliseconds, then random bits, with the version and variant set. */
export function uuidv7(now: number = Date.now(), random: (n: number) => Uint8Array = randomBytes): string {
  const b = new Uint8Array(16);
  b.set(random(10), 6);
  let t = Math.floor(now);
  for (let i = 5; i >= 0; i--) { b[i] = t % 256; t = Math.floor(t / 256); }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  // Node 18 has no global `crypto` without a flag. A call id needs to be unique, not secret, so Math.random is its fallback;
  // nothing secret (the session salt) is ever made from this function.
  const webcrypto = (globalThis as { crypto?: { getRandomValues?: <T extends Uint8Array>(a: T) => T } }).crypto;
  if (webcrypto?.getRandomValues) return webcrypto.getRandomValues(out);
  for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}
