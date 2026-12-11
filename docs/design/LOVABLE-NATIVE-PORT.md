# USEIT — selected Lovable design native port

**Status:** implementation brief / design-to-native mapping  
**Source design:** Lovable project `7980612c-4420-416c-b140-638f69f64976`, commit `afaad46833f7e56d6d4535015037f6fe7f1eea8e`  
**Canonical app:** this repository, Expo Router + React Native. This document does not make the Lovable web app a production source.

## Product/design direction

The user selected the complete Lovable design as the visual direction. Preserve its warm editorial feel, generous spacing, warm off-white / graphite / lime palette, approachable camera-first hero, clear idea categories, save affordance, privacy explanation, and compact mobile navigation. Translate these into accessible native components; do not copy React DOM, Tailwind, shadcn, Radix Dialog, browser file APIs, or CSS into React Native.

## Screen-to-native mapping

| Lovable concept | Native USEIT implementation |
|---|---|
| Discover/home hero: “See things. See possibilities.” | Existing photo welcome screen; revise copy/layout hierarchy without removing working camera/gallery actions |
| Large camera discovery image + primary camera CTA | Native capture card, camera/gallery CTAs; actual ImagePicker camera/gallery only, no fake camera scene |
| Four intent chips | Map to existing six supported ConsumerIntent modes; do not reduce to the four web-demo categories |
| Explore ideas / idea cards | Native discovery and result education; any sample ideas must be clearly illustrative and not presented as live AI output |
| Saved ideas/bookmarks | Only implement if persistent save model exists or is separately scoped; web concept's in-memory state is not production persistence |
| Photo preview / analysis / result modal | Native state flow and existing API orchestration; preserve cancellation, idempotency, errors, image normalization, result quality and accessibility |
| Privacy dialog | Explain accurate current processing: photo remains on device until user starts analysis, then sent to USEIT backend and AI provider; never claim “never leaves device” |
| Mobile bottom nav | Use Expo Router/native navigation patterns and safe-area handling; avoid web sidebar behavior |

## Visual tokens (adapted, not copied blindly)

- Canvas: warm ivory/off-white.
- Main text/surfaces: graphite and dark neutral.
- Accent/action: restrained lime.
- Cards: soft contrast, clear borders or subtle elevation, rounded but not excessively pill-shaped.
- Typography: strong editorial headline, compact uppercase eyebrow labels, readable body copy.
- Touch targets: minimum 44–48 dp; support dynamic font sizing and screen-reader labels.
- Respect safe areas, keyboard, reduced motion and small-device scroll.

## Non-negotiable behavior and safety

- Preserve camera and gallery permission decision/recovery flows.
- Keep the real `EXPO_PUBLIC_USEIT_API_URL` configuration and backend analysis path.
- Preserve image validation/normalization, request idempotency, abort/cancel behavior, and error/retry safeguards.
- Do not use sample assets or simulated analysis as if they were user photo analysis.
- Do not add a new database, analytics, tracking, auth or provider integration as part of visual port.
- Privacy text must match actual data flow and approved policy, not the Lovable prototype's browser-only demo claim.
- Keep the six existing consumer intents: create, improve, fix, cook, shop, surprise.
- Do not merge or deploy this design work without review and evidence.

## Implementation and acceptance sequence

1. Read the current native `app/index.tsx`, `app/_layout.tsx`, `src/ui/theme.ts`, shared UI components and current tests before changing them.
2. Extract/confirm design tokens and implement reusable native primitives (brand/header, primary/secondary action, intent selector, card/surface, privacy note, bottom navigation if navigation structure supports it).
3. Rework the photo welcome screen and mode chooser first; preserve existing callbacks and state machine.
4. Align selected-photo/result/loading/error screens to the same design language.
5. Check every screen at narrow Android/iOS viewport, safe-area, large text and screen-reader labels.
6. Run repository-required typecheck, unit tests, mobile config guard, and native/CI checks. Report exact commands and results.
7. Request CodeRabbit review; fix actionable findings.
8. Keep this isolated in a PR. Merge only after user review and passing checks.

## Known source distinction

The Lovable project is a React + Tailwind + shadcn web concept with a simulated demo analysis. The canonical product is Expo + React Native with real backend AI analysis. The Lovable visual direction is selected; its implementation and demo behavior are not authoritative for product logic.
