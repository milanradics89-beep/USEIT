import { describe, expect, it } from "vitest";
import { isValidProductDiscoveryQuery, MAX_PRODUCT_DISCOVERY_QUERY_LENGTH, normalizeProductDiscoveryQuery } from "./productDiscoveryQuery";

describe("product discovery query preview", () => {
  it("normalizes the exact text sent to product search", () => {
    expect(normalizeProductDiscoveryQuery(["  modern ", " desk   lamp "])).toBe("modern desk lamp");
  });

  it("bounds the outgoing query to the API contract", () => {
    expect(normalizeProductDiscoveryQuery(["x".repeat(600)])).toHaveLength(MAX_PRODUCT_DISCOVERY_QUERY_LENGTH);
  });

  it("rejects empty and one-character queries before network access", () => {
    expect(isValidProductDiscoveryQuery(["   "])).toBe(false);
    expect(isValidProductDiscoveryQuery(["x"])).toBe(false);
    expect(isValidProductDiscoveryQuery(["ok"])).toBe(true);
  });
});
