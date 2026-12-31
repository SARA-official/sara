# TopHeader

`TopHeader` is the prop-driven 44px Calm Amber command bar. It has no API, provider, permission, or
route logic. DOM order matches the visible left-to-right order: sidebar, new conversation, search,
clock, breadcrumb/title, optional meeting, quiet mode, optional live activity, notifications.

Workspace switching and hat context intentionally do not belong here; `GlobalNavigation` owns them
as separate states. Long document/activity copy truncates visually while retaining `title` or an
accessible label.

The notification bell never navigates. It is a `Popover` trigger: it opens and closes the panel the
caller passes as `notificationPanel`, with the open state controlled through `notificationsOpen` /
`onNotificationsOpenChange` so a row that navigates can close it. Outside press, Escape and a second
press of the bell close it and return focus to the bell.

Every icon button in the bar — the shell's own, the bell, and whatever a route portals into the
action slot — shares one box: 28px square, 8px radius, 15px glyph, no border. Hover, pressed and
open fill only that box. The 44px hit target is an invisible `::after` around it, and the button's
inline margin reserves the same room, so targets never overlap. The rule is two class names deep
(`.root .iconButton`, `.root .routeActions > *`) so it out-ranks both the ghost `Button` and the
Popover primitive's default bordered trigger chrome without a per-button override.


## Reusable header icon action

`HeaderIconButton` is the same helper TopHeader already renders, now exported with
`HeaderIconButtonProps`. It keeps its existing accessible label/title, pressed/expanded semantics,
28px token visual box, 8px token radius and invisible 44px hit target. Its standalone selector uses
the same declaration groups and geometry variables; TopHeader markup, old selectors and visual
values remain unchanged. Use the standalone preview in `/design-system` for new header actions.
