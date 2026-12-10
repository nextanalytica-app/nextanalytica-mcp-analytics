import { describe, expect, it } from "vitest";
import { MAX_INTENT, scrubIntent } from "../src/scrub.js";

describe("scrubIntent", () => {
  it("keeps plain words as they are", () => {
    expect(scrubIntent("find an order by its number")).toBe("find an order by its number");
    expect(scrubIntent("sales in 2020-2024, 12 items, 2026-12-09")).toBe("sales in 2020-2024, 12 items, 2026-12-09");
  });
  it("replaces an email address", () => {
    expect(scrubIntent("orders of ann.lee+x@example.co.uk this week")).toBe("orders of [email] this week");
  });
  it("replaces a phone number in the usual shapes", () => {
    for (const phone of ["+380 50 123 4567", "+1 (415) 555-0132", "(415) 555-0132", "415-555-0132", "0501234567", "+44 20 7946 0958"]) {
      expect(scrubIntent(`call ${phone} now`), phone).toBe("call [phone] now");
    }
  });
  it("replaces a card number, with or without separators", () => {
    for (const card of ["4111111111111111", "4111 1111 1111 1111", "4111-1111-1111-1111", "378282246310005", "6011 0009 9013 9424"]) {
      expect(scrubIntent(`pay with ${card}`), card).toBe("pay with [card]");
    }
  });
  it("replaces keys and tokens", () => {
    const secrets = ["nask_" + "k".repeat(32), "sk-live-" + "a1B2".repeat(8), "ghp_" + "a1B2c3D4".repeat(5), "AKIAIOSFODNN7EXAMPLE", "xoxb-123456789012-abcdefghij",
      ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTYifQ", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join("."), "a3f9c2d17b6e45f8a9d0c1b2e3f4a5b6", "Bearer abc.def-ghi"];
    for (const secret of secrets) {
      const out = scrubIntent(`use ${secret} to log in`)!;
      expect(out, secret).not.toContain(secret.slice(-12));
      expect(out, secret).toMatch(/^use \[(key|token)\] to log in$/);
    }
  });
  it("collapses white space and drops control characters", () => {
    expect(scrubIntent("  find\n\tan   order\u0000 ")).toBe("find an order");
  });
  it("cuts at 200 characters, counted as code points, never inside one", () => {
    expect(MAX_INTENT).toBe(200);
    expect(scrubIntent("a".repeat(300))).toBe("a".repeat(200));
    const cut = scrubIntent("😀".repeat(300))!;
    expect([...cut]).toHaveLength(200);
    expect(cut).toBe("😀".repeat(200));
  });
  it("scrubs before it cuts, so a secret at the end never survives half", () => {
    const out = scrubIntent("x".repeat(190) + " ann@example.com")!;
    expect(out).not.toContain("@");
    expect(out).not.toContain("ann");
  });
  it("gives nothing for what isn't text or is empty after scrubbing", () => {
    for (const v of [undefined, null, 7, {}, [], "", "   ", "\n"]) expect(scrubIntent(v), String(v)).toBeUndefined();
  });
  it("never throws, whatever it is given", () => {
    expect(() => scrubIntent("a".repeat(1_000_000))).not.toThrow();
    // one word of a million letters is no sentence: the raw cut falls inside it, and that word is dropped
    expect(scrubIntent("a".repeat(1_000_000))).toBeUndefined();
    expect(scrubIntent("ab ".repeat(400_000))).toBe("ab ".repeat(100).slice(0, 200));
  });

  it("replaces an email with a Unicode top-level domain, and one written with %40", () => {
    for (const mail of ["ann@example.рф", "ann@пошта.укр", "anna@mail.example.中国", "ann%40example.com", "ann%40EXAMPLE.co.uk"]) {
      expect(scrubIntent(`write to ${mail} today`), mail).toBe("write to [email] today");
    }
  });
  it("replaces a phone number or a card glued to word characters", () => {
    for (const glued of ["phone380501234567", "tel:380501234567abc", "call+380501234567now", "x4111111111111111y"]) {
      const out = scrubIntent(glued)!;
      expect(out, glued).toMatch(/\[(phone|card)\]/);
      expect(out, glued).not.toMatch(/\d{6}/);
    }
    expect(scrubIntent("version 2.4.1 of 12 items")).toBe("version 2.4.1 of 12 items");
  });
  it("a raw cut that lands inside a word drops that word, so half an email is never kept", () => {
    const raw = " ".repeat(3_990) + "mail ann@example.com"; // 4010 characters: the 4000th falls inside the address
    expect(scrubIntent(raw)).toBe("mail");
    expect(scrubIntent(" ".repeat(3_995) + "ann@example.com")).toBeUndefined();
    expect(scrubIntent("fine words ".repeat(400))!.startsWith("fine words fine words")).toBe(true);
  });
});
