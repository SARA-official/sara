# PanelCard

A titled block on a surface: side panel groups, settings cards, dashboard panels. It replaces the legacy
`Card` + `CardHeader` + `CardTitle` + `CardDescription` + `CardContent` + `CardFooter` set.

- `title`, `as` (`h2` default, `h3`, `h4`, `h5`), `titleId`, `description`, `icon`
- `aside`: quiet text or count on the title line. `actions`: buttons, switch, badge; they wrap below on a narrow card.
- `children` with a 12 px gap between blocks, `footer`
- `tone="inset"` for a group that holds white cards. Do not nest a white card in a white card.
- `ref`, `id`, `data-*`, `aria-*` and other section attributes are passed on.

A surface without a title is `Card`. Defaults are unchanged since Today v5.
