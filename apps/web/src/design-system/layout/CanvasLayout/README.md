# CanvasLayout

`CanvasLayout` reserves the primary surface for feature-owned pan and zoom while an optional
inspector receives its own vertical scroll region. The layout forwards pointer and wheel input but
does not own feature state or impose a pan-and-zoom implementation.

All accessible labels are required typed props. Callers pass resolved English or German messages
and must not add nested full-height scroll owners.

```tsx
<CanvasLayout
  canvas={<WorkflowGraph />}
  inspector={<SelectionInspector />}
  canvasLabel={messages.canvasRegion}
  inspectorLabel={messages.inspectorRegion}
  onCanvasWheel={handleCanvasWheel}
  onCanvasPointerDown={handleCanvasPointerDown}
  onCanvasKeyDown={handleCanvasKeyDown}
/>
```
