# Table

This primitive always renders native table elements. Every table needs a visible or visually hidden
caption, or an equivalent accessible name. Sortable headers set `sortDirection` on `TableHead` and
place the sort action in a real keyboard-operable button.

Mobile uses a bounded horizontal scroll container; the page body must never become the scroll owner.
Consumers may instead transform their read model into a purpose-built stacked layout, but must not
replace table semantics with generic `div` elements at desktop widths.

An empty body requires `emptyState` plus the truthful column count and renders `EmptyState`. Pagination
is intentionally outside this primitive. Under UI-007, consumers must expose the real total and real
pagination state rather than inventing a count.

Since 2026-12-25: `emptyState` and `emptyColumnCount` may both be left out when the caller shows its own empty surface instead of
the table. `numeric` on head and cell sets a number column. `onSort` on `TableHead` draws the sort button (`sortDirection` is the
state); `TableSortButton` is that button for a grid that is a table by role. `pinned="start|end"` keeps a column in view with the
right ground in every row state; the caller sets the offset.
`density="compact"` keeps the lines of a cell off the row's rule; one line still gives the 42 px row.
`density="dense"` has 32 px rows for number tables of operator pages.
`scrollLabel` names the table's own scroll area and makes it reachable by keyboard. Set it when the rows scroll inside the table;
an outer region cannot do it, the inner container is what scrolls.
Only the sorted column shows its arrow; an unsorted one shows the double arrow on hover and keyboard focus. Nothing moves.
`rowAlign="top"` starts every cell of a row on one line (entries of running text, also in a compact table).
In an end aligned column (`numeric`, or `align="end"` on `TableSortButton`) the arrow stands before the text, so the
text ends on the values.
