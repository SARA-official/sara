# InputDock

The docked input of a page. The chat and Today use the same one (decided 2026-12-29); the field in it is
the page's own (`Composer` in both).

On a phone (below 768 px) it sticks 16 px above the footer, or above the pill of a floating one, on a
ground that lets the page fade out. Whether the field is there or only its handle is decided by **where
the page stands**, never by the direction of a scroll:

| State of the page | Field |
| --- | --- |
| At rest (`rest`: `end`, or `both-ends` for a page that opens at its top), within 8 px | there |
| Scrolled away by the reader, more than 24 px in either direction | handle |
| Opened by hand | stays while scrolling, until the page rests again |
| Wiped away by hand | stays away, until the page rests again |
| Text or files in it (`holds`), or somebody writes in it | always there |
| The page moves by itself (`read(box, 'view')`, `viewMoves()`) | unchanged |
| Something long arrives that is to be read (`giveWay()`) | handle, unless it has to stay or the page rests |

Nothing is remembered across visits.

One registered number, `--input-dock-p` (0 there, 1 away), draws place, blur (up to 10 px), strength, ground
and handle: 280 ms by itself, or as the finger says. No layout box changes, so the page keeps its scroll range.
Away and at rest (`data-gone`) the field is not painted at all; the first moment of the way back paints it again.

The dock is two parts. The **root** sticks at the end of the page: field, ground, quiet line. The **layer** lies
exactly over it, but beside the scroller and not in it: handle and corner, so no scroll concerns them. It is
portalled into the parent of the nearest vertical scroller (`[data-sara-scroll-owner]`, else the nearest box that
scrolls) and measured when a size changes, never on a scroll. **That parent has to be positioned**
(`position: relative`), as `SplitLayout` and Today's pager are.

```tsx
const dock = useInputDock('end')
<InputDock dock={dock} holds={text !== ''} labels={{ show, hide }}>
  <Field data-input-dock-box="" />
</InputDock>
// onScroll of the page
dock.read(event.currentTarget)
```

- `data-input-dock-box` marks the visible box of the field: the handle is as tall and stands where it stands.
- `line`: one quiet line about the page's own work, above the field on a phone, below it elsewhere.
- `cornerRef`: the place 12 px above the field or its handle, at its right edge, on a phone on the axis of the
  footer's menu button (the chat's arrow stands there). A list with `role="listbox"` that hangs above the field
  covers it.
- Call `dock.reset()` when another conversation begins.
- The dock never scrolls the page. From 768 px on it only sticks to the bottom; its look there is the page's.
