# PendingSlot

Marks a slot whose data the backend does not deliver yet. The design draws the slot; until Core
sends the field, `PendingSlot` stands in its place with an amber dashed marker and the slot's
localized label. As soon as real data exists, pass it as `children` and the component renders the
children unchanged.

Variants:

- `default`: amber dashed box in the slot's size with the label in muted text (`inline` for a
  span inside text, block otherwise). `mark` draws the outline around the design's own element
  (the children) instead of the label.
- `quiet`: the same contract drawn as a hint. Inline: meta text over a thin dashed amber underline.
  Block: a hairline dashed outline at reduced strength.
- `dot`: no visible text; a 6 px dashed amber ring next to an element whose data or destination
  does not exist yet. The label becomes its accessible name and title.

Props: `label` (i18n copy, required), `width`, `inline`, `mark`, `variant`, `children`, `className`.

Rules: never fake data to fill the slot, never put status text such as "loading" in the label.
`className` is for layout placement only (flex, position, size of the slot); do not restyle the
outline or colour from a feature.
