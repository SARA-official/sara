# SplitLayout

`SplitLayout` provides independent primary and secondary scroll regions. At 1440px and wider the
secondary pane participates in the grid. From 768px through 1439px it overlays the primary pane.
Below 768px it composes the modal `Sheet` primitive with focus trapping, focus restoration, and the
frozen bottom-sheet radius, scrim, and height tokens.

All accessible copy is supplied through typed props so callers can pass already-resolved English or
German messages. The component owns responsive geometry and overflow; routes must not add competing
full-height scroll containers.

```tsx
<SplitLayout
  primary={<Record />}
  secondary={<Sources />}
  primaryLabel={messages.primaryRegion}
  secondaryLabel={messages.sourcesRegion}
  secondaryOpen={sourcesOpen}
  closeSecondaryLabel={messages.closeSources}
  onSecondaryClose={() => setSourcesOpen(false)}
/>
```
