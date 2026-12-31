# ListRow

A full width row that is ONE native button with several lines: `title` (two lines), `preview` (two lines), `meta`,
`leading` (avatar), `trailing` (pin, badge; not interactive), `children` for anything else. `selected` paints the row
fill plus a 3 px accent bar and sets `aria-current`. All native button props and `ref` pass through (drag, context
menu, touch). The browser tooltip is `tooltip`, because `title` is the visible line.

The clamped lines are a preview of an entry that opens on click; do not use the row where the text cannot be opened.
A row with its own buttons inside is not a ListRow: use a `Table` row or `ItemCard`.
