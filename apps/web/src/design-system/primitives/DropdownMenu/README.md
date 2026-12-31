# DropdownMenu

Radix owns arrows, Home/End, type-ahead, Escape, submenu focus, and one-level-at-a-time submenu
unwinding. Items accept the frozen primitive `variant` axis. `danger` uses the danger text color and
a leading `action.delete` icon by default; callers can supply a more specific leading icon. The
destructive meaning stays with the action label and icon, with color as reinforcement and no trailing
badge.

Repository invariant UI-002 limits dropdown menus to deterministic sets of roughly ten options or
fewer. Searchable or high-cardinality choices use the 3D Combobox, never a searchable DropdownMenu.

`DropdownMenuTrigger` owns no frame, size or padding (decided 2026-11-13). Wrapped around a Button (`asChild`) it takes the
Button's whole look: variant, size, tone, border. Only an unwrapped trigger keeps the 44 px accessibility floor; `bare`
adds nothing at all.
