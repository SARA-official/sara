# StatTile

One number with its name. `label`, `value`, optional `hint`, `tone` (colours the value only), `size` `sm` or `md`,
`info` (an `InfoPopover`), `appearance="plain"` for tiles inside a card.

The caller formats the value and says "unknown" honestly (a dash or a word), never `0`. Tiles sit in a grid of the
page: `grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr))` with a token for the width.
It replaces the `CardDescription` + `CardTitle text-3xl` number card.
