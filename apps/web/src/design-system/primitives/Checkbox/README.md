# Checkbox

Token-styled Radix checkbox with a 44×44 CSS-pixel interaction target around a smaller visual box.

- Supports unchecked, checked, and indeterminate state.
- `loading` wins over `disabled` visually and makes the control non-interactive.
- `invalid` sets `aria-invalid` and adds a shape marker in addition to the danger border.
- Supply an accessible name through visible label association, `aria-label`, or `aria-labelledby`.

The jsdom accessibility test verifies semantic proxies for focus and target size. Actual painted size,
focus contrast, and pointer hit area remain real-browser checks for milestone 4B.

`flush` takes only the painted control into the layout: it lines up with the text edge and the row does not grow by the
44 px hit area, which stays. Use it in forms and settings rows; leave at least 24 px between two flush controls above each other.

`shape="round"` is the mark for "done" on a task or a step; the square box selects or switches an option. A ring with one hairline
that fills with the accent, 16 px as `sm`, 18 px as `md`, Space and Enter. The name is required (`aria-label`, `aria-labelledby` or the
`id` of a visible label). Disabled it stays solid and pales. It is a control of its own: never put it inside a `ListRow` or another button.

`enterToggles` lets Enter toggle a square box too: filter values, the selection of a row, wherever the mark acts on its own. `round`
has it by default. Inside a `<form>` it never applies, for either shape: Enter belongs to the form there. Do not write an own
`onKeyDown` for this.
