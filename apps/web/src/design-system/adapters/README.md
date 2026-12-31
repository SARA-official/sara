# Design-system adapters

These styles isolate global integration seams that cannot be expressed through route-local components.

- `calendar/` owns the calendar shell, header, time grid, month grid and agenda styles (tokens only).
- `email-preview/` owns sanitized email-document presentation and email-list layout helpers.
- `chat-motion/` owns legacy chat color utilities and shared chat/toast motion primitives.
- `scrollbars/` owns opt-in scrollbar utilities.

Keep new component and route styling colocated with its owner. Add global adapter CSS only when a third-party DOM contract, rendered document boundary, or cross-route browser primitive makes local styling impractical. Preserve third-party selector specificity and required `!important` declarations when moving existing rules.
