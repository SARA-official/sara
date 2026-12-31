# Accordion

Token-styled Radix accordion for progressive disclosure.

- `Accordion` preserves Radix's discriminated single and multiple root APIs, controlled and
  uncontrolled values, looping keyboard navigation, and root/item disabled states.
- `AccordionTrigger` always renders inside a Radix heading and adds the semantic SARA expand icon.
  Arrow keys, Home, and End move between enabled headers; Enter and Space toggle the focused item.
- `AccordionContent` exposes both the Radix content wrapper class and an inner content class without
  hardcoded copy.
- Trigger targets stay at least 44 CSS pixels high, and open/disabled state remains identifiable by
  structure or native semantics rather than color alone.

The jsdom accessibility test verifies semantics and keyboard behavior. Painted focus contrast,
target geometry, and reduced-motion animation remain browser checks for milestone 4B.

## Variants (2026-12-25)

`variant` is `line` (default), `card` (every item is a surface card, settings groups) or `plain` (no lines, no inset, for a
fold inside a card or a drawer). `AccordionTrigger` takes `description` (second line) and `aside` (badge or count before the
chevron, not interactive). `AccordionContent` takes `flush` (rows edge to edge) and `keepMounted` (closed content stays in the document).
