# Switch

Token-styled Radix switch with a 44×44 CSS-pixel interaction target around a smaller track.

- The native Radix `switch` role and `aria-checked` state expose on/off to assistive technology.
- Checked state changes thumb position and adds a check shape, so state is not color-only.
- `invalid` sets `aria-invalid`, a double border, and a semantic shape marker.
- `loading` wins over `disabled` visually and makes the control non-interactive.

The jsdom accessibility test verifies semantic proxies for focus and target size. Actual painted size,
focus contrast, and pointer hit area remain real-browser checks for milestone 4B.

The on/off treatment comes from the Calm Amber design source (`components/core/Switch.prompt.md`):
on is an `--action-accent` track with a white knob; off is a `--border-control` track with a
`--surface-note` knob; the only transition is 140ms on the knob. Those four values map exactly onto
`--sara-color-action-primary`, `--sara-color-action-primary-text`, `--sara-color-border-default`
and `--sara-color-bg-surface-subtle`. The off track is a **fill**, not an outline — the border is
kept at the fill colour only so `invalid` (double) and `disabled` (dashed) have a shape to draw.

Measured contrast of the off state is 1.35:1 track-vs-surface and 1.30:1 knob-vs-track, which is
below the 3:1 that non-text UI components are audited against. That shortfall is inherited from the
design source, not from this implementation; see the technical-debt register.

`flush` takes only the painted control into the layout: it lines up with the text edge and the row does not grow by the
44 px hit area, which stays. Use it in forms and settings rows; leave at least 24 px between two flush controls above each other.
