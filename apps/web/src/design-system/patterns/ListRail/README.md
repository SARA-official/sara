# ListRail

The second navigation beside a list: `ListRail` (nav with a `label`), `ListRailGroup` (optional `heading`, `action`,
`collapsible`), `ListRailItem` (icon or `leading`, `label`, `count`), `ListRailHint` (quiet line under a group).

- An item is a button, or a link with `href` (`as={Link}` for Next).
- `current` sets `aria-current="page"` and draws the surface chip. `depth` indents a folder tree given as a flat list.
- `countUnknown` draws a "?" with `countTitle` as the reason, on hover and spoken instead of the "?". Never pass 0 for "not known".
- 30 px rows for a mouse, 44 px on touch. The pane around the rail owns width, background, border and scrolling.
