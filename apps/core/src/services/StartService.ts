import { notInProjectInbox } from './work/orderRules'
import { timeLogolytics, withLogolyticsSourceRevision } from '../observability/logolytics'
import { readLearningEvidencePage } from '../db/repositories/atomicUnitSmallLists'
import { readLearningUnitSubject } from '../db/repositories/atomicUnitLookups'
import { calendarEventActiveSql } from './CalendarOwnerSettings'
import { applyTestObjectMarkers } from './TestObjectMarkerService'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { loadOpenTaskHumanQuestions } from './TaskWaitRecipient'
import { LagebildService } from './lagebild/LagebildService'
import { readLazyStartLearnings } from './lagebild/LazyStartLearnings'
import {
  START_SNAPSHOT_SECTIONS,
  type StartSnapshotSection,
  type LagebildScope,
  type LagebildPayload,
  type LagebildRead,
} from './lagebild/types'
import { createHash, randomUUID } from 'crypto'
import { KnowledgePreferenceService } from './atomic-units/KnowledgePreferenceService'
import { getDatabase, type Database } from '../config/database'
import { sql, type Kysely } from 'kysely'
import { OperationError } from '../utils/errors'
import { tenantVisibleKnowledgeRecordSql } from './KnowledgeMailScope'
import { withInheritedAllDay } from './calendarAllDayInheritance'
import { getAtomicUnitProductionRuntime } from './atomic-units/AtomicUnitProductionRuntime'
import {
  KyselyAtomicUnitMemoryPromotionLinkStore,
  selectAtomicUnitMemoryForConsumer,
} from './atomic-units/AtomicUnitMemoryPromotionService'
import {
  START_RECENT_LEARNINGS_ATOMIC_UNIT_CAPABILITY_ID,
  START_RECENT_LEARNINGS_ATOMIC_UNIT_CAPABILITY_VERSION,
} from './atomic-units/AtomicUnitMemoryFirewallProductionContract'
import type { AtomicContextV2Reader } from './atomic-units/AtomicContextService'
import { ToolBrokerEvaluationService } from '../toolbroker/rollout/ToolBrokerEvaluationService'
import {
  DEFAULT_TIME_ZONE,
  isValidTimeZone,
  type StartContinueReasonKey,
  type StartContinueTitleKey,
} from '@sara/contracts'

export const START_PRESET_KEYS = ['founder-v1', 'operator-v1', 'sales-v1'] as const
export type StartPresetKey = (typeof START_PRESET_KEYS)[number]

export const START_BLOCK_KEYS = [
  'attention_queue',
  'now',
  'workforce_updates',
  'recent_emails',
  'upcoming_calendar',
  'recent_learnings',
  'recent_context',
] as const

export type StartBlockKey = (typeof START_BLOCK_KEYS)[number]
export type StartLayoutScope = 'system' | 'tenant' | 'personal'
export type StartLayoutBlockWidth = 'compact' | 'standard' | 'wide'
export type StartSourceStatus = 'pending' | 'ready' | 'empty' | 'unavailable'

export interface StartLayoutBlock {
  key: StartBlockKey
  enabled: boolean
  order: number
  width: StartLayoutBlockWidth
  collapsed: boolean
}

export interface StartLayoutDefinition {
  version: 'v1'
  id: string
  name: string
  description: string | null
  scope: StartLayoutScope
  preset_key: StartPresetKey | null
  blocks: StartLayoutBlock[]
  created_at: string | null
  updated_at: string | null
}

export interface StartLayoutCatalogItem extends StartLayoutDefinition {
  is_builtin: boolean
  is_active: boolean
  is_default: boolean
}

export interface StartResumeState {
  route: string | null
  entity_type: string | null
  entity_id: string | null
  action_state: string | null
  timestamp: string | null
  metadata: Record<string, unknown>
}

export interface StartOverviewResponse {
  lagebild?: LagebildRead
  section_stamps?: Record<string, { as_of: string | null; state: string }>

  version: 'v1'
  generated_at: string
  last_visit_at: string | null
  resolved_layout: StartLayoutCatalogItem
  quick_command: {
    placeholder: string
    shortcuts: StartQuickCommandShortcut[]
  }
  continue: {
    dominant: StartContinueItem | null
    secondary: StartContinueItem[]
    resume_state: StartResumeState | null
  }
  blocks: {
    weekly_priorities: { items: Array<{ unit_id: string; sentence: string; valid_until: string | null }> }
    attention_queue: { items: StartAttentionItem[] }
    now: { items: StartNowTile[] }
    workforce_updates: { groups: StartWorkforceUpdateGroup[] }
    recent_emails: { items: StartEmailItem[] }
    upcoming_calendar: { items: StartCalendarItem[] }
    recent_learnings: { items: StartLearningItem[] }
    recent_context: { items: StartContextItem[] }
  }
  source_status: Record<string, { status: StartSourceStatus; reason: string | null }>
}

export interface StartLayoutsResponse {
  version: 'v1'
  system_presets: StartLayoutCatalogItem[]
  tenant_templates: StartLayoutCatalogItem[]
  personal_layouts: StartLayoutCatalogItem[]
  active_layout_id: string | null
  tenant_default_layout_id: string | null
  resume_state: StartResumeState | null
}

export interface StartLayoutMutationResponse extends StartLayoutsResponse {
  resolved_layout: StartLayoutCatalogItem
}

export interface StartQuickCommandShortcut {
  label: string
  href: string
  description: string
}

const START_ACTIVE_WINDOW_DAYS = 21

const startShadowHash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(value) ?? 'null')
    .digest('hex')

/** N4: only explicit mail identities already admitted by the canonical Atomic context reader.
 * Locators, titles and legacy links are not source-mail authority. */
export function startLearningMailSourceRefs(lineage: unknown): string[] {
  if (!lineage || typeof lineage !== 'object') return []
  const value = lineage as {sources?: unknown; evidence_refs?: unknown}
  const refs = [...(Array.isArray(value.sources) ? value.sources : []),
    ...(Array.isArray(value.evidence_refs) ? value.evidence_refs : [])]
  return [...new Set(refs.flatMap(ref => {
    if (!ref || typeof ref !== 'object' || ref.object_type !== 'email_message' ||
      typeof ref.object_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref.object_id)) return []
    return [`email_message:${ref.object_id}`]
  }))].sort()
}

interface StartLearningShadowObservation {
  recordId: string
  legacySourceHash: string
  subjectId: string
  subjectVersion: string
  subjectHash: string
  atomicUnitId: string
  atomicValueHash: string | null
  atomicMailSourceRefs: readonly string[]
  legacyValueHash: string
  legacyLength: number
  atomicLength: number | null
  atomicShape: string
  atomicVisible: boolean
  primary: 'legacy' | 'atomic'
  scorecardId: string | null
  rolloutDecisionId: string | null
  rolloutDecisionRevision: string | null
  asOf: string
  snapshot: string
  pagesRead: number
  bytesRead: number
  contextStatus: string
  maxPageReportedOmittedCount: number
  fullViewExhausted: boolean
}

function reportStartShadowUnavailable(reason: string, recordId: string): void {
  console.info('Start recent-learnings shadow comparison unavailable', {
    event: 'start_recent_learnings_shadow_unavailable',
    reason,
    record_id_hash: startShadowHash(recordId),
  })
}

async function loadRecentLearningLinks(
  store: KyselyAtomicUnitMemoryPromotionLinkStore,
  tenantId: string,
  recordIds: readonly string[]
) {
  const { linksByRecordId, ambiguousRecordIds } =
    await store.findByLegacyKnowledgeRecords(tenantId, recordIds)
  return {
    async findByLegacyKnowledgeRecord(requestTenantId: string, recordId: string) {
      if (requestTenantId !== tenantId) return null
      if (ambiguousRecordIds.has(recordId)) {
        return store.findByLegacyKnowledgeRecord(tenantId, recordId)
      }
      return linksByRecordId.get(recordId) ?? null
    },
    validateAtomicLineage: store.validateAtomicLineage.bind(store),
  }
}

export interface StartContinueItem {
  id: string
  kind: 'resume' | 'run' | 'task' | 'approval' | 'note' | 'email' | 'calendar'
  title: string
  subtitle: string | null
  href: string
  /** Legacy English prose. Left untouched so existing consumers keep rendering. */
  reason: string
  updated_at: string
  metadata: Record<string, unknown>
  /** Closed key the resume card explains itself with. Never prose. */
  reason_key: StartContinueReasonKey
  reason_params: Record<string, string | number | boolean | null>
  /**
   * Set only when `title` holds Start's own fallback copy rather than user content. Absent means
   * the title is the reader's own words and is rendered verbatim.
   */
  title_key?: StartContinueTitleKey
}

export interface StartAttentionItem {
  id: string
  kind: 'approval' | 'run' | 'task' | 'info'
  title: string
  subtitle: string | null
  href: string
  reason: string
  priority: number
  due_at: string | null
  status: string
  metadata: Record<string, unknown>
  rank: number
  reason_key: `start.reason.${string}`
  reason_params: Record<string, string | number | boolean | null>
  urgency_band: 'low' | 'normal' | 'high'
  is_stale: boolean
}

export interface StartNowTile {
  id: string
  label: string
  value: string
  description: string | null
  href: string | null
  metadata: Record<string, unknown>
}

/** Same-row provenance for saved workforce; never infer an origin from goal words. */
export function startWorkforceProvenance(row:Record<string,any>,userId:string) {
  const context=row.memory_context && typeof row.memory_context==='object'?row.memory_context:{}
  const origin=typeof context.created_from_message_id==='string' && ['general','task_execution'].includes(row.run_type)
    ? 'chat_message' : row.run_type==='general' && Object.hasOwn(context,'dry_run') && !Object.hasOwn(context,'triage') ? 'autonomy_tick' : 'other'
  const subjects=origin==='autonomy_tick'?row.inputs_snapshot?.candidate_snapshot:context.context_refs
  const subject_refs=Array.isArray(subjects)?[...new Set(subjects.flatMap((ref:any)=>{
    const type=origin==='autonomy_tick'?ref?.source_type:ref?.type,id=origin==='autonomy_tick'?ref?.source_id:ref?.id
    return typeof type==='string' && type && typeof id==='string' && id?[`${type}:${id}`]:[]
  }))]:[]
  return {run_type:row.run_type,requested_by_owner:row.created_by===userId,origin,subject_refs,
    created_at:formatDateTimeLabel(row.created_at)}
}

export interface StartWorkforceUpdate {
  id: string
  status: 'running' | 'paused' | 'needs_input' | 'completed' | 'failed'
  title: string
  summary: string
  href: string | null
  updated_at: string
  metadata: Record<string, unknown>
  /** Server-computed away split. See {@link isStartUpdateSinceLastVisit}. */
  is_since_last_visit: boolean
  /** Measured run start, or null when the run has produced no readable first step yet. */
  run_started_at: string | null
  rank: number
  reason_key: `start.reason.${string}`
  reason_params: Record<string, string | number | boolean | null>
  urgency_band: 'low' | 'normal' | 'high'
  is_stale: boolean
}

export interface StartWorkforceUpdateGroup {
  agent_id: string | null
  agent_label: string
  avatar_url: string | null
  updates: StartWorkforceUpdate[]
}

export interface StartEmailItem {
  id: string
  thread_id: string | null
  subject: string
  from_label: string
  preview: string | null
  href: string
  direction: string | null
  received_at: string
  metadata: Record<string, unknown>
}

export interface StartCalendarItem {
  id: string
  title: string
  subtitle: string | null
  start_at: string
  end_at: string | null
  /** Authoritative local calendar dates for all-day items; end is inclusive. */
  start_date: string | null
  end_date: string | null
  is_all_day: boolean
  status: string
  href: string
  metadata: Record<string, unknown>
}

export interface StartLearningItem {
  id: string
  title: string
  summary: string
  href: string
  created_at: string
  metadata: Record<string, unknown>
}

export interface StartContextItem {
  id: string
  kind: 'task' | 'note' | 'person' | 'company' | 'initiative'
  title: string
  subtitle: string | null
  href: string
  updated_at: string
  metadata: Record<string, unknown>
}

export interface StartLayoutInput {
  name: string
  description?: string | null
  blocks?: Partial<Record<StartBlockKey, Partial<Omit<StartLayoutBlock, 'key'>>>> | null
}

export interface StartResumeInput {
  route?: string | null
  entity_type?: string | null
  entity_id?: string | null
  action_state?: string | null
  timestamp?: string | null
  metadata?: Record<string, unknown> | null
}

type StartSourceStatusDetail = { status: StartSourceStatus; reason: string | null }
type StartSourceStatusMap = Partial<
  Record<
    | 'tasks'
    | 'notes'
    | 'calendar'
    | 'communication'
    | 'approvals'
    | 'feed'
    | 'workforce'
    | 'resume',
    StartSourceStatusDetail
  >
>

interface StoredLayoutState {
  version: 'v1'
  active_layout_id: string | null
  personal_layouts: Record<string, StartLayoutDefinition>
  resume_state: StartResumeState | null
  last_visit_at: string | null
  /** N9: the visit BEFORE the current one; "since your last visit" is measured from here. */
  previous_visit_at?: string | null
  /** N9: the start of the current visit (rolled after a gap of at least VISIT_GAP_MS). */
  current_visit_at?: string | null
  updated_at: string | null
}

interface StoredTenantStartState {
  version: 'v1'
  default_layout_id: string | null
  tenant_templates: Record<string, StartLayoutDefinition>
  template_order: string[]
  updated_at: string | null
}

const USER_START_STATE_KEY = 'start.v1'

const START_BLOCK_DEFAULTS: Record<
  StartBlockKey,
  { width: StartLayoutBlockWidth; collapsed: boolean }
> = {
  attention_queue: { width: 'wide', collapsed: false },
  now: { width: 'standard', collapsed: false },
  workforce_updates: { width: 'wide', collapsed: false },
  recent_emails: { width: 'standard', collapsed: false },
  upcoming_calendar: { width: 'standard', collapsed: false },
  recent_learnings: { width: 'wide', collapsed: false },
  recent_context: { width: 'wide', collapsed: false },
}

const PRESET_BLOCK_ORDERS: Record<StartPresetKey, StartBlockKey[]> = {
  'founder-v1': [
    'attention_queue',
    'now',
    'workforce_updates',
    'recent_emails',
    'upcoming_calendar',
    'recent_learnings',
    'recent_context',
  ],
  'operator-v1': [
    'attention_queue',
    'now',
    'workforce_updates',
    'upcoming_calendar',
    'recent_emails',
    'recent_learnings',
    'recent_context',
  ],
  'sales-v1': [
    'attention_queue',
    'recent_context',
    'recent_emails',
    'now',
    'workforce_updates',
    'upcoming_calendar',
    'recent_learnings',
  ],
}

const PRESET_BLOCKS: Record<StartPresetKey, StartLayoutBlock[]> = {
  'founder-v1': createPresetBlocks(PRESET_BLOCK_ORDERS['founder-v1'], {
    attention_queue: { width: 'wide' },
    now: { width: 'standard' },
    workforce_updates: { width: 'wide' },
    recent_emails: { width: 'standard' },
    upcoming_calendar: { width: 'standard' },
    recent_learnings: { width: 'wide' },
    recent_context: { width: 'wide' },
  }),
  'operator-v1': createPresetBlocks(PRESET_BLOCK_ORDERS['operator-v1'], {
    attention_queue: { width: 'wide' },
    now: { width: 'standard' },
    workforce_updates: { width: 'wide' },
    recent_emails: { width: 'standard' },
    upcoming_calendar: { width: 'standard' },
    recent_learnings: { width: 'wide' },
    recent_context: { width: 'wide' },
  }),
  'sales-v1': createPresetBlocks(PRESET_BLOCK_ORDERS['sales-v1'], {
    attention_queue: { width: 'wide' },
    now: { width: 'standard' },
    workforce_updates: { width: 'wide' },
    recent_emails: { width: 'wide' },
    upcoming_calendar: { width: 'standard' },
    recent_learnings: { width: 'wide' },
    recent_context: { width: 'wide' },
  }),
}

const PRESET_DEFINITIONS: Record<
  StartPresetKey,
  Omit<StartLayoutDefinition, 'created_at' | 'updated_at'>
> = {
  'founder-v1': {
    version: 'v1',
    id: 'preset:founder-v1',
    name: 'Founder',
    description:
      'Balanced re-entry for founders who need context, decisions, and delegation at a glance.',
    scope: 'system',
    preset_key: 'founder-v1',
    blocks: PRESET_BLOCKS['founder-v1'],
  },
  'operator-v1': {
    version: 'v1',
    id: 'preset:operator-v1',
    name: 'Operator',
    description: 'Operations-first layout with a stronger focus on queue management and execution.',
    scope: 'system',
    preset_key: 'operator-v1',
    blocks: PRESET_BLOCKS['operator-v1'],
  },
  'sales-v1': {
    version: 'v1',
    id: 'preset:sales-v1',
    name: 'Sales',
    description: 'Sales-oriented layout emphasizing recent communication and follow-up context.',
    scope: 'system',
    preset_key: 'sales-v1',
    blocks: PRESET_BLOCKS['sales-v1'],
  },
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function nowIso(): string {
  return new Date().toISOString()
}

function emptyStartResumeState(): StartResumeState {
  return {
    route: null,
    entity_type: null,
    entity_id: null,
    action_state: null,
    timestamp: null,
    metadata: {},
  }
}

function createPresetBlocks(
  order: StartBlockKey[],
  widthOverrides: Partial<
    Record<StartBlockKey, { width?: StartLayoutBlockWidth; collapsed?: boolean }>
  >
): StartLayoutBlock[] {
  return order.map((key, index) => ({
    key,
    enabled: true,
    order: index,
    width: widthOverrides[key]?.width ?? START_BLOCK_DEFAULTS[key].width,
    collapsed: widthOverrides[key]?.collapsed ?? START_BLOCK_DEFAULTS[key].collapsed,
  }))
}

function normalizeBlock(
  key: StartBlockKey,
  block: Partial<StartLayoutBlock> | undefined,
  fallbackOrder: number
): StartLayoutBlock {
  return {
    key,
    enabled: typeof block?.enabled === 'boolean' ? block.enabled : true,
    order: Number.isFinite(Number(block?.order)) ? Number(block?.order) : fallbackOrder,
    width:
      block?.width === 'compact' || block?.width === 'standard' || block?.width === 'wide'
        ? block.width
        : START_BLOCK_DEFAULTS[key].width,
    collapsed:
      typeof block?.collapsed === 'boolean' ? block.collapsed : START_BLOCK_DEFAULTS[key].collapsed,
  }
}

function normalizeBlocks(
  blocks:
    | StartLayoutDefinition['blocks']
    | Partial<Record<StartBlockKey, Partial<StartLayoutBlock>>>
    | undefined,
  presetKey: StartPresetKey | null = null
): StartLayoutBlock[] {
  const candidateMap = Array.isArray(blocks)
    ? Object.fromEntries(blocks.map((block) => [block.key, block]))
    : (blocks ?? {})

  const order = presetKey ? PRESET_BLOCK_ORDERS[presetKey] : START_BLOCK_KEYS
  return order.map((key, index) => normalizeBlock(key, candidateMap[key], index))
}

function normalizeLayoutDefinition(input: unknown): StartLayoutDefinition | null {
  if (!isObject(input)) {
    return null
  }

  const scope =
    input.scope === 'system' || input.scope === 'tenant' || input.scope === 'personal'
      ? input.scope
      : 'personal'
  const preset_key =
    input.preset_key && START_PRESET_KEYS.includes(input.preset_key as StartPresetKey)
      ? (input.preset_key as StartPresetKey)
      : null
  const blocks = normalizeBlocks(
    isObject(input.blocks)
      ? (input.blocks as Partial<Record<StartBlockKey, Partial<StartLayoutBlock>>>)
      : Array.isArray(input.blocks)
        ? (input.blocks as StartLayoutBlock[])
        : undefined,
    preset_key
  )

  const id =
    typeof input.id === 'string' && input.id.trim().length > 0
      ? input.id.trim()
      : `personal:${randomUUID()}`
  const name =
    typeof input.name === 'string' && input.name.trim().length > 0
      ? input.name.trim()
      : 'Untitled layout'
  const description =
    typeof input.description === 'string' && input.description.trim().length > 0
      ? input.description.trim()
      : null

  return {
    version: 'v1',
    id,
    name,
    description,
    scope,
    preset_key,
    blocks,
    created_at: typeof input.created_at === 'string' ? input.created_at : null,
    updated_at: typeof input.updated_at === 'string' ? input.updated_at : null,
  }
}

function normalizeTenantStartState(raw: unknown): StoredTenantStartState {
  const source = isObject(raw) && raw.version === 'v1' ? raw : {}
  const templateEntries = isObject(source.tenant_templates) ? source.tenant_templates : {}
  const templates: Record<string, StartLayoutDefinition> = {}

  for (const [id, candidate] of Object.entries(templateEntries)) {
    const normalized = normalizeLayoutDefinition(candidate)
    if (!normalized) continue
    templates[id] = {
      ...normalized,
      id,
      scope: 'tenant',
      created_at: normalized.created_at ?? nowIso(),
      updated_at: normalized.updated_at ?? nowIso(),
    }
  }

  const templateOrder = Array.isArray(source.template_order)
    ? source.template_order.filter(
        (value): value is string => typeof value === 'string' && value.trim().length > 0
      )
    : []

  return {
    version: 'v1',
    default_layout_id:
      typeof source.default_layout_id === 'string' && source.default_layout_id.trim().length > 0
        ? source.default_layout_id
        : null,
    tenant_templates: templates,
    template_order: templateOrder
      .filter((id) => templates[id])
      .concat(Object.keys(templates).filter((id) => !templateOrder.includes(id))),
    updated_at: typeof source.updated_at === 'string' ? source.updated_at : null,
  }
}

function normalizeUserStartState(raw: unknown): StoredLayoutState {
  const source = isObject(raw) && raw.version === 'v1' ? raw : {}
  const personalLayoutsRaw = isObject(source.personal_layouts) ? source.personal_layouts : {}
  const personal_layouts: Record<string, StartLayoutDefinition> = {}

  for (const [id, candidate] of Object.entries(personalLayoutsRaw)) {
    const normalized = normalizeLayoutDefinition(candidate)
    if (!normalized) continue
    personal_layouts[id] = {
      ...normalized,
      id,
      scope: 'personal',
      created_at: normalized.created_at ?? nowIso(),
      updated_at: normalized.updated_at ?? nowIso(),
    }
  }

  return {
    version: 'v1',
    active_layout_id:
      typeof source.active_layout_id === 'string' && source.active_layout_id.trim().length > 0
        ? source.active_layout_id
        : null,
    personal_layouts,
    resume_state: isObject(source.resume_state)
      ? {
          route:
            typeof source.resume_state.route === 'string' &&
            source.resume_state.route.trim().length > 0
              ? source.resume_state.route
              : null,
          entity_type: readResumeEntityType(source.resume_state.entity_type),
          entity_id: readResumeEntityId(source.resume_state.entity_id),
          action_state:
            typeof source.resume_state.action_state === 'string' &&
            source.resume_state.action_state.trim().length > 0
              ? source.resume_state.action_state
              : null,
          timestamp:
            typeof source.resume_state.timestamp === 'string' &&
            source.resume_state.timestamp.trim().length > 0
              ? source.resume_state.timestamp
              : null,
          metadata:
            isObject(source.resume_state.metadata) && !Array.isArray(source.resume_state.metadata)
              ? source.resume_state.metadata
              : {},
        }
      : null,
    last_visit_at:
      typeof source.last_visit_at === 'string' && source.last_visit_at.trim().length > 0
        ? source.last_visit_at
        : null,
    previous_visit_at:
      typeof source.previous_visit_at === 'string' && source.previous_visit_at.trim().length > 0
        ? source.previous_visit_at
        : null,
    current_visit_at:
      typeof source.current_visit_at === 'string' && source.current_visit_at.trim().length > 0
        ? source.current_visit_at
        : null,
    updated_at: typeof source.updated_at === 'string' ? source.updated_at : null,
  }
}

const VISIT_GAP_MS = 30 * 60 * 1000

/**
 * N9: the boundary every "since your last visit" reader uses: the PREVIOUS visit, so opening Today
 * does not erase what was new. Old rows (no previous/current yet) fall back to `last_visit_at`.
 */
function effectiveLastVisit(state: StoredLayoutState): string | null {
  return state.previous_visit_at ?? (state.current_visit_at ? null : state.last_visit_at)
}

/** N9: records a visit. After a gap of at least VISIT_GAP_MS the current visit becomes the previous one. */
function withVisit(state: StoredLayoutState, now: Date): StoredLayoutState {
  const nowStamp = now.toISOString()
  const seen = [state.current_visit_at, state.last_visit_at]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter(Number.isFinite)
  const lastSeen = seen.length > 0 ? Math.max(...seen) : Number.NaN
  const rolls = !Number.isFinite(lastSeen) || now.getTime() - lastSeen >= VISIT_GAP_MS
  return {
    ...state,
    last_visit_at: nowStamp,
    previous_visit_at: rolls
      ? (state.current_visit_at ?? state.last_visit_at ?? state.previous_visit_at ?? null)
      : (state.previous_visit_at ?? null),
    current_visit_at: rolls ? nowStamp : (state.current_visit_at ?? nowStamp),
  }
}

function buildCatalogItem(
  layout: StartLayoutDefinition,
  flags: { isBuiltin: boolean; isActive: boolean; isDefault: boolean }
): StartLayoutCatalogItem {
  return {
    ...layout,
    is_builtin: flags.isBuiltin,
    is_active: flags.isActive,
    is_default: flags.isDefault,
  }
}

function buildSystemPresetItems(
  activeLayoutId: string | null,
  tenantDefaultLayoutId: string | null
) {
  return START_PRESET_KEYS.map((key) => {
    const preset = PRESET_DEFINITIONS[key]
    return buildCatalogItem(
      {
        ...preset,
        blocks: clone(preset.blocks),
        created_at: null,
        updated_at: null,
      },
      {
        isBuiltin: true,
        isActive: activeLayoutId === preset.id,
        isDefault: tenantDefaultLayoutId === preset.id,
      }
    )
  })
}

function pickResolvedLayout(
  systemPresets: StartLayoutCatalogItem[],
  tenantTemplates: StartLayoutCatalogItem[],
  personalLayouts: StartLayoutCatalogItem[],
  activeLayoutId: string | null,
  tenantDefaultLayoutId: string | null
): StartLayoutCatalogItem {
  const catalog = [...personalLayouts, ...tenantTemplates, ...systemPresets]
  const resolved =
    (activeLayoutId ? catalog.find((item) => item.id === activeLayoutId) : null) ??
    (tenantDefaultLayoutId ? catalog.find((item) => item.id === tenantDefaultLayoutId) : null) ??
    systemPresets[0]

  if (!resolved) {
    throw new OperationError('No Start layouts are available', 'NOT_FOUND', 404)
  }

  return resolved
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function toText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function truncateText(value: string | null, maxLength: number): string {
  if (!value) return ''
  if (value.length <= maxLength) return value
  return `${value.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

const START_ACTIVE_WINDOW_MS = START_ACTIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000

type StartDecisionItem = Pick<
  StartAttentionItem | StartWorkforceUpdate,
  'id' | 'title' | 'rank' | 'reason_key' | 'reason_params' | 'urgency_band' | 'is_stale'
>

export interface StartDecisionCandidate<T extends StartDecisionItem> {
  /** Kind plus persistent entity id. Display text is deliberately never identity. */
  entityKey: string
  /** Backend-only relevance value. It is consumed here and never sent to clients. */
  relevance: number
  observedAt: Date | string | null | undefined
  item: Omit<T, 'rank' | 'is_stale'>
}

function validTime(value: Date | string | null | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY
  const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY
}

function toFiniteNumber(value: unknown): number | null {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * Cleans source titles without translating or changing their meaning. Control characters and
 * repeated whitespace collapse to one space before the existing length limit is applied.
 */
export function normalizeStartTitle(
  value: unknown,
  fallback: string,
  maxLength: number = 72
): string {
  const cleaned =
    typeof value === 'string'
      ? value
          .replace(/\p{Cc}+/gu, ' ')
          .replace(/\s+/gu, ' ')
          .trim()
      : ''
  return truncateText(cleaned || fallback, maxLength)
}

/** The 21-day active window is inclusive: an observation exactly at the cutoff is not stale. */
export function isStartItemStale(
  observedAt: Date | string | null | undefined,
  referenceTime: Date
): boolean {
  const observed = validTime(observedAt)
  return (
    observed === Number.NEGATIVE_INFINITY ||
    observed < referenceTime.getTime() - START_ACTIVE_WINDOW_MS
  )
}

function candidateFingerprint<T extends StartDecisionItem>(candidate: StartDecisionCandidate<T>) {
  return JSON.stringify(candidate.item)
}

/**
 * Produces a stable backend-owned decision list. Duplicate entities survive by highest relevance,
 * then newest source observation, then lexical item fingerprint. Final ties use entity identity.
 */
export function finalizeStartDecisionItems<T extends StartDecisionItem>(
  candidates: readonly StartDecisionCandidate<T>[],
  referenceTime: Date
): T[] {
  const explained = candidates.filter((candidate) => candidate.item.reason_key.trim().length > 0)

  const compare = (left: StartDecisionCandidate<T>, right: StartDecisionCandidate<T>): number => {
    if (right.relevance !== left.relevance) return right.relevance - left.relevance

    const leftTime = validTime(left.observedAt)
    const rightTime = validTime(right.observedAt)
    if (leftTime !== rightTime) return leftTime > rightTime ? -1 : 1

    const fingerprintDelta = candidateFingerprint(left).localeCompare(candidateFingerprint(right))
    if (fingerprintDelta !== 0) return fingerprintDelta
    return left.entityKey.localeCompare(right.entityKey)
  }

  const survivors = new Map<string, StartDecisionCandidate<T>>()
  for (const candidate of explained) {
    const current = survivors.get(candidate.entityKey)
    if (!current || compare(candidate, current) < 0) {
      survivors.set(candidate.entityKey, candidate)
    }
  }

  return Array.from(survivors.values())
    .sort(compare)
    .map((candidate, index) => ({
      ...candidate.item,
      rank: index + 1,
      is_stale: isStartItemStale(candidate.observedAt, referenceTime),
    })) as T[]
}

export function startAttentionDecision(
  kind: StartAttentionItem['kind'],
  status: string,
  priority: unknown = null
): {
  relevance: number
  reasonKey: `start.reason.${string}`
  urgencyBand: StartAttentionItem['urgency_band']
} | null {
  if (kind === 'approval' && status === 'pending') {
    return { relevance: 100, reasonKey: 'start.reason.approvalPending', urgencyBand: 'high' }
  }
  if (kind === 'run' && status === 'needs_input') {
    return { relevance: 98, reasonKey: 'start.reason.runNeedsInput', urgencyBand: 'high' }
  }
  if (kind === 'run' && status === 'paused') {
    return { relevance: 88, reasonKey: 'start.reason.runPaused', urgencyBand: 'normal' }
  }
  if (kind === 'task') {
    return priority === 'urgent'
      ? { relevance: 94, reasonKey: 'start.reason.taskOverdue', urgencyBand: 'high' }
      : { relevance: 84, reasonKey: 'start.reason.taskOverdue', urgencyBand: 'normal' }
  }
  return null
}

export function startWorkforceDecision(status: StartWorkforceUpdate['status']): {
  relevance: number
  reasonKey: `start.reason.${string}`
  urgencyBand: StartWorkforceUpdate['urgency_band']
} | null {
  switch (status) {
    case 'needs_input':
      return {
        relevance: 98,
        reasonKey: 'start.reason.workforceNeedsInput',
        urgencyBand: 'high',
      }
    case 'failed':
      return { relevance: 94, reasonKey: 'start.reason.workforceFailed', urgencyBand: 'high' }
    case 'paused':
      return { relevance: 88, reasonKey: 'start.reason.workforcePaused', urgencyBand: 'normal' }
    case 'running':
      return { relevance: 80, reasonKey: 'start.reason.workforceRunning', urgencyBand: 'normal' }
    case 'completed':
      return { relevance: 60, reasonKey: 'start.reason.workforceCompleted', urgencyBand: 'low' }
    default:
      return null
  }
}

/**
 * Backend-owned away split for a workforce update. The UI must not redo this date math.
 *
 * The boundary is inclusive: an update exactly at `last_visit_at` counts as since. A viewer with
 * no recorded last visit has nothing to be "since", so every update is admitted — the same
 * fallback the Start page already applies when it labels the section "Recently finished".
 * Once a boundary exists, an unusable observation timestamp cannot be proven to be after it and
 * is therefore excluded.
 */
export function isStartUpdateSinceLastVisit(
  updatedAt: Date | string | null | undefined,
  lastVisitAt: Date | string | null | undefined
): boolean {
  const boundary = validTime(lastVisitAt)
  if (boundary === Number.NEGATIVE_INFINITY) return true
  const observed = validTime(updatedAt)
  if (observed === Number.NEGATIVE_INFINITY) return false
  return observed >= boundary
}

/**
 * Closed reason keys for the Continue block, mirroring {@link startAttentionDecision}: the
 * backend owns the explanation, the client owns only the wording. Params carry data, never prose.
 */
export function startContinueDecision(
  kind: StartContinueItem['kind'],
  status: string | null,
  extra: {
    currentStep?: unknown
    maxSteps?: unknown
    dueAt?: string | null
    isOverdue?: boolean
  } = {}
): {
  reasonKey: StartContinueReasonKey
  reasonParams: Record<string, string | number | boolean | null>
} {
  if (kind === 'run') {
    const reasonKey: StartContinueReasonKey =
      status === 'needs_input'
        ? 'start.reason.continueRunNeedsInput'
        : status === 'paused'
          ? 'start.reason.continueRunPaused'
          : 'start.reason.continueRunActive'
    return {
      reasonKey,
      reasonParams: {
        status: status ?? 'running',
        current_step: toFiniteNumber(extra.currentStep),
        max_steps: toFiniteNumber(extra.maxSteps),
      },
    }
  }

  if (kind === 'task') {
    const reasonKey: StartContinueReasonKey = extra.isOverdue
      ? 'start.reason.continueTaskOverdue'
      : status === 'in_progress'
        ? 'start.reason.continueTaskInProgress'
        : 'start.reason.continueTaskOpen'
    return {
      reasonKey,
      reasonParams: { status: status ?? 'todo', due_at: extra.dueAt ?? null },
    }
  }

  if (kind === 'approval') {
    return {
      reasonKey: 'start.reason.continueApprovalPending',
      reasonParams: { intent_key: status },
    }
  }

  return {
    reasonKey: 'start.reason.resumeRecent',
    reasonParams: { entity_type: status },
  }
}

/** Snake-cased projection of {@link startContinueDecision} for spreading into an emitted item. */
function startContinueDecisionFields(
  ...args: Parameters<typeof startContinueDecision>
): Pick<StartContinueItem, 'reason_key' | 'reason_params'> {
  const decision = startContinueDecision(...args)
  return { reason_key: decision.reasonKey, reason_params: decision.reasonParams }
}

function formatDateTimeLabel(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return date.toISOString()
}

function calendarDateOnly(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
  }
  return /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value) ? value.slice(0, 10) : null
}

function recentActivityCutoff(days: number = START_ACTIVE_WINDOW_DAYS): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000)
}

function serverTimeZone(): string {
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE
  } catch {
    return DEFAULT_TIME_ZONE
  }
}

function scoreWithRecency(baseScore: number, updatedAt: Date | string | null | undefined): number {
  if (!updatedAt) return baseScore
  const date = updatedAt instanceof Date ? updatedAt : new Date(updatedAt)
  if (!Number.isFinite(date.getTime())) return baseScore
  const ageDays = Math.max(0, (Date.now() - date.getTime()) / (24 * 60 * 60 * 1000))
  return baseScore - Math.min(48, ageDays * 2)
}

function describeIntent(intent: Record<string, unknown>): string {
  const payload = asObject(intent.payload)
  const intentKey = toText(intent.intent) ?? 'action'
  const title =
    toText(payload.title) ??
    toText(payload.name) ??
    toText(payload.subject) ??
    toText(payload.goal) ??
    toText(payload.description) ??
    null
  if (title) return title
  return intentKey.replace(/[_.]+/g, ' ')
}

function formatContactLabel(firstName: string | null, lastName: string | null): string {
  const full = [firstName, lastName].filter(Boolean).join(' ').trim()
  return full || 'Unknown person'
}

/**
 * What the Start screen calls its own resume row.
 *
 * `resume` is a continue-item *kind* and `resume:…` is a continue-item *id*. Neither is an entity.
 * An older Start screen had no entity fields in its view model and posted these two back as
 * `entity_type` / `entity_id`, so the card ended up describing itself — `resume resume:/chat?…`.
 * The writer now sends the real entity (or nothing), and the two guards below drop what the old
 * writer left behind, so a stored row heals on its next read instead of waiting for a migration.
 */
const RESUME_ITEM_KIND = 'resume'
const RESUME_ITEM_ID_PREFIX = 'resume:'

function readResumeEntityType(value: unknown): string | null {
  const text = toText(value)
  return text === null || text === RESUME_ITEM_KIND ? null : text
}

function readResumeEntityId(value: unknown): string | null {
  const text = toText(value)
  return text === null || text.startsWith(RESUME_ITEM_ID_PREFIX) ? null : text
}

/**
 * A query value from a recorded route, percent-decoding included.
 *
 * Routes are stored exactly as the browser held them, so `/chat?prompt=tasks%20for%20today%3F` is
 * what arrives. A reader must never be shown an escape sequence, and `URL` is the decoder that
 * already knows the rules — including `+` for space — rather than a hand-rolled one.
 */
function readRouteQuery(route: string | null, key: string): string | null {
  if (!route) return null
  try {
    return toText(new URL(route, 'http://start.invalid').searchParams.get(key))
  } catch {
    return null
  }
}

/** Entity names already in hand from this request's own loads. Nothing is fetched for a label. */
interface ResumeEntityNames {
  task: ReadonlyMap<string, string>
  run: ReadonlyMap<string, string>
}

/** Start's own copy when nothing nameable could be derived. Travels as a key; see below. */
const RESUME_TITLE_FALLBACK = 'Last opened'

/**
 * The name a person recognises for the place they left.
 *
 * A route is not a name. Three sources, in order of how much they say to the reader:
 *
 * 1. **The words they typed.** `/chat?prompt=…` is the ask box's hand-off, so the prompt itself is
 *    the best possible label — it is the reader's own sentence.
 * 2. **The entity's own name.** Only for entities this request already loaded; a label is never
 *    worth a round trip, and an unreachable name falls through rather than inventing one.
 * 3. **Start's own copy**, as a key. Both sources above are user content and are rendered verbatim;
 *    the fallback is product copy, and the Start surface does not render backend prose as copy, so
 *    the wording belongs to the catalogue and only the key crosses the wire.
 */
export function resolveResumeLabel(
  resume: StartResumeState,
  names?: ResumeEntityNames
): { title: string; title_key?: StartContinueTitleKey } {
  const prompt = readRouteQuery(resume.route, 'prompt')
  if (prompt) return { title: truncateText(prompt, 72) }

  const entityType = readResumeEntityType(resume.entity_type)
  const entityId = readResumeEntityId(resume.entity_id)
  if (names && entityType && entityId) {
    const named =
      entityType === 'task'
        ? toText(names.task.get(entityId))
        : entityType === 'run'
          ? toText(names.run.get(entityId))
          : null
    if (named) return { title: truncateText(named, 72) }
  }

  return { title: RESUME_TITLE_FALLBACK, title_key: 'start.resume.titleFallback' }
}

function resolveResumeHref(resume: StartResumeState): string {
  if (resume.route && resume.route.startsWith('/')) {
    return resume.route
  }

  const entityId = resume.entity_id ? encodeURIComponent(resume.entity_id) : null
  switch (resume.entity_type) {
    case 'task':
      return entityId ? `/tasks/${entityId}` : '/tasks'
    case 'note':
      return entityId ? `/notes/${entityId}` : '/notes'
    case 'person':
    case 'contact':
      return entityId ? `/contacts/${entityId}` : '/contacts'
    case 'company':
      return entityId ? `/companies/${entityId}` : '/companies'
    case 'initiative':
      return entityId ? `/initiatives/${entityId}` : '/operations'
    case 'chat':
      return '/chat'
    case 'email':
      return '/inbox'
    case 'calendar':
      return '/calendar'
    case 'run':
      return entityId ? `/operations/runs/${entityId}` : '/operations'
    default:
      return '/launcher'
  }
}

/** How long the route line may be before it is elided. One line on a 390px phone. */
const RESUME_ROUTE_MAX_LENGTH = 32

/** A path segment a reader recognises: a word, never an id. Letters and hyphens, nothing else. */
const RESUME_ROUTE_WORD = /^\p{L}[\p{L}\p{M}-]*$/u

/** Longest a single segment may be and still read as a word rather than an opaque handle. */
const RESUME_ROUTE_WORD_MAX_LENGTH = 24

/**
 * Where the card takes the reader, in the form a person can read.
 *
 * The route is the only thing this line can truthfully say — the card already prints the name of
 * the place and the moment, and naming the *surface* would mean shipping backend prose into a
 * localised screen. A path is not prose: `/chat` reads the same in every locale, so it crosses the
 * wire as itself rather than as a catalogue key.
 *
 * Readable, though, not raw. Three reductions, in order:
 *
 * 1. **The query goes.** `/chat?threadId=8f2a…` is a bare URL on the first screen of the app, which
 *    is what this card was faulted for in the first place. Nothing in a query string is a place.
 * 2. **Ids go, and everything behind them.** A segment that is not a word ends the path rather than
 *    being skipped: `/tasks/task-7/comments` is `/tasks`, because `/tasks/comments` is a route that
 *    does not exist and a reader would take it for one.
 * 3. **Nothing left means no line.** The Start route itself, or a path made only of ids, yields
 *    null, and the pane renders nothing for null rather than a placeholder.
 */
export function resolveResumeRoute(resume: StartResumeState): string | null {
  const route = resume.route
  if (!route || !route.startsWith('/')) return null

  let pathname: string
  try {
    pathname = new URL(route, 'http://start.invalid').pathname
  } catch {
    return null
  }

  const words: string[] = []
  for (const segment of pathname.split('/')) {
    if (!segment) continue
    if (segment.length > RESUME_ROUTE_WORD_MAX_LENGTH || !RESUME_ROUTE_WORD.test(segment)) break
    words.push(segment)
  }

  if (words.length === 0) return null
  return truncateText(`/${words.join('/')}`, RESUME_ROUTE_MAX_LENGTH)
}

function makeDefaultOverviewResponse(args: {
  resolvedLayout: StartLayoutCatalogItem
  resumeState: StartResumeState | null
  lastVisitAt: string | null
}): StartOverviewResponse {
  return {
    version: 'v1',
    generated_at: nowIso(),
    last_visit_at: args.lastVisitAt,
    resolved_layout: args.resolvedLayout,
    quick_command: {
      placeholder: 'Tell SARA what to do',
      shortcuts: [
        { label: 'New task', href: '/tasks/new', description: 'Create an execution item' },
        { label: 'New note', href: '/notes/new', description: 'Capture context quickly' },
        {
          label: 'New contact',
          href: '/contacts/new',
          description: 'Add a person to the workspace',
        },
        { label: 'New company', href: '/companies/new', description: 'Register a company record' },
        {
          label: 'Assign to workforce',
          href: '/employees',
          description: 'Delegate to an AI employee',
        },
        {
          label: 'Trigger workflow',
          href: '/automations',
          description: 'Start an automation flow',
        },
      ],
    },
    continue: {
      dominant: null,
      secondary: [],
      resume_state: args.resumeState,
    },
    blocks: {
      weekly_priorities: { items: [] },
      attention_queue: { items: [] },
      now: { items: [] },
      workforce_updates: { groups: [] },
      recent_emails: { items: [] },
      upcoming_calendar: { items: [] },
      recent_learnings: { items: [] },
      recent_context: { items: [] },
    },
    source_status: {
      tasks: { status: 'pending', reason: 'Phase 2 composition not implemented yet' },
      notes: { status: 'pending', reason: 'Phase 2 composition not implemented yet' },
      calendar: { status: 'pending', reason: 'Phase 2 composition not implemented yet' },
      communication: { status: 'pending', reason: 'Phase 2 composition not implemented yet' },
      approvals: { status: 'pending', reason: 'Phase 2 composition not implemented yet' },
      feed: { status: 'pending', reason: 'Phase 2 composition not implemented yet' },
      workforce: { status: 'pending', reason: 'Phase 2 composition not implemented yet' },
      resume: { status: 'ready', reason: null },
    },
  }
}

export class StartService {
  private readonly db: Kysely<Database>

  constructor(db: Kysely<Database> = getDatabase()) {
    this.db = db
  }

  private describeError(error: unknown): string {
    if (error instanceof Error && error.message.trim().length > 0) {
      return error.message
    }
    return 'Unknown Start data source error'
  }

  private async safeArrayLoad<T>(
    loader: () => Promise<T[]>,
    emptyReason: string
  ): Promise<{ rows: T[]; status: StartSourceStatus; reason: string | null }> {
    try {
      const rows = await loader()
      return {
        rows,
        status: rows.length > 0 ? 'ready' : 'empty',
        reason: rows.length > 0 ? null : emptyReason,
      }
    } catch (error) {
      return {
        rows: [],
        status: 'unavailable',
        reason: this.describeError(error),
      }
    }
  }

  private mergeSourceStatuses(
    ...maps: StartSourceStatusMap[]
  ): Record<string, StartSourceStatusDetail> {
    const result: Record<string, StartSourceStatusDetail> = {}
    for (const map of maps) {
      for (const [key, value] of Object.entries(map)) {
        const next = value as StartSourceStatusDetail
        const current = result[key]
        if (!current) {
          result[key] = next
          continue
        }

        const priority = { unavailable: 3, ready: 2, empty: 1, pending: 0 }
        if (priority[next.status] > priority[current.status]) {
          result[key] = next
          continue
        }

        if (priority[next.status] === priority[current.status] && !current.reason && next.reason) {
          result[key] = next
        }
      }
    }
    return result
  }

  private async loadContinueSection(input: {
    tenantId: string
    userId: string
    userState: StoredLayoutState
  }): Promise<{
    dominant: StartContinueItem | null
    secondary: StartContinueItem[]
    source_status: StartSourceStatusMap
  }> {
    const source_status: StartSourceStatusMap = {}
    const candidates: Array<StartContinueItem & { score: number }> = []
    const resumeState = input.userState.resume_state

    const [runsResult, tasksResult, approvalsResult] = await Promise.all([
      this.safeArrayLoad(async () => {
        const rows = (await this.db
          .selectFrom('agent_runs as run')
          .leftJoin('agent as agent', 'agent.id', 'run.acting_agent_id')
          .select([
            'run.id',
            'run.goal',
            'run.status',
            'run.updated_at',
            'run.created_at',
            'run.current_step',
            'run.max_steps',
            'run.acting_agent_id',
            'agent.display_name as agent_display_name',
            'agent.avatar_url as agent_avatar_url',
          ])
          .where('run.tenant_id', '=', input.tenantId)
          .where(sql<boolean>`run.status in ('paused', 'needs_input', 'running')`)
          .orderBy('run.updated_at', 'desc')
          .limit(5)
          .execute()) as any[]
        return rows
      }, 'No active runs'),
      this.safeArrayLoad(async () => {
        const rows = (await this.db
          .selectFrom('task as task')
          .leftJoin('company as company', 'company.id', 'task.company_id')
          .leftJoin('initiative as initiative', 'initiative.id', 'task.initiative_id')
          .select([
            'task.id',
            'task.title',
            'task.status',
            'task.due_date',
            'task.priority',
            'task.updated_at',
            'task.company_id',
            'task.initiative_id',
            'task.assigned_agent_id',
            'company.name as company_name',
            'initiative.name as initiative_name',
          ])
          .where('task.tenant_id', '=', input.tenantId)
          .where('task.deleted_at', 'is', null)
          .where(sql<boolean>`task.status not in ('done', 'cancelled')`)
          .where(notInProjectInbox('task'))
          .orderBy('task.updated_at', 'desc')
          .limit(8)
          .execute()) as any[]
        return rows
      }, 'No open tasks'),
      this.safeArrayLoad(async () => {
        const rows = (await this.db
          .selectFrom('action_log as action')
          .select([
            'action.id',
            'action.intent_json',
            'action.status',
            'action.updated_at',
            'action.created_at',
            'action.approval_state',
            'action.actor_type',
            'action.actor_id',
          ])
          .where('action.tenant_id', '=', input.tenantId)
          .where('action.approval_state', '=', 'pending')
          .where(sql<boolean>`(action.intent_json->>'intent' IS DISTINCT FROM 'canonical.tool.call'
            OR action.intent_json->'payload'->>'user_id' = ${input.userId ?? null})`)
          .orderBy('action.created_at', 'desc')
          .limit(5)
          .execute()) as any[]
        return rows
      }, 'No pending approvals'),
    ])

    source_status.workforce = {
      status: runsResult.status,
      reason: runsResult.reason,
    }
    source_status.tasks = {
      status: tasksResult.status,
      reason: tasksResult.reason,
    }
    source_status.approvals = {
      status: approvalsResult.status,
      reason: approvalsResult.reason,
    }

    /* The resume card is built after the loads, not before, so a label can use a name this request
       already holds. Nothing is fetched for a label: a task or run the tenant has not touched
       recently is simply not nameable, and falls through to Start's own copy. */
    if (resumeState && (resumeState.route || resumeState.entity_id || resumeState.entity_type)) {
      const entityNames: ResumeEntityNames = {
        task: new Map(
          tasksResult.rows.flatMap((row) => {
            const name = toText(row.title)
            return name ? [[String(row.id), name] as [string, string]] : []
          })
        ),
        run: new Map(
          runsResult.rows.flatMap((row) => {
            const name = toText(row.goal)
            return name ? [[String(row.id), name] as [string, string]] : []
          })
        ),
      }
      const label = resolveResumeLabel(resumeState, entityNames)

      candidates.push({
        id: `${RESUME_ITEM_ID_PREFIX}${resumeState.route ?? resumeState.entity_type ?? 'context'}`,
        kind: RESUME_ITEM_KIND,
        title: label.title,
        ...(label.title_key ? { title_key: label.title_key } : {}),
        /* Where the card goes, readable. It used to carry `"<entity_type> <entity_id>"`, which is
           a debugging string — an id is not information a reader can act on, and it is what put
           `resume resume:/chat?…` on the first screen of the app. The entity *type* says no more:
           "Chat" tells a reader nothing they cannot see in the title. The destination does, and a
           path is the one thing here that is not backend prose. Query strings and ids are dropped;
           a route with nothing readable left yields null, and the pane renders nothing for null. */
        subtitle: resolveResumeRoute(resumeState),
        href: resolveResumeHref(resumeState),
        reason: 'You last left this context here.',
        updated_at: resumeState.timestamp ?? nowIso(),
        metadata: {
          source: 'resume_state',
          entity_type: resumeState.entity_type,
          entity_id: resumeState.entity_id,
          action_state: resumeState.action_state,
          metadata: resumeState.metadata,
        },
        ...startContinueDecisionFields(RESUME_ITEM_KIND, resumeState.entity_type),
        score: 100,
      })
      source_status.resume = {
        status: 'ready',
        reason: null,
      }
    } else {
      source_status.resume = {
        status: 'empty',
        reason: 'No saved resume context yet',
      }
    }

    for (const row of runsResult.rows) {
      const goal = toText(row.goal) ?? 'Continue the current run'
      const agentLabel = toText(row.agent_display_name) ?? 'AI employee'
      const status = String(row.status ?? 'running')
      const baseScore =
        status === 'needs_input' ? 95 : status === 'paused' ? 88 : status === 'running' ? 78 : 70

      candidates.push({
        id: `run:${row.id}`,
        kind: 'run',
        title: truncateText(goal, 72),
        subtitle: `${agentLabel} · ${status.replace(/_/g, ' ')}`,
        href: `/operations/runs/${encodeURIComponent(row.id)}`,
        reason:
          status === 'needs_input'
            ? 'This run is waiting for your input.'
            : status === 'paused'
              ? 'This run was paused before it finished.'
              : 'This run is still active.',
        updated_at: formatDateTimeLabel(row.updated_at) ?? nowIso(),
        metadata: {
          run_id: row.id,
          status,
          current_step: row.current_step,
          max_steps: row.max_steps,
          agent_id: row.acting_agent_id,
          agent_label: agentLabel,
        },
        ...startContinueDecisionFields('run', status, {
          currentStep: row.current_step,
          maxSteps: row.max_steps,
        }),
        score: scoreWithRecency(baseScore, row.updated_at),
      })
    }

    for (const row of tasksResult.rows) {
      const title = toText(row.title) ?? 'Untitled task'
      const dueDate = formatDateTimeLabel(row.due_date)
      const isOverdue = Boolean(
        dueDate && row.due_date && new Date(row.due_date).getTime() < Date.now()
      )
      const status = String(row.status ?? 'todo')
      const baseScore =
        isOverdue || status === 'review'
          ? 92
          : status === 'in_progress'
            ? 84
            : status === 'todo'
              ? 74
              : 70

      candidates.push({
        id: `task:${row.id}`,
        kind: 'task',
        title: truncateText(title, 72),
        subtitle:
          [row.company_name, row.initiative_name].filter(Boolean).join(' · ') ||
          (dueDate ? `Due ${dueDate}` : 'Open task'),
        href: `/tasks/${encodeURIComponent(row.id)}`,
        reason: isOverdue
          ? 'This task is overdue.'
          : status === 'in_progress'
            ? 'This task is currently in progress.'
            : 'This task is still open.',
        updated_at: formatDateTimeLabel(row.updated_at) ?? nowIso(),
        metadata: {
          task_id: row.id,
          status,
          due_date: dueDate,
          priority: row.priority,
          company_id: row.company_id,
          company_name: row.company_name,
          initiative_id: row.initiative_id,
          initiative_name: row.initiative_name,
        },
        ...startContinueDecisionFields('task', status, {
          isOverdue,
          dueAt: formatDateTimeLabel(row.due_date),
        }),
        score: scoreWithRecency(baseScore, row.updated_at),
      })
    }

    for (const row of approvalsResult.rows) {
      const intent = asObject(row.intent_json)
      const title = truncateText(describeIntent(intent), 72)
      candidates.push({
        id: `approval:${row.id}`,
        kind: 'approval',
        title,
        subtitle: 'Approval required',
        href: '/approvals',
        reason: 'A workforce action is waiting for your approval.',
        updated_at: formatDateTimeLabel(row.updated_at) ?? nowIso(),
        metadata: {
          action_log_id: row.id,
          intent_key: toText(intent.intent),
          actor_type: row.actor_type,
          actor_id: row.actor_id,
        },
        ...startContinueDecisionFields('approval', toText(intent.intent)),
        score: scoreWithRecency(90, row.updated_at ?? row.created_at),
      })
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
    })

    const [dominantCandidate, ...secondaryCandidates] = candidates

    return {
      dominant: dominantCandidate
        ? (({ score: _score, ...item }) => item)(dominantCandidate)
        : null,
      secondary: secondaryCandidates.slice(0, 3).map(({ score: _score, ...item }) => item),
      source_status,
    }
  }

  private async loadAttentionSection(input: { tenantId: string; userId?: string }): Promise<{
    items: StartAttentionItem[]
    source_status: StartSourceStatusMap
  }> {
    const source_status: StartSourceStatusMap = {}
    const decisionTime = new Date()
    const candidates: StartDecisionCandidate<StartAttentionItem>[] = []

    const [approvalsResult, runsResult, tasksResult] = await Promise.all([
      this.safeArrayLoad(async () => {
        const rows = (await this.db
          .selectFrom('action_log as action')
          .select([
            'action.id',
            'action.intent_json',
            'action.updated_at',
            'action.created_at',
            'action.approval_state',
            'action.actor_type',
            'action.actor_id',
          ])
          .where('action.tenant_id', '=', input.tenantId)
          .where('action.approval_state', '=', 'pending')
          .where(sql<boolean>`(action.intent_json->>'intent' IS DISTINCT FROM 'canonical.tool.call'
            OR action.intent_json->'payload'->>'user_id' = ${input.userId ?? null})`)
          .orderBy(sql`coalesce(action.updated_at, action.created_at)`, 'desc')
          .orderBy('action.id', 'asc')
          .limit(10)
          .execute()) as any[]
        return rows
      }, 'No pending approvals'),
      this.safeArrayLoad(async () => {
        const rows = (await this.db
          .selectFrom('agent_runs as run')
          .leftJoin('agent as agent', 'agent.id', 'run.acting_agent_id')
          .select([
            'run.id',
            'run.goal',
            'run.status',
            'run.updated_at',
            'run.current_step',
            'run.max_steps',
            'run.acting_agent_id',
            'agent.display_name as agent_display_name',
          ])
          .where('run.tenant_id', '=', input.tenantId)
          .where(sql<boolean>`run.status in ('needs_input', 'paused')`)
          .orderBy(sql`case when run.status = 'needs_input' then 0 else 1 end`, 'asc')
          .orderBy('run.updated_at', 'desc')
          .orderBy('run.id', 'asc')
          .limit(10)
          .execute()) as any[]
        return rows
      }, 'No blocked runs'),
      this.safeArrayLoad(async () => {
        const rows = (await this.db
          .selectFrom('task as task')
          .leftJoin('company as company', 'company.id', 'task.company_id')
          .leftJoin('initiative as initiative', 'initiative.id', 'task.initiative_id')
          .select([
            'task.id',
            'task.title',
            'task.status',
            'task.due_date',
            'task.priority',
            'task.updated_at',
            'company.name as company_name',
            'initiative.name as initiative_name',
          ])
          .where('task.tenant_id', '=', input.tenantId)
          .where('task.deleted_at', 'is', null)
          .where(sql<boolean>`task.status not in ('done', 'cancelled')`)
          .where(notInProjectInbox('task'))
          .where('task.due_date', '<', decisionTime)
          .orderBy(sql`case when task.priority = 'urgent' then 0 else 1 end`, 'asc')
          .orderBy('task.updated_at', 'desc')
          .orderBy('task.id', 'asc')
          .limit(10)
          .execute()) as any[]
        return rows
      }, 'No overdue tasks'),
    ])

    source_status.approvals = { status: approvalsResult.status, reason: approvalsResult.reason }
    source_status.workforce = { status: runsResult.status, reason: runsResult.reason }
    source_status.tasks = { status: tasksResult.status, reason: tasksResult.reason }

    for (const row of approvalsResult.rows) {
      const intent = asObject(row.intent_json)
      const entityKey = `approval:${row.id}`
      const observedAt = row.updated_at ?? row.created_at
      const decision = startAttentionDecision('approval', 'pending')
      if (!decision) continue
      candidates.push({
        entityKey,
        relevance: decision.relevance,
        observedAt,
        item: {
          id: entityKey,
          kind: 'approval',
          title: normalizeStartTitle(describeIntent(intent), 'Pending approval'),
          subtitle: 'Pending approval',
          href: '/approvals',
          reason: 'A decision is waiting on you.',
          priority: 100,
          due_at: null,
          status: 'pending',
          metadata: {
            action_log_id: row.id,
            intent_key: toText(intent.intent),
            actor_type: row.actor_type,
            actor_id: row.actor_id,
            created_at: formatDateTimeLabel(row.created_at),
          },
          reason_key: decision.reasonKey,
          reason_params: {},
          urgency_band: decision.urgencyBand,
        },
      })
    }

    for (const row of runsResult.rows) {
      const status = String(row.status ?? 'running')
      if (status !== 'needs_input' && status !== 'paused') continue
      const entityKey = `run:${row.id}`
      const needsInput = status === 'needs_input'
      const decision = startAttentionDecision('run', status)
      if (!decision) continue
      candidates.push({
        entityKey,
        relevance: decision.relevance,
        observedAt: row.updated_at,
        item: {
          id: entityKey,
          kind: 'run',
          title: normalizeStartTitle(row.goal, 'AI employee run'),
          subtitle: toText(row.agent_display_name) ?? 'AI employee',
          href: `/operations/runs/${encodeURIComponent(row.id)}`,
          reason: needsInput ? 'The run needs your input.' : 'The run is paused.',
          priority: needsInput ? 98 : 88,
          due_at: null,
          status,
          metadata: {
            run_id: row.id,
            status,
            current_step: row.current_step,
            max_steps: row.max_steps,
            agent_id: row.acting_agent_id,
            created_at: formatDateTimeLabel(row.updated_at),
          },
          reason_key: decision.reasonKey,
          reason_params: { status },
          urgency_band: decision.urgencyBand,
        },
      })
    }

    for (const row of tasksResult.rows) {
      const dueAt = formatDateTimeLabel(row.due_date)
      if (!dueAt || new Date(dueAt).getTime() >= decisionTime.getTime()) continue
      const status = String(row.status ?? 'todo')
      const urgent = row.priority === 'urgent'
      const entityKey = `task:${row.id}`
      const decision = startAttentionDecision('task', status, row.priority)
      if (!decision) continue
      candidates.push({
        entityKey,
        relevance: decision.relevance,
        observedAt: row.updated_at,
        item: {
          id: entityKey,
          kind: 'task',
          title: normalizeStartTitle(row.title, 'Open task'),
          subtitle: [row.company_name, row.initiative_name].filter(Boolean).join(' · ') || null,
          href: `/tasks/${encodeURIComponent(row.id)}`,
          reason: 'The task is past its due date.',
          priority: urgent ? 94 : 84,
          due_at: dueAt,
          status,
          metadata: {
            task_id: row.id,
            priority: row.priority,
            company_name: row.company_name,
            initiative_name: row.initiative_name,
            created_at: formatDateTimeLabel(row.updated_at),
          },
          reason_key: decision.reasonKey,
          reason_params: { due_at: dueAt, priority: toText(row.priority) },
          urgency_band: decision.urgencyBand,
        },
      })
    }

    const items = finalizeStartDecisionItems(candidates, decisionTime)

    return {
      items: items.slice(0, 10),
      source_status,
    }
  }

  private buildNowTiles(input: {
    attentionItems: StartAttentionItem[]
    workforceGroups: StartWorkforceUpdateGroup[]
    recentEmails: StartEmailItem[]
    upcomingCalendar: StartCalendarItem[]
    recentLearnings: StartLearningItem[]
    recentContext: StartContextItem[]
  }): StartNowTile[] {
    const blockedCount = input.attentionItems.length
    const overdueCount = input.attentionItems.filter((item) => item.kind === 'task').length
    const runningCount = input.workforceGroups.reduce(
      (count, group) =>
        count + group.updates.filter((update) => update.status === 'running').length,
      0
    )
    const needsInputCount = input.workforceGroups.reduce(
      (count, group) =>
        count + group.updates.filter((update) => update.status === 'needs_input').length,
      0
    )
    const nextEvent = input.upcomingCalendar[0] ?? null
    const nextEmail = input.recentEmails[0] ?? null
    const latestLearning = input.recentLearnings[0] ?? null

    return [
      {
        id: 'attention',
        label: 'Attention',
        value: String(blockedCount),
        description: 'items need a decision',
        href: '/approvals',
        metadata: { blocked_count: blockedCount, overdue_count: overdueCount },
      },
      {
        id: 'workforce',
        label: 'Workforce',
        value: String(runningCount + needsInputCount),
        description: `${runningCount} running, ${needsInputCount} waiting`,
        href: '/employees',
        metadata: { running_count: runningCount, needs_input_count: needsInputCount },
      },
      {
        id: 'mail',
        label: 'Mail',
        value: String(input.recentEmails.length),
        description: nextEmail ? truncateText(nextEmail.subject, 40) : 'no new email',
        href: '/inbox',
        metadata: { latest_email_id: nextEmail?.id ?? null },
      },
      {
        id: 'calendar',
        label: 'Calendar',
        value: String(input.upcomingCalendar.length),
        description: nextEvent ? truncateText(nextEvent.title, 40) : 'nothing scheduled soon',
        href: '/calendar',
        metadata: { next_event_id: nextEvent?.id ?? null },
      },
      {
        id: 'learning',
        label: 'Learnings',
        value: String(input.recentLearnings.length),
        description: latestLearning ? truncateText(latestLearning.summary, 40) : 'no new insights',
        href: '/operations/knowledge',
        metadata: { latest_learning_id: latestLearning?.id ?? null },
      },
      {
        id: 'context',
        label: 'Context',
        value: String(input.recentContext.length),
        description: 'recent items to resume from',
        href: '/launcher',
        metadata: { recent_context_count: input.recentContext.length },
      },
    ]
  }

  private async loadWorkforceSection(input: {
    tenantId: string
    userId: string
    lastVisitAt: string | null
  }): Promise<{
    groups: StartWorkforceUpdateGroup[]
    source_status: StartSourceStatusMap
  }> {
    const source_status: StartSourceStatusMap = {}
    const decisionTime = new Date()
    const result = await this.safeArrayLoad(async () => {
      const rows = (await this.db
        .selectFrom('agent_runs as run')
        .leftJoin('agent as agent', 'agent.id', 'run.acting_agent_id')
        .select([
          'run.id',
          'run.goal',
          'run.run_type',
          'run.created_by',
          'run.memory_context',
          'run.inputs_snapshot',
          'run.created_at',
          'run.status',
          'run.updated_at',
          'run.current_step',
          'run.max_steps',
          'run.acting_agent_id',
          'run.total_cost_microcents',
          'agent.display_name as agent_display_name',
          'agent.avatar_url as agent_avatar_url',
          // agent_runs carries no start column: a row is inserted while the run is still
          // 'planning', so created_at is not a run start. The earliest recorded step is the
          // first measurable moment the run actually executed, and null until one exists.
          sql<Date | null>`(
            select min(step.created_at)
            from agent_steps as step
            where step.run_id = run.id
          )`.as('run_started_at'),
        ])
        .where('run.tenant_id', '=', input.tenantId)
        .where('run.created_by', '=', input.userId)
        // Scope and provenance precede the existing page limit: internal rows cannot crowd out owner work.
        .where(sql<boolean>`(
          (run.run_type in ('general','task_execution')
            and jsonb_typeof(run.memory_context->'created_from_message_id')='string')
          or (run.run_type='general' and run.memory_context ? 'dry_run'
            and not (run.memory_context ? 'triage')
            and case when jsonb_typeof(run.inputs_snapshot->'candidate_snapshot')='array'
              then jsonb_array_length(run.inputs_snapshot->'candidate_snapshot') else 0 end > 0)
        )`)
        .where(
          sql<boolean>`run.status in ('running', 'paused', 'needs_input', 'completed', 'failed')`
        )
        .orderBy(
          sql`case run.status when 'needs_input' then 0 when 'failed' then 1 when 'paused' then 2 when 'running' then 3 else 4 end`,
          'asc'
        )
        .orderBy(sql`coalesce((select min(step.created_at) from agent_steps as step where step.run_id=run.id),run.created_at)`, 'desc')
        .orderBy('run.id', 'asc')
        .execute()) as any[]
      return rows
    }, 'No recent workforce activity')

    source_status.workforce = { status: result.status, reason: result.reason }

    const candidates: StartDecisionCandidate<StartWorkforceUpdate>[] = []
    const agentDirectory = new Map<
      string,
      { agent_id: string | null; agent_label: string; avatar_url: string | null }
    >()

    for (const row of result.rows) {
      const agentId = row.acting_agent_id ? String(row.acting_agent_id) : 'unassigned'
      const agentLabel = toText(row.agent_display_name) ?? 'AI employee'
      const status = String(row.status ?? 'running') as StartWorkforceUpdate['status']
      if (!['running', 'paused', 'needs_input', 'completed', 'failed'].includes(status)) continue

      const activityAt=row.run_started_at??row.created_at

      const decision = startWorkforceDecision(status)
      if (!decision) continue

      const entityKey = `run:${row.id}`
      const updatedAt = formatDateTimeLabel(row.updated_at) ?? nowIso()
      candidates.push({
        entityKey,
        relevance: decision.relevance,
        observedAt: activityAt,
        item: {
          id: entityKey,
          status,
          title: normalizeStartTitle(row.goal, 'Untitled run'),
          summary:
            status === 'needs_input'
              ? 'Waiting for your input'
              : status === 'paused'
                ? 'Paused mid-run'
                : status === 'failed'
                  ? 'Run failed and needs review'
                  : status === 'completed'
                    ? 'Completed'
                    : `Step ${row.current_step}/${row.max_steps}`,
          href: `/operations/runs/${encodeURIComponent(row.id)}`,
          updated_at: updatedAt,
          is_since_last_visit: isStartUpdateSinceLastVisit(activityAt, input.lastVisitAt),
          run_started_at: formatDateTimeLabel(row.run_started_at),
          metadata: {
            ...startWorkforceProvenance(row,input.userId),
            run_id: row.id,
            agent_id: row.acting_agent_id,
            current_step: row.current_step,
            max_steps: row.max_steps,
            total_cost_microcents: row.total_cost_microcents,
          },
          reason_key: decision.reasonKey,
          reason_params:
            status === 'running'
              ? {
                  current_step: toFiniteNumber(row.current_step),
                  max_steps: toFiniteNumber(row.max_steps),
                }
              : { status },
          urgency_band: decision.urgencyBand,
        },
      })

      const directoryEntry = {
        agent_id: row.acting_agent_id ?? null,
        agent_label: agentLabel,
        avatar_url: row.agent_avatar_url ?? null,
      }
      const currentDirectoryEntry = agentDirectory.get(agentId)
      if (
        !currentDirectoryEntry ||
        JSON.stringify(directoryEntry).localeCompare(JSON.stringify(currentDirectoryEntry)) < 0
      ) {
        agentDirectory.set(agentId, directoryEntry)
      }
    }

    const rankedUpdates = finalizeStartDecisionItems(candidates, decisionTime)
    const groupsByAgent = new Map<string, StartWorkforceUpdateGroup>()
    for (const update of rankedUpdates) {
      const agentId = toText(update.metadata.agent_id) ?? 'unassigned'
      const directoryEntry = agentDirectory.get(agentId) ?? {
        agent_id: null,
        agent_label: 'AI employee',
        avatar_url: null,
      }
      const group = groupsByAgent.get(agentId) ?? { ...directoryEntry, updates: [] }
      group.updates.push(update)
      groupsByAgent.set(agentId, group)
    }

    const groups = Array.from(groupsByAgent.values())
      .sort((left, right) => {
        const rankDelta = (left.updates[0]?.rank ?? Infinity) - (right.updates[0]?.rank ?? Infinity)
        if (rankDelta !== 0) return rankDelta
        return (left.agent_id ?? 'unassigned').localeCompare(right.agent_id ?? 'unassigned')
      })

    return { groups, source_status }
  }

  private async loadRecentEmailsSection(input: { tenantId: string; userId: string }): Promise<{
    items: StartEmailItem[]
    source_status: StartSourceStatusMap
  }> {
    const source_status: StartSourceStatusMap = {}
    const result = await this.safeArrayLoad(async () => {
      const rows = (await this.db
        .selectFrom('email_message as em')
        .select([
          'em.id',
          'em.thread_id',
          'em.subject',
          'em.snippet',
          'em.direction',
          'em.received_at',
          'em.updated_at',
          'em.from_name',
          'em.from_email_norm',
          'em.source_provider',
          'em.source_account_id',
        ])
        .where('em.tenant_id', '=', input.tenantId)
        .where('em.user_id', '=', input.userId)
        .where('em.deleted_at', 'is', null)
        .orderBy('em.received_at', 'desc')
        .orderBy('em.updated_at', 'desc')
        .limit(5)
        .execute()) as any[]
      return rows
    }, 'No recent email')

    source_status.communication = { status: result.status, reason: result.reason }

    return {
      items: result.rows.map((row) => ({
        id: row.id,
        thread_id: row.thread_id ?? null,
        subject: truncateText(toText(row.subject) ?? 'Untitled email', 96),
        from_label: toText(row.from_name) ?? toText(row.from_email_norm) ?? 'Unknown sender',
        preview: truncateText(toText(row.snippet) ?? null, 140) || null,
        href: '/inbox',
        direction: row.direction ?? null,
        received_at: formatDateTimeLabel(row.received_at ?? row.updated_at) ?? nowIso(),
        metadata: {
          source_provider: row.source_provider,
          source_account_id: row.source_account_id,
          thread_id: row.thread_id,
        },
      })),
      source_status,
    }
  }

  private async loadUpcomingCalendarSection(input: { tenantId: string; userId: string }): Promise<{
    items: StartCalendarItem[]
    source_status: StartSourceStatusMap
  }> {
    const source_status: StartSourceStatusMap = {}

    const result = await this.safeArrayLoad(async () => {
      const preferenceRow = await this.db
        .selectFrom('user_preferences')
        .select('additional_preferences')
        .where('user_id', '=', input.userId)
        .executeTakeFirst()
      const localePreferences = isObject(preferenceRow?.additional_preferences?.locale)
        ? preferenceRow.additional_preferences.locale
        : {}
      const configuredTimeZone = localePreferences.time_zone
      const timeZone = isValidTimeZone(configuredTimeZone) ? configuredTimeZone : serverTimeZone()

      const rows = (await this.db
        .selectFrom('calendar_event as ce')
        .select([
          'ce.id',
          'ce.title',
          'ce.description',
          'ce.start_time',
          'ce.end_time',
          'ce.start_date',
          'ce.end_date',
          'ce.is_all_day as all_day',
          'ce.raw',
          'ce.status',
          'ce.location',
          'ce.updated_at',
          'ce.source_provider as provider_id',
          'ce.source_object_id as provider_event_id',
          'ce.source_account_id',
          sql<string>`to_char(timezone(${timeZone}, now()), 'YYYY-MM-DD')`.as('local_day'),
          sql<boolean | null>`(
            SELECT master.is_all_day
            FROM calendar_event master
            WHERE master.tenant_id = ce.tenant_id
              AND master.user_id = ce.user_id
              AND master.source_provider = ce.source_provider
              AND master.source_account_id = ce.source_account_id
              AND master.source_object_id = ce.series_master_source_object_id
              AND master.deleted_at IS NULL
            LIMIT 1
          )`.as('series_master_is_all_day'),
        ])
        .where('ce.tenant_id', '=', input.tenantId)
        .where('ce.user_id', '=', input.userId)
        .where('ce.deleted_at', 'is', null)
        .where(calendarEventActiveSql('ce'))
        .where(
          sql<boolean>`(
          (
            ce.is_all_day = true
            AND ce.start_date <= timezone(${timeZone}, now())::date
            AND COALESCE(ce.end_date, ce.start_date) >= timezone(${timeZone}, now())::date
          )
          OR
          (
            COALESCE(ce.is_all_day, false) = false
            AND COALESCE(
              ce.start_time,
              ce.start_date::timestamp AT TIME ZONE ${timeZone}
            ) < (
              date_trunc('day', timezone(${timeZone}, now())) + interval '1 day'
            ) AT TIME ZONE ${timeZone}
            AND COALESCE(
              ce.end_time,
              ce.end_date::timestamp AT TIME ZONE ${timeZone},
              ce.start_time,
              ce.start_date::timestamp AT TIME ZONE ${timeZone}
            ) >= date_trunc('day', timezone(${timeZone}, now())) AT TIME ZONE ${timeZone}
          )
        )`
        )
        .where('ce.status', '!=', 'cancelled')
        .orderBy(
          sql`COALESCE(ce.start_time, ce.start_date::timestamp AT TIME ZONE ${timeZone})`,
          'asc'
        )
        .execute()) as any[]
      return rows
        .map((row) => {
          const normalized = withInheritedAllDay({ ...row, is_all_day: Boolean(row.all_day) })
          const allDay = normalized.is_all_day
          const startDate = allDay ? calendarDateOnly(normalized.start_date) : null
          const endDate = allDay
            ? calendarDateOnly(normalized.end_date ?? normalized.start_date)
            : null
          return { ...normalized, all_day: allDay, start_date: startDate, end_date: endDate }
        })
        .filter(
          (row) =>
            !row.all_day ||
            (row.start_date !== null &&
              row.end_date !== null &&
              row.start_date <= row.local_day &&
              row.local_day <= row.end_date)
        )
    }, 'No calendar events today')

    source_status.calendar = { status: result.status, reason: result.reason }

    return {
      items: result.rows.map((row) => ({
        id: row.id,
        title: truncateText(toText(row.title) ?? 'Untitled event', 96),
        subtitle:
          truncateText(toText(row.location) ?? toText(row.description) ?? null, 120) || null,
        start_at:
          formatDateTimeLabel(row.all_day ? row.start_date : (row.start_time ?? row.start_date)) ??
          nowIso(),
        end_at: formatDateTimeLabel(row.all_day ? row.end_date : (row.end_time ?? row.end_date)),
        start_date: row.all_day ? row.start_date : null,
        end_date: row.all_day ? row.end_date : null,
        is_all_day: Boolean(row.all_day),
        status: String(row.status ?? 'confirmed'),
        href: '/calendar',
        metadata: {
          provider_id: row.provider_id,
          provider_event_id: row.provider_event_id,
          source_account_id: row.source_account_id,
        },
      })),
      source_status,
    }
  }

  /** N4 provenance enrichment inside this existing learning reader, after unit admission only.
   * The mail owner's current reader admits locator-only IDs; evidence alone is never a read grant. */
  private async readRecentLearningMailSourceRefs(
    input: {tenantId:string;userId:string;unitId:string}, directRefs: string[]
  ): Promise<string[]> {
    const evidence = await collectAtomicQueryPages(after => readLearningEvidencePage(this.db, input.tenantId, input.unitId, after))
    const refs = new Set(directRefs)
    for(const row of evidence){
      const locator = row.locator_json as {type?:unknown;segment_ref?:{tenant_id?:unknown;object_type?:unknown;object_id?:unknown}}|null
      if(locator?.type!=='text_span' || locator.segment_ref?.tenant_id!==input.tenantId)continue
      for(const ref of startLearningMailSourceRefs({sources:[locator.segment_ref]}))refs.add(ref)
    }
    const {readBackgroundSourceObject}=await import('./read-adapters/BackgroundWorkReadAdapter')
    const admitted:string[]=[]
    for(const ref of [...refs].sort())if(await readBackgroundSourceObject(this.db,input,ref))admitted.push(ref)
    return admitted
  }

  private async readSelectedRecentLearning(
    reader: AtomicContextV2Reader,
    input: { tenantId: string; userId: string; subjectId: string; unitId: string; includeMailProvenance?:boolean }
  ): Promise<{
    value: unknown
    visible: boolean
    mailSourceRefs: string[]
    pagesRead: number
    bytesRead: number
    contextStatus: string
    maxPageReportedOmittedCount: number
    fullViewExhausted: boolean
  }> {
    let after: string | undefined
    let pagesRead = 0
    let bytesRead = 0
    let maxPageReportedOmittedCount = 0
    let contextStatus = 'success'
    const seenCursors = new Set<string>()
    do {
      const context = await reader.readV2({
        tenant_id: input.tenantId,
        user_id: input.userId,
        object_ref_id: input.subjectId,
        profile: 'current',
        limit: 100,
        after,
      })
      pagesRead += 1
      if (!context) {
        throw new Error('Atomic recent-learnings context is unavailable.')
      }
      bytesRead += Buffer.byteLength(JSON.stringify(context))
      maxPageReportedOmittedCount = Math.max(
        maxPageReportedOmittedCount,
        context.omitted_count ?? 0
      )
      if (context.status === 'unknown') contextStatus = 'unknown'
      else if (context.status !== 'success' && contextStatus === 'success') {
        contextStatus = context.status
      }
      const selected = [
        ...context.current.units.map((entry) => entry.assertion),
        ...context.current.contradictions.flatMap((group) => group.assertions),
      ].find((entry) => entry.unit_id === input.unitId)
      if (selected) {
        const reliable = contextStatus !== 'unknown'
        return {
          value: reliable ? selected.value : null,
          visible: reliable,
          mailSourceRefs: !reliable ? [] : input.includeMailProvenance
            ? await timeLogolytics('sara.knowledge.provenance',
                () => this.readRecentLearningMailSourceRefs(input, startLearningMailSourceRefs(selected.lineage)))
            : startLearningMailSourceRefs(selected.lineage),
          pagesRead,
          bytesRead,
          contextStatus,
          maxPageReportedOmittedCount,
          fullViewExhausted: !context.continuation_ref,
        }
      }
      const next = context.continuation_ref
      if (!next) break
      if (seenCursors.has(next)) throw new Error('Atomic recent-learnings cursor repeated.')
      seenCursors.add(next)
      after = next
    } while (after !== undefined)
    return {
      value: null,
      visible: false,
      mailSourceRefs: [],
      pagesRead,
      bytesRead,
      contextStatus,
      maxPageReportedOmittedCount,
      fullViewExhausted: true,
    }
  }

  private async loadRecentLearningsSection(input: {
    tenantId: string
    userId?: string
    asOf?: Date
    snapshot?: string
    requestId?: string
    observations?: StartLearningShadowObservation[]
    sourceHashes?: Map<string, string>
  }): Promise<{
    items: StartLearningItem[]
    source_status: StartSourceStatusMap
  }> {
    const rolloutKey = {
      tenant_id: input.tenantId,
      capability_id: START_RECENT_LEARNINGS_ATOMIC_UNIT_CAPABILITY_ID,
      capability_version: START_RECENT_LEARNINGS_ATOMIC_UNIT_CAPABILITY_VERSION,
    }
    if (input.userId && !this.db.isTransaction) {
      const observations: StartLearningShadowObservation[] = []
      const sourceHashes = new Map<string, string>()
      const requestId = randomUUID()
      const section = await this.db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(async (trx) => {
          const anchor = await sql<{ as_of: Date; snapshot: string }>`
            SELECT transaction_timestamp() AS as_of, pg_current_snapshot()::text AS snapshot
          `.execute(trx)
          const { as_of, snapshot } = anchor.rows[0]
          return withLogolyticsSourceRevision(snapshot, () => new StartService(trx).loadRecentLearningsSection({
            ...input,
            asOf: as_of,
            snapshot,
            requestId,
            observations,
            sourceHashes,
          }))
        })
      if (section.source_status.feed?.status !== 'ready') return section
      if (section.items.length === 0) return section
      if (
        section.items.some(
          (item) =>
            item.metadata.atomic_unit_id &&
            !observations.some(
              (observation) =>
                observation.recordId === item.id &&
                observation.atomicUnitId === item.metadata.atomic_unit_id &&
                observation.primary === 'atomic'
            )
        )
      ) {
        return {
          items: [],
          source_status: {
            feed: { status: 'unavailable', reason: 'Atomic recent-learnings binding unavailable.' },
          },
        }
      }
      const current = await this.db
        .selectFrom('ai_knowledge_record as record')
        .select(['record.id', 'record.source_hash'])
        .where('record.tenant_id', '=', input.tenantId)
        .where(
          'record.id',
          'in',
          section.items.map((item) => item.id)
        )
        .where('record.is_current', '=', true)
        .where('record.invalidated_at', 'is', null)
        .where(tenantVisibleKnowledgeRecordSql('record', input.tenantId, input.userId))
        .execute()
      const currentById = new Map(current.map((row) => [row.id, row.source_hash]))
      if (
        current.length !== section.items.length ||
        [...sourceHashes].some(([id, hash]) => currentById.get(id) !== hash)
      ) {
        return {
          items: [],
          source_status: {
            feed: { status: 'unavailable', reason: 'Recent-learnings source changed during read.' },
          },
        }
      }
      if (observations.length === 0) return section
      const runtime = getAtomicUnitProductionRuntime(this.db)
      const [rolloutRead, linkRead] = await Promise.allSettled([
        runtime.rollout.getEffectiveRollout(rolloutKey),
        loadRecentLearningLinks(
          new KyselyAtomicUnitMemoryPromotionLinkStore(this.db),
          input.tenantId,
          observations.map((observation) => observation.recordId)
        ),
      ])
      const validated: StartLearningShadowObservation[] = []
      for (const observation of observations) {
        let currentAtomic = false
        try {
          if (rolloutRead.status === 'rejected') throw rolloutRead.reason
          const rollout = rolloutRead.value
          const sameDecision =
            rollout.state === 'decision_applied' &&
            rollout.decision_id === observation.rolloutDecisionId &&
            rollout.decision_revision === observation.rolloutDecisionRevision &&
            rollout.scorecard_id === observation.scorecardId &&
            (observation.primary === 'atomic'
              ? rollout.consumer_read_enabled
              : rollout.shadow_evaluation_enabled)
          const subject = await this.db
            .selectFrom('object_ref')
            .select(['source_version', 'source_hash'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', observation.subjectId)
            .where('deleted_at', 'is', null)
            .where('no_ai_usage', '=', false)
            .executeTakeFirst()
          if (linkRead.status === 'rejected') throw linkRead.reason
          const links = linkRead.value
          const link = await links.findByLegacyKnowledgeRecord(input.tenantId, observation.recordId)
          const reader = runtime.atomicContext as typeof runtime.atomicContext &
            Partial<AtomicContextV2Reader>
          if (
            sameDecision &&
            subject &&
            String(subject.source_version) === observation.subjectVersion &&
            subject.source_hash === observation.subjectHash &&
            link?.atomicUnitId === observation.atomicUnitId &&
            link.sourceHash === observation.legacySourceHash &&
            (await links.validateAtomicLineage(link)) &&
            typeof reader.readV2 === 'function'
          ) {
            const reread = await this.readSelectedRecentLearning(reader as AtomicContextV2Reader, {
              tenantId: input.tenantId,
              userId: input.userId,
              subjectId: observation.subjectId,
              unitId: observation.atomicUnitId,
              includeMailProvenance: observation.primary==='atomic',
            })
            currentAtomic =
              (observation.primary !== 'atomic' || reread.contextStatus !== 'unknown') &&
              reread.visible === observation.atomicVisible &&
              (!reread.visible || startShadowHash(reread.value) === observation.atomicValueHash) &&
              // Keep the newly displayed grouping identities bound to the final authorized read.
              (observation.primary !== 'atomic' ||
                startShadowHash(reread.mailSourceRefs) === startShadowHash(observation.atomicMailSourceRefs))
          }
        } catch {
          currentAtomic = false
        }
        if (!currentAtomic) {
          reportStartShadowUnavailable('source_or_authorization_changed', observation.recordId)
          if (observation.primary === 'atomic') {
            return {
              items: [],
              source_status: {
                feed: {
                  status: 'unavailable',
                  reason: 'Atomic recent-learnings source authorization changed during read.',
                },
              },
            }
          }
          continue
        }
        validated.push(observation)
      }
      await this.persistStartLearningShadow({
        tenantId: input.tenantId,
        requestId,
        observations: validated,
      })
      return section
    }
    const source_status: StartSourceStatusMap = {}
    const result = await this.safeArrayLoad(async () => {
      const rows = await timeLogolytics('sara.knowledge.records', async end => {
        const rows = (await this.db
          .selectFrom('ai_knowledge_record as record')
          .select([
            'record.id',
            'record.record_type',
            'record.primary_entity_type',
            'record.language',
            'record.title',
            'record.summary_short',
            'record.summary_long',
            'record.status_text',
            'record.generated_at',
            'record.updated_at',
            'record.importance_score',
            'record.signal_strength',
            'record.source_hash',
          ])
          .where('record.tenant_id', '=', input.tenantId)
          .where('record.is_current', '=', true)
          .where('record.invalidated_at', 'is', null)
          // Tenant-wide feed: records that carry mail content are not shown (issue 1298).
          .where(tenantVisibleKnowledgeRecordSql('record', input.tenantId, input.userId))
          .orderBy('record.generated_at', 'desc')
          .execute()) as any[]
        end({ 'sara.knowledge.records': rows.length })
        return rows
      })
      for (const row of rows) input.sourceHashes?.set(row.id, row.source_hash)
      const userId = input.userId
      if (!userId || rows.length === 0) return rows.map((row) => ({ row, atomic: null as null }))
      const clock = input.asOf ? () => input.asOf! : undefined
      const runtime = getAtomicUnitProductionRuntime(this.db, clock)
      const links = await loadRecentLearningLinks(
        new KyselyAtomicUnitMemoryPromotionLinkStore(this.db, clock),
        input.tenantId,
        rows.map((row) => row.id)
      )
      const rollout = await runtime.rollout.getEffectiveRollout(rolloutKey)
      const selectedRollout = { getEffectiveRollout: () => Promise.resolve(rollout) }
      const resolved: Array<{row:any;atomic:any}>=[]
      for(let offset=0;offset<rows.length;offset+=5){
      resolved.push(...await Promise.all(
        rows.slice(offset,offset+5).map(async (row) => {
          const selection = await selectAtomicUnitMemoryForConsumer({
            tenantId: input.tenantId,
            legacyKnowledgeRecordId: row.id,
            capabilityId: START_RECENT_LEARNINGS_ATOMIC_UNIT_CAPABILITY_ID,
            capabilityVersion: START_RECENT_LEARNINGS_ATOMIC_UNIT_CAPABILITY_VERSION,
            links,
            rollout: selectedRollout,
          })
          if (selection.primary === 'unavailable') {
            throw new Error(
              'Atomic recent-learnings source authorization or lineage is unavailable.'
            )
          }
          const link =
            selection.primary === 'legacy' && rollout.shadow_evaluation_enabled
              ? await links.findByLegacyKnowledgeRecord(input.tenantId, row.id)
              : null
          const selectedUnitId =
            selection.primary === 'atomic' ? selection.atomicUnitId : link?.atomicUnitId
          const preparedMemoryCandidateId =
            selection.primary === 'atomic'
              ? selection.preparedMemoryCandidateId
              : link?.preparedMemoryCandidateId
          if (!selectedUnitId || !preparedMemoryCandidateId) {
            if (rollout.shadow_evaluation_enabled) {
              reportStartShadowUnavailable('atomic_link_missing', row.id)
            }
            return { row, atomic: null as null }
          }
          if (
            selection.primary === 'legacy' &&
            (!link || !(await links.validateAtomicLineage(link)))
          ) {
            reportStartShadowUnavailable('atomic_lineage_unavailable', row.id)
            return { row, atomic: null as null }
          }

          const unit = await timeLogolytics('sara.knowledge.subject',
            () => readLearningUnitSubject(this.db, input.tenantId, selectedUnitId))
          if (!unit?.subject_object_ref_id) {
            if (selection.primary === 'legacy') {
              reportStartShadowUnavailable('atomic_subject_unavailable', row.id)
              return { row, atomic: null as null }
            }
            throw new Error('Atomic recent-learnings subject is unavailable.')
          }
          const contextReader = runtime.atomicContext as typeof runtime.atomicContext &
            Partial<AtomicContextV2Reader>
          if (typeof contextReader.readV2 !== 'function') {
            if (selection.primary === 'legacy') {
              reportStartShadowUnavailable('atomic_reader_unavailable', row.id)
              return { row, atomic: null as null }
            }
            throw new Error('Atomic recent-learnings continuation is unavailable.')
          }
          let atomic: {
            value: unknown
            visible: boolean
            mailSourceRefs: string[]
            pagesRead: number
            bytesRead: number
            contextStatus: string
            maxPageReportedOmittedCount: number
            fullViewExhausted: boolean
          }
          try {
            atomic = await timeLogolytics('sara.knowledge.context', async end => {
              const context = await this.readSelectedRecentLearning(contextReader as AtomicContextV2Reader, {
                tenantId: input.tenantId,
                userId,
                subjectId: unit.subject_object_ref_id,
                unitId: selectedUnitId,
                includeMailProvenance: selection.primary==='atomic',
              })
              end({
                'sara.knowledge.pages': context.pagesRead,
                'sara.knowledge.bytes': context.bytesRead,
                'sara.knowledge.context_status': context.contextStatus,
                'sara.knowledge.visible': context.visible,
              })
              return context
            })
          } catch (error) {
            if (selection.primary !== 'legacy') throw error
            reportStartShadowUnavailable('atomic_read_unavailable', row.id)
            return { row, atomic: null as null }
          }
          if (!atomic.visible) {
            if (selection.primary === 'atomic') {
              throw new Error('Selected Atomic Unit is not present in the current visible context.')
            }
            reportStartShadowUnavailable(
              atomic.contextStatus === 'unknown'
                ? 'atomic_context_unknown'
                : 'atomic_unit_not_in_current_context',
              row.id
            )
          }
          if (selection.primary === 'atomic' && atomic.contextStatus === 'unknown') {
            throw new Error('Atomic recent-learnings context is unavailable.')
          }
          if (input.observations && input.asOf && input.snapshot) {
            const subject = await this.db
              .selectFrom('object_ref')
              .select(['source_version', 'source_hash'])
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', unit.subject_object_ref_id)
              .where('deleted_at', 'is', null)
              .where('no_ai_usage', '=', false)
              .executeTakeFirst()
            const currentLink =
              link ?? (await links.findByLegacyKnowledgeRecord(input.tenantId, row.id))
            if (!subject || !currentLink || row.source_hash !== currentLink.sourceHash) {
              if (selection.primary === 'atomic') {
                throw new Error('Atomic recent-learnings source binding is unavailable.')
              }
              reportStartShadowUnavailable('source_binding_unavailable', row.id)
            } else if (subject) {
              const legacyValue =
                (toText(row.summary_short) ??
                  toText(row.status_text) ??
                  truncateText(toText(row.summary_long) ?? null, 160)) ||
                'No summary'
              input.observations.push({
                recordId: row.id,
                legacySourceHash: row.source_hash,
                subjectId: unit.subject_object_ref_id,
                subjectVersion: String(subject.source_version),
                subjectHash: subject.source_hash.toString(),
                atomicUnitId: selectedUnitId,
                atomicValueHash: atomic.visible ? startShadowHash(atomic.value) : null,
                atomicMailSourceRefs: atomic.mailSourceRefs,
                legacyValueHash: startShadowHash(legacyValue),
                legacyLength: legacyValue.length,
                atomicLength: atomic.visible ? (JSON.stringify(atomic.value)?.length ?? 0) : null,
                atomicShape: atomic.visible
                  ? atomic.value === null
                    ? 'null'
                    : Array.isArray(atomic.value)
                      ? 'array'
                      : typeof atomic.value
                  : 'unknown',
                atomicVisible: atomic.visible,
                primary: selection.primary,
                scorecardId: rollout.scorecard_id,
                rolloutDecisionId: rollout.decision_id,
                rolloutDecisionRevision: rollout.decision_revision,
                asOf: input.asOf.toISOString(),
                snapshot: input.snapshot,
                pagesRead: atomic.pagesRead,
                bytesRead: atomic.bytesRead,
                contextStatus: atomic.contextStatus,
                maxPageReportedOmittedCount: atomic.maxPageReportedOmittedCount,
                fullViewExhausted: atomic.fullViewExhausted,
              })
            }
          }
          return {
            row,
            atomic:
              selection.primary === 'atomic'
                ? { unitId: selectedUnitId, value: atomic.value, mailSourceRefs: atomic.mailSourceRefs }
                : null,
          }
        })
      ))
      }
      return resolved
    }, 'No recent learnings')

    source_status.feed = { status: result.status, reason: result.reason }

    return {
      items: result.rows.map(({ row, atomic }) => {
        const title = toText(row.title) ?? toText(row.record_type) ?? 'Learning'
        const longSummary = truncateText(toText(row.summary_long) ?? null, 160)
        const summary = atomic
          ? typeof atomic.value === 'string'
            ? atomic.value
            : JSON.stringify(atomic.value)
          : (toText(row.summary_short) ?? toText(row.status_text) ?? longSummary)
        return {
          id: row.id,
          title: truncateText(title, 96),
          summary: summary || 'No summary',
          href: '/operations/knowledge',
          created_at: formatDateTimeLabel(row.generated_at ?? row.updated_at) ?? nowIso(),
          metadata: {
            record_type: row.record_type,
            primary_entity_type: row.primary_entity_type ?? null,
            language: row.language ?? null,
            importance_score: row.importance_score,
            signal_strength: row.signal_strength,
            ...(atomic ? { atomic_unit_id: atomic.unitId, mail_source_refs: atomic.mailSourceRefs } : {}),
          },
        }
      }),
      source_status,
    }
  }

  private async persistStartLearningShadow(input: {
    tenantId: string
    requestId: string
    observations: StartLearningShadowObservation[]
  }): Promise<void> {
    const evaluations = new ToolBrokerEvaluationService(this.db)
    for (const observation of input.observations) {
      if (!observation.scorecardId) {
        reportStartShadowUnavailable('scorecard_link_unavailable', observation.recordId)
        continue
      }
      try {
        await evaluations.persistEvaluationArtifact({
          tenantId: input.tenantId,
          capabilityId: START_RECENT_LEARNINGS_ATOMIC_UNIT_CAPABILITY_ID,
          capabilityVersion: START_RECENT_LEARNINGS_ATOMIC_UNIT_CAPABILITY_VERSION,
          scorecardId: observation.scorecardId,
          artifactKind: 'start_recent_learnings_shadow_diff',
          schemaVersion: 'sara.start-recent-learnings-shadow-diff.v1',
          idempotencyKey: `start-recent-learnings:${input.requestId}:${observation.recordId}`,
          artifact: {
            request_id_hash: startShadowHash(input.requestId),
            record_id_hash: startShadowHash(observation.recordId),
            atomic_unit_id_hash: startShadowHash(observation.atomicUnitId),
            source_visibility_revision: observation.snapshot,
            as_of: observation.asOf,
            output_budget: 5,
            atomic_page_size: 100,
            atomic_pages_read: observation.pagesRead,
            atomic_response_bytes: observation.bytesRead,
            primary: observation.primary,
            context_status: observation.contextStatus,
            max_page_reported_omitted_count: observation.maxPageReportedOmittedCount,
            continuation_exhausted: observation.fullViewExhausted,
            comparison_scope: 'start_visible_legacy_feed_top_5_and_linked_unit_per_record',
            comparison_status: observation.atomicVisible
              ? 'selected_unit_structural_observation'
              : observation.contextStatus === 'unknown'
                ? 'unavailable_atomic_context_unknown'
                : 'unavailable_atomic_unit_not_in_current_context',
            source_binding_verified: true,
            legacy_present: observation.legacyLength > 0,
            atomic_present: observation.atomicVisible ? true : null,
            legacy_shape: 'string',
            atomic_shape: observation.atomicShape,
            legacy_length: observation.legacyLength,
            atomic_length: observation.atomicLength,
            representation_hash_equal: observation.atomicVisible
              ? observation.legacyValueHash === observation.atomicValueHash
              : null,
            legacy_value_hash: observation.legacyValueHash,
            atomic_value_hash: observation.atomicValueHash,
          },
          provenance: {
            legacy_source_hash: observation.legacySourceHash,
            subject_source_version: observation.subjectVersion,
            subject_source_hash: observation.subjectHash,
            rollout_decision_id: observation.rolloutDecisionId,
            rollout_decision_revision: observation.rolloutDecisionRevision,
          },
        })
      } catch {
        reportStartShadowUnavailable('artifact_persistence_failed', observation.recordId)
      }
    }
  }

  private async loadRecentContextSection(input: { tenantId: string; userId: string }): Promise<{
    items: StartContextItem[]
    source_status: StartSourceStatusMap
  }> {
    const source_status: StartSourceStatusMap = {}

    const [tasksResult, notesResult, peopleResult, companiesResult, initiativesResult] =
      await Promise.all([
        this.safeArrayLoad(async () => {
          const rows = (await this.db
            .selectFrom('task as task')
            .leftJoin('company as company', 'company.id', 'task.company_id')
            .leftJoin('initiative as initiative', 'initiative.id', 'task.initiative_id')
            .select([
              'task.id',
              'task.title',
              'task.status',
              'task.updated_at',
              'task.due_date',
              'task.priority',
              'company.name as company_name',
              'initiative.name as initiative_name',
            ])
            .where('task.tenant_id', '=', input.tenantId)
            .where('task.deleted_at', 'is', null)
            .where(sql<boolean>`task.status not in ('done', 'cancelled')`)
            .where(notInProjectInbox('task'))
            .orderBy('task.updated_at', 'desc')
            .execute()) as any[]
          return rows
        }, 'No recent tasks'),
        this.safeArrayLoad(async () => {
          const rows = (await this.db
            .selectFrom('notes as note')
            .select([
              'note.id',
              'note.title',
              'note.preview_text',
              'note.status',
              'note.pinned',
              'note.updated_at',
            ])
            .where('note.tenant_id', '=', input.tenantId)
            .where('note.deleted_at', 'is', null)
            .where(
              sql<boolean>`(note.status = 'active' or note.pinned = true)`
            )
            .orderBy('note.pinned', 'desc')
            .orderBy('note.updated_at', 'desc')
            .execute()) as any[]
          return rows
        }, 'No recent notes'),
        this.safeArrayLoad(async () => {
          const rows = (await this.db
            .selectFrom('contact as person')
            .select([
              'person.id',
              'person.first_name',
              'person.last_name',
              'person.contacts',
              'person.updated_at',
            ])
            .where('person.tenant_id', '=', input.tenantId)
            .orderBy('person.updated_at', 'desc')
            .execute()) as any[]
          return rows
        }, 'No recent people'),
        this.safeArrayLoad(async () => {
          const rows = (await this.db
            .selectFrom('company as company')
            .select(['company.id', 'company.name', 'company.industry', 'company.updated_at'])
            .where('company.tenant_id', '=', input.tenantId)
            .orderBy('company.updated_at', 'desc')
            .execute()) as any[]
          return rows
        }, 'No recent companies'),
        this.safeArrayLoad(async () => {
          const rows = (await this.db
            .selectFrom('initiative as initiative')
            .select([
              'initiative.id',
              'initiative.name',
              'initiative.status',
              'initiative.updated_at',
              'initiative.hat_id',
            ])
            .where('initiative.tenant_id', '=', input.tenantId)
            .orderBy('initiative.updated_at', 'desc')
            .execute()) as any[]
          return rows
        }, 'No recent initiatives'),
      ])

    source_status.tasks = { status: tasksResult.status, reason: tasksResult.reason }
    source_status.notes = { status: notesResult.status, reason: notesResult.reason }

    const items: Array<StartContextItem & { score: number }> = []

    for (const row of tasksResult.rows) {
      items.push({
        id: `task:${row.id}`,
        kind: 'task',
        title: truncateText(toText(row.title) ?? 'Untitled task', 72),
        subtitle: [row.company_name, row.initiative_name].filter(Boolean).join(' · ') || null,
        href: `/tasks/${encodeURIComponent(row.id)}`,
        updated_at: formatDateTimeLabel(row.updated_at) ?? nowIso(),
        metadata: {
          task_id: row.id,
          status: row.status,
          due_date: formatDateTimeLabel(row.due_date),
        },
        score: 1000 - (Date.now() - new Date(row.updated_at).getTime()) / 3600000,
      })
    }

    for (const row of notesResult.rows) {
      items.push({
        id: `note:${row.id}`,
        kind: 'note',
        title: truncateText(toText(row.title) ?? 'Untitled note', 72),
        subtitle: truncateText(toText(row.preview_text) ?? null, 120) || null,
        href: `/notes/${encodeURIComponent(row.id)}`,
        updated_at: formatDateTimeLabel(row.updated_at) ?? nowIso(),
        metadata: {
          note_id: row.id,
          pinned: row.pinned,
          status: row.status,
        },
        score:
          (row.pinned ? 1000 : 900) - (Date.now() - new Date(row.updated_at).getTime()) / 3600000,
      })
    }

    for (const row of peopleResult.rows) {
      items.push({
        id: `person:${row.id}`,
        kind: 'person',
        title: truncateText(formatContactLabel(row.first_name, row.last_name), 72),
        subtitle: toText(row.contacts?.email) ?? null,
        href: `/contacts/${encodeURIComponent(row.id)}`,
        updated_at: formatDateTimeLabel(row.updated_at) ?? nowIso(),
        metadata: {
          person_id: row.id,
          email: row.contacts?.email ?? null,
        },
        score: 800 - (Date.now() - new Date(row.updated_at).getTime()) / 3600000,
      })
    }

    for (const row of companiesResult.rows) {
      items.push({
        id: `company:${row.id}`,
        kind: 'company',
        title: truncateText(toText(row.name) ?? 'Untitled company', 72),
        subtitle: toText(row.industry) ?? null,
        href: `/companies/${encodeURIComponent(row.id)}`,
        updated_at: formatDateTimeLabel(row.updated_at) ?? nowIso(),
        metadata: {
          company_id: row.id,
          industry: row.industry,
        },
        score: 700 - (Date.now() - new Date(row.updated_at).getTime()) / 3600000,
      })
    }

    for (const row of initiativesResult.rows) {
      items.push({
        id: `initiative:${row.id}`,
        kind: 'initiative',
        title: truncateText(toText(row.name) ?? 'Untitled initiative', 72),
        subtitle: toText(row.status) ?? null,
        href: `/hats/${encodeURIComponent(row.hat_id)}/initiatives/${encodeURIComponent(row.id)}`,
        updated_at: formatDateTimeLabel(row.updated_at) ?? nowIso(),
        metadata: {
          initiative_id: row.id,
          hat_id: row.hat_id,
          status: row.status,
        },
        score: 750 - (Date.now() - new Date(row.updated_at).getTime()) / 3600000,
      })
    }

    items.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
    })

    return {
      items: items.map(({ score: _score, ...item }) => item),
      source_status,
    }
  }

  private async getTenantSettingsObject(tenantId: string): Promise<Record<string, unknown>> {
    const query = sql<{ tenant_row: Record<string, unknown> }>`
        SELECT to_jsonb(t) AS tenant_row
        FROM tenant t
        WHERE t.id = ${tenantId}
        LIMIT 1
      `
    const result = await this.db.executeQuery(query.compile(this.db) as any)

    const tenantRow = (result.rows[0] as { tenant_row?: Record<string, unknown> } | undefined)
      ?.tenant_row
    if (!tenantRow) {
      throw new OperationError('Tenant not found', 'NOT_FOUND', 404)
    }

    return isObject(tenantRow.settings) ? tenantRow.settings : {}
  }

  private async getStoredTenantState(tenantId: string): Promise<StoredTenantStartState> {
    const tenantSettings = await this.getTenantSettingsObject(tenantId)
    return normalizeTenantStartState(tenantSettings.start)
  }

  private async saveTenantState(tenantId: string, state: StoredTenantStartState): Promise<void> {
    const tenantSettings = await this.getTenantSettingsObject(tenantId)
    const nextTenantSettings = {
      ...tenantSettings,
      start: state,
    }

    await this.db
      .updateTable('tenant')
      .set({
        settings: nextTenantSettings,
        updated_at: new Date(),
      })
      .where('id', '=', tenantId)
      .execute()
  }

  private async getStoredUserState(input: {
    tenantId: string
    userId: string
  }): Promise<StoredLayoutState> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_START_STATE_KEY)
      .executeTakeFirst()

    return normalizeUserStartState(row?.value)
  }

  private async saveUserState(input: {
    tenantId: string
    userId: string
    state: StoredLayoutState
  }): Promise<void> {
    const existing = await this.db
      .selectFrom('user_settings')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_START_STATE_KEY)
      .executeTakeFirst()

    if (existing) {
      await this.db
        .updateTable('user_settings')
        .set({
          value: input.state as any,
          updated_at: new Date(),
        })
        .where('id', '=', existing.id)
        .execute()
      return
    }

    await this.db
      .insertInto('user_settings')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId,
        key: USER_START_STATE_KEY,
        value: input.state as any,
        is_encrypted: false,
        value_encrypted: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()
  }

  private resolveCatalog(input: {
    tenantState: StoredTenantStartState
    userState: StoredLayoutState
  }): {
    system_presets: StartLayoutCatalogItem[]
    tenant_templates: StartLayoutCatalogItem[]
    personal_layouts: StartLayoutCatalogItem[]
    active_layout_id: string | null
    tenant_default_layout_id: string | null
    resolved_layout: StartLayoutCatalogItem
  } {
    const system_presets = buildSystemPresetItems(
      input.userState.active_layout_id,
      input.tenantState.default_layout_id
    )

    const tenant_templates = Object.values(input.tenantState.tenant_templates).map((layout) =>
      buildCatalogItem(layout, {
        isBuiltin: false,
        isActive: input.userState.active_layout_id === layout.id,
        isDefault: input.tenantState.default_layout_id === layout.id,
      })
    )

    const personal_layouts = Object.values(input.userState.personal_layouts).map((layout) =>
      buildCatalogItem(layout, {
        isBuiltin: false,
        isActive: input.userState.active_layout_id === layout.id,
        isDefault: input.tenantState.default_layout_id === layout.id,
      })
    )

    const resolved_layout = pickResolvedLayout(
      system_presets,
      tenant_templates,
      personal_layouts,
      input.userState.active_layout_id,
      input.tenantState.default_layout_id
    )

    return {
      system_presets,
      tenant_templates,
      personal_layouts,
      active_layout_id: input.userState.active_layout_id,
      tenant_default_layout_id: input.tenantState.default_layout_id,
      resolved_layout,
    }
  }

  private async loadWeeklyPriorities(input: { tenantId: string; userId: string }) {
    try {
      // Reuse the own-user AU reader: authorization, privacy, current heads and validity
      // have the same authority as the per-turn chat memory context.
      const result = await new KnowledgePreferenceService(this.db).readCurrent(input)
      return {
        items: result.weekly_priorities.map(({ unit_id, sentence, valid_until }) => ({
          unit_id, sentence, valid_until,
        })),
        source_status: {
          weekly_priorities: {
            status: !result.complete ? 'unavailable' as const
              : result.weekly_priorities.length ? 'ready' as const : 'empty' as const,
            reason: result.complete ? null : 'Weekly priorities could not be read completely.',
          },
        },
      }
    } catch {
      return {
        items: [],
        source_status: { weekly_priorities: {
          status: 'unavailable' as const, reason: 'Weekly priorities could not be read.',
        } },
      }
    }
  }

  async buildSavedSection(
    scope: LagebildScope,
    section: StartSnapshotSection
  ): Promise<LagebildPayload> {
    const context = getDatabaseTenantContext()
    if (context?.tenantId !== scope.tenantId || context.userId !== scope.userId)
      throw new OperationError('Saved Start scope mismatch', 'FORBIDDEN', 403)
    const userState = await this.getStoredUserState(scope)
    const snapshot =
      section === 'start_continue'
        ? await this.loadContinueSection({ tenantId: scope.tenantId, userId: scope.userId, userState })
        : section === 'start_workforce'
          ? await this.loadWorkforceSection({
              tenantId: scope.tenantId,
              userId: scope.userId,
              lastVisitAt: effectiveLastVisit(userState),
            })
          : section === 'start_learnings'
            ? await this.loadRecentLearningsSection(scope)
            : await this.loadRecentContextSection(scope)
    // Privacy revocation conservatively clears all four saved Start sections (migration).
    return {
      items: [],
      test_items: [],
      collapsed_test_count: 0,
      source_refs: [],
      limitations: [],
      inventory_scope:'no_age_limit_v1',
      // Today needs the actual saved boundary; Legacy's absent-boundary fallback is not proof.
      snapshot: section === 'start_workforce' ? {...snapshot, last_visit_at: effectiveLastVisit(userState)} : snapshot,
    }
  }

  async setHintType(scope: LagebildScope, kind: string, enabled: boolean) {
    if (!['holiday', 'overlap', 'mail', 'calendar_change'].includes(kind))
      throw new OperationError('Unknown hint kind', 'VALIDATION_ERROR', 400)
    const {BriefingSettingsService} = await import('./lagebild/BriefingSettingsService')
    const {BriefingInspectionService} = await import('./lagebild/BriefingInspectionService')
    const settings = new BriefingSettingsService(this.db)
    const before = await settings.load(scope)
    const updated = await settings.update(scope, {expected_version:before.version,
      patch:{hint_types:{[kind]:enabled}}}, randomUUID())
    await new BriefingInspectionService(this.db).rebuild(scope, {
      sections:['important_mail'],trigger:'settings',settings_version:updated.version,
    })
    return { kind, enabled }
  }

  /** Current notification state is read afresh, beside current human task questions. */
  private async loadSaraInfoAttention(input: { tenantId: string; userId: string }): Promise<StartAttentionItem[]> {
    const rows = await this.db.selectFrom('user_notification')
      .select(['id', 'title', 'body', 'href', 'metadata', 'created_at'])
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('type', '=', 'sara.info').where('dismissed_at', 'is', null).where('resolved_at', 'is', null)
      .orderBy(sql`CASE WHEN metadata->>'urgency' = 'time_critical' THEN 0 ELSE 1 END`)
      .orderBy('created_at', 'desc').orderBy('id', 'desc').execute()
    const markedRows=await applyTestObjectMarkers(this.db,input.tenantId,rows,row=>`notification:${row.id}`)
    return markedRows.map<StartAttentionItem>((row, index) => ({
      id: `sara_info:${row.id}`, kind: 'info', title: row.title, subtitle: null,
      href: row.href ?? '/work', reason: row.body ?? '', priority: row.metadata?.urgency === 'time_critical' ? 99 : 90,
      due_at: null, status: 'open', rank: index + 1, reason_key: 'start.reason.saraInfo', reason_params: {},
      urgency_band: row.metadata?.urgency === 'time_critical' ? 'high' : 'normal', is_stale: false,
      metadata: { ...row.metadata, notification_id: row.id, created_at: row.created_at.toISOString(),
        is_test: row.is_test===true || row.metadata?.origin === 'acceptance' || row.metadata?.legacy_test === true,
        ...(row.test_marker_reason?{test_marker_reason:row.test_marker_reason}:{}) },
    }))
  }

  /** Current operational attention facts shared by the existing Start read and background Today build. */
  async readAttentionSection(input: { tenantId: string; userId: string }): Promise<{
    items: StartAttentionItem[]; source_status: StartSourceStatusMap
  }> {
    // Human decisions are current operational state, not a cached content summary. In particular,
    // a reply must remove its Ask here as well as in the task and bell in the same next read.
    const [taskQuestions, saraInfos] = await Promise.all([
      loadOpenTaskHumanQuestions(this.db, input),
      this.loadSaraInfoAttention(input),
    ])
    const attentionSection: { items: StartAttentionItem[]; source_status: StartSourceStatusMap } = {
      items: [...saraInfos, ...taskQuestions.map<StartAttentionItem>((question, index) => ({
        id: `task_question:${question.ask_id}`,
        kind: 'task',
        title: question.task_title,
        subtitle: question.agent_name,
        href: `/tasks?task=${encodeURIComponent(question.task_id)}`,
        reason: question.question,
        priority: 98,
        due_at: null,
        status: 'needs_input',
        metadata: { ask_id: question.ask_id, task_id:question.task_id,source_ref:`task:${question.task_id}`,is_test: question.is_test,
          ...(question.test_marker_reason?{test_marker_reason:question.test_marker_reason}:{}),created_at: question.created_at.toISOString() },
        rank: saraInfos.length + index + 1,
        reason_key: 'start.reason.taskQuestion',
        reason_params: { question: question.question },
        urgency_band: 'high',
        is_stale: false,
      }))],
      source_status: {},
    }
    return attentionSection
  }

  async getOverview(input: { tenantId: string; userId: string }): Promise<StartOverviewResponse> {
    return this.composeOverview(input)
  }

  private async composeOverview(input: {
    tenantId: string
    userId: string
  }): Promise<StartOverviewResponse> {
    const [tenantState, userState] = await Promise.all([
      this.getStoredTenantState(input.tenantId),
      this.getStoredUserState(input),
    ])
    const catalog = this.resolveCatalog({ tenantState, userState })

    // The legacy learning snapshot is demand-built; other sections remain periodic.
    const [lagebild, periodicSaved, learning] = await Promise.all([
      new LagebildService(this.db).read(input),
      this.db.selectFrom('lagebild_section').selectAll()
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
        .where('section', 'in', START_SNAPSHOT_SECTIONS.filter(section => section !== 'start_learnings'))
        .execute(),
      readLazyStartLearnings(this.db, input),
    ])
    const saved = learning ? [...periodicSaved, learning] : periodicSaved
    const section_stamps = Object.fromEntries(
      saved.map((row) => [
        row.section,
        {
          as_of: row.as_of?.toISOString() ?? null,
          state:
            row.state === 'ready' &&
            (row.stale_since || !row.as_of || Date.now() - row.as_of.getTime() > 900000)
              ? 'stale'
              : row.state,
        },
      ])
    )
    const cached = (key: StartSnapshotSection): Record<string, any> => {
      const row = saved.find((row) => row.section === key)
      return row?.payload && row.state !== 'pending' && row.state !== 'unavailable'
        ? (((row.payload as LagebildPayload).snapshot as Record<string, any>) ?? {})
        : {}
    }
    const base = (key: string) => lagebild.sections.find((row) => row.section === key)
    const sourceState = (key: string): StartSourceStatusMap => {
      const row = base(key)
      return {
        [key]: {
          status: !row?.data
            ? row?.state === 'unavailable'
              ? 'unavailable'
              : 'pending'
            : row.data.items.length
              ? 'ready'
              : 'empty',
          reason: row?.error ?? null,
        },
      }
    }
    const weeklyPrioritiesSection = {
      items: base('weekly_priorities')?.data?.items ?? [],
      source_status: sourceState('weekly_priorities'),
    }
    const continueSection = {
      dominant: null,
      secondary: [],
      ...cached('start_continue'),
      source_status: cached('start_continue').source_status ?? {
        resume: { status: 'pending', reason: null },
      },
    }
    const attentionSection = await this.readAttentionSection(input)
    const workforceSection = {
      groups: [],
      ...cached('start_workforce'),
      source_status: cached('start_workforce').source_status ?? {
        workforce: { status: 'pending', reason: null },
      },
    }
    const recentEmailsSection = { items: [], source_status: sourceState('important_mail') }
    const upcomingCalendarSection = {
      items: [],
      source_status: { calendar: sourceState('calendar').calendar },
    }
    const recentLearningsSection = {
      items: [],
      ...cached('start_learnings'),
      source_status: cached('start_learnings').source_status ?? {
        atomic_units: { status: 'pending', reason: null },
      },
    }
    const recentContextSection = {
      items: [],
      ...cached('start_context'),
      source_status: cached('start_context').source_status ?? {
        context: { status: 'pending', reason: null },
      },
    }

    const nowTiles: StartNowTile[] = []

    const mergedStatuses = this.mergeSourceStatuses(
      sourceState('tasks'),
      weeklyPrioritiesSection.source_status,
      continueSection.source_status,
      attentionSection.source_status,
      workforceSection.source_status,
      recentEmailsSection.source_status,
      upcomingCalendarSection.source_status,
      recentLearningsSection.source_status,
      recentContextSection.source_status
    )

    return {
      lagebild,
      section_stamps,
      version: 'v1',
      generated_at: nowIso(),
      last_visit_at: effectiveLastVisit(userState),
      resolved_layout: catalog.resolved_layout,
      quick_command: {
        placeholder: 'Tell SARA what to do',
        shortcuts: [
          { label: 'New task', href: '/tasks/new', description: 'Create an execution item' },
          { label: 'New note', href: '/notes/new', description: 'Capture context quickly' },
          {
            label: 'New contact',
            href: '/contacts/new',
            description: 'Add a person to the workspace',
          },
          {
            label: 'New company',
            href: '/companies/new',
            description: 'Register a company record',
          },
          {
            label: 'Assign to workforce',
            href: '/employees',
            description: 'Delegate to an AI employee',
          },
          {
            label: 'Trigger workflow',
            href: '/automations',
            description: 'Start an automation flow',
          },
        ],
      },
      continue: {
        dominant: continueSection.dominant,
        secondary: continueSection.secondary,
        resume_state: userState.resume_state,
      },
      blocks: {
        weekly_priorities: {
          items:
            weeklyPrioritiesSection.items as StartOverviewResponse['blocks']['weekly_priorities']['items'],
        },
        attention_queue: { items: attentionSection.items },
        now: { items: nowTiles },
        workforce_updates: { groups: workforceSection.groups },
        recent_emails: { items: recentEmailsSection.items },
        upcoming_calendar: { items: upcomingCalendarSection.items },
        recent_learnings: { items: recentLearningsSection.items },
        recent_context: { items: recentContextSection.items },
      },
      source_status: {
        weekly_priorities: mergedStatuses.weekly_priorities ?? {
          status: 'unavailable',
          reason: null,
        },
        tasks: mergedStatuses.tasks ?? { status: 'empty', reason: null },
        notes: mergedStatuses.notes ?? { status: 'empty', reason: null },
        calendar: mergedStatuses.calendar ?? { status: 'empty', reason: null },
        communication: mergedStatuses.important_mail ??
          mergedStatuses.communication ?? { status: 'pending', reason: null },
        approvals: mergedStatuses.approvals ?? { status: 'empty', reason: null },
        feed: mergedStatuses.feed ?? { status: 'empty', reason: null },
        workforce: mergedStatuses.workforce ?? { status: 'empty', reason: null },
        resume: mergedStatuses.resume ?? { status: 'empty', reason: null },
      },
    }
  }

  async getLayouts(input: { tenantId: string; userId: string }): Promise<StartLayoutsResponse> {
    const tenantState = await this.getStoredTenantState(input.tenantId)
    const userState = await this.getStoredUserState(input)
    const catalog = this.resolveCatalog({ tenantState, userState })

    return {
      version: 'v1',
      system_presets: catalog.system_presets,
      tenant_templates: catalog.tenant_templates,
      personal_layouts: catalog.personal_layouts,
      active_layout_id: catalog.active_layout_id,
      tenant_default_layout_id: catalog.tenant_default_layout_id,
      resume_state: userState.resume_state,
    }
  }

  async createLayout(input: {
    tenantId: string
    userId: string
    isTenantAdmin: boolean
    scope: Exclude<StartLayoutScope, 'system'>
    name: string
    description?: string | null
    presetKey?: StartPresetKey | null
    blocks?: Partial<Record<StartBlockKey, Partial<Omit<StartLayoutBlock, 'key'>>>> | null
    sourceLayoutId?: string | null
  }): Promise<StartLayoutMutationResponse> {
    const userState = await this.getStoredUserState({
      tenantId: input.tenantId,
      userId: input.userId,
    })
    const tenantState = await this.getStoredTenantState(input.tenantId)

    if (input.scope === 'tenant' && !input.isTenantAdmin) {
      throw new OperationError('Forbidden - tenant admin required', 'FORBIDDEN', 403)
    }

    const sourceLayout = input.sourceLayoutId
      ? this.resolveLayoutById({
          tenantState,
          userState,
          layoutId: input.sourceLayoutId,
        })
      : null

    const presetKey = input.presetKey ?? sourceLayout?.preset_key ?? null
    const baseBlocks =
      sourceLayout?.blocks ??
      (presetKey
        ? clone(PRESET_DEFINITIONS[presetKey].blocks)
        : normalizeBlocks(input.blocks ?? undefined))
    const layout: StartLayoutDefinition = {
      version: 'v1',
      id: `${input.scope === 'tenant' ? 'tenant-template' : 'personal'}:${randomUUID()}`,
      name: input.name.trim(),
      description: input.description?.trim() || null,
      scope: input.scope,
      preset_key: presetKey,
      blocks: normalizeBlocks(
        input.blocks ?? Object.fromEntries(baseBlocks.map((block) => [block.key, block])),
        presetKey
      ),
      created_at: nowIso(),
      updated_at: nowIso(),
    }

    if (input.scope === 'tenant') {
      const nextTenantState = normalizeTenantStartState({
        ...tenantState,
        tenant_templates: {
          ...tenantState.tenant_templates,
          [layout.id]: layout,
        },
        template_order: [...tenantState.template_order.filter((id) => id !== layout.id), layout.id],
        updated_at: nowIso(),
      })
      await this.saveTenantState(input.tenantId, nextTenantState)
    } else {
      const nextUserState = normalizeUserStartState({
        ...userState,
        personal_layouts: {
          ...userState.personal_layouts,
          [layout.id]: layout,
        },
        updated_at: nowIso(),
      })
      await this.saveUserState({
        tenantId: input.tenantId,
        userId: input.userId,
        state: nextUserState,
      })
    }

    return this.getLayouts({ tenantId: input.tenantId, userId: input.userId }).then((layouts) => ({
      ...layouts,
      resolved_layout: this.resolveCatalog({
        tenantState: normalizeTenantStartState({
          ...tenantState,
          tenant_templates:
            input.scope === 'tenant'
              ? {
                  ...tenantState.tenant_templates,
                  [layout.id]: layout,
                }
              : tenantState.tenant_templates,
        }),
        userState: normalizeUserStartState({
          ...userState,
          personal_layouts:
            input.scope === 'personal'
              ? {
                  ...userState.personal_layouts,
                  [layout.id]: layout,
                }
              : userState.personal_layouts,
        }),
      }).resolved_layout,
    }))
  }

  async updateLayout(input: {
    tenantId: string
    userId: string
    isTenantAdmin: boolean
    layoutId: string
    name?: string
    description?: string | null
    blocks?: Partial<Record<StartBlockKey, Partial<Omit<StartLayoutBlock, 'key'>>>> | null
  }): Promise<StartLayoutMutationResponse> {
    const tenantState = await this.getStoredTenantState(input.tenantId)
    const userState = await this.getStoredUserState({
      tenantId: input.tenantId,
      userId: input.userId,
    })
    const existing = this.resolveLayoutById({
      tenantState,
      userState,
      layoutId: input.layoutId,
    })

    if (existing.scope === 'system') {
      throw new OperationError('System presets cannot be edited', 'FORBIDDEN', 403)
    }

    const nextLayout: StartLayoutDefinition = {
      ...existing,
      name:
        typeof input.name === 'string' && input.name.trim().length > 0
          ? input.name.trim()
          : existing.name,
      description:
        input.description !== undefined ? input.description?.trim() || null : existing.description,
      blocks:
        input.blocks !== undefined
          ? normalizeBlocks(input.blocks ?? undefined, existing.preset_key)
          : existing.blocks,
      updated_at: nowIso(),
    }

    if (existing.scope === 'tenant') {
      if (!input.isTenantAdmin) {
        throw new OperationError('Forbidden - tenant admin required', 'FORBIDDEN', 403)
      }

      const nextTenantState = normalizeTenantStartState({
        ...tenantState,
        tenant_templates: {
          ...tenantState.tenant_templates,
          [existing.id]: nextLayout,
        },
        updated_at: nowIso(),
      })
      await this.saveTenantState(input.tenantId, nextTenantState)
    } else {
      const nextUserState = normalizeUserStartState({
        ...userState,
        personal_layouts: {
          ...userState.personal_layouts,
          [existing.id]: nextLayout,
        },
        updated_at: nowIso(),
      })
      await this.saveUserState({
        tenantId: input.tenantId,
        userId: input.userId,
        state: nextUserState,
      })
    }

    return this.getLayouts({ tenantId: input.tenantId, userId: input.userId }).then((layouts) => ({
      ...layouts,
      resolved_layout: this.resolveCatalog({
        tenantState: normalizeTenantStartState({
          ...tenantState,
          tenant_templates:
            existing.scope === 'tenant'
              ? {
                  ...tenantState.tenant_templates,
                  [existing.id]: nextLayout,
                }
              : tenantState.tenant_templates,
        }),
        userState: normalizeUserStartState({
          ...userState,
          personal_layouts:
            existing.scope === 'personal'
              ? {
                  ...userState.personal_layouts,
                  [existing.id]: nextLayout,
                }
              : userState.personal_layouts,
        }),
      }).resolved_layout,
    }))
  }

  async deleteLayout(input: {
    tenantId: string
    userId: string
    isTenantAdmin: boolean
    layoutId: string
  }): Promise<StartLayoutMutationResponse> {
    const tenantState = await this.getStoredTenantState(input.tenantId)
    const userState = await this.getStoredUserState({
      tenantId: input.tenantId,
      userId: input.userId,
    })
    const existing = this.resolveLayoutById({
      tenantState,
      userState,
      layoutId: input.layoutId,
    })

    if (existing.scope === 'system') {
      throw new OperationError('System presets cannot be deleted', 'FORBIDDEN', 403)
    }

    if (existing.scope === 'tenant' && !input.isTenantAdmin) {
      throw new OperationError('Forbidden - tenant admin required', 'FORBIDDEN', 403)
    }

    const nextTenantState = {
      ...tenantState,
      tenant_templates:
        existing.scope === 'tenant'
          ? Object.fromEntries(
              Object.entries(tenantState.tenant_templates).filter(([id]) => id !== existing.id)
            )
          : tenantState.tenant_templates,
      template_order:
        existing.scope === 'tenant'
          ? tenantState.template_order.filter((id) => id !== existing.id)
          : tenantState.template_order,
      default_layout_id:
        tenantState.default_layout_id === existing.id ? null : tenantState.default_layout_id,
      updated_at: nowIso(),
    }

    const nextUserState = {
      ...userState,
      personal_layouts:
        existing.scope === 'personal'
          ? Object.fromEntries(
              Object.entries(userState.personal_layouts).filter(([id]) => id !== existing.id)
            )
          : userState.personal_layouts,
      active_layout_id:
        userState.active_layout_id === existing.id ? null : userState.active_layout_id,
      updated_at: nowIso(),
    }

    await this.saveTenantState(input.tenantId, normalizeTenantStartState(nextTenantState))
    await this.saveUserState({
      tenantId: input.tenantId,
      userId: input.userId,
      state: normalizeUserStartState(nextUserState),
    })

    return this.getLayouts({ tenantId: input.tenantId, userId: input.userId }).then((layouts) => ({
      ...layouts,
      resolved_layout: this.resolveCatalog({
        tenantState: normalizeTenantStartState(nextTenantState),
        userState: normalizeUserStartState(nextUserState),
      }).resolved_layout,
    }))
  }

  async activateLayout(input: {
    tenantId: string
    userId: string
    layoutId: string
  }): Promise<StartLayoutMutationResponse> {
    const tenantState = await this.getStoredTenantState(input.tenantId)
    const userState = await this.getStoredUserState({
      tenantId: input.tenantId,
      userId: input.userId,
    })
    const existing = this.resolveLayoutById({
      tenantState,
      userState,
      layoutId: input.layoutId,
    })

    const nextUserState = normalizeUserStartState({
      ...withVisit(userState, new Date()),
      active_layout_id: existing.id,
      resume_state: userState.resume_state,
      updated_at: nowIso(),
    })

    await this.saveUserState({
      tenantId: input.tenantId,
      userId: input.userId,
      state: nextUserState,
    })

    return this.getLayouts({ tenantId: input.tenantId, userId: input.userId }).then((layouts) => ({
      ...layouts,
      resolved_layout: this.resolveCatalog({
        tenantState,
        userState: nextUserState,
      }).resolved_layout,
    }))
  }

  async setTenantDefault(input: {
    tenantId: string
    userId: string
    isTenantAdmin: boolean
    layoutId: string
  }): Promise<StartLayoutMutationResponse> {
    if (!input.isTenantAdmin) {
      throw new OperationError('Forbidden - tenant admin required', 'FORBIDDEN', 403)
    }

    const tenantState = await this.getStoredTenantState(input.tenantId)
    const userState = await this.getStoredUserState({
      tenantId: input.tenantId,
      userId: input.userId,
    })
    const existing = this.resolveLayoutById({
      tenantState,
      userState,
      layoutId: input.layoutId,
    })

    if (existing.scope === 'personal') {
      throw new OperationError('Personal layouts cannot become tenant defaults', 'FORBIDDEN', 403)
    }

    const nextTenantState = normalizeTenantStartState({
      ...tenantState,
      default_layout_id: existing.id,
      updated_at: nowIso(),
    })
    await this.saveTenantState(input.tenantId, nextTenantState)

    return this.getLayouts({ tenantId: input.tenantId, userId: input.userId }).then((layouts) => ({
      ...layouts,
      resolved_layout: this.resolveCatalog({
        tenantState: nextTenantState,
        userState,
      }).resolved_layout,
    }))
  }

  async recordResume(input: {
    tenantId: string
    userId: string
    resume: StartResumeInput
  }): Promise<StartLayoutsResponse> {
    const userState = await this.getStoredUserState({
      tenantId: input.tenantId,
      userId: input.userId,
    })
    const nextState = normalizeUserStartState({
      ...withVisit(userState, new Date()),
      resume_state: {
        route:
          typeof input.resume.route === 'string' && input.resume.route.trim().length > 0
            ? input.resume.route.trim()
            : (userState.resume_state?.route ?? null),
        entity_type:
          typeof input.resume.entity_type === 'string' && input.resume.entity_type.trim().length > 0
            ? input.resume.entity_type.trim()
            : (userState.resume_state?.entity_type ?? null),
        entity_id:
          typeof input.resume.entity_id === 'string' && input.resume.entity_id.trim().length > 0
            ? input.resume.entity_id.trim()
            : (userState.resume_state?.entity_id ?? null),
        action_state:
          typeof input.resume.action_state === 'string' &&
          input.resume.action_state.trim().length > 0
            ? input.resume.action_state.trim()
            : (userState.resume_state?.action_state ?? null),
        timestamp: input.resume.timestamp ?? nowIso(),
        metadata:
          input.resume.metadata && isObject(input.resume.metadata) ? input.resume.metadata : {},
      },
      updated_at: nowIso(),
    })

    await this.saveUserState({ tenantId: input.tenantId, userId: input.userId, state: nextState })
    return this.getLayouts({ tenantId: input.tenantId, userId: input.userId })
  }

  /**
   * Records a Today visit (N9). No-op while the last visit is younger than `minGapMs` (default 30
   * min), so a session counts once. After a longer gap `previous_visit_at` becomes the old current
   * visit and `current_visit_at` is now; `resume_state` is kept. `synthetic` (smoke/canary
   * browsers) is never recorded.
   */
  async touchLastVisit(input: {
    tenantId: string
    userId: string
    minGapMs?: number
    synthetic?: boolean
  }): Promise<{ recorded: boolean }> {
    if (input.synthetic) return { recorded: false }
    const userState = await this.getStoredUserState({
      tenantId: input.tenantId,
      userId: input.userId,
    })
    const minGapMs = input.minGapMs ?? VISIT_GAP_MS
    const now = new Date()
    const seen = [userState.current_visit_at, userState.last_visit_at]
      .map((value) => (value ? Date.parse(value) : Number.NaN))
      .filter(Number.isFinite)
    if (seen.length > 0 && now.getTime() - Math.max(...seen) < minGapMs) return { recorded: false }

    const nextState = normalizeUserStartState({
      ...withVisit(userState, now),
      updated_at: nowIso(),
    })
    await this.saveUserState({ tenantId: input.tenantId, userId: input.userId, state: nextState })
    return { recorded: true }
  }

  getDefaultOverview(tenantId: string, userId: string): Promise<StartOverviewResponse> {
    return this.getOverview({ tenantId, userId })
  }

  private resolveLayoutById(input: {
    tenantState: StoredTenantStartState
    userState: StoredLayoutState
    layoutId: string
  }): StartLayoutDefinition {
    if (input.layoutId.startsWith('preset:')) {
      const presetKey = input.layoutId.slice('preset:'.length) as StartPresetKey
      if (!START_PRESET_KEYS.includes(presetKey)) {
        throw new OperationError('Start layout not found', 'NOT_FOUND', 404)
      }
      const preset = PRESET_DEFINITIONS[presetKey]
      return {
        ...clone(preset),
        created_at: null,
        updated_at: null,
      }
    }

    const tenantLayout = input.tenantState.tenant_templates[input.layoutId]
    if (tenantLayout) return clone(tenantLayout)

    const personalLayout = input.userState.personal_layouts[input.layoutId]
    if (personalLayout) return clone(personalLayout)

    throw new OperationError('Start layout not found', 'NOT_FOUND', 404)
  }
}

export const startService = new StartService()

export {
  buildSystemPresetItems,
  emptyStartResumeState,
  makeDefaultOverviewResponse,
  normalizeLayoutDefinition,
  normalizeTenantStartState,
  normalizeUserStartState,
  pickResolvedLayout,
}

async function collectAtomicQueryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}
