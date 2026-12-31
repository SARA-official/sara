# Progress

`Progress` requires visible localized `label` and `statusText`; the bar is never the only state cue.
Pass `value`, `min`, and `max` for determinate work, or omit `value` for indeterminate work. The
indeterminate indicator uses `--sara-motion-spinner` and stops under reduced motion while its text
continues to identify the state.

`visuallyHiddenHeader` draws only the bar, for a row that already prints label and state.
