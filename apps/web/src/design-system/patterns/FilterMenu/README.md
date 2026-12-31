# FilterMenu

The filter menu of a list. `FilterMenu` is the shell: a quiet toolbar trigger with the active count, a popover on a wide
screen, a bottom sheet under 768 px, a footer with `summary` and reset that stays in view. The contents are data of the
caller:

- `FilterMenuGroup`: titled values. `mode` `multiple` (check boxes), `single` (always one, give an "All" option),
  `optional` (at most one, again to clear). Options carry `count` (already formatted, "?" when unknown) and `leading`.
  `notice` replaces the values while they load or fail, `emptyMessage` says that there are none, `footer` holds
  "Load more". A group never hides values: a paged catalogue must offer the rest.
- `FilterMenuSection`: any canonical control (`Select`, `Combobox`, dates, chips).

`activeCount` counts what is set, `onReset` + `resetLabel` clear it, `search` is one field over all groups (the caller
filters), `doneLabel` is the sheet's "Show results" button. `presentation="sheet" showTrigger={false}` with `open` is for
a phone footer that opens the menu. `triggerLabel` is the full accessible name, include the count in it.
`triggerTitle` is only the hover text of the trigger; the name stays the label. Values answer Space and Enter.
