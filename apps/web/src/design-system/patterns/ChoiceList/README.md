# ChoiceList

The dense list of choices inside a compact popover (Boards v7 "Columns by", "Sort by", "Swimlanes").
An uppercase section label, then one plain row per choice (7px 9px, radius 8, 12.5 text, selected 600) with a teal check on the right. Every row keeps the check slot, so labels align. Exposed as a
radio group named by the section label.

Props: `label` (localized section label), `options` (`{ key, label, pending? }[]`), `value`
(selected key or `null`), `onValueChange(key)`.

A `pending` option is drawn as designed but cannot be chosen: its label sits in a quiet
`PendingSlot`, the row is `aria-disabled`. Use it when the backend does not support that choice yet.

Place it inside `PopoverContent`; stack several lists in the feature's own wrapper and put dividers
on that wrapper. Do not pass classes into the list or restyle its rows.
