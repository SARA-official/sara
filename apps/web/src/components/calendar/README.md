# apps/web/src/components/calendar

The `/calendar` surface. SARA's own implementation: no third-party calendar library.

## Surfaces

- `CalendarClient.tsx`: the route client. It loads settings, calendars and events through
  `calendarAPI`, keeps `view` and `date` in the URL, and picks the surface per viewport.
  Desktop offers month, week and day. At 768 px and below it offers agenda, day, three days and
  month.
- `CalendarHeader.tsx`: navigation, the date jump, the view switch, calendars, settings, refresh
  and create. On a phone it is two rows with 44 px targets.
- `TimeGrid.tsx`: day, three-day and week time grid. It has a sticky day header and all-day row,
  overlap lanes and the now line. Pointer drag moves an event and the bottom handle resizes it,
  both snapped to 15 minutes. On touch, a long press starts the drag. A press on an empty slot
  creates an event, and a drag there creates the dragged span. Alt plus the arrow keys moves an
  event and Alt+Shift resizes it.
- `MonthGrid.tsx`: the month in whole weeks, with "+N more" opening the full day. It becomes
  44 px date buttons with dots on a phone.
- `AgendaList.tsx`: a day-grouped list with sticky day headers. Used for the phone agenda, the
  phone month's selected day and the desktop day side panel.
- `use-calendar-format.ts`: locale-aware labels from the `calendar` catalogue, the minute clock,
  swipe and trackpad paging, and the `--cal-accent` style hook.

Dialogs and panels:

- `EventFormDialog.tsx`: one form for both create and edit, with the same payload as before.
- `DeleteEventDialog.tsx`: the one confirmation before an event is deleted.
- `calendar-panels.module.css`: placement and type roles of these panels; controls stay canonical.
- `EventDetailView.tsx`: the detail sheet and the inline panel used in the desktop day view.
- `CalendarSettingsSheet.tsx` and `CalendarSelectorPanel.tsx`.

The folder is enrolled in `scripts/migrated-directories.json`, so `check:all` enforces messages,
tokens, `SaraIcon` and the design-system boundaries here.

Styles live in `src/design-system/adapters/calendar/index.css` and use tokens only. Grid geometry
lives in `src/lib/calendar/grid-math.ts`. Tests are in `__tests__/`.
