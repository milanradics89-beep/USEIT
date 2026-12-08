import type { UseitShopping } from "../core/intelligence/useitAnalyzeContract";
import { isValidProductDiscoveryQuery } from "./productDiscoveryQuery";

export type ProductDiscoveryRequester = (
  query: string,
  signal: AbortSignal,
) => Promise<NonNullable<UseitShopping>>;

export type ProductDiscoveryOutcome =
  | { kind: "success"; shopping: NonNullable<UseitShopping> }
  | { kind: "failed" | "aborted" };

export function canStartProductDiscovery(
  loading: boolean,
  hasActiveRequest: boolean,
  query: string,
): boolean {
  return !loading && !hasActiveRequest && isValidProductDiscoveryQuery([query]);
}

export async function requestProductDiscovery(
  request: ProductDiscoveryRequester,
  query: string,
  signal: AbortSignal,
): Promise<ProductDiscoveryOutcome> {
  try {
    const shopping = await request(query, signal);
    return signal.aborted ? { kind: "aborted" } : { kind: "success", shopping };
  } catch {
    return signal.aborted ? { kind: "aborted" } : { kind: "failed" };
  }
}
