# Input

Token-only native input with the frozen semantic size axis, forwarded ref, final `className` merge,
leading/trailing adornments, disabled/loading behaviour, and invalid semantics. Loading disables the
native control, exposes `aria-busy`, and uses a semantic state icon. Invalid state sets
`aria-invalid`, preserves consumer-provided descriptor wiring, and adds a non-colour icon marker.
When loading, the loading visual state takes precedence over disabled and invalid paint while native
disabled, busy, and invalid semantics remain available. Density changes token-driven padding and
adornment rhythm without reducing the `md`/`lg` 44px hit floor.

Consumers must provide a real label association through `aria-label`, `aria-labelledby`, or an
external label/Field-generated `id`. A development warning catches a placeholder with none of those
signals. Placeholder copy is never treated as a label.

Autofill paint, real target geometry, and focus-indicator contrast cannot be proven in jsdom and are
routed to the 4B browser harness.

## Appearance

`appearance` is `boxed` (default, unchanged) or `bare`. Bare has no border, background, shadow,
padding or minimum inline size, shows nothing on focus, and inherits font, size, line height and
colour from its parent, so a feature positions it and sets typography on a wrapper. The host row may
show focus with `:focus-within`. Disabled uses the muted text token and invalid keeps the danger text
colour. Bare Input ignores adornments.

`typography="code"` for keys, formulas and JSON. `type="file"` draws its button like a small neutral `Button`, `type="color"` is a
square swatch. `size="sm"` is 32 px for a mouse and 44 px on touch.
