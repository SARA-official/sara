/** Contacts v2 presentation state only. API/domain contracts live outside this module. */
export type ContactTabKey = 'overview' | 'dossier' | 'communication' | 'relationships' | 'data'

export type ContactsViewKey =
  | 'all'
  | 'favourites'
  | 'frequent'
  | 'waiting-us'
  | 'waiting-them'
  | 'quiet'
  | 'open-work'
  | 'last-inbound'
  | 'last-outbound'
  | 'historical-no-reply'
  | 'unmatched'
  | 'merge'
  | 'trash'
  | 'label'

export type UiFeatureAvailability =
  | 'planned'
  | 'implementing'
  | 'ready'
  | 'degraded'
  | 'disabled'
  | 'forbidden'

export type UiBinding = 'unbound' | 'bound'
export type UiDataQuality = 'complete' | 'partial' | 'unknown'
export type UiFreshness = 'current' | 'stale' | 'rebuilding'
export type UiRequestPhase = 'idle' | 'loading' | 'success' | 'error'
export type UiResultState = 'undetermined' | 'nonempty' | 'empty'
export type ContactsViewport = 'desktop' | 'mobile'
export type ContactsColumnSet = 'details' | 'relationships'

/** The renderer receives each axis separately; it must not infer one from another. */
export interface ContactSlotUiState {
  availability: UiFeatureAvailability
  binding: UiBinding
  quality: UiDataQuality
  /** Null means no source has established a freshness claim for this slot. */
  freshness: UiFreshness | null
  request: UiRequestPhase
  result: UiResultState
}

export interface ContactsListUiState {
  viewport: ContactsViewport
  view: ContactsViewKey
  columnSet: ContactsColumnSet
  railOpen: boolean
  railPinned: boolean
  filterSheetOpen: boolean
  peekContactId: string | null
  selectedContactIds: readonly string[]
  list: ContactSlotUiState
}

export interface ContactDetailUiState {
  viewport: ContactsViewport
  tab: ContactTabKey
  activeChapter: string | null
  activeSection: string | null
  sourcePeekOpen: boolean
  editDialogOpen: boolean
  tabs: Readonly<Record<ContactTabKey, ContactSlotUiState>>
}
