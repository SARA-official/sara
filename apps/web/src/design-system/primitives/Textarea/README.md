# Textarea

Token-only native multiline input with the frozen semantic size axis, forwarded ref, final
`className` merge, disabled state, invalid semantics, and consumer-owned descriptor wiring. Invalid
state uses both semantic colour and a distinct double-border shape, so it is not colour-only.

Consumers must associate a real label through `aria-label`, `aria-labelledby`, or an external
label/Field-generated `id`. A development warning catches a placeholder with no association signal.
This primitive intentionally does not auto-grow: fixed growth policy and browser max-height behaviour
belong to a composed pattern rather than the base control.
Comfortable and compact density modes adjust padding through the frozen density tokens without
reducing the `md`/`lg` 44px target floor.

For a framed composer, `centeredFrame` centers the first line alongside the trailing action while
allowing a `maxRows` control to grow to its line limit. The consumer still owns autosizing.

Autofill paint, resize behaviour, real target geometry, and focus-indicator contrast are routed to
the 4B browser harness because jsdom cannot verify layout or paint.

At viewport widths up to 1023px the canonical text-entry floor is 16px, while larger reading
preferences still apply. Desktop keeps the body-size token. Consumers need no font override.

## Appearance

`appearance` is `boxed` (default, unchanged) or `bare`. Bare has no border, background, shadow,
padding or minimum inline size, shows nothing on focus, and inherits font, size, line height and
colour from its parent, so a feature positions it and sets typography on a wrapper. The host row may
show focus with `:focus-within`. Disabled uses the muted text token and invalid keeps the danger text
colour. Bare Textarea does not resize and fills its inline size.

`autoGrow` follows the text without a grip or inner scroll (`rows` is the minimum, `maxRows` the cap). `typography="code"` is for
JSON and formulas: monospace, no spell check.
