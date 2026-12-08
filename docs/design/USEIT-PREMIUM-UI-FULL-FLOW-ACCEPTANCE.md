# USEIT Premium UI — full-flow acceptance matrix

> This is a working design/implementation gate, not a claim that the UI is complete. It prevents incremental polish of already-covered elements from being mistaken for a premium redesign.

## Canonical sources
- Product vision: `docs/PRODUCT-VISION.md`
- Current-main design baseline: commit `0b14b3082bcc8fcd15c2418fd20e4c4983cca2ec`
- Historical design references: PR #48 and PR #52. Both are conflict-marked in the PR audit CSV; port only validated, still-relevant ideas. Do not merge either wholesale or restart their work blindly.
- Current incremental visual work: PR #396. It covers discovery-home panels, category/intent visual markers, larger intent cards, branded result mark and concept comparison refinements. Treat these as already underway; do not make them the next milestone again.
- Parent tracking: Issue #395.

## Non-negotiable working rules
1. Before coding, read the product vision, current main screen flow, existing design tokens/components, historical PR #48/#52 summaries/diffs and active PR #396.
2. Build a coverage map: requirement → existing implementation → gap → target screen/component → test/evidence. Mark existing work as covered instead of re-implementing it.
3. No isolated cosmetic PRs as a substitute for complete user journeys. Every design milestone must add a new screen/state, close a documented gap, or deliver verified cross-screen consistency.
4. Never infer that a screen exists or works from a PR description alone. Inspect code and test behavior.
5. Every visual claim needs evidence: changed files, test result, screenshot/device review, or explicitly marked not yet verified.
6. Reuse existing colors, tokens and working flows. Preserve camera/gallery, privacy, request, auth, cancellation and retry behavior unless separately scoped and tested.
7. Do not replace real product data or AI outputs with mock content in production paths.
8. No duplicate branches/PRs. Check active PRs and existing requirement issues before opening work.
9. Exact-head CI, accessibility, compact/large viewport QA, and review are gates. Parent CI does not count for a new head.
10. No merge, deployment, GCP/IAM/billing/secrets changes or public pilot without existing owner/release gates. Never notify Tarlaci or request their review.

## Full journey and screen coverage
| Area | Required experience | Existing coverage to verify | Gap status |
|---|---|---|---|
| Home/discovery | Brand, camera-first CTA, gallery CTA, clear promise, category examples, intent entry | PR #396 has home discovery panels and RN illustrations | Visual pass underway; do not repeat same home-card polish |
| Photo preview | Selected photo large and faithful, replace/remove, cancel/back, visible next action | Verify main route and current PR code | Must audit; implement if incomplete |
| Intent selection | CREATE, IMPROVE, FIX, COOK, SHOP, SURPRISE; image/context retained; any preference behavior only where the current product contract explicitly requires it | PR #48/#52 are conflict-marked historical references; PR #396 has intent card styling | Audit behavior and visual states, not just cards; do not make persistence mandatory without current-source evidence |
| Analysis/loading | Clear AI progress, cancel, timeout, safe retry, no stale result overwrites | Product vision requires it; verify current inline state | Build/complete state system if absent |
| Result overview | ONE IDEA / NEXT ACTION, concise insight, recommendation hierarchy, relevant scene evidence, alternatives, difficulty/time/safety | PR #48 describes primary recommendation/confidence, scene details, alternatives, hints, safety; #396 adds branded result header | Audit; likely full result layout remains a major deliverable |
| Recommendation detail | Step-by-step actionable path, materials/ingredients, relevant actions, alternatives/refine | Product vision | Audit and implement gaps |
| Visual concept | Faithful generated concept, clear AI disclosure, original/proposed comparison, retry/error | PR #48/#52 and #396 cover comparison ideas | Existing comparison is not the next milestone; validate real concept flow/fidelity |
| Product discovery | Relevant product imagery, name, price if known, seller/source/link, unavailable/empty/error states | PR #48/#52 specify cards; product vision | Verify data pipeline and real UI; no placeholder products |
| Profile/preferences | Accessible controls for any explicitly required preferences; persistence and hydration are optional/unverified unless a current canonical source requires them | Product vision requires personalized suggestions but does not specify persisted profile preferences; PR #48/#52 are conflict-marked historical references | Audit current screens/state; do not treat saved preference persistence or hydration as a release requirement without validated contract evidence |
| Error/empty/recovery | Permission denied, invalid photo, network/API, empty results, product failure, visual generation failure, retry/cancel | Product vision | Full reusable inline state design and QA |
| Navigation/accessibility | Back/forward, safe areas, screen reader labels, contrast, focus, touch targets, compact/large layouts | Product vision | Required across all screens |
| Visual QA | Screenshots for each main state, compact and large Android/iOS, visual regression | PR #395 | Not complete until evidence attached |

## Acceptance definition
- All main paths are implemented and connected, not just individually attractive screens.
- Existing design-system and historical work are reconciled into current main without wholesale conflict imports.
- Every intent has appropriate UI semantics and result states.
- Loading, error, empty, retry and cancellation states are designed and tested.
- Screenshots demonstrate a coherent premium system across the journey and responsive sizes.
- Tests, exact-head CI and accessibility checks are green.
- Device QA and human design acceptance are explicitly recorded; never implied by CI alone.

## Work log
- 2026-12-07: Created this acceptance matrix after recognizing repeated incremental work on the discovery home and concept comparison while the product vision already specifies a broader full-flow experience. PR #396 remains an incremental home/intent milestone; this document directs the next work toward coverage audit and missing screen/state implementation.
- 2026-12-08: Codex review P2 addressed: persisted profile preferences and hydration are no longer mandatory acceptance requirements because the current product vision does not specify that contract and PR #48/#52 are conflict-marked historical references. Preference behavior remains optional/unverified unless validated by a current canonical source.
