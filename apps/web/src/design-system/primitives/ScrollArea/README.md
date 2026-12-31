# ScrollArea

Token-styled Radix scroll area with `vertical`, `horizontal`, and `both` orientations.

- The viewport is keyboard-focusable by default and keeps the browser's native wheel, touch, arrow,
  Page Up/Down, Home, and End behavior. The component installs no keyboard or wheel handler, so it
  cannot trap focus or cancel native scrolling.
- `viewportProps` and `viewportRef` support an owned accessible region name and direct measurement;
  `viewportClassName` and `scrollbarClassName` are merged after internal classes.
- The custom scrollbar is presentation-only and leaves the native scrollable viewport intact.
- Radix `type` remains configurable. Use `type="always"` when a persistent scrollbar is part of the
  layout; the default hover behavior mounts it only while relevant interaction is active.
- `quiet` is the overlay scrollbar for lists and rails: no track, no layout width, painted only while
  the content scrolls or the pointer is on the bar, then faded out (`type="scroll"`; an explicit
  `type` still wins). With reduced motion the fade is instant.
- The existing legacy adapter owns only global `.custom-scrollbar` and `.no-scrollbar` selectors.
  This primitive uses CSS-module-scoped selectors, so both stylesheets coexist without selector or
  pseudo-element overlap. Product migration can therefore happen incrementally.

Shipped visual verification is light-theme only under D-06. jsdom verifies DOM behavior and axe
semantics; painted thumb contrast, pointer dragging, touch scrolling, and actual overflow remain
browser checks for milestone 4B.
