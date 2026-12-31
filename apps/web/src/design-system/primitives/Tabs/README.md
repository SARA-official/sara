# Tabs

Token-styled Radix tabs for switching between related views without changing routes.

- `variant` supports `line` and `enclosed`; `size` supports `xs`, `sm`, `md`, and `lg`.
- Radix owns arrow, Home/End, selection, `aria-selected`, and panel wiring.
- Every tab keeps a 44×44 CSS-pixel interaction floor. Labels have no fixed width.
- The list scrolls horizontally inside its own bounds when labels no longer fit. Selecting or focusing
  a tab scrolls it into view.
- Disabled tabs remain visible, are removed from keyboard selection, and use a non-colour cue.

The jsdom accessibility test verifies token-source proxies. Painted focus contrast, target geometry,
and horizontal overflow containment remain real-browser checks for milestone 4B.

`TabsTrigger icon` draws a leading glyph with the right distance.
