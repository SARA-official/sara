# InfoButton

Canonical ghost information trigger composed from `Button` with `iconOnly`. The semantic information
glyph is 16px (`md`) inside a 28px (`xs`) layout slot, with no painted frame or background, including
hover and press. A transparent, centered pseudo-element provides the 44×44px touch target without
enlarging the visible control. Disabled controls do not expose an active expanded target.

Provide an accessible `aria-label`. Native button props, click handlers and the ref are forwarded;
use it within `PopoverTrigger asChild appearance="bare"` for section information. The inherited
Button focus ring remains visible. Do not restyle it in feature CSS.

The preview receives its accessible names as props. Unit tests cover ref, events, disabled and
Popover composition; rendered geometry and outside-touch dismissal are browser checks.
