export const MAX_PRODUCT_DISCOVERY_QUERY_LENGTH = 500;

export function normalizeProductDiscoveryQuery(searchTerms: readonly string[]): string {
  return searchTerms.join(" ").replace(/\\s+/g, " ").trim().slice(0, MAX_PRODUCT_DISCOVERY_QUERY_LENGTH);
}

export function isValidProductDiscoveryQuery(searchTerms: readonly string[]): boolean {
  return normalizeProductDiscoveryQuery(searchTerms).length >= 2;
}
