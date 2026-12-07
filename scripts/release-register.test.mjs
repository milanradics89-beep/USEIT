import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const register = readFileSync(new URL("../docs/RELEASE-REGISTER.md", import.meta.url), "utf8");

describe("Firestore idempotency TTL migration release gate", () => {
  const start = register.indexOf("## Existing Firestore idempotency collection: TTL migration gate");
  const end = register.indexOf("\n\nThe migration command is dry-run by default.", start);
  const gate = register.slice(start, end);
  const numberedSteps = [...gate.matchAll(/^(\d+)\.\s+(.+)$/gm)];
  const steps = new Map(numberedSteps.map((match) => [Number(match[1]), match[2]]));

  it("keeps the new writer non-serving until historical claim outcomes are reconciled", () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect([...steps.keys()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(steps.get(2)).toContain("disable it before any writer drain or deployment");
    expect(steps.get(3)).toContain("no old writer can create claims");
    expect(steps.get(4)).toContain("zero traffic");
    expect(steps.get(6)).toContain("`retryable_pre_provider` records with valid release evidence");
    expect(steps.get(6)).toContain("Malformed retryable records remain blocked without `expires_at`.");
    expect(steps.get(7)).toContain("`completed` records with a valid request digest");
    expect(steps.get(7)).toContain("malformed `completed` records, including invalid request digests, remain blocked without `expires_at`");
    expect(steps.get(7)).toContain("`retryable_pre_provider` records with valid release evidence have a bounded `expires_at`");
    expect(steps.get(7)).toContain("malformed `retryable_pre_provider` records have no `expires_at`");
    expect(steps.get(7)).toContain("`remove_candidates=0`");
    expect(steps.get(8)).toContain(
      "If per-request evidence cannot establish every affected claim outcome, keep traffic at zero, keep TTL disabled, and keep this release gate blocked.",
    );
    expect(steps.get(8)).toContain(
      "independent, per-request provider-dispatch and terminal-outcome evidence",
    );
    expect(steps.get(8)).toContain("durable, non-expiring replay barrier");
    expect(steps.get(8)).toContain("same non-reversible idempotency digest");
    expect(steps.get(8)).toContain("duplicate rejection across every serving instance");
    expect(steps.get(8)).toContain("retain the barrier independently of the TTL-managed claim collection");
    expect(steps.get(8)).toContain("If any affected key cannot be identified and protected");
    expect(steps.get(9)).toContain("Only after steps 1-8 pass, re-enable TTL");
    expect(steps.get(10)).toContain("Route traffic to the new version only after steps 1-9 pass");
    expect(steps.get(10)).toContain("Never restart a writer that assigns `expires_at` to `processing` claims");
    expect(steps.get(10)).toContain("keep traffic at zero and roll forward from a reviewed fix");
    expect(register).toContain("there is no automatic recovery record");
    expect(gate).toContain("Do not infer safety from aggregate provider usage or an empty scan.");
    expect(register).toContain(
      "A Firestore timeout, transport error, HTTP 503 or request cancellation may leave the daily budget reservation committed; retain the processing claim",
    );
    expect(register).toContain("retryable_pre_provider");
    expect(register).toContain("lease-checked claim");
  });
});
