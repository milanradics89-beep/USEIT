# USEIT current-main UI coverage audit — 2026-12-08

> Static source audit against canonical main at `0b14b3082bcc8fcd15c2418fd20e4c4983cca2ec`. This is a coverage map, not visual acceptance. No physical-device screenshots or human design approval are claimed.

## Canonical basis
- Product contract: `docs/PRODUCT-VISION.md`
- Design scope and acceptance: Issue #395
- Full-flow anti-repetition matrix: [PR #397](https://github.com/milanradics89-beep/USEIT/pull/397), specifically [the acceptance matrix document](https://github.com/milanradics89-beep/USEIT/blob/design/premium-flow-coverage-20261207/docs/design/USEIT-PREMIUM-UI-FULL-FLOW-ACCEPTANCE.md). This file is on the PR #397 branch and is not part of the audited `main` base.
- Audit target: current main, not historical PR #48/#52 and not design PR descriptions.

## Verified implementation coverage

| Journey / contract | Current source evidence | Static audit result | Remaining validation |
|---|---|---|---|
| Home, camera/gallery entry | `app/index.tsx:52-115` PhotoWelcome; `PhotoStage:659-670` | Camera and gallery actions, explanatory copy, privacy notice and intent examples exist | Screenshot/visual hierarchy, device safe areas, small/large layouts |
| Intent selection | `app/index.tsx:39-46,116-155,692` | Six intent entries and selection path exist | Verify each intent produces image-grounded result semantics; accessibility and compact layout |
| Photo preparation/preview | `app/index.tsx:320-407,252-277,659-677` | Picker permission handling, normalization, cancelable preparation and selected-image preview exist | Camera/gallery edge cases, orientation/large-image QA, visual fidelity on device |
| Analysis progress/cancel | `app/index.tsx:221-231,469-512,681-684` | Explicit analysis/visual-generation progress panels and cancellation callbacks exist | Confirm abort/late-response behavior under device/network conditions |
| Analysis error/recovery | `app/index.tsx:197-219,204-219,469-512` | Distinct recoverable failures, safe retry and 409 non-replay message exist | Exercise offline, timeout, provider and stale request paths; screenshot every state |
| Result overview and action plan | `src/ui/PhotoResult.tsx` Recommendations, GuideDetails, IdeaChoices; `app/index.tsx:686-689` | Structured primary idea, description, duration, evidence, limits, steps, required/missing items, alternatives, keep-items and idea switching exist | Verify visual hierarchy, image-led editorial layout, clarity and result quality against representative real AI outputs |
| Refinement | `src/ui/PhotoResult.tsx` Refinement | User note input, length limit, privacy/dispatch disclosure, explicit new analysis action and cancel exist | Check text scaling, keyboard flow, target refinement and safe retry UX |
| Product discovery | `src/ui/PhotoResult.tsx` Shopping; `src/ui/components` ProductCard | Real candidate data, source/price/currency display, safe external URL gating and empty/unavailable states exist | Validate product relevance, real retailer accuracy, source trust, actual price/currency, layout and link QA |
| Visual concept / compare | `app/index.tsx:193-195,410-467,621-643`; `src/ui/PhotoResult.tsx` PhotoComparison | Existing concept-generation lifecycle and original/proposed toggle with AI disclaimer exist | Validate actual image fidelity, errors/retry, device rendering and screenshot evidence |
| Navigation/reset | `app/index.tsx:279-305,688-697` | Change intent, return to result and choose another photo controls exist | Test full back/reset journey and retained-state expectations |
| Theme/accessibility | `src/ui/theme.ts`; `src/ui/theme.test.ts`; `app/index.tsx`; `src/ui/components` | Semantic tokens and AA/3:1 contrast assertions exist; key controls use labels/hints | Full screen-reader, keyboard/web focus, reduced-motion, touch target and dynamic type/device audit |

## Verified gaps / not yet evidenced

1. **Premium visual system across the whole journey:** source has functioning screens/states, but current main still needs evidence of coherent image-forward premium styling beyond the home and concept comparison. Issue #395 explicitly calls for before/after captures across all main screens.
2. **Real-output visual acceptance:** code paths are present, but no attached representative result screenshots demonstrate that generated recommendations, product cards, guides and concept imagery look premium and image-specific in practice.
3. **Responsive and native QA:** current CI/typecheck/tests do not by themselves establish Android/iOS device acceptance, safe-area behavior, large text, screen-reader flow or camera/gallery permissions on physical devices.
4. **Error/empty/permission visual matrix:** source includes many states; evidence of each state being visually checked and accessible is not attached in the audited main.
5. **Do not invent new mandatory profile persistence:** the current product vision asks for personalized suggestions but does not define saved profile preferences or hydration as a required contract. Keep that optional/unverified unless a current canonical source says otherwise.

## Recommended next implementation milestone

Do not repeat home cards, intent glyphs or the original/proposed comparison label. These are already represented in PR #396.

The next UI milestone should use the current code audit and real AI outputs to improve the **result overview → recommendation detail → refine/alternative → optional visual concept** journey as one connected premium screen system. Start with the highest verified visual/behavior gap, use reusable components, and preserve the existing camera/gallery, privacy, analysis cancellation/retry, API, idempotency and image-normalization contracts.

## Acceptance evidence required
- Scoped source changes and focused tests.
- Exact-head CI green.
- Compact + large viewport captures and representative real-result screenshots.
- Explicit accessibility/device review, clearly marked separately from CI.
- No mock production results or claims of design acceptance without human review.

## Work log
- 2026-12-08: Read canonical product vision, current main `app/index.tsx`, `src/ui/PhotoResult.tsx`, theme and contrast tests. Mapped existing functionality and evidence gaps to prevent another duplicate cosmetic home/comparison pass. No runtime/device design acceptance claimed.
- 2026-12-08: Updated matrix reference following CodeRabbit review. The matrix is explicitly linked to PR #397's branch and marked outside the audited main base.
