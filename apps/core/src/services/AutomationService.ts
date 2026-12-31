import { assertRoutineActor, canDisableOtherRoutine, readsRunContent, withoutRunContent } from './workflow/routineContentRight'
import { sql, type Selectable, type Kysely } from 'kysely'
import {
  nextRoutineRun,
  nextRoutineRuns,
  parseRoutineCadence,
  parseRoutinePreparation,
  routinePreparationAt,
  type RoutinePreparation,
} from './workflow/routineSchedule'
import type { HolidayProfile } from './workflow/workdayCalendar'
import { NotificationService } from './NotificationService'
import { getDatabase, type Database } from '../config/database'
import { actingGuest } from './DatabaseTenantContext'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime } from '../heartbeat/rollout'
import type {
  AutomationActionTable,
  AutomationAggregationTable,
  AutomationDestinationTable,
  AutomationFilterTable,
  AutomationGuardTable,
  AutomationRunTable as AutomationRunStorage,
  AutomationTable as AutomationStorage,
  AutomationTriggerTable as AutomationTriggerStorage,
} from '../config/database'
import { OperationError, WorkflowGraphStaleWriteError } from '../utils/errors'
import { telemetryService } from './logging/TelemetryService'
import {
  PROPOSAL_FEATURE_KEYS,
  PROPOSAL_TYPES,
  proposalGovernanceService,
  type ProposalFeatureKey,
  type ProposalType,
} from './ProposalGovernanceService'
import { proposalService } from './ProposalService'
import { taskService } from './TaskService'
import { getOrCreateUnassignedHatId } from './hat-context'
import {
  assertLegacyActionsSupported,
  buildLegacyGraphFromAutomation,
  decideLegacyBackfillWrite,
  decideLegacyGraphWrite,
  riskyToolKeysFromCatalog,
  type LegacyGraphWriteDecision,
  type WorkflowGraphOwnershipSnapshot,
} from './workflow/legacyAutomationGraph'

type AutomationRunTable = Selectable<AutomationRunStorage>
type AutomationTable = Selectable<AutomationStorage>
type AutomationTriggerTable = Selectable<AutomationTriggerStorage>

export const AUTOMATION_TRIGGER_TYPES = ['event', 'schedule', 'manual'] as const
export const AUTOMATION_ACTION_TYPES = ['ai_agent', 'system'] as const
export const AUTOMATION_DESTINATION_TYPES = [
  'task',
  'note',
  'deal',
  'ticket',
  'slack',
  'email',
  'webhook',
  'audit_only',
] as const
export const AUTOMATION_GUARD_TYPES = [
  'permission_check',
  'rate_limit',
  'quiet_hours',
  'requires_approval',
  'dry_run_only',
] as const

export type AutomationTriggerType = (typeof AUTOMATION_TRIGGER_TYPES)[number]
export type AutomationActionType = (typeof AUTOMATION_ACTION_TYPES)[number]
export type AutomationDestinationType = (typeof AUTOMATION_DESTINATION_TYPES)[number]
export type AutomationGuardType = (typeof AUTOMATION_GUARD_TYPES)[number]

interface TriggerInput {
  trigger_type: AutomationTriggerType
  event_key?: string | null
  schedule_cron?: string | null
  schedule_timezone?: string | null
  source_provider?: string | null
}

interface FilterInput {
  entity_type: string
  conditions?: Record<string, unknown>
}

interface AggregationInput {
  mode: 'single' | 'batch'
  max_items?: number | null
  window?: string | null
  group_by?: string | null
  dedup_key?: string | null
}

interface ActionInput {
  action_type: AutomationActionType
  agent_id?: string | null
  system_action_key?: string | null
  inputs?: Record<string, unknown>
  outputs?: Record<string, unknown>
}

interface DestinationInput {
  destination_type: AutomationDestinationType
  destination_ref?: Record<string, unknown>
}

interface GuardInput {
  guard_type: AutomationGuardType
  config?: Record<string, unknown>
}

export interface CreateAutomationInput {
  name: string
  description?: string | null
  dry_run_only?: boolean
  enable_writes?: boolean
  trigger: TriggerInput
  filters?: FilterInput[]
  aggregation?: AggregationInput
  actions: ActionInput[]
  destinations?: DestinationInput[]
  guards?: GuardInput[]
}

export interface UpdateAutomationInput {
  name?: string
  description?: string | null
  dry_run_only?: boolean
  enable_writes?: boolean
  trigger?: TriggerInput
  filters?: FilterInput[]
  aggregation?: AggregationInput
  actions?: ActionInput[]
  destinations?: DestinationInput[]
  guards?: GuardInput[]
}

export interface AutomationPreflightResult {
  status: 'ok' | 'warning' | 'blocked'
  blocked_reason: string[]
  warnings: string[]
  required_permissions: string[]
  missing_permissions: string[]
  checked_at: string
}

type RoutineDeleteProjection = { id: string; reason: string } | null

function routineDeleteProjection(viewerUserId: string) {
  return sql<RoutineDeleteProjection>`(
    select jsonb_build_object('id', n.id, 'reason', n.body)
    from automation_graph g join user_notification n
      on n.id::text = g.graph_json#>>'{metadata,routine_delete_request,id}'
    where g.automation_id = automation.id and automation.created_by = ${viewerUserId}
      and n.tenant_id = automation.tenant_id and n.user_id = automation.created_by
      and n.entity_id = automation.id and n.type = 'routine.delete_requested'
      and g.graph_json#>>'{metadata,routine_delete_request,state}' = 'pending'
  )`
}

export interface AutomationDetails extends AutomationTable {
  routine_delete_request?: RoutineDeleteProjection
  routine_sara_locked: boolean
  routine_class?: 'routine' | 'waechter' | 'test'
  routine_daily_limit?: number | null
  trigger: AutomationTriggerTable | null
  filters: AutomationFilterTable[]
  aggregation: AutomationAggregationTable | null
  actions: AutomationActionTable[]
  destinations: AutomationDestinationTable[]
  guards: AutomationGuardTable[]
  recent_runs: AutomationRunTable[]
}

export interface AutomationExportConfig {
  name: string
  description?: string | null
  is_enabled?: boolean
  dry_run_only?: boolean
  enable_writes?: boolean
  trigger: TriggerInput
  filters?: FilterInput[]
  aggregation?: AggregationInput
  actions: ActionInput[]
  destinations?: DestinationInput[]
  guards?: GuardInput[]
}

export interface AutomationExportPayload {
  format: 'sara.automation.v1'
  exported_at: string
  source: {
    automation_id: string
    tenant_id: string
    name: string
  }
  automation: AutomationExportConfig
}

interface ImportAutomationInput {
  payload: AutomationExportPayload
  overwriteAutomationId?: string | null
  enableAfterImport?: boolean
}

type AutomationRunTrigger = 'manual' | 'schedule' | 'event' | 'resume'

interface AutomationListItem extends AutomationTable {
  trigger: AutomationTriggerTable | null
  holder_name: string | null
  signoff_name: string | null
  cycle_status: string
  cycle_note: string | null
  is_deleted: boolean
  routine_delete_request: RoutineDeleteProjection
  routine_sara_locked: boolean
  routine_class?: 'routine' | 'waechter' | 'test'
  routine_daily_limit?: number | null
  preparation: RoutinePreparation
  next_runs: string[]
  preparation_summary: string | null
  preparation_finished_at: Date | null
  recent_failed_cycles: number
  recent_cycle_count: number
  last_run:
    | (Pick<
        AutomationRunTable,
        'id' | 'status' | 'started_at' | 'finished_at' | 'input_count' | 'output_count' | 'trace_id'
      > & { trigger: AutomationRunTrigger | null })
    | null
  consecutive_successful_scheduled_runs: number | null
}

export interface AutomationRunPage {
  items: Array<AutomationRunTable & { trigger: AutomationRunTrigger | null }>
  total: number
  offset: number
  limit: number
  has_more: boolean
  next_offset: number | null
}

interface ActionPolicyContext {
  requiredReadEntities: Set<string>
  requiredWriteEntities: Set<string>
  requiredTools: Set<string>
}

interface ProposalCandidate {
  interactionId: string
  contactId: string | null
  projectId: string | null
  channel: string | null
}

const EVENT_ENTITY_MAP: Record<string, string> = {
  'email.received': 'email_message',
  'calendar.event.created': 'calendar_event',
  'calendar.event.updated': 'calendar_event',
  'dam.asset.uploaded': 'asset',
  'dam.asset.version.created': 'asset',
  'asset.finalized': 'asset',
  'note.updated': 'note',
}

const DESTINATION_ENTITY_MAP: Record<AutomationDestinationType, string | null> = {
  task: 'task',
  note: 'note',
  deal: 'project',
  ticket: 'task',
  slack: null,
  email: 'email_message',
  webhook: null,
  audit_only: null,
}

const ENTITY_SCOPE_MAP: Record<string, string | null> = {
  person: 'contacts',
  people: 'contacts',
  contact: 'contacts',
  company: 'companies',
  project: 'projects',
  task: 'tasks',
  note: 'notes',
  email_message: 'mails',
  calendar_event: 'calendar',
}

const ENTITY_PROPOSAL_FEATURE_MAP: Record<string, ProposalFeatureKey | null> = {
  person: 'contacts',
  people: 'contacts',
  contact: 'contacts',
  company: 'companies',
  project: 'projects',
  task: 'tasks',
  note: 'notes',
  email_message: 'mails',
  calendar_event: 'calendar',
  interaction: 'inbox',
  asset: null,
}

const FEATURE_ROUTE_MAP: Record<ProposalFeatureKey, string> = {
  contacts: '/contacts',
  tasks: '/tasks',
  mails: 'email integrations',
  calendar: '/calendar',
  notes: '/notes',
  projects: '/projects',
  companies: '/companies',
  inbox: '/inbox',
  chat: '/chat',
}

const ENTITY_COUNT_TABLE_MAP: Record<string, string> = {
  person: 'contact',
  contact: 'contact',
  people: 'contact',
  company: 'company',
  project: 'project',
  task: 'task',
  note: 'notes',
  email_message: 'email_message',
  calendar_event: 'calendar_event',
  asset: 'assets',
  interaction: 'interaction',
}

// ACT-09: the legacy-import node-type roster this constant used to hold is now the Workflow
// Builder's own node registry (WorkflowBuilderService.getNodeRegistry() / CONTROL_NODE_DEFINITIONS)
// -- migrateLegacyAutomationToCompiled() persists through saveGraph()/compileGraph(), which
// validate against that registry, so a second, parallel node-type list here would drift from it.

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  return value as Record<string, unknown>
}

export function routineSettings(origin: string | null, metadata: Record<string, unknown>) {
  const routineClass: 'routine' | 'waechter' | 'test' = origin === 'acceptance' || metadata.test_actor
    ? 'test' : metadata.routine_class === 'waechter' ? 'waechter' : 'routine'
  const limit = metadata.routine_daily_limit
  return {
    routine_class: routineClass,
    routine_daily_limit: typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 ? limit : null,
  } as const
}

function getAutomationRunTrigger(inputsSnapshot: unknown): AutomationRunTrigger | null {
  const trigger = asObject(inputsSnapshot).trigger
  if (
    trigger === 'manual' ||
    trigger === 'schedule' ||
    trigger === 'event' ||
    trigger === 'resume'
  ) {
    return trigger
  }
  return null
}

function extractStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function permissionVariants(permission: string): string[] {
  const values = new Set<string>([permission])

  if (permission.startsWith('tool:')) {
    values.add(permission.slice('tool:'.length))
  }

  if (permission.includes(':')) {
    const [prefix] = permission.split(':')
    values.add(`${prefix}:*`)
  }

  values.add('*')
  values.add('automation:*')

  return [...values]
}

function isPermissionGranted(allowedTools: string[], permission: string): boolean {
  const variants = permissionVariants(permission)
  return variants.some((variant) => allowedTools.includes(variant))
}

function normalizeAggregation(input?: AggregationInput): AggregationInput {
  if (!input) {
    return {
      mode: 'single',
      max_items: 10,
      window: null,
      group_by: null,
      dedup_key: null,
    }
  }

  return {
    mode: input.mode,
    max_items: input.max_items ?? null,
    window: input.window ?? null,
    group_by: input.group_by ?? null,
    dedup_key: input.dedup_key ?? null,
  }
}

function isProposalFeatureKey(value: unknown): value is ProposalFeatureKey {
  return typeof value === 'string' && PROPOSAL_FEATURE_KEYS.includes(value as ProposalFeatureKey)
}

function isProposalType(value: unknown): value is ProposalType {
  return typeof value === 'string' && PROPOSAL_TYPES.includes(value as ProposalType)
}

/** A legacy graph-write decision that was not refused (see decideLegacyGraphWriteFor()). */
type AdmittedLegacyGraphWrite = Exclude<LegacyGraphWriteDecision, { kind: 'reject' }>

// Activation and the owner's decision commit together. Lock the graph before the automation,
// matching the lock order of the routine writer.
export async function resolveRoutineDeletionOnEnable(
  db: Kysely<Database>, tenantId: string, automationId: string, userId: string,
) {
  const graph = await db.selectFrom('automation_graph as g').innerJoin('automation as a', 'a.id', 'g.automation_id')
    .select([
      sql<string | null>`g.graph_json#>>'{metadata,routine_delete_request,id}'`.as('request_id'),
      sql<string | null>`g.graph_json#>>'{metadata,routine_delete_request,state}'`.as('request_state'),
    ])
    .where('a.tenant_id', '=', tenantId).where('a.id', '=', automationId)
    .forNoKeyUpdate('g').executeTakeFirst()
  if (graph?.request_state !== 'pending' || !graph.request_id) return
  const { routineService } = await import('./workflow/RoutineService')
  await routineService.decideDeletion({
    tenantId, userId, routineId: automationId, requestId: graph.request_id, decision: 'reject',
  }, db)
}

export class AutomationService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}
  private scheduledRunInProgress = false

  private async recordAutomationTimelineEvent(
    tenantId: string,
    automation: AutomationDetails,
    run: AutomationRunTable
  ): Promise<void> {
    try {
      const hatId = await getOrCreateUnassignedHatId(this.db, tenantId)
      await this.db
        .insertInto('timeline_event')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenantId,
          hat_id: hatId,
          occurred_at: new Date(),
          event_type: 'automation.executed',
          actor_contact_id: null,
          contact_id: null,
          company_id: null,
          project_id: null,
          task_id: null,
          interaction_id: null,
          calendar_event_id: null,
          payload: {
            automation_id: automation.id,
            automation_name: automation.name,
            run_id: run.id,
            trace_id: run.trace_id,
            status: run.status,
            input_count: run.input_count,
            output_count: run.output_count,
          },
          created_at: new Date(),
        })
        .execute()
    } catch (error) {
      console.warn('[AutomationService] Failed to insert timeline_event for automation run', {
        tenantId,
        automationId: automation.id,
        runId: run.id,
        error,
      })
    }
  }

  async readOwnedRoutineDeletionRequests(tenantId: string, userId: string, routineIds?: string[]) {
    const owned = this.db.selectFrom('automation').select(['automation.id', 'automation.name'])
      .innerJoinLateral(eb => eb.selectFrom('automation_trigger as t').select('t.cadence')
        .whereRef('t.automation_id', '=', 'automation.id').where('t.trigger_type', '=', 'schedule')
        .where('t.cadence', 'is not', null).orderBy('t.id').limit(1).as('routine_schedule'), join => join.onTrue())
      .select('routine_schedule.cadence')
      .select(routineDeleteProjection(userId).as('request'))
      .where('automation.tenant_id', '=', tenantId).where('automation.created_by', '=', userId)
      .$if(routineIds !== undefined, query => query.where(sql<boolean>`automation.id = any(${routineIds}::uuid[])`))
      .where(sql<boolean>`not exists (select 1 from automation_graph g where g.automation_id = automation.id
        and g.graph_json#>>'{metadata,routine_deleted_at}' is not null)`)
    return this.db.selectFrom(owned.as('owned')).selectAll().where('request', 'is not', null)
      .orderBy('id').execute()
  }

  async list(tenantId: string, automationId?: string, viewerUserId?: string, ownedRoutines = false): Promise<AutomationListItem[]> {
    const rows = await this.db
      .selectFrom('automation')
      .selectAll()
      .select(
        sql<Record<string, unknown> | null>`(select g.graph_json->'metadata' from automation_graph g
          where g.automation_id = automation.id)`.as('routine_metadata')
      )
      .$if(ownedRoutines, query => query.where('created_by', '=', viewerUserId!))
      .select((viewerUserId ? routineDeleteProjection(viewerUserId) : sql<RoutineDeleteProjection>`null`).as('routine_delete_request'))
      .where('tenant_id', '=', tenantId)
      .$if(Boolean(automationId), (query) => query.where('id', '=', automationId!))
      .where(
        sql<boolean>`${automationId ? sql`true` : sql`not exists (select 1 from automation_graph g where g.automation_id=automation.id and g.graph_json->'metadata'->>'routine_deleted_at' is not null)`}`
      )
      .orderBy('updated_at', 'desc')
      .execute()

    if (rows.length === 0) {
      return []
    }

    const automationIds = rows.map((row) => row.id)

    const [triggers, runResult, scheduledResult, statsResult, people, agents] = await Promise.all([
      this.db
        .selectFrom('automation_trigger')
        .selectAll()
        .where('automation_id', 'in', automationIds)
        .execute(),
      sql<AutomationRunTable>`select distinct on (automation_id) * from automation_run
        where tenant_id = ${tenantId} and automation_id = any(${automationIds}::uuid[])
        ${ownedRoutines ? sql`and run_kind = 'main'` : sql``}
        order by automation_id, started_at desc, id desc`.execute(this.db),
      sql<
        AutomationRunTable & { summary_text: string | null; merge_summary: string | null }
      >`select distinct on (r.automation_id,r.run_kind) r.*,f.summary_text,m.merge_summary
        from automation_run r left join lateral (select summary_text from workflow_result_artifact
          where tenant_id=r.tenant_id and automation_run_id=r.id order by created_at desc,id desc limit 1) f on true
        left join lateral (select payload->>'summary' merge_summary from automation_trace_event where tenant_id=r.tenant_id
          and automation_run_id=r.id and event_type='cycle.merged' order by created_at desc,id desc limit 1) m on true
        where r.tenant_id=${tenantId} and r.automation_id=any(${automationIds}::uuid[])
          and r.inputs_snapshot->>'trigger'='schedule'
        order by r.automation_id,r.run_kind,r.planned_at desc nulls last,r.started_at desc,r.id desc`.execute(
        this.db
      ),
      sql<{ automation_id: string; streak: string; failed: string; cycles: string }>`
        with ranked as (
          select automation_id,status,row_number() over(partition by automation_id order by planned_at desc nulls last, started_at desc,id desc) n
          from (
            select id,automation_id,status,planned_at,started_at from automation_run
              where tenant_id=${tenantId} and automation_id=any(${automationIds}::uuid[])
                and inputs_snapshot->>'trigger'='schedule' and run_kind='main'
            union all
            select e.id,r.automation_id,r.status,(e.payload->>'planned_at')::timestamptz,e.created_at
              from automation_trace_event e join automation_run r on r.id=e.automation_run_id and r.tenant_id=e.tenant_id
              where e.tenant_id=${tenantId} and r.automation_id=any(${automationIds}::uuid[]) and e.event_type='cycle.merged'
          ) cycles
        ) select automation_id,
          coalesce(min(n) filter(where status <> 'success')-1,count(*))::text streak,
          count(*) filter(where n<=4 and status in ('failed','blocked'))::text failed,
          count(*) filter(where n<=4)::text cycles
        from ranked group by automation_id`.execute(this.db),
      this.routineSigners(tenantId),
      this.db
        .selectFrom('agent')
        .select(['id', 'name'])
        .where('tenant_id', '=', tenantId)
        .execute(),
    ])
    const runs = runResult.rows
    const stats = new Map(statsResult.rows.map((row) => [row.automation_id, row]))
    const profiles = new Map<string, HolidayProfile>()
    for (const userId of new Set(
      rows.map((row) => row.signoff_user_id ? row.created_by : null).filter((id): id is string => !!id)
    )) {
      // Leaving a workspace removes the profile from scheduling, not the stored routine from management.
      const profile = await this.findRoutineProfile(tenantId, userId)
      if (profile) profiles.set(userId, profile)
    }

    const triggerMap = new Map<string, (typeof triggers)[number]>()
    for (const trigger of triggers) {
      if (!triggerMap.has(trigger.automation_id)) {
        triggerMap.set(trigger.automation_id, trigger)
      }
    }

    const runMap = new Map<string, (typeof runs)[number]>()
    for (const run of runs) runMap.set(run.automation_id, run)

    return rows.map(({ routine_metadata, ...row }) => {
      const metadata = asObject(routine_metadata)
      const lastRun = runMap.get(row.id)
      const trigger = triggerMap.get(row.id) || null
      const stat = stats.get(row.id)
      const profile = profiles.get(row.created_by || '') || {}
      const scheduled = scheduledResult.rows.filter((run) => run.automation_id === row.id)
      const main = scheduled.find((run) => run.run_kind === 'main')
      const prep = scheduled.find((run) => run.run_kind === 'vorbereitung')
      const cycle =
        prep &&
        (!main ||
          new Date(prep.planned_at || prep.started_at).getTime() >
            new Date(main.planned_at || main.started_at).getTime())
          ? prep
          : main
      const lastError = asObject(cycle?.error)
      const context = asObject(asObject(cycle?.inputs_snapshot).trigger_context)
      const cycleNote =
        typeof context.misfire_summary === 'string'
          ? context.misfire_summary
          : typeof lastError.cycle_status === 'string' && typeof lastError.message === 'string'
            ? lastError.message
            : cycle?.merge_summary || null
      const readable = (run: AutomationRunTable | undefined) =>
        !!run && readsRunContent(row, run, viewerUserId)
      const status =
        lastError.cycle_status ||
        (cycle?.status === 'success'
          ? cycle.run_kind === 'vorbereitung'
            ? 'vorbereitet'
            : 'gelaufen'
          : cycle?.status === 'failed' || cycle?.status === 'blocked'
            ? 'gescheitert'
            : cycle?.status === 'queued' || cycle?.status === 'running'
              ? 'läuft'
              : 'fällig')
      const nextRuns =
        trigger?.cadence && trigger.next_run_at
          ? [
              new Date(trigger.next_run_at),
              ...nextRoutineRuns(
                parseRoutineCadence(trigger.cadence),
                new Date(trigger.next_run_at),
                trigger.schedule_timezone || profile.timezone || 'Europe/Vienna',
                profile,
                2
              ),
            ]
          : []
      return {
        ...row,
        can_disable: !!viewerUserId && (row.created_by === viewerUserId ||
          canDisableOtherRoutine(tenantId, row, viewerUserId)),
        is_deleted: metadata.routine_deleted_at != null,
        routine_sara_locked: metadata.routine_sara_locked === true,
        ...(viewerUserId && row.created_by === viewerUserId && trigger?.cadence
          ? routineSettings(row.origin, metadata) : {}),
        preparation_config: metadata.routine_preparation ?? null,
        preparation: parseRoutinePreparation(
          metadata.routine_preparation,
          trigger?.prepare_before_minutes ?? null
        ),
        trigger,
        holder_name: agents.find((agent) => agent.id === row.holder_agent_id)?.name || null,
        signoff_name:
          people.find((person) => person.user_id === row.signoff_user_id)?.name || null,
        cycle_status: String(status),
        cycle_note: readable(cycle) ? cycleNote : null,
        next_runs: nextRuns.map((date) => date.toISOString()),
        preparation_summary: readable(prep) ? prep?.summary_text || null : null,
        preparation_finished_at: prep?.finished_at || null,
        recent_failed_cycles: Number(stat?.failed || 0),
        recent_cycle_count: Number(stat?.cycles || 0),
        last_run: lastRun
          ? {
              id: lastRun.id,
              status: lastRun.status,
              started_at: lastRun.started_at,
              finished_at: lastRun.finished_at,
              input_count: lastRun.input_count,
              output_count: lastRun.output_count,
              trace_id: lastRun.trace_id,
              trigger: getAutomationRunTrigger(lastRun.inputs_snapshot),
            }
          : null,
        consecutive_successful_scheduled_runs: Number(stat?.streak || 0),
      }
    })
  }

  async getById(tenantId: string, automationId: string, viewerUserId?: string): Promise<AutomationDetails | null> {
    const automation = await this.db
      .selectFrom('automation')
      .selectAll()
      .where('id', '=', automationId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!automation) {
      return null
    }

    const [trigger, filters, aggregation, actions, destinations, guards, recentRuns] =
      await Promise.all([
        this.db
          .selectFrom('automation_trigger')
          .selectAll()
          .where('automation_id', '=', automationId)
          .executeTakeFirst(),
        this.db
          .selectFrom('automation_filter')
          .selectAll()
          .where('automation_id', '=', automationId)
          .orderBy('created_at', 'asc')
          .execute(),
        this.db
          .selectFrom('automation_aggregation')
          .selectAll()
          .where('automation_id', '=', automationId)
          .executeTakeFirst(),
        this.db
          .selectFrom('automation_action')
          .selectAll()
          .where('automation_id', '=', automationId)
          .orderBy('created_at', 'asc')
          .execute(),
        this.db
          .selectFrom('automation_destination')
          .selectAll()
          .where('automation_id', '=', automationId)
          .orderBy('created_at', 'asc')
          .execute(),
        this.db
          .selectFrom('automation_guard')
          .selectAll()
          .where('automation_id', '=', automationId)
          .orderBy('created_at', 'asc')
          .execute(),
        this.db
          .selectFrom('automation_run')
          .selectAll()
          .where('automation_id', '=', automationId)
          .orderBy('started_at', 'desc')
          .limit(20)
          .execute(),
      ])

    const projection = (await this.list(tenantId, automationId, viewerUserId)).find(
      (row) => row.id === automationId
    )
    return {
      ...automation,
      ...projection,
      routine_sara_locked: projection?.routine_sara_locked ?? false,
      trigger: trigger || null,
      filters,
      aggregation: aggregation || null,
      actions,
      destinations,
      guards,
      recent_runs: recentRuns.map((run) =>
        readsRunContent(automation, run, viewerUserId) ? run : withoutRunContent(run)
      ),
    }
  }

  async create(
    tenantId: string,
    userId: string,
    input: CreateAutomationInput
  ): Promise<AutomationDetails> {
    assertLegacyActionsSupported(input.actions)
    const automationId = crypto.randomUUID()
    const now = new Date()
    const aggregation = normalizeAggregation(input.aggregation)

    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('automation')
        .values({
          id: automationId,
          tenant_id: tenantId,
          name: input.name,
          description: input.description ?? null,
          is_enabled: false,
          dry_run_only: input.dry_run_only ?? true,
          enable_writes: input.enable_writes ?? false,
          created_by: userId,
          updated_by: actingGuest(userId)?.accountId ?? userId,
          created_at: now,
          updated_at: now,
        })
        .execute()

      await trx
        .insertInto('automation_trigger')
        .values({
          id: crypto.randomUUID(),
          automation_id: automationId,
          trigger_type: input.trigger.trigger_type,
          event_key: input.trigger.event_key ?? null,
          schedule_cron: input.trigger.schedule_cron ?? null,
          schedule_timezone: input.trigger.schedule_timezone ?? null,
          source_provider: input.trigger.source_provider ?? null,
          created_at: now,
        })
        .execute()

      const filters = input.filters || []
      if (filters.length > 0) {
        await trx
          .insertInto('automation_filter')
          .values(
            filters.map((filter) => ({
              id: crypto.randomUUID(),
              automation_id: automationId,
              entity_type: filter.entity_type,
              conditions: asObject(filter.conditions),
              created_at: now,
            }))
          )
          .execute()
      }

      await trx
        .insertInto('automation_aggregation')
        .values({
          id: crypto.randomUUID(),
          automation_id: automationId,
          mode: aggregation.mode,
          max_items: aggregation.max_items ?? null,
          window: aggregation.window ?? null,
          group_by: aggregation.group_by ?? null,
          dedup_key: aggregation.dedup_key ?? null,
          created_at: now,
        })
        .execute()

      await trx
        .insertInto('automation_action')
        .values(
          input.actions.map((action) => ({
            id: crypto.randomUUID(),
            automation_id: automationId,
            action_type: action.action_type,
            agent_id: action.agent_id ?? null,
            system_action_key: action.system_action_key ?? null,
            inputs: asObject(action.inputs),
            outputs: asObject(action.outputs),
            created_at: now,
          }))
        )
        .execute()

      const destinations = input.destinations || []
      if (destinations.length > 0) {
        await trx
          .insertInto('automation_destination')
          .values(
            destinations.map((destination) => ({
              id: crypto.randomUUID(),
              automation_id: automationId,
              destination_type: destination.destination_type,
              destination_ref: asObject(destination.destination_ref),
              created_at: now,
            }))
          )
          .execute()
      }

      const guards = input.guards || []
      if (guards.length > 0) {
        await trx
          .insertInto('automation_guard')
          .values(
            guards.map((guard) => ({
              id: crypto.randomUUID(),
              automation_id: automationId,
              guard_type: guard.guard_type,
              config: asObject(guard.config),
              created_at: now,
            }))
          )
          .execute()
      }
    })

    const created = await this.getById(tenantId, automationId)
    if (!created) {
      throw new OperationError('Failed to create automation', 'CREATE_ERROR', 500)
    }

    await this.migrateLegacyAutomationToCompiled({
      tenantId,
      automation: created,
      userId,
    })

    const migrated = await this.getById(tenantId, automationId)
    if (!migrated) {
      throw new OperationError('Failed to load migrated automation', 'CREATE_ERROR', 500)
    }
    return migrated
  }

  async update(
    tenantId: string,
    automationId: string,
    userId: string,
    input: UpdateAutomationInput
  ): Promise<AutomationDetails | null> {
    const existing = await this.getById(tenantId, automationId)
    if (!existing) {
      return null
    }
    assertRoutineActor(existing, userId, existing.trigger?.trigger_type === 'schedule' || input.trigger?.trigger_type === 'schedule')
    if (existing.write_protected) {
      throw new OperationError(
        'Workflow is write-protected. Disable protection to modify this workflow.',
        'WORKFLOW_WRITE_PROTECTED',
        409
      )
    }

    // AR18: decide before any mirror row is written. Only trigger, filters, guards and actions are
    // translated into the graph; a builder-owned graph rejects them here instead of being
    // overwritten afterwards, and any other change leaves the graph alone.
    const graphWrite = await this.decideLegacyGraphWriteFor(
      automationId,
      Boolean(input.trigger || input.filters || input.guards || input.actions)
    )
    // New actions are always checked; the actions this update keeps are checked whenever the graph
    // will be re-derived from them, so the graph save cannot fail after the mirror rows are written.
    if (input.actions) {
      assertLegacyActionsSupported(input.actions)
    } else if (graphWrite.kind === 'derive') {
      assertLegacyActionsSupported(existing.actions)
    }

    const now = new Date()

    await this.db.transaction().execute(async (trx) => {
      const updateFields: Record<string, unknown> = {
        updated_at: now,
        updated_by: actingGuest(userId)?.accountId ?? userId,
      }

      if (typeof input.name === 'string') {
        updateFields.name = input.name
      }
      if (input.description !== undefined) {
        updateFields.description = input.description
      }
      if (typeof input.dry_run_only === 'boolean') {
        updateFields.dry_run_only = input.dry_run_only
      }
      if (typeof input.enable_writes === 'boolean') {
        updateFields.enable_writes = input.enable_writes
      }

      await trx
        .updateTable('automation')
        .set(updateFields)
        .where('id', '=', automationId)
        .where('tenant_id', '=', tenantId)
        .execute()

      if (input.trigger) {
        await trx
          .deleteFrom('automation_trigger')
          .where('automation_id', '=', automationId)
          .execute()
        await trx
          .insertInto('automation_trigger')
          .values({
            id: crypto.randomUUID(),
            automation_id: automationId,
            trigger_type: input.trigger.trigger_type,
            event_key: input.trigger.event_key ?? null,
            schedule_cron: input.trigger.schedule_cron ?? null,
            schedule_timezone: input.trigger.schedule_timezone ?? null,
            source_provider: input.trigger.source_provider ?? null,
            created_at: now,
          })
          .execute()
      }

      if (input.filters) {
        await trx
          .deleteFrom('automation_filter')
          .where('automation_id', '=', automationId)
          .execute()
        if (input.filters.length > 0) {
          await trx
            .insertInto('automation_filter')
            .values(
              input.filters.map((filter) => ({
                id: crypto.randomUUID(),
                automation_id: automationId,
                entity_type: filter.entity_type,
                conditions: asObject(filter.conditions),
                created_at: now,
              }))
            )
            .execute()
        }
      }

      if (input.aggregation) {
        const aggregation = normalizeAggregation(input.aggregation)
        const exists = await trx
          .selectFrom('automation_aggregation')
          .select(['id'])
          .where('automation_id', '=', automationId)
          .executeTakeFirst()

        if (exists) {
          await trx
            .updateTable('automation_aggregation')
            .set({
              mode: aggregation.mode,
              max_items: aggregation.max_items ?? null,
              window: aggregation.window ?? null,
              group_by: aggregation.group_by ?? null,
              dedup_key: aggregation.dedup_key ?? null,
            })
            .where('automation_id', '=', automationId)
            .execute()
        } else {
          await trx
            .insertInto('automation_aggregation')
            .values({
              id: crypto.randomUUID(),
              automation_id: automationId,
              mode: aggregation.mode,
              max_items: aggregation.max_items ?? null,
              window: aggregation.window ?? null,
              group_by: aggregation.group_by ?? null,
              dedup_key: aggregation.dedup_key ?? null,
              created_at: now,
            })
            .execute()
        }
      }

      if (input.actions) {
        await trx
          .deleteFrom('automation_action')
          .where('automation_id', '=', automationId)
          .execute()
        if (input.actions.length > 0) {
          await trx
            .insertInto('automation_action')
            .values(
              input.actions.map((action) => ({
                id: crypto.randomUUID(),
                automation_id: automationId,
                action_type: action.action_type,
                agent_id: action.agent_id ?? null,
                system_action_key: action.system_action_key ?? null,
                inputs: asObject(action.inputs),
                outputs: asObject(action.outputs),
                created_at: now,
              }))
            )
            .execute()
        }
      }

      if (input.destinations) {
        await trx
          .deleteFrom('automation_destination')
          .where('automation_id', '=', automationId)
          .execute()
        if (input.destinations.length > 0) {
          await trx
            .insertInto('automation_destination')
            .values(
              input.destinations.map((destination) => ({
                id: crypto.randomUUID(),
                automation_id: automationId,
                destination_type: destination.destination_type,
                destination_ref: asObject(destination.destination_ref),
                created_at: now,
              }))
            )
            .execute()
        }
      }

      if (input.guards) {
        await trx.deleteFrom('automation_guard').where('automation_id', '=', automationId).execute()
        if (input.guards.length > 0) {
          await trx
            .insertInto('automation_guard')
            .values(
              input.guards.map((guard) => ({
                id: crypto.randomUUID(),
                automation_id: automationId,
                guard_type: guard.guard_type,
                config: asObject(guard.config),
                created_at: now,
              }))
            )
            .execute()
        }
      }
    })

    const updated = await this.getById(tenantId, automationId)
    if (!updated) {
      return null
    }

    await this.migrateLegacyAutomationToCompiled({
      tenantId,
      automation: updated,
      userId,
      decision: graphWrite,
    })

    return this.getById(tenantId, automationId)
  }

  async setEnabled(tenantId: string, automationId: string, userId: string, enabled: boolean) {
    const automation = await this.getById(tenantId, automationId)
    if (!automation) {
      throw new OperationError('Automation not found', 'NOT_FOUND', 404)
    }

    if (enabled !== false || !canDisableOtherRoutine(tenantId, automation, userId)) {
      assertRoutineActor(automation, userId, automation.trigger?.trigger_type === 'schedule')
    }
    const preflight = await this.evaluatePreflight(automation)
    if (enabled && preflight.status === 'blocked') {
      throw new OperationError(
        `Automation cannot be enabled: ${preflight.blocked_reason.join('; ')}`,
        'FORBIDDEN',
        403
      )
    }

    const setState = async (db: Kysely<Database>) => {
      if (enabled) await resolveRoutineDeletionOnEnable(db, tenantId, automationId, userId)
      await db.updateTable('automation').set({ is_enabled: enabled, updated_by: actingGuest(userId)?.accountId ?? userId, updated_at: new Date() })
        .where('id', '=', automationId).where('tenant_id', '=', tenantId).execute()
    }
    if (enabled && !this.db.isTransaction) await this.db.transaction().execute(setState)
    else await setState(this.db)

    // Run once immediately when an automation is enabled so users see effect right away.
    if (enabled && automation.trigger?.cadence && automation.signoff_user_id) {
      await this.recalculateRoutineSchedulesForUser(tenantId, userId)
    } else if (enabled && !automation.is_enabled) {
      await this.runNow(tenantId, automationId, userId)
    }

    const updated = await this.getById(tenantId, automationId)
    return {
      automation: updated,
      preflight,
    }
  }

  async migrateLegacyAutomationsToCompiled(input: {
    tenantId?: string
    actorUserIdFallback?: string | null
  }): Promise<{
    checked: number
    migrated: number
    failed: number
    skipped: number
    errors: Array<{ automation_id: string; message: string }>
  }> {
    let query = this.db
      .selectFrom('automation as automation')
      .leftJoin('automation_compiled as compiled', 'compiled.automation_id', 'automation.id')
      .select([
        'automation.id',
        'automation.tenant_id',
        'automation.updated_by',
        'automation.created_by',
        'compiled.automation_id as compiled_automation_id',
      ])
      .orderBy('automation.updated_at', 'desc')

    if (input.tenantId) {
      query = query.where('automation.tenant_id', '=', input.tenantId)
    }

    const rows = await query.execute()
    let checked = 0
    let migrated = 0
    let failed = 0
    let skipped = 0
    const errors: Array<{ automation_id: string; message: string }> = []

    for (const row of rows) {
      checked += 1
      if (row.compiled_automation_id) {
        skipped += 1
        continue
      }

      const actorUserId = row.updated_by || row.created_by || input.actorUserIdFallback || null
      if (!actorUserId) {
        failed += 1
        errors.push({
          automation_id: row.id,
          message: 'missing actor user id for migration',
        })
        continue
      }

      try {
        const automation = await this.getById(row.tenant_id, row.id)
        if (!automation) {
          failed += 1
          errors.push({
            automation_id: row.id,
            message: 'automation not found during migration',
          })
          continue
        }
        await this.migrateLegacyAutomationToCompiled({
          tenantId: row.tenant_id,
          automation,
          userId: actorUserId,
        })
        migrated += 1
      } catch (error) {
        failed += 1
        errors.push({
          automation_id: row.id,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return {
      checked,
      migrated,
      failed,
      skipped,
      errors,
    }
  }

  // The profile can be in another home workspace. Only membership here permits sign-off.
  async routineSigners(tenantId: string, userId?: string) {
    return (await sql<{ user_id: string; name: string }>`
      select r.user_id, coalesce(nullif(p.full_name, ''), nullif(p.display_name, ''), r.user_id::text) as name
      from user_roles r left join user_profiles p on p.user_id = r.user_id
      where ${userId ? sql`r.user_id = ${userId}::uuid and` : sql``} r.tenant_id = ${tenantId}::uuid
      order by name, r.user_id`.execute(this.db)).rows
  }

  async routineProfile(tenantId: string, userId: string): Promise<HolidayProfile> {
    const profile = await this.findRoutineProfile(tenantId, userId)
    if (!profile)
      throw new OperationError(
        'Der Auftraggeber gehört nicht zu deinem Arbeitsbereich.',
        'FORBIDDEN',
        403
      )
    return profile
  }

  private async findRoutineProfile(tenantId: string, userId: string): Promise<HolidayProfile | null> {
    const user = (
      await sql<{
        user_id: string
        timezone: string | null
        language: string | null
      }>`select p.user_id,p.timezone,p.language from user_profiles p
        where p.user_id=${userId}::uuid and (exists (
          select 1 from user_roles r where r.tenant_id=${tenantId}::uuid
            and r.user_id=p.user_id
        ) or (
          -- Same membership source as TenantAccessService.listMemberships: a user with NO user_roles
          -- row at all is a member of the tenant named by user_profiles. Read-only; nothing is granted.
          p.tenant_id=${tenantId}::uuid and not exists (
            select 1 from user_roles r2 where r2.user_id=p.user_id
          )
        ))`.execute(
        this.db
      )
    ).rows[0]
    if (!user) return null
    const prefs = await this.db
      .selectFrom('user_preferences')
      .select(['additional_preferences'])
      .where('user_id', '=', userId)
      .executeTakeFirst()
    const profile = asObject(asObject(prefs?.additional_preferences).profile)
    return {
      ...profile,
      timezone: user.timezone || 'Europe/Vienna',
      language: user.language || 'de',
    } as HolidayProfile
  }

  async recalculateRoutineSchedulesForUser(tenantId: string, userId: string) {
    // Reuse the canonical graph writer: its schedule mirror and compiled graph stay in sync.
    await this.routineProfile(tenantId, userId)
    const triggers = await this.db
      .selectFrom('automation_trigger as t')
      .innerJoin('automation as a', 'a.id', 't.automation_id')
      .leftJoin('automation_graph as g', 'g.automation_id', 'a.id')
      .select(['a.id', 't.cadence'])
      .where('a.tenant_id', '=', tenantId)
      .where('a.created_by', '=', userId)
      .where('t.cadence', 'is not', null)
      .where(sql<boolean>`g.graph_json->'metadata'->>'routine_deleted_at' is null`)
      .execute()
    const { routineService } = await import('./workflow/RoutineService')
    for (const trigger of triggers)
      await routineService.save(tenantId, userId, { cadence: trigger.cadence }, trigger.id)
  }

  async runDueScheduledAutomations(): Promise<{
    checked: number
    triggered: number
    failed: number
    skipped: number
  }> {
    if (this.scheduledRunInProgress) return { checked: 0, triggered: 0, failed: 0, skipped: 0 }
    this.scheduledRunInProgress = true
    const result = { checked: 0, triggered: 0, failed: 0, skipped: 0 }
    try {
      // This dispatcher runs in platform-worker context. Demo must still discover only its
      // existing finite heartbeat tenant scope, exactly like the other Demo lanes.
      const demoTenantGate = getCapturedRuntimeEnvironment() === 'demo'
        ? resolveHeartbeatTenantGateForRuntime('demo', readHeartbeatTenantRolloutGate())
        : null
      // A schedule mirror is required. Event/Hut automations are never migrated or dispatched here.
      const rows = await this.db
        .selectFrom('automation as a')
        .innerJoin('automation_trigger as t', 't.automation_id', 'a.id')
        .leftJoin('automation_graph as g', 'g.automation_id', 'a.id')
        .select([
          'g.graph_json',
          'a.id',
          'a.tenant_id',
          'a.signoff_user_id',
          'a.created_by',
          'a.updated_by',
          'a.origin',
          't.id as trigger_id',
          't.cadence',
          't.schedule_cron',
          't.schedule_timezone',
          't.next_run_at',
          't.prepare_before_minutes',
          't.overlap_policy',
          't.misfire_policy',
        ])
        .where('a.is_enabled', '=', true)
        .where('t.trigger_type', '=', 'schedule')
        .$if(demoTenantGate !== null, query => query.where('a.tenant_id', 'in', [...demoTenantGate!.tenantAllowlist]))
        .execute()
      const { workflowRuntimeService, SCHEDULED_SLOT_NOT_CURRENT } = await import('./workflow/WorkflowRuntimeService')
      await workflowRuntimeService
        .failStalledAgentRuns(demoTenantGate ? [...demoTenantGate.tenantAllowlist] : null)
        .catch((error) => console.error('[AutomationService] Stalled routine sweep failed', error))
      const now = new Date()
      for (const row of rows) {
        result.checked += 1
        try {
          const actor = row.created_by
          if (!actor) throw new Error('Der Routine fehlt der Auftraggeber.')
          assertRoutineActor(row, actor, true)
          const profile = await this.routineProfile(row.tenant_id, actor)
          const timezone = row.schedule_timezone || profile.timezone || 'Europe/Vienna'
          const cadence = row.cadence
            ? parseRoutineCadence(row.cadence)
            : ['@hourly', '0 * * * *', '0 */1 * * *'].includes(row.schedule_cron || '')
              ? { kind: 'hourly' as const }
              : null
          if (!cadence) {
            result.skipped += 1
            continue
          }
          if (!row.next_run_at) {
            await this.db
              .updateTable('automation_trigger')
              .set({ cadence, next_run_at: nextRoutineRun(cadence, now, timezone, profile) })
              .where('id', '=', row.trigger_id)
              .where('next_run_at', 'is', null)
              .execute()
            result.skipped += 1
            continue
          }
          const planned = new Date(row.next_run_at)
          const context = {
            planned_at: planned.toISOString(),
            origin: row.origin,
          }
          if (planned > now) {
            const preparation = parseRoutinePreparation(
              asObject(asObject(row.graph_json).metadata).routine_preparation,
              row.prepare_before_minutes
            )
            const prepareAt = routinePreparationAt(planned, preparation, profile.timezone || timezone)
            if (prepareAt && now >= prepareAt) {
              await this.runNow(row.tenant_id, row.id, actor, undefined, 'schedule', {
                ...context,
                run_kind: 'vorbereitung',
              })
              result.triggered += 1
            } else result.skipped += 1
            continue
          }
          const next = nextRoutineRun(cadence, now, timezone, profile)
          const nextAfterPlanned = nextRoutineRun(cadence, planned, timezone, profile)
          const isMisfire = nextAfterPlanned <= now || now.getTime() - planned.getTime() > 60_000
          const live = await this.db
            .selectFrom('automation_run')
            .select(['id', 'planned_at'])
            .where('automation_id', '=', row.id)
            .where('status', 'in', ['queued', 'running'])
            .where('run_kind', '=', 'main')
            .executeTakeFirst()
          const blocked =
            live && (!live.planned_at || new Date(live.planned_at).getTime() !== planned.getTime())
          const limit = routineSettings(row.origin, asObject(asObject(row.graph_json).metadata)).routine_daily_limit
          // Manual main runs have no planned slot. Count their start without reserving a schedule slot.
          const limitReached = limit !== null && Number((await sql<{ runs: string }>`
            select count(*) as runs
            from automation_run
            where tenant_id = ${row.tenant_id} and automation_id = ${row.id} and run_kind = 'main'
              and (coalesce(planned_at, case when inputs_snapshot->>'trigger' = 'manual' then started_at end)
                at time zone 'Europe/Vienna')::date = (${now}::timestamptz at time zone 'Europe/Vienna')::date
          `.execute(this.db)).rows[0]!.runs) >= limit
          if (
            limitReached ||
            (isMisfire && row.misfire_policy === 'überspringen') ||
            (blocked && row.overlap_policy === 'blockiert')
          ) {
            const cycleStatus = limitReached || blocked ? 'übersprungen' : 'verpasst'
            await this.recordSkippedRoutineCycle(
              row.tenant_id,
              row.id,
              actor,
              planned,
              cycleStatus,
              row.origin,
              limitReached ? `Das Tageslimit von ${limit} Läufen ist erreicht.` : undefined
            )
            result.skipped += 1
          } else if (blocked && row.overlap_policy === 'zusammengeführt') {
            // The existing run counts for this cycle; do not create another execution.
            await this.db
              .insertInto('automation_trace_event')
              .values({
                id: sql<string>`md5(${row.id + ':' + planned.toISOString()})::uuid`,
                tenant_id: row.tenant_id,
                automation_run_id: live.id,
                trace_id: live.id,
                node_id: 'schedule',
                event_type: 'cycle.merged',
                payload: {
                  planned_at: planned.toISOString(),
                  summary: 'Dieser Zyklus wurde mit dem laufenden Lauf zusammengeführt.',
                },
                created_at: now,
              })
              .onConflict((oc) => oc.column('id').doNothing())
              .execute()
            result.skipped += 1
          } else {
            let missedCycles = 1
            if (
              isMisfire &&
              (row.misfire_policy === 'auto' || row.misfire_policy === 'gebündelt')
            ) {
              let cursor = nextAfterPlanned
              while (cursor <= now) {
                missedCycles += 1
                cursor = nextRoutineRun(cadence, cursor, timezone, profile)
              }
            }
            await this.runNow(row.tenant_id, row.id, actor, undefined, 'schedule', {
              ...context,
              run_kind: 'main',
              missed_cycles: missedCycles,
              misfire_summary: isMisfire
                ? missedCycles > 1 && row.misfire_policy !== 'nachholen'
                  ? `${missedCycles} verpasste Zyklen werden in einem Lauf nachgeholt.`
                  : 'Der verpasste Zyklus wird jetzt nachgeholt.'
                : null,
            })
            result.triggered += 1
          }
          // Compare-and-set keeps a concurrent edit or profile change intact.
          await this.db
            .updateTable('automation_trigger')
            .set({ next_run_at: next })
            .where('id', '=', row.trigger_id)
            .where('next_run_at', '=', planned)
            .execute()
        } catch (error) {
          if (error instanceof OperationError && error.code === SCHEDULED_SLOT_NOT_CURRENT) {
            result.skipped += 1
            continue
          }
          result.failed += 1
          console.error('[AutomationService] Routine dispatch failed', {
            automationId: row.id,
            error,
          })
        }
      }
      return result
    } finally {
      this.scheduledRunInProgress = false
    }
  }

  private async recordSkippedRoutineCycle(
    tenantId: string,
    automationId: string,
    userId: string,
    planned: Date,
    cycleStatus: 'verpasst' | 'übersprungen',
    origin: string | null,
    reason?: string
  ) {
    const graph = await this.db
      .selectFrom('automation_graph')
      .select('graph_json')
      .where('automation_id', '=', automationId)
      .executeTakeFirst()
    const testActor = asObject(asObject(graph?.graph_json).metadata).test_actor
    const now = new Date()
    await this.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto('automation_run')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenantId,
          automation_id: automationId,
          user_id: userId,
          trace_id: crypto.randomUUID(),
          hat_id: null,
          effective_config_hash: null,
          graph_hash: null,
          compiled_hash: null,
          planned_at: planned,
          run_kind: 'main',
          status: 'blocked',
          started_at: now,
          finished_at: now,
          input_count: 0,
          output_count: 0,
          inputs_snapshot: {
            trigger: 'schedule',
            origin,
            test_actor: origin ? testActor : undefined,
          },
          error: {
            cycle_status: cycleStatus,
            message: reason ?? (cycleStatus === 'verpasst'
                ? 'Der geplante Zyklus wurde verpasst.'
                : 'Der Zyklus wurde übersprungen, weil die Routine noch lief.'),
          },
          created_at: now,
        })
        .onConflict((oc) =>
          oc
            .columns(['automation_id', 'planned_at', 'run_kind'])
            .where('planned_at', 'is not', null)
            .doNothing()
        )
        .returning('id')
        .executeTakeFirst()
      if (inserted)
        await new NotificationService(trx).notifyRoutineRunFailed({ tenantId, runId: inserted.id })
    })
  }

  async getPreflight(tenantId: string, automationId: string): Promise<AutomationPreflightResult> {
    const automation = await this.getById(tenantId, automationId)
    if (!automation) {
      throw new OperationError('Automation not found', 'NOT_FOUND', 404)
    }

    return this.evaluatePreflight(automation)
  }

  async exportAutomation(tenantId: string, automationId: string): Promise<AutomationExportPayload> {
    const automation = await this.getById(tenantId, automationId)
    if (!automation) {
      throw new OperationError('Automation not found', 'NOT_FOUND', 404)
    }

    return {
      format: 'sara.automation.v1',
      exported_at: new Date().toISOString(),
      source: {
        automation_id: automation.id,
        tenant_id: automation.tenant_id,
        name: automation.name,
      },
      automation: {
        name: automation.name,
        description: automation.description ?? null,
        is_enabled: automation.is_enabled,
        dry_run_only: automation.dry_run_only,
        enable_writes: automation.enable_writes,
        trigger: {
          trigger_type: automation.trigger?.trigger_type || 'manual',
          event_key: automation.trigger?.event_key ?? null,
          schedule_cron: automation.trigger?.schedule_cron ?? null,
          schedule_timezone: automation.trigger?.schedule_timezone ?? null,
          source_provider: automation.trigger?.source_provider ?? null,
        },
        filters: automation.filters.map((filter) => ({
          entity_type: filter.entity_type,
          conditions: asObject(filter.conditions),
        })),
        aggregation: automation.aggregation
          ? {
              mode: automation.aggregation.mode,
              max_items: automation.aggregation.max_items ?? null,
              window: automation.aggregation.window ?? null,
              group_by: automation.aggregation.group_by ?? null,
              dedup_key: automation.aggregation.dedup_key ?? null,
            }
          : undefined,
        actions: automation.actions.map((action) => ({
          action_type: action.action_type,
          agent_id: action.agent_id ?? null,
          system_action_key: action.system_action_key ?? null,
          inputs: asObject(action.inputs),
          outputs: asObject(action.outputs),
        })),
        destinations: automation.destinations.map((destination) => ({
          destination_type: destination.destination_type,
          destination_ref: asObject(destination.destination_ref),
        })),
        guards: automation.guards.map((guard) => ({
          guard_type: guard.guard_type,
          config: asObject(guard.config),
        })),
      },
    }
  }

  async importAutomation(
    tenantId: string,
    userId: string,
    input: ImportAutomationInput
  ): Promise<{
    automation: AutomationDetails
    preflight: AutomationPreflightResult
  }> {
    const normalized = this.normalizeImportedConfig(input.payload.automation)

    let automation: AutomationDetails
    if (input.overwriteAutomationId) {
      const updated = await this.update(tenantId, input.overwriteAutomationId, userId, normalized)
      if (!updated) {
        throw new OperationError('Automation not found', 'NOT_FOUND', 404)
      }
      automation = updated
    } else {
      automation = await this.create(tenantId, userId, normalized)
    }

    // Keep imported automations disabled by default unless explicitly enabled at import time.
    if (automation.is_enabled && !input.enableAfterImport) {
      const disabled = await this.setEnabled(tenantId, automation.id, userId, false)
      if (disabled.automation) {
        automation = disabled.automation
      }
    }

    if (input.enableAfterImport) {
      const enabled = await this.setEnabled(tenantId, automation.id, userId, true)
      if (!enabled.automation) {
        throw new OperationError('Failed to enable imported automation', 'ENABLE_ERROR', 500)
      }
      return {
        automation: enabled.automation,
        preflight: enabled.preflight,
      }
    }

    const preflight = await this.evaluatePreflight(automation)
    return {
      automation,
      preflight,
    }
  }

  listRuns(
    tenantId: string,
    automationId: string,
    viewerUserId: string,
    limit: number
  ): Promise<AutomationRunTable[]>
  listRuns(
    tenantId: string,
    automationId: string,
    viewerUserId: string,
    limit: number,
    offset: number
  ): Promise<AutomationRunPage>
  async listRuns(
    tenantId: string,
    automationId: string,
    viewerUserId: string,
    limit: number,
    offset?: number
  ): Promise<AutomationRunTable[] | AutomationRunPage> {
    const automation = await this.db
      .selectFrom('automation')
      .select(['signoff_user_id', 'created_by'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', automationId)
      .executeTakeFirst()
    const visible = (run: AutomationRunTable) =>
      readsRunContent(automation, run, viewerUserId) ? run : withoutRunContent(run)
    const runsQuery = () =>
      this.db
        .selectFrom('automation_run')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('automation_id', '=', automationId)
        .orderBy('started_at', 'desc')
        .orderBy('id', 'desc')

    if (offset === undefined) {
      return (await runsQuery().limit(limit).execute()).map(visible)
    }

    const [totalRow, rows] = await Promise.all([
      this.db
        .selectFrom('automation_run')
        .select((eb) => eb.fn.countAll<number>().as('total'))
        .where('tenant_id', '=', tenantId)
        .where('automation_id', '=', automationId)
        .executeTakeFirst(),
      runsQuery()
        .limit(limit + 1)
        .offset(offset)
        .execute(),
    ])

    const hasMore = rows.length > limit
    return {
      items: rows.slice(0, limit).map((run) => ({
        ...visible(run),
        trigger: getAutomationRunTrigger(run.inputs_snapshot),
      })),
      total: Number(totalRow?.total ?? 0),
      offset,
      limit,
      has_more: hasMore,
      next_offset: hasMore ? offset + limit : null,
    }
  }

  async runNow(
    tenantId: string,
    automationId: string,
    userId: string,
    overrideDryRun?: boolean,
    trigger: 'manual' | 'schedule' | 'event' = 'manual',
    triggerContext?: Record<string, unknown>
  ): Promise<{ run: AutomationRunTable; preflight: AutomationPreflightResult; queued?: boolean }> {
    const automationExists = await this.db
      .selectFrom('automation')
      .select(['id', 'signoff_user_id', 'created_by', 'updated_by'])
      .select(eb => eb.exists(eb.selectFrom('automation_trigger').select('id')
        .whereRef('automation_id', '=', 'automation.id').where('trigger_type', '=', 'schedule')).as('scheduled'))
      .where('id', '=', automationId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!automationExists) {
      throw new OperationError('Automation not found', 'NOT_FOUND', 404)
    }

    assertRoutineActor(automationExists, userId, Boolean(automationExists.scheduled))
    let compiledRow = await this.db
      .selectFrom('automation_compiled')
      .select(['automation_id'])
      .where('automation_id', '=', automationId)
      .executeTakeFirst()

    if (!compiledRow) {
      const legacyAutomation = await this.getById(tenantId, automationId)
      if (!legacyAutomation) {
        throw new OperationError('Automation not found', 'NOT_FOUND', 404)
      }
      await this.migrateLegacyAutomationToCompiled({
        tenantId,
        automation: legacyAutomation,
        userId,
      })
      compiledRow = await this.db
        .selectFrom('automation_compiled')
        .select(['automation_id'])
        .where('automation_id', '=', automationId)
        .executeTakeFirst()
      if (!compiledRow) {
        throw new OperationError(
          'Compiled workflow IR not found. Compile workflow before running.',
          'WORKFLOW_COMPILED_IR_MISSING',
          400
        )
      }
    }

    const { workflowRuntimeService } = await import('./workflow/WorkflowRuntimeService')
    return workflowRuntimeService.enqueueWorkflowRun({
      tenantId,
      automationId,
      userId,
      dry_run_override: overrideDryRun,
      trigger,
      trigger_context: triggerContext,
    })
  }

  /**
   * AR18: reads what the legacy writer needs to decide whether it may touch the graph at all --
   * the stored graph version and the provenance of the last compile. See decideLegacyGraphWrite().
   */
  private async readGraphOwnership(automationId: string): Promise<WorkflowGraphOwnershipSnapshot> {
    const [graph, compiled] = await Promise.all([
      this.db
        .selectFrom('automation_graph')
        .select(['graph_version'])
        .where('automation_id', '=', automationId)
        .executeTakeFirst(),
      this.db
        .selectFrom('automation_compiled')
        .select(['compiled_version', 'compiler_meta'])
        .where('automation_id', '=', automationId)
        .executeTakeFirst(),
    ])
    return { graph: graph ?? null, compiled: compiled ?? null }
  }

  /**
   * AR18: throws, before any mirror row is written, when a legacy mutation would have to overwrite
   * a graph the Workflow Builder owns. Returns the decision for migrateLegacyAutomationToCompiled().
   */
  private async decideLegacyGraphWriteFor(
    automationId: string,
    translatedFieldsChanged: boolean | 'backfill'
  ): Promise<AdmittedLegacyGraphWrite> {
    const snapshot = await this.readGraphOwnership(automationId)
    const decision =
      translatedFieldsChanged === 'backfill'
        ? decideLegacyBackfillWrite(snapshot)
        : decideLegacyGraphWrite(snapshot, translatedFieldsChanged)
    if (decision.kind === 'reject') {
      throw new WorkflowGraphStaleWriteError(
        `The workflow graph of automation ${automationId} (version ${decision.currentGraphVersion}) is owned by the Workflow Builder, so the legacy automation steps cannot overwrite it. Change its trigger, filters, guards or actions in the Workflow Builder. Nothing was changed.`,
        decision.currentGraphVersion,
        null
      )
    }
    return decision
  }

  /**
   * ACT-09: AutomationService is a validated import adapter onto WorkflowBuilderService, not a
   * second permanent owner of automation_graph/automation_compiled. It derives a graph from the
   * flat mirror tables (buildLegacyGraphFromAutomation) and persists it through the same
   * OCC-guarded saveGraph()/compileGraph() path the visual builder uses -- there is exactly one
   * writer of those two tables.
   *
   * AR18: the caller decides first (decideLegacyGraphWriteFor), before writing mirror rows, whether
   * the graph may be re-derived at all: a graph the Workflow Builder owns is rejected up front
   * instead of being overwritten by stale mirror rows, and the derived graph is written conditioned
   * on the graph version observed at that decision, not on a re-read immediately before the write
   * (which could never detect a conflict). A write that still loses the remaining race is rejected
   * with WorkflowGraphStaleWriteError, not merged or retried; the mirror rows the caller already
   * wrote then remain the record of what the user asked for.
   *
   * Without a caller decision (create, runNow, and the setEnabled / schedule backfills, none of
   * which changes a step) a stored graph that was saved but never compiled is compiled as it is
   * rather than re-derived or refused. compileGraph() is conditioned on the exact graph version
   * this method saved or observed, so a save landing in between is rejected, not compiled.
   */
  private async migrateLegacyAutomationToCompiled(input: {
    tenantId: string
    automation: AutomationDetails
    userId: string
    decision?: AdmittedLegacyGraphWrite
  }): Promise<void> {
    const decision =
      input.decision ?? (await this.decideLegacyGraphWriteFor(input.automation.id, 'backfill'))
    if (decision.kind === 'skip') return

    const { workflowBuilderService } = await import('./WorkflowBuilderService')
    if (decision.kind === 'compile_stored') {
      await workflowBuilderService.compileGraph({
        tenantId: input.tenantId,
        automationId: input.automation.id,
        userId: input.userId,
        expectedGraphVersion: decision.expectedGraphVersion,
      })
      return
    }

    const tools = await this.db
      .selectFrom('tool_catalog')
      .select(['tool_key', 'risk_level'])
      .where('status', '=', 'active')
      .execute()

    const { graph, unmappedItems } = buildLegacyGraphFromAutomation(
      input.automation,
      riskyToolKeysFromCatalog(tools)
    )
    if (unmappedItems.length > 0) {
      console.warn('[AutomationService] Legacy automation has unmapped items parked in graph', {
        tenantId: input.tenantId,
        automationId: input.automation.id,
        unmappedItems,
      })
    }

    const saved = await workflowBuilderService.saveGraph({
      userId: input.userId,
      tenantId: input.tenantId,
      automationId: input.automation.id,
      graph,
      expectedGraphVersion: decision.expectedGraphVersion,
      source: 'legacy_import',
    })
    await workflowBuilderService.compileGraph({
      tenantId: input.tenantId,
      automationId: input.automation.id,
      userId: input.userId,
      source: 'legacy_import',
      expectedGraphVersion: saved.graph_version,
    })
  }

  private eventEntityFromTrigger(eventKey?: string | null): string | null {
    if (!eventKey) {
      return null
    }

    return EVENT_ENTITY_MAP[eventKey] || null
  }

  private async createTasksForSystemAction(
    tenantId: string,
    automationName: string,
    count: number,
    inputs: Record<string, unknown>
  ): Promise<{
    taskIds: Array<string | null>
    failures: number
  }> {
    const taskIds: Array<string | null> = []
    let failures = 0

    const rawTitle = typeof inputs.title === 'string' ? inputs.title.trim() : ''
    const baseTitle = rawTitle || `${automationName} follow-up`

    const description =
      typeof inputs.description === 'string' && inputs.description.trim().length > 0
        ? inputs.description.trim()
        : undefined

    const statusValue = typeof inputs.status === 'string' ? inputs.status : undefined
    const status =
      statusValue && ['backlog', 'todo', 'in_progress', 'review', 'done'].includes(statusValue)
        ? (statusValue as 'backlog' | 'todo' | 'in_progress' | 'review' | 'done')
        : undefined

    const priorityValue = typeof inputs.priority === 'string' ? inputs.priority : undefined
    const priority =
      priorityValue && ['low', 'medium', 'high', 'urgent'].includes(priorityValue)
        ? (priorityValue as 'low' | 'medium' | 'high' | 'urgent')
        : undefined

    const dueDateValue =
      typeof inputs.due_date === 'string'
        ? inputs.due_date
        : typeof inputs.dueDate === 'string'
          ? inputs.dueDate
          : null
    const dueDate = dueDateValue ? new Date(dueDateValue) : undefined
    const safeDueDate = dueDate && !Number.isNaN(dueDate.getTime()) ? dueDate : undefined

    const contactId = typeof inputs.contact_id === 'string' ? inputs.contact_id : undefined
    const projectId = typeof inputs.project_id === 'string' ? inputs.project_id : undefined

    for (let index = 0; index < count; index += 1) {
      const title = count > 1 ? `${baseTitle} #${index + 1}` : baseTitle

      try {
        const task = await taskService.create({
          tenantId,
          title,
          description,
          status,
          dueDate: safeDueDate,
          priority,
          contactId,
          projectId,
        })
        taskIds.push(task.id)
      } catch (error) {
        failures += 1
        taskIds.push(null)
        console.error('[AutomationService] task.create failed during runNow', {
          tenantId,
          automationName,
          index,
          error,
        })
      }
    }

    return {
      taskIds,
      failures,
    }
  }

  private async createProposalsForSystemAction(input: {
    tenantId: string
    userId: string
    automationId: string
    automationName: string
    action: AutomationActionTable
    count: number
    traceId: string
    primaryEntity: string | null
    eventKey: string | null
  }): Promise<{
    proposalIds: Array<string | null>
    failures: number
    failureReasons: string[]
    sourceFeature: ProposalFeatureKey | null
    sourceRoute: string | null
  }> {
    const proposalIds: Array<string | null> = []
    let failures = 0
    const failureReasons: string[] = []
    const actionInputs = asObject(input.action.inputs)
    const sourceFeature = this.resolveProposalSourceFeature(
      actionInputs,
      input.primaryEntity,
      input.eventKey
    )
    const sourceRoute = this.resolveProposalSourceRoute(actionInputs, sourceFeature)
    const proposalType = this.resolveProposalType(actionInputs)
    const configuredContactId =
      typeof actionInputs.contact_id === 'string' && actionInputs.contact_id.trim().length > 0
        ? actionInputs.contact_id.trim()
        : null
    const configuredProjectId =
      typeof actionInputs.project_id === 'string' && actionInputs.project_id.trim().length > 0
        ? actionInputs.project_id.trim()
        : null
    const configuredSourceEntityType =
      typeof actionInputs.source_entity_type === 'string' &&
      actionInputs.source_entity_type.trim().length > 0
        ? actionInputs.source_entity_type.trim()
        : null
    const configuredSourceEntityId =
      typeof actionInputs.source_entity_id === 'string' &&
      actionInputs.source_entity_id.trim().length > 0
        ? actionInputs.source_entity_id.trim()
        : null

    const resolvedAgentId = await this.resolveProposalAgentId({
      tenantId: input.tenantId,
      userId: input.userId,
      action: input.action,
      actionInputs,
      sourceFeature,
    })
    if (!resolvedAgentId) {
      const reason =
        'proposal.generate requires an active agent (set action.agent_id, inputs.agent_id, or allowed agents in Autonomy)'
      for (let index = 0; index < input.count; index += 1) {
        proposalIds.push(null)
      }
      return {
        proposalIds,
        failures: input.count,
        failureReasons: [reason],
        sourceFeature,
        sourceRoute,
      }
    }

    const candidates = await this.loadProposalCandidates(
      input.tenantId,
      input.count,
      input.primaryEntity
    )
    if (candidates.length === 0) {
      const reason =
        'proposal.generate requires interaction candidates for this tenant; no interactions found'
      for (let index = 0; index < input.count; index += 1) {
        proposalIds.push(null)
      }
      return {
        proposalIds,
        failures: input.count,
        failureReasons: [reason],
        sourceFeature,
        sourceRoute,
      }
    }

    const rawOriginalText =
      typeof actionInputs.original_text === 'string' && actionInputs.original_text.trim().length > 0
        ? actionInputs.original_text.trim()
        : typeof actionInputs.text === 'string' && actionInputs.text.trim().length > 0
          ? actionInputs.text.trim()
          : ''
    const baseOriginalText = rawOriginalText || `${input.automationName} generated proposal`

    for (let index = 0; index < input.count; index += 1) {
      const candidate = candidates[index]
      if (!candidate) {
        failures += 1
        proposalIds.push(null)
        failureReasons.push('Not enough interaction candidates for requested batch size')
        continue
      }

      const contactId = configuredContactId || candidate.contactId || null
      const projectId = configuredProjectId || candidate.projectId || null
      const sourceEntity = this.resolveProposalSourceEntity({
        sourceFeature,
        primaryEntity: input.primaryEntity,
        configuredSourceEntityType,
        configuredSourceEntityId,
        candidate,
        contactId,
        projectId,
      })
      const originalText = input.count > 1 ? `${baseOriginalText} #${index + 1}` : baseOriginalText

      try {
        await proposalGovernanceService.assertCanCreate({
          tenantId: input.tenantId,
          userId: input.userId,
          agentId: resolvedAgentId,
          proposalType,
          contactId,
          projectId,
          sourceFeature,
          sourceRoute,
          sourceEntityType: sourceEntity.type,
          sourceEntityId: sourceEntity.id,
        })

        const proposal = await proposalService.create({
          interaction_id: candidate.interactionId,
          agent_id: resolvedAgentId,
          contact_id: contactId,
          project_id: projectId,
          type: proposalType,
          original_text: originalText,
          tenant_id: input.tenantId,
          performance_metrics: {
            generated_by: 'automation.run_now',
            automation_id: input.automationId,
            trace_id: input.traceId,
            source_feature: sourceFeature || undefined,
            source_route: sourceRoute || undefined,
            source_entity_type: sourceEntity.type || undefined,
            source_entity_id: sourceEntity.id || undefined,
          },
        })

        proposalIds.push(proposal?.id || null)
        if (!proposal?.id) {
          failures += 1
          failureReasons.push('Proposal service returned no proposal id')
        }
      } catch (error: any) {
        failures += 1
        proposalIds.push(null)
        const message =
          error instanceof OperationError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Proposal generation failed'
        failureReasons.push(message)
        console.error('[AutomationService] proposal.generate failed during runNow', {
          tenantId: input.tenantId,
          automationName: input.automationName,
          index,
          sourceFeature,
          sourceRoute,
          error,
        })
      }
    }

    return {
      proposalIds,
      failures,
      failureReasons,
      sourceFeature,
      sourceRoute,
    }
  }

  private resolveProposalSourceFeature(
    actionInputs: Record<string, unknown>,
    primaryEntity: string | null,
    eventKey: string | null
  ): ProposalFeatureKey | null {
    if (isProposalFeatureKey(actionInputs.source_feature)) {
      return actionInputs.source_feature
    }

    // Email received automations typically feed Inbox proposal review.
    if (eventKey === 'email.received') {
      return 'inbox'
    }

    if (!primaryEntity) {
      return null
    }
    return ENTITY_PROPOSAL_FEATURE_MAP[primaryEntity] ?? null
  }

  private resolveProposalSourceRoute(
    actionInputs: Record<string, unknown>,
    sourceFeature: ProposalFeatureKey | null
  ): string | null {
    if (
      typeof actionInputs.source_route === 'string' &&
      actionInputs.source_route.trim().length > 0
    ) {
      return actionInputs.source_route.trim()
    }
    if (!sourceFeature) {
      return null
    }
    return FEATURE_ROUTE_MAP[sourceFeature] || null
  }

  private resolveProposalType(actionInputs: Record<string, unknown>): ProposalType {
    const preferredType = actionInputs.proposal_type ?? actionInputs.type
    if (isProposalType(preferredType)) {
      return preferredType
    }
    return 'next_action'
  }

  private async resolveProposalAgentId(input: {
    tenantId: string
    userId: string
    action: AutomationActionTable
    actionInputs: Record<string, unknown>
    sourceFeature: ProposalFeatureKey | null
  }): Promise<string | null> {
    if (input.action.agent_id) {
      return input.action.agent_id
    }

    if (
      typeof input.actionInputs.agent_id === 'string' &&
      input.actionInputs.agent_id.trim().length > 0
    ) {
      return input.actionInputs.agent_id.trim()
    }

    if (input.sourceFeature) {
      const settings = await proposalGovernanceService.getSettings(input.userId, input.tenantId)
      const allowedAgents = settings.features[input.sourceFeature]?.allowed_agent_ids || []
      if (allowedAgents.length > 0) {
        return allowedAgents[0]
      }
    }

    const firstActiveAgent = await this.db
      .selectFrom('agent')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'active')
      .orderBy('created_at', 'asc')
      .executeTakeFirst()

    return firstActiveAgent?.id || null
  }

  private async loadProposalCandidates(
    tenantId: string,
    count: number,
    primaryEntity: string | null
  ): Promise<ProposalCandidate[]> {
    if (count <= 0) {
      return []
    }

    const fetchLimit = Math.min(Math.max(count * 3, count), 200)
    const rows = await sql<{
      interaction_id: string
      contact_id: string | null
      project_id: string | null
      channel: string | null
    }>`
      SELECT
        id::text AS interaction_id,
        contact_id::text AS contact_id,
        project_id::text AS project_id,
        channel::text AS channel
      FROM public.interaction
      WHERE tenant_id = ${tenantId}
      ORDER BY created_at DESC
      LIMIT ${fetchLimit}
    `.execute(this.db)

    const candidates = rows.rows.map((row) => ({
      interactionId: row.interaction_id,
      contactId: row.contact_id,
      projectId: row.project_id,
      channel: row.channel,
    }))

    let filtered = candidates
    if (primaryEntity === 'email_message') {
      filtered = candidates.filter((candidate) => candidate.channel === 'email')
    } else if (
      primaryEntity === 'contact' ||
      primaryEntity === 'contact' ||
      primaryEntity === 'people'
    ) {
      filtered = candidates.filter((candidate) => Boolean(candidate.contactId))
    } else if (primaryEntity === 'project') {
      filtered = candidates.filter((candidate) => Boolean(candidate.projectId))
    }

    if (filtered.length >= count) {
      return filtered.slice(0, count)
    }

    const used = new Set(filtered.map((candidate) => candidate.interactionId))
    for (const candidate of candidates) {
      if (filtered.length >= count) {
        break
      }
      if (used.has(candidate.interactionId)) {
        continue
      }
      filtered.push(candidate)
      used.add(candidate.interactionId)
    }

    return filtered.slice(0, count)
  }

  private resolveProposalSourceEntity(input: {
    sourceFeature: ProposalFeatureKey | null
    primaryEntity: string | null
    configuredSourceEntityType: string | null
    configuredSourceEntityId: string | null
    candidate: ProposalCandidate
    contactId: string | null
    projectId: string | null
  }): { type: string | null; id: string | null } {
    if (input.configuredSourceEntityType && input.configuredSourceEntityId) {
      return {
        type: input.configuredSourceEntityType,
        id: input.configuredSourceEntityId,
      }
    }

    if (input.sourceFeature === 'contacts') {
      return {
        type: 'contact',
        id: input.contactId || null,
      }
    }
    if (input.sourceFeature === 'projects') {
      return {
        type: 'project',
        id: input.projectId || null,
      }
    }
    if (input.sourceFeature === 'mails') {
      return {
        type: input.primaryEntity || 'email_message',
        id: input.configuredSourceEntityId || input.candidate.interactionId,
      }
    }

    if (
      input.primaryEntity === 'contact' ||
      input.primaryEntity === 'contact' ||
      input.primaryEntity === 'people'
    ) {
      return {
        type: 'contact',
        id: input.contactId || null,
      }
    }
    if (input.primaryEntity === 'project') {
      return {
        type: 'project',
        id: input.projectId || null,
      }
    }

    return {
      type: input.primaryEntity || 'interaction',
      id: input.configuredSourceEntityId || input.candidate.interactionId,
    }
  }

  private normalizeImportedConfig(input: AutomationExportConfig): CreateAutomationInput {
    return {
      name: input.name.trim(),
      description: input.description ?? null,
      dry_run_only: input.dry_run_only ?? true,
      enable_writes: input.enable_writes ?? false,
      trigger: {
        trigger_type: input.trigger.trigger_type,
        event_key: input.trigger.event_key ?? null,
        schedule_cron: input.trigger.schedule_cron ?? null,
        schedule_timezone: input.trigger.schedule_timezone ?? null,
        source_provider: input.trigger.source_provider ?? null,
      },
      filters: (input.filters || []).map((filter) => ({
        entity_type: filter.entity_type,
        conditions: asObject(filter.conditions),
      })),
      aggregation: input.aggregation
        ? {
            mode: input.aggregation.mode,
            max_items: input.aggregation.max_items ?? null,
            window: input.aggregation.window ?? null,
            group_by: input.aggregation.group_by ?? null,
            dedup_key: input.aggregation.dedup_key ?? null,
          }
        : undefined,
      actions: input.actions.map((action) => ({
        action_type: action.action_type,
        agent_id: action.agent_id ?? null,
        system_action_key: action.system_action_key ?? null,
        inputs: asObject(action.inputs),
        outputs: asObject(action.outputs),
      })),
      destinations: (input.destinations || []).map((destination) => ({
        destination_type: destination.destination_type,
        destination_ref: asObject(destination.destination_ref),
      })),
      guards: (input.guards || []).map((guard) => ({
        guard_type: guard.guard_type,
        config: asObject(guard.config),
      })),
    }
  }

  private collectPermissionRequirements(automation: AutomationDetails): ActionPolicyContext {
    const requiredReadEntities = new Set<string>()
    const requiredWriteEntities = new Set<string>()
    const requiredTools = new Set<string>()

    const eventEntity = this.eventEntityFromTrigger(automation.trigger?.event_key)
    if (eventEntity) {
      requiredReadEntities.add(eventEntity)
    }

    for (const filter of automation.filters) {
      requiredReadEntities.add(filter.entity_type)
    }

    for (const destination of automation.destinations) {
      const mapped = DESTINATION_ENTITY_MAP[destination.destination_type]
      if (mapped) {
        requiredWriteEntities.add(mapped)
      }
    }

    for (const action of automation.actions) {
      if (action.action_type === 'system' && action.system_action_key) {
        requiredTools.add(`tool:${action.system_action_key}`)
      }
    }

    return {
      requiredReadEntities,
      requiredWriteEntities,
      requiredTools,
    }
  }

  private async evaluatePreflight(
    automation: AutomationDetails
  ): Promise<AutomationPreflightResult> {
    const blockedReason: string[] = []
    const warnings: string[] = []
    const requiredPermissions = new Set<string>()
    const missingPermissions = new Set<string>()

    const requirements = this.collectPermissionRequirements(automation)

    for (const entity of requirements.requiredReadEntities) {
      requiredPermissions.add(`read:${entity}`)
    }
    for (const entity of requirements.requiredWriteEntities) {
      requiredPermissions.add(`write:${entity}`)
    }
    for (const tool of requirements.requiredTools) {
      requiredPermissions.add(tool)
    }

    const agentActions = automation.actions.filter((action) => action.action_type === 'ai_agent')

    for (const action of agentActions) {
      if (!action.agent_id) {
        blockedReason.push('AI agent action is missing agent_id')
        continue
      }

      const agent = await this.db
        .selectFrom('agent')
        .select(['id', 'name', 'tenant_id', 'status', 'policy_id'])
        .where('id', '=', action.agent_id)
        .executeTakeFirst()

      if (!agent || agent.tenant_id !== automation.tenant_id) {
        blockedReason.push(`Agent ${action.agent_id} is not valid for this tenant`)
        continue
      }

      if (agent.status !== 'active') {
        blockedReason.push(`Agent ${agent.name} is not active`)
        continue
      }

      if (!agent.policy_id) {
        warnings.push(`Agent ${agent.name} has no policy assigned; permission check is limited`)
        continue
      }

      const policy = await this.db
        .selectFrom('ai_policy')
        .select(['id', 'name', 'allowed_tools', 'data_scope'])
        .where('id', '=', agent.policy_id)
        .executeTakeFirst()

      if (!policy) {
        warnings.push(`Agent ${agent.name} has a missing policy reference`)
        continue
      }

      const allowedTools = extractStringArray(policy.allowed_tools)
      if (allowedTools.length === 0) {
        warnings.push(
          `Policy ${policy.name} has no explicit allowed_tools; tool permission check is limited`
        )
      } else {
        for (const permission of requiredPermissions) {
          if (!isPermissionGranted(allowedTools, permission)) {
            missingPermissions.add(permission)
            blockedReason.push(`Agent ${agent.name} lacks permission: ${permission}`)
          }
        }
      }

      const dataScope = asObject(policy.data_scope)
      for (const entity of requirements.requiredReadEntities) {
        const scopeKey = ENTITY_SCOPE_MAP[entity]
        if (!scopeKey) {
          warnings.push(`No data-scope mapping configured for entity type ${entity}`)
          continue
        }

        if (!(scopeKey in dataScope)) {
          warnings.push(`Policy ${policy.name} has no data_scope key for ${scopeKey}`)
        }
      }
    }

    const status: AutomationPreflightResult['status'] =
      blockedReason.length > 0 ? 'blocked' : warnings.length > 0 ? 'warning' : 'ok'

    return {
      status,
      blocked_reason: [...new Set(blockedReason)],
      warnings: [...new Set(warnings)],
      required_permissions: [...requiredPermissions].sort(),
      missing_permissions: [...missingPermissions].sort(),
      checked_at: new Date().toISOString(),
    }
  }

  private async countEntityCandidates(tenantId: string, entityType: string): Promise<number> {
    const tableName = ENTITY_COUNT_TABLE_MAP[entityType]
    if (!tableName) {
      return 0
    }

    const result = await sql<{ count: string | number }>`
      SELECT COUNT(*)::int AS count
      FROM ${sql.id('public', tableName)}
      WHERE tenant_id = ${tenantId}
    `.execute(this.db)

    const count = result.rows[0]?.count
    return Number(count || 0)
  }

  private async logRunTelemetry(
    tenantId: string,
    userId: string,
    traceId: string,
    status: AutomationRunTable['status'],
    inputCount: number,
    outputCount: number
  ) {
    try {
      const sessionId = await telemetryService.startSession({
        tenantId,
        userId,
        channel: 'api',
      })

      await telemetryService.logEventBestEffort({
        tenantId,
        sessionId,
        traceId,
        actorType: 'user',
        actorId: userId,
        eventType: 'automation.run',
        payload: {
          status,
        },
        metrics: {
          input_count: inputCount,
          output_count: outputCount,
        },
      })

      await telemetryService.endSession(sessionId)
    } catch (error) {
      console.error('[AutomationService] Failed to log telemetry:', error)
    }
  }
}

export const automationService = new AutomationService()
