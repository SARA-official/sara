# PreviewRow

The row of a list of messages or notes, used by Mail (`EmailListRows`) and by Notes on the phone.
`PreviewList` boxes the rows; `PreviewRow` draws the unread dot gutter, the heading line with
`PreviewRowMark`s and the date, an optional subject and up to two preview lines, with inset dividers.
On a phone it keeps the type floor of 16 and 14 px. A list without unread dots sets `unreadGutter={false}`:
text and dividers then stand 16 px from both edges.

Inside a `role="listbox"` give each row `role="option"`. Alone, set `pressable`: the row is then a
button (Enter and Space click it) without text selection on press and hold.
