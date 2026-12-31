# Multiselect

`Multiselect` picks several of a short list (up to a few dozen). Use `Combobox` for long, searchable or
async sets and `Select` for one choice. It is a popover (`Multiselect`, takes a `trigger` element such as an
icon-only `Button`) or an inline list (`MultiselectList`, for a phone sheet or a form section).

Rows are one line each: a `Checkbox` (empty while unselected), the label, and an optional description
muted at the end. Text is truncated with an ellipsis, never wrapped. A row is exactly the 44 px hit target
tall and only gets a hover tint, no frame. The popover is as wide as its rows need, from the sidebar measure
up to the side-rail measure (320 px), opens 8 px from the trigger, stays open while picking, and scrolls
after eight rows. The search field appears from `searchMinOptions` (default 8) options and matches label,
description and `searchText`; the "all" row hides while searching.

`allLabel` adds a leading row that is checked while `value` is empty; picking it calls
`onValueChange([])`. The caller decides what an empty value means (all). Controlled only; all copy is
caller-owned. Used by the Emails toolbar mailbox filter.
