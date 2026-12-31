# ActionRow

A full width action of a phone sheet: `label`, `description`, `icon` (`iconFrame` for the 36 px tile) or `leading`,
`trailing` (value, check), `tone="danger"`, `disabled`, `depth` for nested folders. At least 48 px high, one native
button. `ActionRowList` draws the hairlines and may carry a `label`. On a desktop the same actions are a `DropdownMenu`.

`density="compact"` (2026-12-29) is the row of a menu that is as high as its rows: a `MobileDrawer` with `fit="content"` or a
`Popover`, with the same component in both. One line, 44 px and 15 px text on a phone or touch, 30 px and label text for a mouse,
16 px icon, 8 px of its own at both ends (a rounded hover chip). Group such rows in `ActionRowList divider="none"`.
