# Popover

`Popover` defaults to Radix modal behavior because this primitive is intended for interactive
content: focus stays in the open surface, Escape and outside interaction close it, and focus returns
to the trigger. Collision handling remains enabled by Radix.

Outside taps also close on iOS WebKit, including an empty page gutter. While content is mounted,
the primitive makes that HTML target click-capable so Radix receives the native click it expects
after a touch. Outside-event cancellation and controlled state remain Radix-owned.

The normal portal uses the dropdown layer. When composing a Popover inside a Dialog, pass
`portalled={false}` so the surface remains inside the dialog stacking and focus scope.

`PopoverTrigger` owns no frame, size or padding (decided 2026-11-13). Wrapped around a Button (`asChild`) it takes the
Button's whole look: variant, size, tone, border. Only an unwrapped trigger keeps the 44 px accessibility floor; `bare`
adds nothing at all.
