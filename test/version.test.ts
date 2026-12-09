import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/index.js";
import { MAX_BYTES, MAX_CALLS, MAX_QUEUE } from "../src/sender.js";

describe("version and limits", () => {
  it("VERSION is the package's version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });
  it("the batch limits are the spec's", () => {
    expect([MAX_CALLS, MAX_BYTES, MAX_QUEUE]).toEqual([50, 65_536, 1_000]);
  });
});
