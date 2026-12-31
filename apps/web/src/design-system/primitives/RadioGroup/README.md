# RadioGroup

Token-styled Radix radio group with fixed looping arrow-key navigation.

- Every item has a 44×44 CSS-pixel interaction target around a smaller circular glyph.
- Checked state uses a visible inner dot in addition to color.
- Group-level `invalid` and `loading` states expose ARIA state and a semantic icon marker.
- `loading` disables the group and wins visually when combined with `disabled` or `invalid`.

The jsdom accessibility test verifies keyboard looping and semantic proxies. Actual painted size,
focus contrast, and pointer hit area remain real-browser checks for milestone 4B.

`flush` on `RadioGroupItem` takes only the painted control into the layout: it lines up with the text edge and the row does not grow by the
44 px hit area, which stays. Use it in forms and settings rows; leave at least 24 px between two flush controls above each other.
