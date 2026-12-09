import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hmacSha256, toHex } from "../src/hmac.js";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("hmacSha256", () => {
  // RFC 4231, test cases 1 and 2.
  it("matches the RFC 4231 vectors", () => {
    expect(toHex(hmacSha256(new Uint8Array(20).fill(0x0b), bytes("Hi There")))).toBe("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
    expect(toHex(hmacSha256(bytes("Jefe"), bytes("what do ya want for nothing?")))).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });
  it("matches node:crypto for keys and messages of every length around the block size", () => {
    for (const keyLen of [0, 1, 31, 32, 63, 64, 65, 200]) {
      for (const msgLen of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000]) {
        const key = Uint8Array.from({ length: keyLen }, (_, i) => (i * 7 + 3) % 256), msg = Uint8Array.from({ length: msgLen }, (_, i) => (i * 13 + 5) % 256);
        expect(toHex(hmacSha256(key, msg)), `key ${keyLen}, message ${msgLen}`).toBe(createHmac("sha256", key).update(msg).digest("hex"));
      }
    }
  });
});
