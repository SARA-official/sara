# SegmentedControl

One choice among 2 to 5 options, optional icon per option. Replaces the hand-rolled segmented rails.

- `semantics`: `radiogroup` (default, a setting), `tablist` (switches a view; give options `id` and
  `controls` and render your own tabpanels), `group` (toggle buttons, `aria-pressed`).
- Keyboard (radiogroup, tablist): Arrow keys (RTL aware), Home and End move focus and select,
  roving tabindex. `group`: every option is a tab stop.
- Visible chip is `--sara-control-height-xs` (`sm`) or `-sm` (`md`); the touch target is 44 px
  (`--sara-density-hit-target`) through a pseudo element and a 44 px minimum width.
- Selected: surface chip with strong border and composer shadow (the Tabs "enclosed" language).
  Disabled: muted and dashed. Tokens only.
- Props: `label` (accessible name, required), `options`, `value`, `onValueChange`, `size`,
  `fullWidth`, `disabled`, `className`, `data-testid`.
- Not for navigation between routes (use Tabs or links) and not for more than about 5 options (Select).

- `narrow="scroll"` keeps a wide track inside its parent, `narrow="wrap"` sets two columns on the phone.
- Options take `count` with `countLabel` (the sentence that is read instead of the digits) and `describedBy`. `labelledBy` names
  the group by a visible heading.
- `onReselect` answers a press on the option that is already chosen; `onValueChange` stays silent then.
