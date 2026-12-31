# SearchField

Controlled search input with the owner's rules, taken from the chat rail sheet search and the phone
footer search.

- Focus shows by `--sara-color-border-focus` on the border, `outline: 0`, no ring.
- 40 px high with 16 px type on touch (`pointer: coarse`), 32 px on desktop.
- Placeholder, search icon and clear mark use `--sara-color-text-muted` like the placeholder of `Input` (at least 4.5:1).
- Native `::-webkit-search-cancel-button` hidden; own clear button (`action.close`), with
  `onMouseDown` preventDefault and a refocus of the field. The button has a 44 px target.
- Props: `value`, `onChange(value)`, `clearLabel`, `placeholder` (also the accessible name unless
  `aria-label` is given), optional `onSubmit(value)` on Enter. Native input props pass through.
- Adoption sketch for the two existing sites: see PKG-B.md. They are not retargeted here.
- `loading` (with optional `loadingLabel`): the leading search icon is replaced by `status.running`
  in the same 16 px box, so nothing shifts. It turns once per `--sara-motion-spinner` (900 ms) with
  `--sara-ease-spinner` (linear); the input gets `aria-busy`, and `loadingLabel` becomes a visually
  hidden `role="status"` text. Under `prefers-reduced-motion: reduce` (or `data-reduced-motion=always`)
  it does not rotate: the same icon pulses its opacity (1 to 0.35, `--sara-motion-pulse`, 1600 ms).
- `textSize="label"`: 12.5 px with a mouse, for a field above rows of that size (chat rail). Default 11.5 px, touch always 16 px.
