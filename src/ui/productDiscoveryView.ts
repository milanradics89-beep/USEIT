export type ProductDiscoveryView = "loading" | "failed" | "results" | "search" | "short-query";

export function selectProductDiscoveryView(input: {
  loading: boolean;
  failed: boolean;
  hasShopping: boolean;
  canSearch: boolean;
}): ProductDiscoveryView {
  if (input.loading) return "loading";
  if (input.failed) return "failed";
  if (input.hasShopping) return "results";
  return input.canSearch ? "search" : "short-query";
}
