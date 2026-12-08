# USEIT premium visual directions — 2026-12-08

> Design decision document for Issue #395. Compares three visual directions and recommends one for current-main implementation. Not a screenshot, prototype, or human design approval.

## Canonical constraints
- Product vision: image-first, AI-led, actionable and context-aware; not a chatbot, generic dashboard, or conventional shopping/recipe app.
- Current brand tokens: warm canvas `#F5F4EF`, graphite `#171A18`, lime accent `#D9F36A`. Keep semantic tokens and contrast tests as source of truth.
- Core journey: SEE → UNDERSTAND → IMAGINE → PLAN → DO.
- The photo and image-grounded result are visual anchors. UI should not compete with them.
- No backend/API/auth/release/security changes. Preserve camera/gallery, privacy disclosure, cancellation, retry, idempotency and image-normalization behavior.
- Historical PR #48/#52 are inspiration only; do not merge or treat as canonical.

## Direction A — Premium editorial visual discovery (recommended)
**Personality:** Calm, confident, tactile and image-led. Like a carefully art-directed magazine turning everyday scenes into useful possibilities.

**Composition**
- Warm off-white canvas, graphite text, restrained lime only for primary action, selected state and key progress.
- Large, edge-aware photo surfaces; clear crop rules and image captions/disclosures outside image viewport.
- Editorial type hierarchy: one meaningful headline, concise explanation, strong primary recommendation.
- Results: featured idea, compact action plan, alternatives and optional supporting product cards.
- Consistent card geometry, generous breathing room and thin neutral separators rather than excessive borders/shadows.
- Brief purposeful motion for photo reveal, state transition and selection feedback; honor reduced motion.

**Journey**
- Home: photo dominates; camera and gallery remain unmistakable.
- Preview/intent: photo stays visible; concise editorial tiles, not generic icon grid.
- Loading: clear language, image/context continuity and visible cancel action.
- Result: one standout image-grounded suggestion, then practical steps, effort/time/safety cues and alternatives.
- Refinement: contextual and secondary to main recommendation.
- Compare: original and concept images retain integrity; state labels outside image content.
- Error/permission/empty states: same typography, spacing and visual calm, with clear recovery action.

**Why recommend it:** Directly supports the “photo → opportunity” promise, builds on existing tokens and scales across intents without making six separate visual products.

## Direction B — Warm minimal utility
**Personality:** Friendly, practical, uncluttered and domestic.

**Composition:** Soft warm surfaces, modest rounded cards, understated line icons, smaller photo hero, compact controls and utilitarian steps; lime mainly for confirmation/action.

**Strengths:** Legible, consistent, low visual noise, suitable for frequent practical tasks.

**Risks:** Photo may lose dominance; can resemble a standard productivity/household helper app and feel less distinctive for visual discovery.

## Direction C — Bold visual discovery
**Personality:** Energetic, experimental and expressive.

**Composition:** Immersive imagery, stronger lime blocks, asymmetrical editorial panels, dramatic transitions, visual-gallery intent selection and curated creative result boards.

**Strengths:** Memorable, clearly AI-creative, strong showcase for Surprise/Create/room concepts.

**Risks:** More visual noise, harder accessibility/dynamic-type constraints, weaker fit for Fix or serious instructions; may overemphasize generated imagery over grounded action.

## Decision
Recommend **Direction A — Premium editorial visual discovery** as the shared system. Borrow B’s clarity and low-noise controls; reserve C’s bolder imagery/reveal treatment for optional concept generation and discovery, not the entire app.

This is a design recommendation, not a claim of human design approval.

## Next current-main implementation scope
1. Build the connected result journey: overview → recommendation detail/action plan → alternative/refinement → optional visual concept.
2. Use reusable result hierarchy, image surface, section, action and state-panel components. Avoid another isolated home-card/comparison-label pass.
3. Ground all result text/image claims in actual API response; no fake or hardcoded production recommendations.
4. Preserve loading, cancellation, error, retry, empty, privacy and safe-link states.
5. Include representative real-result screenshots at compact and large breakpoints; label fixture vs real data.
6. Run focused tests, typecheck, accessibility checks and exact-head CI. Native device, screen-reader, dynamic type and human visual review need separate evidence.
7. Keep PR draft until exact-head CI/review is clean. No staging, public pilot, cloud provisioning or deployment without release-gate evidence and explicit approval.

## Anti-duplication / evidence
- PR #396 covers home/intent visuals and comparison label placement; do not repeat those as the next milestone.
- PR #397 owns the full-flow premium UI acceptance matrix; use it as the screen/state gate, not a competing checklist.
- The 2026-12-08 current-main coverage audit documents implemented behavior vs unverified visual/device acceptance.
- This document compares directions and selects a recommended path; it contains no rendered concept boards, device screenshots or final visual acceptance.
