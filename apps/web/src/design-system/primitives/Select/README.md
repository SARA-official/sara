# Select

Token-styled Radix Select for choosing one value from a small, deterministic set. Radix owns trigger
semantics, type-ahead, arrow-key navigation, selection, Escape, and focus restoration.

## UI-002 boundary

**Use Select only for deterministic sets of roughly ten options or fewer.** Searchable or
high-cardinality sets use `Combobox`; do not add search to Select. Contact and company selectors must
always use `Combobox`, regardless of the currently visible option count.

`SelectTrigger`'s `size` resolves to the same `--sara-control-height-*` ladder as `Button` and
`Input` — `xs` 28px, `sm` 32px, `md`/`lg` floored at `--sara-density-hit-target` (44px). Nothing
pins a height on the base class, so a `size="sm"` trigger matches a `size="sm"` button beside it.

The compound API exposes root state plus trigger, value, content, group, label, item, separator, and
scroll controls. The root supports meaningful `disabled`, `invalid`, and `loading` states. Loading
wins visually and makes the control non-interactive; invalid and loading include shape/icon cues.

The jsdom accessibility test verifies token-source proxies. Painted focus contrast, target geometry,
popover collision, and viewport scrolling remain real-browser checks for milestone 4B.

`OptionSelect` is the one-line form for an options list and the replacement for every native `<select>`: `options`, `value`,
`onValueChange`, `size`, `placeholder`, `name`, `required`. It fills its cell, works as the child of `Field`, and allows an empty value.
