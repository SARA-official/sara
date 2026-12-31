# FilePicker

The canonical file picker (DAM files plus upload) for the mail composer first, later chat and notes.
Presentational and data-agnostic: it shows what it gets, reports what the user did, never fetches.
Spec: `docs/design/contact-email-composer-2026-11-11.md` section 6.

```tsx
<FilePicker
  layout="layer" onBack={close}
  sections={[{ id: 'contact', label: 'Für diesen Kontakt', items }, ...]}  // or items={flat}
  selectedIds={ids} onToggle={toggle}
  query={q} onQueryChange={setQ} placeholder="4.519 Dateien durchsuchen"
  filters={[{ value: 'all', label: 'Alle' }, ...]} filter={f} onFilterChange={setF}
  hasMore={hasMore} loading={loading} onLoadMore={next}
  onUpload={async (files) => newItems}      // resolves with the created item(s)
  accept=".olm,.pst" multiple={false}      // optional native picker hints; validate dropped files too
  doneDisabled={!selectedIds.length} doneLoading={submitting}  // optional consumer-controlled completion state
  maxTotalBytes={25 * 1024 * 1024} onDone={done}
  formatMeta={(i) => `${i.ext.toUpperCase()}, ${size(i)}, ${age(i)}`}
  labels={{ ... }}                           // all copy, including tray(count, bytes, max)
/>
```

## Rules

- Search, type filter, sections and paging are the consumer's (server side). The pattern never
  filters or sorts. The search field is the `SearchField` primitive (clear X inside, focus by border).
- `layer`: back arrow header (`onBack`, `labels.title`), no close X. `column`: no header, full width
  right column. The root fills its parent height; give the parent a height.
- Rows: 52 px (56 px on touch), 32 px type tile with the extension (or `thumbnailUrl`), one line title
  with ellipsis, meta from `formatMeta`, a checkbox drawn like the Checkbox primitive (the row is the
  control: `role="checkbox"`, `aria-checked`). Arrow keys, Home, End, PageUp/Down move focus (roving).
- Windowed: fixed heights (row and section header, read from CSS so touch changes them), so 5,000
  rows render about twenty nodes.
- Infinite scroll: `onLoadMore` fires 160 px before the end while `hasMore && !loading`, once per
  list length. Loading shows skeleton rows. No "Loading" text, no page numbers.
- Upload: dashed drop row (click or drop, 44 px). While it runs one skeleton row shows; the resolved
  item(s) appear in a section `labels.uploaded` at the top and `onToggle` selects them once.
- Tray: `labels.tray(count, bytes, max)`, a meter (`role="meter"`), turns danger over the limit,
  "Fertig" calls `onDone`. Bytes come from the loaded items; pass `selectedTotalBytes` when selected
  files may be outside the loaded pages.
- Empty: `StateNotice` (`empty`, or `filteredEmpty` with a query or filter).
- Tokens only; works in every theme preset and density.

Not here: any API call, the provider limit, mapping Core fields. The build lane wires data.
