# ChipCombobox

Multi-select combobox with the chips inside the field, for recipients (To, Cc, Bcc) and any other
"pick several people" input. `Combobox` stays the choice for single and button-style pickers; it cannot
type inline next to chips, which is why this exists.

Controlled and presentational: the consumer runs the search (`options`, `inputValue`, `loading`,
`errorMessage`; `loading` only holds back the empty message, no spinner or text is shown while searching) and owns the chips (`chips`, `onAdd`, `onRemove`). The list opens once the text has
`minChars` characters (default 1; the consumer passes its own named constant).

Keys: ArrowUp/ArrowDown move, Enter picks the active row (or adds valid typed text via `parseText`),
comma and semicolon add valid typed text, blur adds valid typed text, Backspace on an empty input removes
the last chip, Escape closes an open list (the key is consumed only then). Chips carry no status glyph. Chosen values are hidden from the list. A click on a row never blurs the input.

All copy is caller-owned. Tokens only; the popover is the shared `Popover` (non-modal, focus stays in the input).

`appearance="boxed"` draws the frame of a form field. `suggestions={false}` makes it a plain text box for free words.
