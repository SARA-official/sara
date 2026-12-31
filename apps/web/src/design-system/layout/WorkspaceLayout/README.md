# WorkspaceLayout

`WorkspaceLayout` implements the `workspace` route layout contract. Its shell stays fixed while one
named internal region owns scrolling. Optional header and bottom-bar slots remain outside that region,
and token-based scroll padding protects keyboard-focused content near either edge.

Consumer routes provide all visible copy and must not pass height or overflow overrides. A
development warning reports marked or computed nested full-height scroll containers.
The root accepts only an optional `id`, not `style` or `className`, so the single-owner contract
cannot be bypassed by route-local geometry.
