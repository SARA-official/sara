# Stepper

`Stepper` draws one run's steps as a strip: a 3px bar over an 11px name per step, four equal
columns by default (`--sara-stepper-columns` follows `steps.length`). It is a status, not a
control — nothing is clicked, and the surface owns every word: `label` names the strip, each step
carries its own `label` and, for a reader who cannot see the bar's colour, its `stateLabel`.

States are `done | current | pending | failed`. The current step carries `aria-current="step"`;
every step is keyboard-reachable (`tabindex="0"`, visible focus ring), because a background run's
progress is otherwise unreachable without a pointer.

Added for SPEC chat-media-tools 2026-10-09 §4(b) / build plan T9. The dummy has no failed step, so
`failed` takes the palette's danger border token and is recorded as "no reference value" wherever
the strip is measured.
