# apps/web/src/lib/calendar

Calendar helpers that do not render anything.

- `grid-math.ts`: time-grid geometry. It covers 15-minute snapping, move, resize and create
  ranges, placement inside a day, overlap lanes, the now-line offset, editability, per-day
  segments and locale time formatting.
- `presentation.ts`: event dates, day keys and per-day segments, calendar accents, and date input
  values.
- `date-math.ts`, `view-state.ts` and `types.ts`: date arithmetic and view ranges (`moveAnchorDate`).
- `index.ts`: re-exports everything except `grid-math`, which is imported directly.

Tests are in `__tests__/`.
