# Patterns

Composed building blocks between the primitives and the feature screens. They use only `--sara-*`
tokens and the primitives (`Button`, `Badge`, `Accordion`, `SaraIcon`). They take already-translated
text and already-formatted values; they never read messages, data or routes themselves.

Added for the Today redesign (v5): `ItemCard`, `SectionHeading`, `DayTimeline`, `OverlapChart`,
`MiniBars`, `PanelCard`, `ComposerBar`. Import from the design-system index, not from internals.
Grid numbers and token mapping: `docs/today-ui-plan/06-grid-table.md`.

## PhoneFooter

The phone footer: a 64 px bar (plus the bottom safe area) that holds the route's own controls
(`children`) and, always last, the menu button. The button is 48 px, 16 px from the right edge; it
turns the burger 0 to 45 degrees while the plus (also 0 to 45 degrees) fades in, so the result is a
cross, filled with `--sara-phone-footer-accent` (default `--sara-color-action-primary`).

The drawer rises over the bar. Its height changes in steps of one row of tiles (drag the handle in
the top row, or the arrow keys on it; the choice goes to the `rows` / `onRowsChange` props, `AppFooter`
keeps it in the cookie `SARA_PHONE_FOOTER_ROWS`). All entries are shown, in a grid of four columns. When
the rows do not hold every entry, the entries go on to further pages that sit side by side in one
scroll-snap pager (like the two Today pages); there is never a vertical scroll inside the drawer.

| Part | Value |
| --- | --- |
| Rows | 1 up to the tallest that leaves 96 px at the top (and never more than the entries need); default 2 |
| Tile | 88 px high, icon 44 px (`--sara-radius-xl`), label 11.5 px, one line, ellipsis; every cell is an entry |
| Page strip | `--sara-measure-phone-footer-nav` (36 px) between the tiles and the bottom row, from two pages on: text link "Back" (from the second page), the page dots in the middle, text link "Next" (until the last page) |
| Dots | 6 px, tabs with the name "Page n of m", 18 x 44 px to touch; the active one in the accent colour |
| Links | label text, accent colour, 44 px to touch |
| Bottom row | 64 px plus the safe area, the bar's own height; the search field stays on every page, outside the pager like the menu button; 48 px high, from the footer's 16 px edge to the middle between tile 3 and 4 |
| Search | filters all entries, at most one page of results; "search everywhere" when nothing matches |
| Surface | `--sara-color-bg-surface`, hairline border, `--sara-radius-sheet` top corners, no shadow |
| Motion | `--sara-motion-enter` with `--sara-ease-standard` (0 ms under reduced motion) |

Texts and entries come in as props. The first user is the app footer used by Today
(`components/layout/AppFooter.tsx`) is the canonical footer: the pattern with the shell's own
menu entries (`useShellMobileMenu`) and texts. A route only supplies the bar's own controls as
children; Today does (`features/today/components/TodayFooterControls.tsx`).

