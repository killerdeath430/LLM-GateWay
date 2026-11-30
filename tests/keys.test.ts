import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { displayPrefix, generateApiKey, hashApiKey, parseBearer } from "../src/auth/keys.js";

describe("generateApiKey", () => {
  it("is gw_ + 43 base64url characters (256 random bits)", () => {
    expect(generateApiKey()).toMatch(/^gw_[A-Za-z0-9_-]{43}$/);
  });

  it("never repeats", () => {
    const keys = new Set(Array.from({ length: 1000 }, generateApiKey));
    expect(keys.size).toBe(1000);
  });
});

describe("hashApiKey and displayPrefix", () => {
  it("hashes with SHA-256 (hex), deterministically", () => {
    const key = "gw_example";
    const expected = createHash("sha256").update(key).digest("hex");
    expect(hashApiKey(key)).toBe(expected);
    expect(hashApiKey(key)).toBe(hashApiKey(key));
    expect(hashApiKey(key)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("different keys give different hashes", () => {
    expect(hashApiKey(generateApiKey())).not.toBe(hashApiKey(generateApiKey()));
  });

  it("keeps only gw_ + 6 characters for display", () => {
    const key = generateApiKey();
    expect(displayPrefix(key)).toBe(key.slice(0, 9));
    expect(displayPrefix(key)).toHaveLength(9);
  });
});

describe("parseBearer", () => {
  it.each([
    ["Bearer gw_abc", "gw_abc"],
    ["bearer gw_abc", "gw_abc"],
    ["Bearer   gw_abc  ", "gw_abc"],
  ])("reads %j", (header, key) => {
    expect(parseBearer(header)).toBe(key);
  });

  it.each([undefined, "", "Bearer", "Bearer ", "gw_abc", "Basic dXNlcjpwYXNz", "Bearer a b"])(
    "rejects %j",
    (header) => {
      expect(parseBearer(header)).toBeNull();
    },
  );
});
