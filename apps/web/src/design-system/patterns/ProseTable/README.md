# ProseTable

The one table style of written text: SARA's chat answers (`MarkdownBody`) and notes (editor and preview).
Only class names, because notes build their HTML from Markdown.

`tableScroller` > `table` > `tableHeadCell` / `tableCell` > a box with `proseTableContentClass(text)`.
Full cell content, only the table scrolls sideways; on a phone no box, lines between and below the rows.
`bleedEnd` lets the swiped table reach the right screen edge of a page with 16 px edges.
