# DrawerHandle and useDrawerSnap

The one handle of every resizable drawer (owner standard 2026-11-10). `DrawerHandle` is the markup
(role slider, 44 px hit area, 44 x 4 bar); `useDrawerSnap` is the gesture engine.

## Point mode (default)
`useDrawerSnap({ available, initial, points, requested, onClose, onPointChange })`: three points compact,
half, full. The hook returns `height`. Used by ChatHistorySheet. `points` narrows the offer to a subset
(the phone composer uses `['half', 'full']`): the handle steps, snaps and clamps within it and a pull below the
first closes. With a single point (`['full']`, a drawer as high as its content) the handle is a button: a tap, ArrowDown, Enter,
Space or a pull down closes the drawer, a smaller pull springs back.

## Stops mode
`useDrawerSnap({ available: 0, stops })` with `stops = { heights, index, currentHeight, onDragStart,
onDragFrame, onSettle }`. `heights` are ascending px (one per row in PhoneFooter), or a function read
at gesture time. The caller animates; the hook picks the stop (rubber band 0.35, 140 ms velocity
projection, flick 0.4 px/ms, a third of a stop commits, tap steps up and wraps, arrows, Home, End).
Render `<DrawerHandle snap label stopCount valueMin valueText />`.

Look is tokens only; the bar width and hover colour can be set with `--sara-drawer-handle-bar-inline`
and `--sara-drawer-handle-bar-hover`.

## Horizontal mode (side drawer)
`useDrawerSnap({ available: 0, axis: 'x', stops })` with stops in px WIDTH. Sign convention: the
drawer is anchored on the right edge and grows to the left; the pointer is `clientX`; pull =
`startX - clientX`, so a pull to the left is positive and makes the drawer wider (on the y axis pull =
`startY - clientY`, up is taller; the engine only ever sees "pull, positive = larger"). Same
constants and rules as the y axis. Keys on x: ArrowLeft wider, ArrowRight narrower, Home narrowest, End
widest. `onDragFrame`, `onSettle` and `currentHeight` carry widths on x. Point mode ignores `axis`.
Render `<DrawerHandle snap label stopCount orientation="horizontal" />` (16 px strip, 4 x 40 grip,
`aria-orientation="horizontal"`, `ew-resize`). `SideDrawer` is the one consumer today.
