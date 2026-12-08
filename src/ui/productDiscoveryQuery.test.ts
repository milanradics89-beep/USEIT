import { describe, expect, it } from "vitest";
import {
  buildLegacyProductDiscoveryNeed,
  isValidProductDiscoveryQuery,
  MAX_PRODUCT_DISCOVERY_QUERY_LENGTH,
  normalizeProductDiscoveryQuery,
} from "./productDiscoveryQuery";

describe("product discovery query preview", () => {
  it("normalizes the exact text sent to product search", () => {
    expect(normalizeProductDiscoveryQuery(["  modern ", " desk   lamp "])).toBe("modern desk lamp");
  });

  it("preserves single-letter modifiers in a multi-term product query", () => {
    expect(normalizeProductDiscoveryQuery(["vitamin", "D"])).toBe("vitamin D");
    expect(isValidProductDiscoveryQuery(["vitamin", "D"])).toBe(true);
  });

  it("keeps single-character legacy item names out of fallback discovery", () => {
    expect(buildLegacyProductDiscoveryNeed([
      { name: "D", category: "object", confidence: 0.99 },
    ])).toBeNull();
  });

  it("bounds the outgoing query to the API contract", () => {
    expect(normalizeProductDiscoveryQuery(["x".repeat(600)])).toHaveLength(MAX_PRODUCT_DISCOVERY_QUERY_LENGTH);
  });

  it("preserves complete editable queries beyond the legacy item-name limit", () => {
    const query = "x".repeat(120);
    expect(normalizeProductDiscoveryQuery([query])).toBe(query);
  });

  it("caps legacy item names independently at 80 characters", () => {
    const name = "desk lamp ".repeat(20);
    const need = buildLegacyProductDiscoveryNeed([
      { name, category: "object", confidence: 0.99 },
    ]);
    expect(need?.evidence[0]).toHaveLength(80);
  });

  it("filters contact details and street addresses from the exact outgoing query", () => {
    expect(normalizeProductDiscoveryQuery([
      "desk lamp",
      "private@example.com",
      "https://example.com/item",
      "+36 30 123 4567",
      "12 Main Street",
      "Váci út 12",
    ])).toBe("desk lamp");
  });

  it("filters bare domain URLs inside long terms without rejecting ordinary product text", () => {
    const privateQuery = `${"desk ".repeat(17)}example.com/item`;
    expect(normalizeProductDiscoveryQuery([privateQuery])).toBe("");
    expect(normalizeProductDiscoveryQuery(["example.com"])).toBe("");
    expect(normalizeProductDiscoveryQuery(["reset.live/token/abc123"])).toBe("");
    expect(normalizeProductDiscoveryQuery(["3.5mm desk lamp"])).toBe("3.5mm desk lamp");
  });

  it("preserves domain-shaped brand names that do not end in a public URL suffix", () => {
    expect(normalizeProductDiscoveryQuery(["Mr.Clean Magic Eraser"])).toBe("Mr.Clean Magic Eraser");
  });

  it("collapses whitespace before deduplicating legacy visible item names", () => {
    expect(buildLegacyProductDiscoveryNeed([
      { name: " red   lamp ", category: "object", confidence: 0.91 },
      { name: "Red lamp", category: "object", confidence: 0.88 },
    ])?.evidence).toEqual(["red lamp"]);
  });

  it("builds a manual legacy fallback only from confident visible non-person items", () => {
    expect(buildLegacyProductDiscoveryNeed([
      { name: " desk lamp ", category: "object", confidence: 0.91 },
      { name: "Desk lamp", category: "object", confidence: 0.88 },
      { name: "person", category: "person", confidence: 0.99 },
      { name: "low-confidence item", category: "object", confidence: 0.4 },
      { name: "private@example.com", category: "object", confidence: 0.99 },
    ])).toEqual({
      summary: "Find products related to visible items from this photo.",
      evidence: ["desk lamp"],
      searchTerms: ["desk lamp"],
    });
  });

  it("excludes URLs, phone numbers and address-like text from legacy search terms", () => {
    expect(buildLegacyProductDiscoveryNeed([
      { name: "https://example.com/item", category: "object", confidence: 0.99 },
      { name: "+36 30 123 4567", category: "object", confidence: 0.99 },
      { name: "Váci út 12", category: "object", confidence: 0.99 },
    ])).toBeNull();
  });

  it("does not offer legacy search without confident visible objects", () => {
    expect(buildLegacyProductDiscoveryNeed([
      { name: "person", category: "person", confidence: 0.99 },
      { name: "uncertain", category: "object", confidence: 0.3 },
    ])).toBeNull();
  });

  it("rejects empty and one-character queries before network access", () => {
    expect(isValidProductDiscoveryQuery(["   "])).toBe(false);
    expect(isValidProductDiscoveryQuery(["x"])).toBe(false);
    expect(isValidProductDiscoveryQuery(["ok"])).toBe(true);
  });
});
