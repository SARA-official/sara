/** Public surface of the sources pane: the rail, its peek, and the dossier result card. */

export { SourcesRail, type SourcesRailProps, type SourcesRailEmptyReason } from './SourcesRail'
export { SourcePeek, type SourcePeekProps } from './SourcePeek'
export { Dossier, type DossierProps } from './Dossier'
export { GapPanel, type GapPanelItem, type GapPanelProps } from './GapPanel'
export type {
  DossierCoverage,
  DossierEvidenceLink,
  DossierFact,
  DossierGap,
  DossierSourceRef,
  DossierView,
} from './dossier-model'
export {
  SOURCE_KIND_FILTERS,
  SOURCE_PAGE_SIZE,
  SOURCE_PREFETCH_DISTANCE_PX,
  countSourceKinds,
  coverageGapSources,
  filterSourcesByKind,
  sourceKind,
  sourceKindIcon,
  type SourceKindCounts,
  type SourceKindFilter,
  type SourceKindKey,
} from './source-model'
