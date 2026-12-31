# Dialog

`DialogContent` requires a visible `title` and a localized `closeLabel`. Radix owns modal focus
trapping, Escape handling, outside-interaction handling, body scroll locking, and trigger focus
restoration. The body becomes the scroll owner when content is taller than the viewport.

Nested dialogs are supported. Mount an interactive `Popover` inside the dialog with
`portalled={false}` so it remains in the modal stacking and focus scope.

`width="full"` is the work surface (up to 1152 px, full height, edge to edge on the phone). `flush` drops the body padding. A
trigger that wraps a `Button` (`asChild`) takes its whole look from that Button.

Opening focuses the first control. The text of a prefilled field is not selected, the cursor stands at its end, so the next key never
replaces a value. `autoFocus` on a field and an own `onOpenAutoFocus` (with `preventDefault`) decide for themselves.
