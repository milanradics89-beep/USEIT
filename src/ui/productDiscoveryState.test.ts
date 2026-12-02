import { describe, expect, it, vi } from "vitest";
import type { UseitShopping } from "../core/intelligence/useitAnalyzeContract";
import { canStartProductDiscovery, requestProductDiscovery } from "./productDiscoveryState";

const shopping = { query: "desk lamp", candidates: [] } as NonNullable<UseitShopping>;

describe("product discovery request controls", () => {
  it("starts only one valid request at a time", () => {
    expect(canStartProductDiscovery(false, false, "desk lamp")).toBe(true);
    expect(canStartProductDiscovery(true, false, "desk lamp")).toBe(false);
    expect(canStartProductDiscovery(false, true, "desk lamp")).toBe(false);
    expect(canStartProductDiscovery(false, false, " ")).toBe(false);
  });

  it("returns successful product results", async () => {
    const request = vi.fn(async () => shopping);
    await expect(requestProductDiscovery(request, "desk lamp", new AbortController().signal))
      .resolves.toEqual({ kind: "success", shopping });
  });

  it("keeps request failures separate from photo analysis", async () => {
    const request = vi.fn(async () => { throw new Error("provider unavailable"); });
    await expect(requestProductDiscovery(request, "desk lamp", new AbortController().signal))
      .resolves.toEqual({ kind: "failed" });
  });

  it("does not surface a result after the request is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const request = vi.fn(async () => shopping);
    await expect(requestProductDiscovery(request, "desk lamp", controller.signal))
      .resolves.toEqual({ kind: "aborted" });
  });
});
