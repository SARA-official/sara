# Deterministic visual regression harness

This isolated Playwright lane protects the shipped-Light SARA design system. It never starts a
server. `PLAYWRIGHT_BASE_URL` is mandatory and must point to an explicitly started non-production
preview on a confirmed-free port. Ports 3000 and 3001 are reserved live listeners on this host.

## Run the matrices

The standard run has eight browser contexts: EN/DE × Light/System resolver × mobile 390×844 and
desktop 1440×900. Only Light projects capture images. Six states produce exactly 24 standard PNGs:
comfortable, compact, high contrast, x-large text, increased reading spacing, and authored long
text.

```bash
PLAYWRIGHT_BASE_URL=http://127.0.0.1:<free-port> pnpm -C apps/web test:visual
```

The gate-only run has EN/DE × Light at tablet 768×1024, desktop 1024×768, and wide 1728×1117. It
produces exactly 36 additional PNGs and does not rerun the standard projects. The six full-route
states therefore produce 60 PNGs across five viewports.

```bash
VISUAL_EXTENDED=1 PLAYWRIGHT_BASE_URL=http://127.0.0.1:<free-port> pnpm -C apps/web test:visual
```

One additional EN/Light/mobile 390×844 baseline captures the Split secondary Sheet while open. It is
isolated from the six normal full-route states and brings the exact committed total to 61 PNGs. The
Navigation MobileDrawer retains its non-capturing lifecycle, geometry, keyboard, safe-area, focus and
WCAG proof; it does not add a canonical image to the accepted inventory.

Generate each matrix once on the exact pull-request head candidate, then run each unchanged matrix once without
updates. Both comparisons must report zero diffs. Accepted runtime evidence is recorded after the
authoritative run: `PENDING — integrated proof`, `PENDING — standard generation/comparison`, and
`PENDING — extended generation/comparison`.

## Baseline names and updates

Every committed file uses:

```text
<route>--<locale>--<theme>--<viewport>--<state>.png
```

For example:

```text
design-system--de--light--mobile-390x844--long-text.png
design-system--en--light--mobile-390x844--split-mobile-sheet.png
```

Generate or update only the intended matrix with Playwright's `--update-snapshots` option. A baseline
change requires explicit reviewer approval in the pull request. Never accept a bulk update without
reviewing every changed image, and never loosen `maxDiffPixels` or the pixel threshold to absorb
flakiness.

## Determinism policy

The fixture fixes the clock at `2026-08-08T10:00:00.000Z`, uses Europe/Vienna, sets both browser
locale and `sara_locale`, seeds the real `theme` storage key, forces reduced motion, removes animation
and transition time, waits for fonts, hides carets, stabilizes scrollbar gutters, fixes every
viewport and device scale, and rejects API or external requests. All route examples are synthetic.
The dedicated platform-appearance proof removes that fixture-injected scrollbar CSS before it
asserts the shipped scrollbar adapter, native-control accent and reduced-motion contracts. It runs
only at the standard mobile 390×844 and desktop 1440×900 viewports in Light and System→Light.

System is resolver-only and intentionally produces zero PNGs. It runs under an adversarial dark OS
preference and must still resolve to Light, without `.dark`, with `color-scheme: light`. Dark is not
shipped under D-06: it has zero projects and zero baselines; dormant dark values are covered by the
existing semantic token-name parity test.

High contrast is a resolved intentional plumbing-only no-op. Its named baseline records the selected
control, while a separate attribute-only byte-identity assertion proves that `data-contrast="high"`
does not change rendered pixels. This is permanent current behavior, not pending design work.

## Mask register

No element is masked.

| Element | Route | Reason |
| ------- | ----- | ------ |
| —       | —     | —      |

Any future mask must identify the exact element and deterministic reason here before it is accepted.
Live counters and relative timestamps should be replaced with fixtures where possible, not broadly
masked.

## Accessibility measurements

`helpers/measure.ts` reports numeric target geometry, target-circle spacing, overflow, focus
indicator width and contrast, and text contrast. Every helper has product-independent passing and
failing fixtures. Gradient or image backgrounds fail closed with `INDETERMINATE_BACKGROUND`.

The route suite attaches its actual measurements as `visual-measurements.json` for every one of the
five viewports. It requires exactly 30 component sections, seven token galleries, four navigation
sections, and five layout sections. Navigation is fixed in GlobalNavigation, TopHeader,
MobileNavigation, MobileDrawer order before AppFrame, DocumentLayout, WorkspaceLayout, SplitLayout,
CanvasLayout; CanvasLayout remains the catalogue tail. Navigation and layout sections are measured
separately from the component and token inventories.

The dedicated mobile Split Sheet test starts from a closed dialog, uses the stable localized trigger,
measures dialog and scrim geometry plus painted focus contrast and containment, captures the one open
Sheet baseline, closes with Escape, and proves focus restoration. The browser axe scan keeps color
contrast enabled, requires zero WCAG 2.2 AA violations, and attaches incomplete results separately;
incomplete results are never described as passes.

The dedicated Navigation MobileDrawer test similarly starts with zero named 5B MobileDrawer dialogs
and proves the stable localized trigger, exactly one named 5B dialog, full scrim, 20px top radii,
70% of the measured room, safe-area padding after the content, visible 44px grip, painted focus, containment and focus return.
It also proves Escape and scrim close, route-aware focus transfer, exactly one serialized 5B drawer,
orientation resize, software-keyboard viewport visibility, and an open-state whole-document axe
scan. An inherited opacity-zero legacy shell dialog is deliberately outside this component count;
its runtime cutover remains separately owned, while whole-document axe still catches actual
violations. Chromium cannot emulate a nonzero `env(safe-area-inset-*)` notch value, so this proof
combines the static CSS declaration with the computed nonzero browser fallback and does not claim
physical-notch emulation.
