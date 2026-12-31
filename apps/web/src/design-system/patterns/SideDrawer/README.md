# SideDrawer

Right-anchored drawer of the contact e-mail composer (handoff `docs/design/contact-email-composer-2026-11-11.md`, section 3). Presentational: no data, no Esc handling, no focus management (the consumer owns them).

## Props in short

`open`, `onOpenChange`, `label`, `title`, `actions`, `children`, `dock` (docked between the body and the footer, never scrolls), `footer`, `handleLabel`, `stopLabels`.
`stops` (array of `{ id, width }` or a function of the available width; default `defaultSideDrawerStops`), `stop` and `onStopChange` (controlled by id, uncontrolled without `stop`).
`mode`: `'docked'`, `'overlay'` or `'auto'` (default). Auto rule: docked only if `availableWidth - drawerWidth >= pushMinPage` (default 700), else overlay. The full stop is therefore always an overlay.
`availableWidth`: the room right of the sidebar (default `window.innerWidth`). `top`: default the 44 px app top bar token.
`layer`: `'content'` (default) or `'window'`. `'window'` covers the whole viewport height above the app top bar (`top` defaults to 0, layer `--sara-z-overlay` + 1), never docks (no `--sara-side-drawer-width` push, the page keeps its full width at every stop) and shows the scrim only at the full stop. The composer uses it.
`headerTone`: `'default'` or `'panel'` (header band in `--sara-color-bg-panel`, the app navigation colour; the composer uses it). The hairline under the header stays.
`minimized`, `minimizedTitle`, `minimizedSubtitle`, `onRestore`, `restoreLabel`, `closeLabel`: the bottom right bar (340 x 46).
`onMinimize` is called when the scrim is clicked (overlay); the consumer decides to minimise.

## Numbers

Standard width clamp(500, 40 % of available, 600), wide clamp(680, 58 %, 860), full = available. Enter 220 ms translateX(16px) and fade, width transition 240 ms ease-standard, no transition while dragging, motion tokens go to 0 under reduced motion. Layer `--sara-z-overlay` + 1 (scrim at `--sara-z-overlay`), shadow `--sara-shadow-side-drawer` (`-full` at the full stop).

## Page push

Docked: the page must make room. Two ways, both always in sync: the CSS variable `--sara-side-drawer-width` on `documentElement` (px, `0px` when closed, minimised, overlay), e.g. `main { padding-right: var(--sara-side-drawer-width, 0px); transition: padding-right 240ms; }`, or `onWidthChange(pushWidth, mode)`. The page follows after release (the committed stop), not while dragging. `rootVariable={false}` turns the variable off (the gallery preview does).

## Resize

The 16 px strip on the inner edge is `DrawerHandle orientation="horizontal"` driven by `useDrawerSnap({ axis: 'x', stops })`: rubber band 0.35, velocity over 8 samples projected 140 ms, a third of a stop commits, flick 0.4 px/ms, tap steps standard, wide, full and wraps. Keys: ArrowLeft wider, ArrowRight narrower, Home narrowest, End widest. Sign convention (x axis): the drawer grows to the left, pull = startX - clientX, positive is wider; see `DrawerHandle/README.md`.

## Phone (under 760 px viewport width)

SideDrawer does not draw a sheet. Under `phoneBreakpoint` (default 760) it renders the `phone` prop instead (nothing if absent). Pass the existing phone sheet pattern with the same body there, for example `phone={<MobileDrawer ...>{body}</MobileDrawer>}` with `DrawerHandle` (point mode, three stops 40/70/100 %, pull below the smallest minimises) as in ChatHistorySheet. Build the body once and hand it to both.

## Tokens added (canon-g)

`--sara-measure-side-drawer-header` 56px, `--sara-measure-side-drawer-minimized-inline` 340px, `--sara-measure-side-drawer-minimized-block` 46px (measures.css); `--sara-motion-side-drawer-enter` 220ms, `--sara-motion-side-drawer-width` 240ms (motion.css, zeroed under reduced motion); `--sara-side-drawer-scrim` light 10 %, dark 36 % (overlays.css).

## windowScrim (2026-12-04)

On `layer="window"` the scrim, and with it click-outside-to-close, shows only at the full stop by default (`windowScrim="full"`, the composer keeps the page usable). `windowScrim="always"` shows it at every stop: used by the task detail drawer, which closes when the reader clicks outside (decided 2026-12-04).
