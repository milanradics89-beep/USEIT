export const MAX_PRODUCT_DISCOVERY_QUERY_LENGTH = 500;

export function normalizeProductDiscoveryQuery(searchTerms: readonly string[]): string {
  return searchTerms.join(" ").replace(/\s+/g, " ").trim().slice(0, MAX_PRODUCT_DISCOVERY_QUERY_LENGTH);
}

export function isValidProductDiscoveryQuery(searchTerms: readonly string[]): boolean {
  return normalizeProductDiscoveryQuery(searchTerms).length >= 2;
}
export type LegacyProductDiscoveryNeed = {
  summary: string;
  evidence: string[];
  searchTerms: string[];
};

/**
 * Old unified servers did not return actionable.shoppingNeed for the five
 * canonical modes. Offer a manual, user-reviewed search from confident visible
 * objects only; this helper never sends a request itself.
 */
export function buildLegacyProductDiscoveryNeed(
  items: readonly { name?: string; category?: string; confidence?: number }[],
): LegacyProductDiscoveryNeed | null {
  const seen = new Set<string>();
  const evidence: string[] = [];
  for (const item of items) {
    const name = typeof item.name === "string" ? item.name.trim().replace(/\\s+/g, " ").slice(0, 80) : "";
    const category = item.category?.trim().toLowerCase();
    if (!name || !Number.isFinite(item.confidence) || (item.confidence ?? 0) < 0.65) continue;
    if (["person", "people", "human", "face"].includes(category ?? "")) continue;
    if (/[\\w.+-]+@[\\w.-]+\\.[A-Z]{2,}/i.test(name) || /https?:\\/\\//i.test(name) || /\\+?\\d[\\d\\s().-]{7,}/.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    evidence.push(name);
    if (evidence.length === 4) break;
  }
  if (!evidence.length) return null;
  return {
    summary: "Find products related to visible items from this photo.",
    evidence,
    searchTerms: evidence,
  };
}
