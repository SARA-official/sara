# SortMenu

The sort menu of a list, with the trigger, popover and sheet of `FilterMenu`. `options` (fields with `icon`,
`directionLabels`, `naturalDirection`), `value`, `direction`, `onSortChange(value, direction)`.

- Default: choosing the current field again turns the direction; its word stands on the row. `flipTitle` says so on hover
  ("Click again for Z to A"); `triggerTitle` is the hover text of the trigger.
- `directionControl`: a switch below the fields instead, rows then only choose the field.
- `sections`: further choices about the list (structure, grouping); they close the menu, sorting does not.

The menu only offers fields the backend sorts by.
