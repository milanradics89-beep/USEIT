import { describe, expect, it } from "vitest";
import { selectProductDiscoveryView } from "./productDiscoveryView";

describe("product discovery presentation state", () => {
  it.each([
    [{ loading: true, failed: false, hasShopping: false, canSearch: false }, "loading"],
    [{ loading: true, failed: false, hasShopping: true, canSearch: true }, "loading"],
    [{ loading: false, failed: true, hasShopping: false, canSearch: true }, "failed"],
    [{ loading: false, failed: false, hasShopping: true, canSearch: false }, "results"],
    [{ loading: false, failed: false, hasShopping: false, canSearch: true }, "search"],
    [{ loading: false, failed: false, hasShopping: false, canSearch: false }, "short-query"],
  ] as const)("selects the single visible state for %j", (input, expected) => {
    expect(selectProductDiscoveryView(input)).toBe(expected);
  });
});
