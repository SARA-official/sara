# AppFrame

`AppFrame` is the route-agnostic shell foundation. It owns viewport geometry and slots, not route
selection or authorization.

- `navigationMode="auto"` opens the sidebar at `>=1440px`, collapses it from `768–1439px`, and lets
  the integration layer override that behavior with `open` or `collapsed` after a user action.
- Below `768px`, the desktop navigation and command bar yield to the typed mobile slots.
- The frame never scrolls. A selected layout component owns every scroll region below `main`.
- `mobileNavigationFloating` says that the phone footer has no bar of its own (`LiquidFooter`). Below `768px`
  the workspace then also takes the footer's row and `main` keeps that height free as padding, so a route
  that does nothing still ends above the footer. `main` publishes the height as `--sara-footer-underlap`:
  a scroll region that fills `main` runs on behind the footer with
  `height: calc(100% + U); margin-block-end: calc(-1 * U); padding-block-end: U` (`U` being that variable,
  `0px` everywhere else). The padding brings the last row, and everything that sticks to the bottom, above
  the footer. `DocumentLayout`, `WorkspaceLayout`, `SplitLayout` and the shell's compatibility scroller do
  this already. Nothing inside such a region may have a `z-index` above `--sara-z-sticky`, or it would
  cover the footer.
- A page that does not stand on the canvas names its ground with `data-sara-page-ground="surface"`, and the
  footer's fade takes that colour.
- `navigationKey` is an opaque stable route identity supplied by integration. A changed key closes
  an open dialog, focuses `[data-sara-route-heading]` or `main`, and publishes the supplied translated
  `routeAnnouncement`. An unchanged key is a no-op.
- Skip, main, navigation, and announcement copy is prop-driven so this owned directory does not
  invent or own catalogue keys.
- Route transitions may supply `onBeforeNavigation` to close controlled overlays before focus moves;
  native dialogs and Escape-aware overlays are also dismissed by the frame.
- The frame deliberately exposes no `style` or `className` escape hatch. Route geometry belongs to
  one of the four layout contracts, not to route-local overflow or height overrides.

The current `/admin/*` bypass remains in `RootExperienceBoundary`; 5A intentionally builds alongside
the legacy shell and does not change that boundary. Public-barrel export and preview-route attachment
belong to integration because neither path is in 5A ownership.
