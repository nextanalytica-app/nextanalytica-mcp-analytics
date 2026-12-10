/**
 * The text of an intent or a feedback, made safe on the SDK's side before it is queued: an email address, a phone number, a
 * card number and anything that looks like a key or a token is replaced by a label; white space is collapsed; the text is cut
 * to 200 characters. Scrubbing comes first, so nothing is ever kept half. The patterns catch the common shapes, not every
 * secret: the field's description asks the agent for a general sentence with no names or values, and this is the second line.
 *
 * `apps/edge/src/mcp-scrub.ts` is this file, copied as it is: the edge scrubs an intent again, so the text is clean whatever SDK sent
 * it. A test in `apps/edge` keeps the two files equal; change both together.
 */
export const MAX_INTENT = 200;
/** Longer input is cut first, so the patterns never run over a megabyte; far above what 200 characters of output need. A feedback text is not cut before this. */
const MAX_RAW = 4_000;

// A top-level domain may be in any script; `%40` is an `@` written for a URL (decoded first).
const EMAIL = /[^\s@<>()[\]",;:]+@[^\s@<>()[\]",;:]+\.\p{L}{2,}/gu;
// Named key and token shapes, then any long run of letters, digits, `_` and `-` that has both a letter and a digit.
const TOKENS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g,
  /\b(?:nask|na|sk|pk|rk|whsec)[_-][A-Za-z0-9_-]{8,}/g,
  /\b(?:gh[pousr]|github_pat|glpat|xox[abprs]|AKIA|ASIA|AIza)[_-]?[A-Za-z0-9_-]{10,}/g,
  /(?<![\w-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}(?![\w-])/g,
];
// A run that starts and ends with a digit and holds digits, spaces, dots, hyphens and brackets: a phone or a card, told by its digit
// count. Letters beside it don't make it safe (`phone380501234567`), so only a digit or a dot before it (a longer number, a decimal) does.
const NUMBER = /(?<![\d.])\+?\(?\d[\d\s().-]{5,}\d/g;

function labelNumber(run: string): string {
  const digits = run.replace(/\D/g, "").length;
  if (digits >= 13 && digits <= 19) return "[card]";
  if (digits >= 9 || (run.startsWith("+") && digits >= 7)) return "[phone]";
  return run;
}

/** The scrubbed text, or undefined when `value` isn't text or nothing is left of it. Never throws. */
export function scrubIntent(value: unknown): string | undefined {
  try {
    if (typeof value !== "string") return undefined;
    let t = value;
    if (t.length > MAX_RAW) {
      // A cut inside a word would leave half of it (half an address no pattern knows): that last word is dropped.
      const inside = !/\s/.test(t[MAX_RAW - 1]!) && !/\s/.test(t[MAX_RAW]!);
      t = t.slice(0, MAX_RAW);
      if (inside) t = t.replace(/\S+$/, "");
    }
    t = t.replace(/[\u0000-\u001f\u007f]+/g, " ");
    t = t.replace(/%40/gi, "@").replace(EMAIL, "[email]");
    for (const re of TOKENS) t = t.replace(re, m => (/^bearer/i.test(m) ? "[token]" : "[key]"));
    t = t.replace(NUMBER, labelNumber);
    t = t.replace(/\s+/g, " ").trim();
    const points = Array.from(t);
    if (points.length > MAX_INTENT) t = points.slice(0, MAX_INTENT).join("").trimEnd();
    return t === "" ? undefined : t;
  } catch { return undefined; }
}
