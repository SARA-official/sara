# NavigationDrawer

`NavigationDrawer` is the mobile side drawer: a full-height panel that slides in from the leading
edge over the current surface. It is the side counterpart to `MobileDrawer`, not a replacement — a
bottom sheet is the right shape for a short list of commands, and a side drawer is the right shape
for a long, scrollable, searchable list that wants the full height of the screen.

It wraps the accepted `Sheet` primitive with `side="left"`, so scrim, Escape dismissal, focus trap
and focus return to the control that opened it are the primitive's, not a second implementation.
The box is `min(85vw, 320px)`: the strip of the surface left visible is what tells the reader this
is a layer over the page rather than a new page, and the cap keeps a large phone from getting a
drawer wider than the sidebar it stands in for. Only the trailing corners are rounded, because the
leading edge is flush with the screen.

It owns no content. The caller passes the list — on the chat surface that is
`NavigationContextSection`, the same component the desktop sidebar renders — and the drawer passes
back only `onOpenChange`. Supply `routeKey` to close it when a navigation inside it lands.

Its first consumer is the chat surface's history control in the mobile bar's leading slot
(`MobileBar`'s `leading` prop).
