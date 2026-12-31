# MobileDrawer

The resizable phone drawer extracted from Chat history. Since 2026-12-29 (owner) it begins at the very
bottom of the screen and covers the phone footer; the home indicator's inset is its bottom padding, and
the mobile bar stays in sight above it. It owns the scrim, scroll lock, safe areas, focus, handle, snap
points and reduced-motion behavior; the consumer owns its content and controlled open state.

Outside and focus: a tap anywhere outside closes it, on the dimmed page and on the mobile bar alike.
Opening moves the focus into the drawer (unless a field inside has taken it), Tab stays inside, and what
lies behind is hidden from assistive technology; toasts are not, they stand above it. Closing gives the
focus back to where it was, unless the caller has put it elsewhere, and never into a text field, which
would bring the phone's keyboard back up. Menus and dialogs opened from inside keep their own focus.

Height: `fit="points"` (default) is the three heights of the shared handle. `fit="content"` is as high as
the children, up to the tallest point, and follows them when they change; the drawer scrolls them itself,
so they bring no scroller, and the handle only closes. The history list keeps its chosen point across
scope changes and restores it when the content-sized row menu closes.

The body is a flex column for a consumer-owned scroller (`data-sara-scroll`); optional header and
footer slots stay outside that scroller. `requestedPoint` can expand a search without overriding a
subsequent user choice. `onEscapeKeyDown` may prevent dismissal while an editor consumes Escape.
Visual viewport changes keep a focused control inside the drawer visible, including within forms.

Keyboard and status bar (2026-12-04 iPhone findings): the drawer tracks `visualViewport`
(height, offsetTop; resize and scroll). While an on-screen keyboard is open (layout viewport more
than 120 px taller than the visual one) the drawer's bottom edge sits on the visual viewport's
bottom edge, i.e. on the keyboard and its form accessory bar, and its height is capped to the
visual viewport less the top safe area and 24 px (`drawerGeometry`). Without a keyboard a panned
visual viewport still clamps the tallest point below the status bar (`drawerRoom`). A tap into an
unfocused text field focuses it with `focus({ preventScroll: true })`, and any document scroll
while the drawer is open is put back, so iOS has nothing to scroll. Real iOS behaviour can only be
confirmed on a phone. In standalone mode the sheet, scrim and probe share the large viewport
edge with AppFrame. A shorter fixed containing block on menu focus leaves their position intact.

## Reference geometry

Owner screenshot 2 and Demo-Hot, phone 390 × 844 with safe insets 59/34; desktop is outside this
phone pattern's use. Measurements below precede this extraction and must be remeasured on Demo.

| Element                    | Reference                    | Token / relationship                                                  |
| -------------------------- | ---------------------------- | --------------------------------------------------------------------- |
| Header bottom / scrim top  | y=111                        | `--sara-measure-mobile-bar` + top safe area                           |
| Drawer bottom              | y=844                        | bottom of the screen; padding `env(safe-area-inset-bottom)`           |
| Drawer horizontal edges    | x=0..390                     | viewport width                                                        |
| Medium point               | y=348, height 496            | 70% of available height, rounded by the shared handle                 |
| Compact / full points      | 40% / 100%                   | shared `useDrawerSnap`                                                |
| Full point top clearance   | 24px below header            | `--sara-space-6`                                                      |
| Top corner radius          | 20px                         | `--sara-radius-sheet`                                                 |
| Grip / typography          | existing Chat implementation | `DrawerHandle` and consumer content tokens                            |

The pre-extraction Demo baseline at 390 and 393 measured medium heights 436/442, compact 249/252,
full 623/631, and footer top 758/766 respectively (before the drawer covered the footer). Search expansion/reset, retained point on
reopen, drag, footer and scrim worked. The integrated extraction still requires its own Demo check.

Use `DrawerHeader` in the header slot. The grip and command row share a 64 px panel band.
The title can be a scope switcher. Actions come before the outermost 44 px close control.
The same header in a docked column remains 44 px high. The SideDrawer header belongs to its own 56 px
shell. `initialPoint` accepts a saved point or a former pixel height, resolved once to the nearest
point. Persist user choices via `onPointChange`. For a conversation, `expandOnKeyboard` requests
full height during keyboard use and restores the chosen point on dismissal. SplitLayout's existing
`data-sara-scroll-owner` regions participate in the same touch handling as `data-sara-scroll`.


## Forms, menus and navigation

For a scrolling form or action list pass `title` and `closeLabel`. The built-in header, description,
scroll area and final safe inset are shared. Use the header slot for custom actions and an independent
scroller when the content has its own fixed footer. The shared handle uses the translated navigation
labels unless explicit point labels are supplied. A contact or company form with `desktopDialogSize`
keeps the centred desktop presentation from 768 px.

`MobileDrawerCoordinator` selects a single open drawer per scope. Use a scope inside a task so its
property pickers can replace one another without dismissing the task. A change to `routeKey` closes
the drawer and hands focus to `getRouteFocusTarget`. Otherwise the connected opener or
`getReturnFocusTarget` gets focus. `preserveOnNavigation` keeps a conversation mounted.
