# Button

Token-only action primitive with frozen `variant` and `size` axes, semantic icons, Radix `Slot`
composition, stable-width loading, and native disabled behaviour. `className` is merged last and the
button ref is forwarded.

Icon-only buttons require both `iconOnly` and a semantic `icon`, plus an accessible `aria-label`.
Loading keeps the original content in flow while hiding it from paint, overlays a semantic spinner,
sets `aria-busy`, blocks activation, and wins the explicit visual-state resolution over `disabled`.
For link composition, `asChild` requires exactly one React element and is mutually exclusive with
icon-only mode. Native anchor handlers remain composed with the Button handler.

The frozen CVA axes exclude both unknown values and `null`. XS and SM consume token-derived 24px
minimum target proxies; MD and LG retain the 44px hit-target floor. Content spacing consumes the
density row-gap token without changing those interactive target floors.

Touch target: on a coarse pointer or a viewport under 768px every Button whose painted box is under 44px gets an
invisible, centred 44x44 `::after` (same mechanism as `InfoButton`); nothing is painted and no layout moves. The reach
on each side is capped at half the gap to an adjacent interactive sibling (`--sara-hit-neighbour-gap`, default
`--sara-space-1`), so neighbouring hit areas never overlap. That cap counts left and right.
Above and below, a button with a sibling reaches at most 8 px: 28 px and more become 44 px, and at the usual 8 px gap no painted
neighbour is covered when a row wraps or is a column. A column, or a wrapping row with less than 8 px between its lines, sets
`--sara-hit-neighbour-gap-block` to its gap (`align="start"` is capped by itself). A Popover, DropdownMenu or Tooltip trigger wrapping a Button
(`asChild`) inherits the Button's whole look and this target; the trigger adds no frame, size or padding.

The preview receives every user-facing label as a prop. Real focus contrast, painted target geometry,
long-label wrapping, and browser-native keyboard behaviour remain browser checks owned by 4B; jsdom
tests cover Axe-evaluable representative states, keyboard activation semantics, and the token/source
proxies.

## Tone (2026-11-10)

Optional `tone="success" | "amber" | "alert"` colours the `primary` (filled, inverse text), `secondary` (outline) and `ghost` (frameless) variants from the status tokens only (`--sara-color-status-success|warning|danger-*`); it adds `data-tone`. `variant="danger"` is unchanged. A missing tone is requested, never overridden in feature CSS.

`appearance="link"` (ghost variant only) renders the button as a quiet inline link: muted text, body-small,
regular weight, one line, hover darkens the text. For secondary toggles inside a row such as Cc / Bcc.
`appearance="quiet"` (ghost only) is the same look with no fill on hover or press; hover raises the label weight and the
width of that weight is reserved, so the button never changes size. Plain-text labels only (the label is mirrored).

`align="start"` makes the button fill its row with the label at the start edge and a trailing icon at the end edge (a selectable list row, for example a sort option with a check mark, as `role="radio"` with `aria-checked`). Default centres.

`variant="neutral"` is the white, quietly bordered button (primary text, regular label weight) for chips and secondary actions
that must not read as the teal call to action. `shape="pill"` rounds it fully. `disabledLook="dimmed"` shows a disabled
primary, secondary or neutral button as its own look at half strength with a solid border (a Send button waiting for input);
the default disabled look stays dashed and muted, for `disabled`, `aria-disabled` and `disabledReason` alike. `dimmed` is for the
send button of a composer and for ghosts, not for the main button of a form, dialog or page. On a `ghost` button `dimmed` stays frameless and unfilled (a disabled
list row looks like the enabled ones at half strength).

`leadingAvatar` (text buttons) places an avatar (`<Avatar size="2xs" decorative />`, 20 px) inline before the label, vertically
centred, one content gap wide, outside the label span. Never put an Avatar inside the children.

## Ink tone and 2xs size (2026-11-14)

`tone="ink"` (primary only) is the dark, neutral call to action: ink fill, inverse text, hover one step lighter (text tokens, so it inverts
in dark mode). It is for a send action inside a quiet bar that must not read as the teal brand action (the Composer's SARA bar send
button). With `disabledLook="dimmed"` it stays ink at half strength. `size="2xs"` is the 26 px chip (control-height-2xs, 10 px side
padding) for a dense docked bar; `xs` (28 px) stays the toolbar chip. The icon scale has no 2xs step, so the glyph uses `xs`.

## Compact size (2026-11-14)

`size="compact"` is 30 px (control-height-xs + 2 px, 8 px side padding): the round send control of a dense docked bar, next to the
26 px `2xs` chip and the 30 px field. Use it icon-only with `tone="ink"`, `shape="pill"` and the up arrow `action.sendUp`. The icon
scale has no 15 px step, so the glyph uses `sm` (14 px).

## One canonical design (2026-12-25)

- `asChild iconOnly icon aria-label` with an empty link element: an icon link. `avatar` instead of `icon`: a portrait button.
- `appearance="link" tone="accent"`: the teal text action of a card head or a block end. Without the tone it is the muted toggle.
- `appearance="title"` (ghost): the name of a row that opens it: body text, no box, wraps.
- `variant="neutral"` with `aria-current` looks like a pressed chip (the open entry of a bar of links).
- `layout="stacked"`: icon above a small label, for 3 to 5 equal actions of a phone bar.
- `layout="tile"` (ghost, 2026-12-29): icon above a one line label on a quiet filled ground, 64 px high (68 px on a phone), as wide
  as its cell: the three or four frequent actions at the top of a menu. With `disabledLook="dimmed"` it goes to half strength.
- `foldLabel`: only the icon stays in a window bar under 580 px and on the phone; the name remains.
- `disabledReason`: looks disabled, does nothing, keeps focus and says why. `aria-disabled`: same look, `onClick` still runs.
- md and lg labels may take several lines; a pill keeps its one-line radius.
- `iconOnly icon="action.drag"` is a drag handle: grab cursor with a mouse, grabbing while pressed. Nothing to set.
- `hitArea="always"`: the 44 px reach also for a mouse, for a small button that stands alone.
- `besideField`: in one row with an `sm` field, 32 px for a mouse and 44 px on touch like the field.
- `tone="muted"` on `neutral` and `ghost`: `text-muted` at rest, everything else as without it. For a toggle chip whose off state must
  be quieter than the pressed one; the width does not change.
- `compactPadding="block"`: a label of two lines at `md` keeps the 44 px of one line (composer menu).
- `iconFilled` with `iconOnly`: filled glyph, for a play mark on a coloured disc.
