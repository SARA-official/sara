# PageHeader

The page title of a route: an `h1` in the `--sara-text-page-title-*` role, an optional description, an
`actions` slot and an optional `back` slot. It sets `data-sara-route-heading` (and `tabIndex={-1}`) on the
`h1`, which is the element `AppFrame` focuses after a route change.

- Desktop: title block left, actions at the right edge. Phone (max 767 px): actions drop below the title.
- `back` is a slot, not a router link: pass an iconOnly `Button` with `navigation.back` and an accessible
  name, or a link. Text is always passed in already translated.
- `as="h2"` exists only for surfaces that already own an `h1` (the gallery); then no focus target is set.
- One `PageHeader` per route. Not for section titles inside a page: use `SectionHeading`.
- Adoption is a separate wave; the work list is `PAGEHEADER-INVENTORY.md` in the evidence folder
  `ui-components-research-reverify-20261110`.

`leading` is the mark of a record (an `Avatar`, square for a company, or a logo) beside title and description, `titleAside` a `Badge`
right after the title.
