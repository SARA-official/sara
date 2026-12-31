# MobileSelectSheet

The canonical phone selection (decided 2026-12-04): every phone choice that is not a small dropdown
uses it. It is the chat history sheet (`components/layout/ChatHistorySheet.tsx`) made generic:
`MobileDrawer` with the shared `DrawerHandle`, the shared DrawerHeader, a grouped list straight on the
sheet (no inner bordered box), quiet action rows at the end, and the canonical `SearchField` pinned
at the bottom, where the thumb is and where the list stays visible above it and the keyboard.

- Groups: uppercase label with the count of the rows it shows; a group without matches disappears.
- Rows: label, optional leading icon, optional `meta` on the right (a count), the check and the
  selection surface on `selectedId`.
- Search: filters label and `keywords` (every word must occur); a non-empty search asks the drawer
  for its tallest point, as the chat sheet does; closing clears it.
- Keyboard and screen readers: the field is a `combobox` that controls the `listbox`; arrow keys
  move `aria-activedescendant`, Enter picks (the first match is under Enter while typing), Escape
  closes. Rows are `option`s with `aria-selected`; groups are labelled `group`s.
- Closes after a pick or an action unless `closeOnSelect={false}`.

| Part         | Value (same as the chat history sheet)                                                   |
| ------------ | ---------------------------------------------------------------------------------------- |
| Header row   | 64 px including the grip, title inset 16, close button at the end                        |
| List         | padding 4 8 12, own scroller (`data-sara-scroll`), thin scrollbar                       |
| Group header | 28 px, 8 px above, padding 0 4 0 12, label label/700 0.08em uppercase muted, count in label size  |
| Row          | 38 px, padding 0 12, radius 10, gap 8, label 15/400 (600 when selected), meta 13 tabular |
| Selected     | `--sara-color-selection-bg`, check `action.approve` in `--sara-color-action-primary`     |
| Search block | padding 8 8 4, hairline above; `SearchField` 40 px with 16 px type on touch            |
