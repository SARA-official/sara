export const LAGEBILD_SECTIONS = [
  'calendar',
  'tasks',
  'important_mail',
  'weekly_priorities',
  'completed',
  'background',
] as const
/** Forces one background rebuild when stored selection/count semantics change. */
export const BRIEFING_HINT_VIEW_VERSION = 2
export const START_SNAPSHOT_SECTIONS = [
  'start_continue',
  'start_workforce',
  'start_learnings',
  'start_context',
] as const
export type StartSnapshotSection = (typeof START_SNAPSHOT_SECTIONS)[number]
export const BRIEFING_BUILD_SECTIONS = [...LAGEBILD_SECTIONS, ...START_SNAPSHOT_SECTIONS] as const
export type BriefingBuildSection = (typeof BRIEFING_BUILD_SECTIONS)[number]
export const LAGEBILD_BUILD_SECTIONS = [...BRIEFING_BUILD_SECTIONS, 'today'] as const
export type LagebildBuildSection = (typeof LAGEBILD_BUILD_SECTIONS)[number]
export type LagebildSection = (typeof LAGEBILD_SECTIONS)[number]
export interface LagebildScope {
  tenantId: string
  userId: string
}
export interface LagebildPayload {
  inventory_scope?: string
  inventory?: {items:Array<Record<string,unknown>>;test_items:Array<Record<string,unknown>>;complete:boolean}
  expired_weekly_priorities?: Array<{ref:string;title:string;at:string;valid_until:string|null;is_test:boolean}>
  weekly_priorities?: {
    current_count: number
    last_expired: { title: string; valid_until: string; ref: string } | null
    href: string
  }
  background?: { total_count: number; withheld_count?: number; returned_count: number; remaining_count: number; from_at: string | null; through_at: string; href: string; continuation_token: string | null; reader: Record<string, unknown> }
  items: Array<Record<string, unknown>>
  collapsed_test_count: number
  /** Complete test access, explicitly collapsed by consumers, never silently discarded. */
  test_items: Array<Record<string, unknown>>
  source_refs: string[]
  limitations: string[]
  [key: string]: unknown
}
export interface LagebildSectionView {
  section: LagebildSection
  enabled?: boolean
  as_of: string | null
  stale_since: string | null
  state: 'pending' | 'ready' | 'stale' | 'unavailable'
  error: string | null
  source_refs: string[]
  data: LagebildPayload | null
}
export interface LagebildRead {
  starters?: BriefingStarter[]
  starter_status?: {state:'pending'|'ready'|'stale'|'unavailable';as_of:string|null;enabled?:boolean}
  configuration?: Record<string, unknown>
  hint_types?: Record<string, boolean>
  hints: LagebildPayload
  sections: LagebildSectionView[]
  /** Applied inclusive local horizon; the following day is an explicitly separate fringe. */
  horizon_days: number
  fringe_day: number
}
export interface BriefingStarter {
  id:string
  text:string
  reason_kind:string
  source_ref:string|null
}
