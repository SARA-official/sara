# Accessibility test harness

This Vitest lane provides automated axe-core assistance and targeted WCAG assertions for SARA's
WCAG 2.2 AA target. It is not a claim of WCAG compliance. Human review and the real-browser `4B`
checks remain required.

## Add a component test

Name the file `ComponentName.a11y.test.tsx`, render the component, and add one scanner line:

```tsx
const { container } = render(<ComponentName />)
await expectNoAxeViolations(container)
```

Import `expectNoAxeViolations` from `apps/web/test/a11y/axe` and manual helpers from the canonical
`apps/web/test/a11y/helpers` barrel. Run only this lane with:

```bash
pnpm -C apps/web test:a11y
pnpm -C apps/web exec tsc --noEmit -p test/a11y/tsconfig.json
```

The separate config includes `test/a11y/**/*.test.{ts,tsx}` and colocated
`src/**/*.a11y.test.tsx`. It does not include the main Web suite.

## Manual helper contract

| Helper                   | WCAG criterion | What jsdom proves                                                             | Required real-browser fallback                                               |
| ------------------------ | -------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `expectVisibleFocus`     | 2.4.11, 2.4.13 | focusability and an explicit ≥2px outline/ring proxy                          | painted perimeter plus ≥3:1 contrast against control and adjacent background |
| `expectTargetSize`       | 2.5.8          | interactive semantics and an explicit 44×44 or 24×24 box floor                | actual bounding box and spacing around a dense 24px target                   |
| `expectKeyboardOperable` | 2.1.1, 2.1.2   | focus, native/custom activation, and Escape closure for dialogs               | full tab order, focus containment/restoration, and no trap across the page   |
| `expectAccessibleName`   | 4.1.2          | non-empty label, `aria-label`, `aria-labelledby`, image alt, or control text  | browser accessibility-tree name and role                                     |
| `expectNotColorOnly`     | 1.4.1          | text/name or an explicit named icon/shape marker                              | visual state distinction with styles applied                                 |
| `expectReflow`           | 1.4.10         | rejects explicit widths over 320px, nowrap, and horizontal-scroll proxies     | 400% zoom / 320 CSS px with actual `scrollWidth` and `clientWidth`           |
| `expectMotionRespected`  | 2.3.3          | active reduced-motion context and zero computed animation/transition duration | real `prefers-reduced-motion: reduce` evaluation and observed animation      |

Use frozen semantic token contracts when jsdom cannot measure product CSS:

```tsx
import styles from './Button.module.css'

expectTargetSize(button, {
  min: 44,
  token: '--sara-density-hit-target',
  source: {
    file: 'src/design-system/primitives/Button.module.css',
    selector: '.target',
    appliedClass: styles.target,
  },
})
expectVisibleFocus(button, {
  widthToken: '--sara-border-width-focus',
  colorToken: '--sara-color-border-focus',
  source: {
    file: 'src/design-system/primitives/Button.module.css',
    selector: '.control:focus-visible',
    appliedClass: styles.control,
  },
})
```

The shared resolver reads only `:root` declarations in the frozen 0E token CSS, follows exact SARA
`var(...)` references, and fails closed on missing, duplicate, circular, compound, non-pixel, or
transparent values. Token mode also requires a real Web-relative CSS module source, one exact source
selector, and the imported class applied to the asserted element. Target evidence must consume the
supplied token on both axes; focus evidence must consume both supplied tokens in a focus rule. Passing
a token therefore proves the frozen contract and its source-level consumption, not painted browser
geometry.

Accessible-name assertions use the standards-based `dom-accessibility-api` algorithm. The direct,
exact dependency is intentional: Testing Library's transitive copy is not importable under pnpm's
strict dependency boundary, and a hand-written name approximation would create false passes.

`expectTargetSize` throws `NotVerifiableInJsdom` when a component exposes no inspectable sizing
proxy. This is intentional: an unmeasured target must not produce a green result. Helpers that return
`JsdomProxyEvidence` always set `requiresBrowserVerification: true`.

## Limits and thresholds

jsdom does not lay out or paint. It cannot establish actual element boxes, focus-indicator contrast,
text contrast, clipping, scroll overflow, stacking, focus restoration across navigation, or media
query animation behavior. The `4B` Playwright lane owns those measurements. In particular, a scanner
result of zero does not cover these gaps and axe `incomplete` results must not be described as passes.
The axe `color-contrast` rule is explicitly disabled in this jsdom lane because axe otherwise calls a
canvas API jsdom does not implement; 4B must run the real-browser contrast measurement instead.

SARA's required thresholds are:

- 44×44 CSS pixels for navigation, toolbar, standalone, and touch controls;
- 24×24 CSS pixels only for dense desktop inline controls with sufficient spacing;
- a visible focus perimeter of at least 2 CSS pixels and at least 3:1 contrast against both adjacent
  colors;
- text contrast of at least 4.5:1, or 3:1 for large text;
- non-text contrast of at least 3:1;
- reflow without horizontal scrolling at 320 CSS pixels / 400% zoom.

The axe wrapper runs the exact installed `axe-core@4.13.0` engine through `vitest-axe@0.1.0` with the `wcag2a`,
`wcag2aa`, `wcag21a`, `wcag21aa`, and `wcag22aa` tags. Deliberately broken, product-independent
fixtures prove that the lane catches a missing accessible name, suppressed focus, colour-only state,
inert custom control, Tab cancellation, and a non-escapable dialog. Responsive/state-only sizing
utilities and unresolved motion utilities fail as not verifiable instead of passing by proxy.

## Pre-G2 harness baseline

The current renderable design-system surface consists of the semantic `SaraIcon` contract; its
labelled and decorative forms report zero automated axe violations with the real installed engine.
Lane 3 colocated
`*.a11y.test.tsx` files are discovered automatically as primitives land. The integrated Gate G2
baseline must additionally scan the final `/design-system` preview route in the real browser; that
future result must not be inferred from this jsdom baseline.

## Integration note

The initial lane brief froze `package.json` and the main Vitest config while also requiring a real
scanner. The Orchestrator explicitly assigned the exact dependency and lockfile changes to 4A and
authorized one main-config exclusion for `src/**/*.a11y.test.tsx`. This keeps colocated accessibility
tests in the dedicated suite and prevents duplicate execution in the main Web suite. The harness
depends only on the frozen G1 contracts; it does not depend on selector cleanup in 2B.
