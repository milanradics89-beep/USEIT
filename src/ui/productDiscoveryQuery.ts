export const MAX_PRODUCT_DISCOVERY_QUERY_LENGTH = 500;

const EMAIL_PATTERN = /[\w.+-]+@[\w.-]+\.[A-Z]{2,}/i;
const URL_PATTERN = /(?:\b(?:https?:\/\/|www\.)[^\s]+)|(?:\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|edu|gov|mil|int|info|biz|name|pro|aero|coop|museum|io|ai|app|dev|shop|store|online|tech|design|xyz|cloud|site|website|me|tv|travel|agency|digital|solutions|company|systems|services|technology|finance|bank|law|health|art|blog|space|world|life|email|tools|today|news|social|studio|media|group|global|center|example|test|invalid|localhost|onion|arpa|[a-z]{2})(?![a-z0-9-])(?::\d{2,5})?(?:\/[^\s]*)?)|(?:\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?![a-z0-9-])(?::\d{2,5})?[/?#][^\s]*)/i;
const PHONE_PATTERN = /\+?\d[\d\s().-]{7,}\d/;
const ADDRESS_PATTERN = /\b(?:\d{1,5}\s+[\wÀ-ž.'-]+(?:\s+[\wÀ-ž.'-]+){0,3}\s+(?:street|st\.?|road|rd\.?|avenue|ave\.?|lane|ln\.?|utca|út|körút|tér|köz)|[\wÀ-ž.'-]+(?:\s+[\wÀ-ž.'-]+){0,3}\s+(?:utca|út|körút|tér|köz)\s+\d{1,5})\b/iu;
const PERSON_CATEGORIES = new Set(["person", "people", "human", "face"]);

function normalizeSearchTerm(value: string): string {
  return value.trim().replace(/\s+/g, " ").slice(0, 80);
}

function normalizeQueryText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function containsPrivateSearchText(value: string): boolean {
  return EMAIL_PATTERN.test(value)
    || URL_PATTERN.test(value)
    || PHONE_PATTERN.test(value)
    || ADDRESS_PATTERN.test(value);
}

function isSafeProductDiscoveryTerm(value: string): boolean {
  return value.length >= 2 && !containsPrivateSearchText(value);
}

export function normalizeProductDiscoveryQuery(searchTerms: readonly string[]): string {
  return searchTerms
    .map(normalizeQueryText)
    .filter(isSafeProductDiscoveryTerm)
    .join(" ")
    .slice(0, MAX_PRODUCT_DISCOVERY_QUERY_LENGTH);
}

export function isValidProductDiscoveryQuery(searchTerms: readonly string[]): boolean {
  return normalizeProductDiscoveryQuery(searchTerms).length >= 2;
}

export type LegacyProductDiscoveryNeed = {
  summary: string;
  evidence: string[];
  searchTerms: string[];
};

type LegacyDiscoveryItem = {
  name?: string;
  category?: string;
  confidence?: number;
};

function eligibleLegacyItemName(item: LegacyDiscoveryItem): string | null {
  const confidence = item.confidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0.65) return null;

  const category = item.category?.trim().toLowerCase();
  if (PERSON_CATEGORIES.has(category ?? "")) return null;

  const name = typeof item.name === "string" ? normalizeSearchTerm(item.name) : "";
  return isSafeProductDiscoveryTerm(name) ? name : null;
}

function collectLegacyDiscoveryEvidence(items: readonly LegacyDiscoveryItem[]): string[] {
  const seen = new Set<string>();
  const evidence: string[] = [];
  for (const item of items) {
    const name = eligibleLegacyItemName(item);
    if (!name) continue;

    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    evidence.push(name);
    if (evidence.length >= 4) break;
  }
  return evidence;
}

export function buildLegacyProductDiscoveryNeed(
  items: readonly LegacyDiscoveryItem[],
): LegacyProductDiscoveryNeed | null {
  const evidence = collectLegacyDiscoveryEvidence(items);
  if (!evidence.length) return null;
  return {
    summary: "Find products related to visible items from this photo.",
    evidence,
    searchTerms: evidence,
  };
}
