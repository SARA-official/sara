# Tooltip

Tooltips contain supplementary, non-interactive information only. Essential instructions and actions
must remain visible or use a Popover. Radix handles viewport collision, Escape, hover, and focus.
Pointer events are disabled on tooltip content so it cannot block an underlying touch action.

A disabled control cannot receive keyboard focus. Wrap it in a focusable element and put
`TooltipTrigger asChild` on that wrapper; do not rely on pointer hover alone.

`TooltipTrigger` owns no frame, size or padding (decided 2026-11-13). Wrapped around a Button (`asChild`) it takes the
Button's whole look: variant, size, tone, border. Only an unwrapped trigger keeps the 44 px accessibility floor; `bare`
adds nothing at all, for a block that needs no frame.
