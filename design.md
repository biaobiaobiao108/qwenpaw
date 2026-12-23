# QwenPaw Design Language

> Quiet surfaces. Precise structure. Orange with purpose. Motion that follows intent.

This file is the only design spec for `console/`. Token values live in `console/src/styles/tokens.css` and are the source of truth; this file states the rules that code cannot express. When a value here drifts from `tokens.css`, fix this file.

## Character

- **Clarity:** content, actions, and current state immediately understandable.
- **Precision:** aligned edges, baselines, spacing, optical centers. Every visible layer has a purpose.
- **Restraint:** emphasis concentrated on the current task. One dominant task and one visual entry point per page.
- **Continuity:** preserve the relationship between an action, its source, and its result.
- **Agency:** immediate response, interruptible motion, predictable navigation and dismissal.
- **Consistency:** same meaning, same visual and physical behavior.
- **Proportionality:** visual weight and implementation scope match user impact. A routine recoverable state is not a focal surface.

Do not add an eyebrow, badge, metric, illustration, gradient, or container unless it communicates structure, state, or affordance. Prefer real terminology and representative content over placeholder marketing copy. When an established QwenPaw pattern solves the task, reuse it; novelty must improve comprehension or continuity.

## Color

Brand orange is `#FF7F16` light / `#FF9D4D` dark, defined by `--app-accent` in `tokens.css`. Rules:

- Consume semantic tokens (`--app-*`); never hardcode literal hex in components. Custom theme values override defaults for the properties they set; do not introduce a second palette mechanism or per-component overrides.
- Keep most of the interface neutral. Orange reveals priority and state: soft fills for selection, solid fill only for stronger emphasis.
- Small orange text uses `--app-accent-text`; white on `#FF7F16` is not assumed readable. Pair semantic success/warning/error colors with text or icons; never encode state by color alone.
- Dark mode uses its own material hierarchy and lighter accent. Do not mechanically invert the light theme.

## Typography and icons

- System font stack only. Sizes come from `--app-font-*` role tokens so the user font-size setting scales text; do not compound percentages. Tabular numerals for changing values; monospace only for code and identifiers.
- Sentence case, concise action labels. Essential state and errors stay visible.
- Icons: `lucide-react` only, never emoji as controls, never a second icon library. 16px compact, 20px standard, 24px large; stroke 1.75–2. Icon-only controls need accessible names and focus/hover help.

## Minimal visible copy

Show only what identifies a control, shows meaningful state, or enables the next action. Secondary explanations go behind a `lucide-react` question-mark control beside the label: tooltip for brief noninteractive help (hover **and** focus), popover for longer or interactive content (must work on touch). Never hide required labels, values, errors, or consequential details behind help. Reuse existing tooltip/popover primitives.

## Spacing and geometry

4px unit; scale 4, 8, 12, 16, 24, 32, 48 (`--app-space-*`). 16px horizontal gaps, 16/24px vertical, 24px content padding (16px when space is limited). Radii: 8–12px compact controls, 16px small surfaces, 24px large panels (`--app-radius*`); nested contours concentric, inner radius ≈ outer minus inset. Cards group meaningful content; proximity before borders. A localized bug fix preserves existing spacing/geometry unless they cause the defect.

## Surfaces

- Separate canvas from content by small tonal difference plus a fine border or quiet shadow. Normal surfaces mostly opaque; translucency only for floating layers, with a solid alternative for contrast/reduced-transparency.
- Depth proportional to elevation: static content must not hover like a temporary panel. Decorative layers never intercept input or sit over text.

## Responsive

Reflow by content, not device labels: reduce columns before compressing controls, preserve reading order and alignment when stacking, account for safe areas, zoom, long translations, and the software keyboard. No essential interaction depends on hover, precision pointer, or drag alone. Touch targets for touch-expected controls: 44×44px via the control or a local hit wrapper; do not resize unrelated descendants.

## Interaction grammar

- Define default, hover, focus, pressed, selected, disabled, pending, error states where applicable; keep geometry stable across them.
- Switches for binary settings, segmented controls for a few short exclusive choices, searchable selection for long lists, free text only when content requires it.
- Pending feedback reflects real work; success reflects confirmed results. Inline status for routine changes; failures explain the next action and preserve recoverable input.

### Page state contract

Design data-backed surfaces as a state system. Excluding a state requires the underlying contract to make it unreachable; coverage means correct behavior and recovery with the smallest existing pattern, not a bespoke visual per state.

| State     | Required behavior                                                              |
| --------- | ------------------------------------------------------------------------------ |
| Initial   | No premature empty/error/permission flash.                                     |
| Loading   | Layout stable; real progress identified; unrelated controls available.         |
| Empty     | Distinguishes no data from failed data; offers the next relevant action.       |
| Partial   | Usable content remains; only the failed region is identified as such.          |
| Stale     | Cached content readable; refresh state and data age honest.                    |
| Pending   | Accepted action acknowledged immediately; unconfirmed work not shown complete. |
| Success   | Confirmed result in place at the action source; no redundant celebration.      |
| Error     | Input recoverable; message describes the operation and next useful action.     |
| Offline   | Distinct from authorization, validation, and server failure.                   |
| Forbidden | Unavailable capability and reason understandable; UI does not look broken.     |

For async flows also cover rapid repetition, a second action before the first resolves, cancellation/dismissal, navigation away, and an older result arriving after a newer one.

### Asynchronous stability

- Latest user intent wins. An older request or animation never overwrites a newer selection, navigation, or edit.
- Prevent duplicate submission across all input paths; a disabled control alone is insufficient.
- Cancellation, dismissal, route change, and unmount detach work whose result has no valid destination.
- Optimistic changes need an explicit confirmation boundary and rollback; failed persistence keeps the attempted value recoverable and distinguishes it from the confirmed value.
- Keep draft, pending, confirmed, stale, and failed states distinct where the difference affects trust. Keep geometry stable while status changes. Announce consequential changes at a useful cadence, never per-frame or per-tick.

## Motion

Motion explains cause and continuity; a still frame must remain clear without it. Shared rules:

- Press feedback on pointer-down; commit on release or keyboard activation. Gesture-driven motion tracks the pointer; hand release velocity to settling where supported. Redirected animations start from the current visible state; never block input waiting for an animation.
- High damping, little or no overshoot; small rebound only for tangible press/momentum. Small transitions ~100–180ms, larger ~250–400ms (`--app-motion-fast/base/slow`); prefer transform and opacity; bound size/blur/shadow repainting.
- One dominant effect per interaction. Every effect needs a reduced-motion path with identical semantics and state.

The vocabulary below is implemented; read the component before extending it. Do not write custom spring solvers, drag engines, or number tickers.

| Pattern                      | Component (`console/src/components/interaction/`) | Use for                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enable rail                  | `NumberSlider`                                    | Off + adjustable amount in one control. Off, minimum enabled, inherited, and unsupported states must stay distinct; resolve logical state once, animate presentation only; keyboard arrows, Home/End reach every state. |
| Tilt glare                   | `InteractiveCard`                                 | Occasional tactile preview only; never reading/editing/dense controls.                                                                                                                                                  |
| Fluid morph / shared element | `SharedModal`                                     | Capsule→panel or compact→detail expansion with focus management and restoration.                                                                                                                                        |
| Snap odometer                | `SnapTrend`                                       | Chart cursor snapping to real samples; marker, label, and readout share one selection state.                                                                                                                            |
| Bottom sheet                 | `BottomSheet` (vaul)                              | Drag-to-snap panel; no competing drag controller on the same sheet.                                                                                                                                                     |
| Conic glow                   | `RunningGlow`                                     | One focal or temporary state; finite sweep preferred, static outline fallback.                                                                                                                                          |
| Stagger cascade              | `Cascade`                                         | New groups only; cap total delay ~200ms; updates/reorders never replay.                                                                                                                                                 |
| Press scale                  | `PressFeedback`                                   | Immediate compression (~0.96), one activation per completed press.                                                                                                                                                      |

Reuse `motion`, `vaul`, `@number-flow/react`, `@dnd-kit/*`, and native scroll-snap (`DurationWheel`) from the root `package.json`. Apply QwenPaw tokens to package primitives; do not copy showcase code wholesale.

## Performance

Optimize measured delay, not intuition. Keep the useful shell during navigation/refresh instead of replacing the page with a spinner. Load heavy editors/visualizations on demand only when measurement shows benefit. For long collections, measure before choosing pagination, virtualization, or simpler rows. Keep multi-megabyte parse/serialize/traversal and deep clones out of synchronous interaction paths. A performance claim requires before/after evidence from a production-like build or browser profile; source inspection alone proves nothing.

## Accessibility floor

- Native semantics and accessible primitives first; visible focus; logical order matching visual order.
- Contrast: 4.5:1 normal text, 3:1 large text and essential boundaries, measured on composited colors in each theme.
- Keyboard equivalents for every gesture; focus containment and restoration for temporary layers.
- Honor reduced motion and reduced transparency throughout the hierarchy; decorative motion stays out of assistive-technology announcements.

## Implementation quality gates

These gates constrain the requested change only. They never authorize adjacent restyling or cleanup. Copy-only or invisible refactors may skip rendered checks; record why the omission cannot affect the result.

- Verify the rendered product, not only JSX/styles. Test states and inputs users can reach. Distinguish static reasoning from executed verification; never report an unrun check as passed.
- Match effort to scope: a compact fix gets focused checks and the smallest visible change; new navigation, editors, modals, and data workspaces get the full applicable matrix.
- Keep evidence reproducible: route, viewport, theme, input method, data state, command/browser action.

Before implementation, record: user job, primary action, existing pattern reused, smallest change boundary, applicable states, risk, and the evidence that will prove the result.

Rendered matrix (web): 375 / 768 / 1280px widths; 200% zoom or enlarged text; built-in light, built-in dark, and one custom accent when theme-sensitive; short/long labels in Chinese and English, empty values, dense data; pointer, keyboard-only, and touch where supported; default and reduced motion; scrolled content, open overlays, software-keyboard/safe-area where applicable. At each point: no page-level horizontal overflow or clipped essential content, reading/focus order intact, dialogs inside the viewport and focus restored on dismissal, states distinguishable without color alone, theme changes leaving no hardcoded remnants.

Stability checks for touched flows: repeat the primary action rapidly (one intent, one result); interrupt with a second action (newest wins); dismiss during pending work (no stale updates, orphaned overlays, leaked listeners, console errors); reject after optimistic UI (rollback, input retained); change theme/locale/viewport/data with overlays open; stable keys under reorder/filter/virtualization; cleanup of timers, subscriptions, observers, object URLs.

Visual/accessibility review: one dominant task, aligned edges and baselines, no decorative elements without a job, real copy with recovery paths, both calm and busiest valid states inspected; unique contextual accessible names (no repeated bare "Settings"/"Delete"), labels/help/errors associated with controls, composite controls expose name/value/keyboard behavior, essential status in text or semantics.

Focused validation: affected test files, `bun run check`, `bun run lint` / `bun run fmt:check` on changed files, browser checks on the affected route. Do not run the full frontend build or suite for a focused change unless the task requires it.

Completion record:

```markdown
### Verification

- Static checks: <commands and results>
- Rendered checks: <route, viewports, themes, states>
- Interaction checks: <keyboard, pointer/touch, interruption, failure paths>
- Performance evidence: <measurement, or "not claimed / not measured">
- Not verified: <explicit remaining platforms, states, or tools>
```

References: Apple, _Designing Fluid Interfaces_ (direct manipulation, continuity); `console/src/styles/tokens.css` and the root `package.json` for current tokens and dependencies. This document defines the intended language; it does not assert every existing screen already conforms.
