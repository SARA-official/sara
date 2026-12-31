# RichTextToolbar

An editor-agnostic formatting toolbar. It renders state it is given and reports commands; it knows
nothing about Tiptap (or any editor). A Tiptap editor will drive it later, see "Wiring Tiptap".
Presentational only: no data, no Core calls, no editor import. All copy is passed in as `copy`.

## Props

| Prop | Meaning |
|---|---|
| `state` | Which commands are active: `bold italic underline strike bulletList orderedList alignLeft alignCenter alignRight alignJustify`, `block` (`paragraph h1 h2 h3`), `link`, `canUndo`, `canRedo`. Missing means off. |
| `onCommand(name, value?)` | Called for every command except the link row. `block` carries the block as `value`. |
| `copy` | Every label, including the select options and `unavailable` (tooltip of items not yet wired). |
| `density` | `compact` (narrow drawer): B I U S, block select, lists, link, more, undo redo. `wide`: adds align x4 and indent x2 inline. `touch`: one horizontally scrolling row, everything inline, 44 px bar and 40 px buttons, More opens upward. |
| `features` | Group flags `format block lists align indent link history more`; `false` hides the group (and its separator). |
| `shortcuts` | Shortcut text per command, for example `{ bold: 'Cmd/Ctrl+B' }`, appended to the tooltip (`title`) as text. |
| `implemented` | Which More items are wired. Default: `horizontalRule` and `clearFormatting`. The rest render disabled (`aria-disabled`, still focusable) with the `copy.unavailable` tooltip. |
| `sticky` | `position: sticky` at the top of the scroll container. |
| `linkOpen`, `onLinkOpenChange`, `linkUrl`, `onApplyLink(url)`, `onRemoveLink` | The link row is controlled by the host. The link button only calls `onLinkOpenChange(!linkOpen)`. `linkUrl` seeds the field each time the row opens; "Remove link" shows only while `state.link` is true. |
| `popoverSide` | `below` (default) or `above` (default in touch). |

Numbers: bar 36 px, buttons 28 px; touch 44 and 40. One row, never wraps. Sizes come from the
`--sara-control-height-*` tokens. Everything is tokens, so every theme preset and density works.

## Behaviour contract for the editor wiring

1. **Selection stays in the editor.** The toolbar calls `preventDefault()` on `mousedown` for every
   control except the link field and the block select. So clicking a button never blurs the editor or
   collapses its selection. The host must not undo this (no `onMouseDown` that focuses something else).
2. **Keyboard activation moves focus to the button.** After `onCommand` the host should call
   `editor.chain().focus()...run()`, which Tiptap does by default, so focus returns to the text.
3. **The link row is a text field and takes focus.** It opens through the host (`linkOpen`); the host
   should remember the selection before opening and, in `onApplyLink`, run
   `editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run()`. Cancel and Escape call
   `onLinkOpenChange(false)`; the host refocuses the editor.
4. **Roving tabindex.** The bar is `role="toolbar"`, one tab stop. Left and Right (and Home and End)
   move between controls; Up and Down change the block select. Disabled undo or redo are skipped.
5. **More popover.** Opens under (or above) its button, absolutely positioned, so nothing shifts. It
   closes on a click outside, on Escape (focus returns to the More button) and after a command. Arrow
   keys move inside it.
6. **Toggle buttons use `aria-pressed`**; the link and More buttons use `aria-expanded`.

## Wiring Tiptap

Not in the product yet (Tiptap is not a dependency). This is the mapping the build lane uses.

| Command (`onCommand` name) | Tiptap extension | Editor call | `state` field |
|---|---|---|---|
| `bold`, `italic`, `strike` | StarterKit (Bold, Italic, Strike) | `toggleBold()`, `toggleItalic()`, `toggleStrike()` | `editor.isActive('bold')` ... |
| `underline` | Underline | `toggleUnderline()` | `isActive('underline')` |
| `bulletList`, `orderedList` | StarterKit (BulletList, OrderedList, ListItem) | `toggleBulletList()`, `toggleOrderedList()` | `isActive('bulletList')` ... |
| `block` (`paragraph`, `h1`, `h2`, `h3`) | StarterKit (Paragraph, Heading with `levels: [1,2,3]`) | `setParagraph()` or `toggleHeading({ level })` | `block` from `isActive('heading', { level })` |
| `alignLeft`, `alignCenter`, `alignRight`, `alignJustify` | TextAlign (`types: ['heading','paragraph']`) | `setTextAlign('left' \| 'center' \| 'right' \| 'justify')` | `isActive({ textAlign })` |
| `indent`, `outdent` | no stock extension: `sinkListItem`/`liftListItem` inside lists, a small custom Indent extension (margin step) for paragraphs | `sinkListItem('listItem')`, `liftListItem('listItem')` | none |
| link (row, not `onCommand`) | Link (`openOnClick: false`, `autolink: true`) | `setLink({ href })`, `unsetLink()` | `isActive('link')`, `getAttributes('link').href` for `linkUrl` |
| `undo`, `redo` | StarterKit (History) | `undo()`, `redo()` | `canUndo` and `canRedo` from `can().undo()` and `can().redo()` |
| `horizontalRule` | StarterKit (HorizontalRule) | `setHorizontalRule()` | none |
| `clearFormatting` | StarterKit | `unsetAllMarks().clearNodes()` | none |
| `fontFamily` | TextStyle + FontFamily | `setFontFamily(value)`, `unsetFontFamily()` | none |
| `fontSize` | TextStyle + a small FontSize extension (TextStyle attribute) | custom `setFontSize(value)` | none |
| `textColor` | TextStyle + Color | `setColor(value)`, `unsetColor()` | none |
| `highlight` | Highlight (`multicolor: true`) | `toggleHighlight({ color })` | none |
| `table` | Table, TableRow, TableHeader, TableCell | `insertTable({ rows, cols, withHeaderRow })` | none |
| `image` | Image (`inline: true`, `allowBase64: false`) | `setImage({ src })`, source from the FilePicker | none |

Notes for the wiring: derive `state` from `editor.isActive(...)` in one `useEditorState` selector so the
toolbar re-renders only when a flag changes. Set `implemented` as each More item is built, and pass
`features` to hide groups the surface does not allow. Pasting from Word, Outlook, web and Excel is the
editor's job (clipboard parsing), not the toolbar's.

## Preview

The gallery preview drives the toolbar with a plain `contenteditable` and `document.execCommand`,
only inside `RichTextToolbar.preview.tsx`. That stand-in implements the basic commands and the link row;
it is not a model for the product editor.

## Icons

All glyphs resolve through `SaraIcon`. The `editor.*` names live in `icons/icon-registry.editor.ts`,
the sixth registry file (one file per domain); `action.more` is reused for the More button.

`appearance="plain"` draws the bar as a flat row: a hairline above and below across the full width, the
buttons inset by one content step (`--sara-space-4`). The composer uses it so the bar lines up with its field rows.
