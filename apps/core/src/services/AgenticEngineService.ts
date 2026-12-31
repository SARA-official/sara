import { notInProjectInbox } from './work/orderRules'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { coreEngine } from '../coreengine/coreEngine'
import { parseIntent } from '../coreengine/intents/parseIntent'
import { selectAgentForRoute } from '../coreengine/registry/teamRegistry'
import { getAgenticQueue } from '../queues'
import { agentRuntimeService } from './AgentRuntimeService'
import { getOrCreateUnassignedHatId } from './hat-context'
import { OperationError } from '../utils/errors'
import { activityEventService } from './ActivityEventService'
import { preparedObjectRegistrationService } from './prepared-metadata'
import { capabilityEngineService } from '../capabilities'
import { failedJobRetention } from '../queues/failedRetention'

type TriageInput = {
  goal: string
  source: 'user' | 'routine' | 'reactive' | 'system'
}

type QueueDecision = 'run_now' | 'schedule' | 'batch' | 'delegate' | 'defer' | 'drop'

type TriageScore = {
  urgency_score: number
  importance_score: number
  effort_score: number
  risk_score: number
  decision: QueueDecision
}

type PublishEventInput = {
  tenantId: string
  runId: string
  type: 'user_pause' | 'user_resume' | 'user_stop' | 'user_update_plan' | 'user_answer'
  payload?: Record<string, unknown>
}

type CreateRunInput = {
  tenantId: string
  createdBy: string
  goal: string
  source: 'user' | 'routine' | 'reactive' | 'system'
  runType?:
    | 'general'
    | 'task_execution'
    | 'advisor_consult'
    | 'capability_build'
    | 'capability_execute'
    | 'capability_evaluate'
  hatId?: string | null
  contextRefs?: Array<{ type: string; id: string }>
  createdFromMessageId?: string
  mode?: 'execute' | 'plan_only'
  maxSteps?: number
  budgetLimitMicrocents?: number
  enqueue?: boolean
  initialTodos?: Array<{
    description: string
    assigned_agent_id?: string | null
    dependency_ids?: string[]
  }>
}

type ProcessRunInput = {
  tenantId: string
  runId: string
}

type ToolCandidate = {
  tool_key: string
  schema_hash: string
  schema_version: string
}

const RUN_LEASE_MS = 5 * 60 * 1000
const AUTO_EXECUTE_MUTATION_INTENTS = new Set<string>(['tasks.create'])

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.trunc(value)))
}

export function triage(input: TriageInput): TriageScore {
  const text = input.goal.toLowerCase()
  const hasUrgentMarker = /\b(now|asap|urgent|immediately|today|blocker)\b/.test(text)
  const hasRiskMarker = /\b(delete|remove|archive|cancel|payment|invoice|security)\b/.test(text)
  const hasEffortMarker = /\b(migrate|refactor|full|all|rewrite|launch)\b/.test(text)

  const urgency = clampScore((hasUrgentMarker ? 70 : 35) + (input.source === 'reactive' ? 20 : 0))
  const importance = clampScore((input.source === 'user' ? 75 : 55) + (hasRiskMarker ? 10 : 0))
  const effort = clampScore((hasEffortMarker ? 70 : 35) + (text.length > 180 ? 10 : 0))
  const risk = clampScore(
    (hasRiskMarker ? 70 : 20) + (/\bdestructive|irreversible\b/.test(text) ? 20 : 0)
  )

  let decision: QueueDecision = 'run_now'
  if (risk >= 80) {
    decision = 'defer'
  } else if (urgency < 40 && importance < 45) {
    decision = 'batch'
  } else if (effort >= 75 && urgency < 60) {
    decision = 'schedule'
  } else if (effort < 40 && importance < 35) {
    decision = 'drop'
  } else if (importance >= 65 && effort >= 55) {
    decision = 'delegate'
  }

  return {
    urgency_score: urgency,
    importance_score: importance,
    effort_score: effort,
    risk_score: risk,
    decision,
  }
}

export function classifyIntentRisk(intentKey: string): 'read' | 'mutation' | 'destructive' {
  if (
    intentKey.endsWith('.search') ||
    intentKey.endsWith('.query') ||
    intentKey.includes('get_') ||
    intentKey === 'calendar.entries_recent' ||
    intentKey === 'timeline.query'
  ) {
    return 'read'
  }
  if (
    intentKey.includes('.delete') ||
    intentKey.includes('.archive') ||
    intentKey.includes('.cancel') ||
    intentKey.includes('.reject')
  ) {
    return 'destructive'
  }
  return 'mutation'
}

function normalizeTaskTitleFromTodo(text: string): string {
  let normalized = text
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  normalized = normalized
    .replace(/^please\s+/i, '')
    .replace(/^(add|create|make)\s+(a\s+)?task(\s*(to|for))?[:\s]+/i, '')
    .replace(/^task:\s*/i, '')
    .replace(/\s+(add|put|move)\s+it\s+to\s+["']?(to[\s-]?do|todo)["']?\.?$/i, '')
    .replace(/\s+(in|to)\s+["']?(to[\s-]?do|todo)["']?\.?$/i, '')
    .trim()

  normalized = normalized.replace(/^[.:,\-–\s]+|[.:,\-–\s]+$/g, '').trim()
  return normalized || 'Follow up on high-priority item'
}

export function isGenericImportantTaskPrompt(text: string): boolean {
  const normalized = text.toLowerCase()
  return (
    /\bsurprise me\b/.test(normalized) ||
    /\bimportant to you\b/.test(normalized) ||
    /\bimportant task\b/.test(normalized)
  )
}

export function inferIntentFromTodoDescription(input: {
  text: string
  hatId: string | null
  defaultAssigneeId?: string | null
}): {
  intent: 'tasks.create'
  payload: { title: string; status: 'todo'; hat_id?: string; assignee_id?: string }
} | null {
  const trimmed = input.text.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()

  const hasTaskKeyword = /\btask(s)?\b/.test(lower)
  const hasCreateVerb = /\b(add|create|make|new)\b/.test(lower)
  if (!hasTaskKeyword || !hasCreateVerb) {
    return null
  }

  const title = normalizeTaskTitleFromTodo(trimmed)
  return {
    intent: 'tasks.create',
    payload: {
      title,
      status: 'todo',
      ...(input.hatId ? { hat_id: input.hatId } : {}),
      ...(input.defaultAssigneeId ? { assignee_id: input.defaultAssigneeId } : {}),
    },
  }
}

export function shouldRequireUserConfirmation(input: {
  intentKey: string
  intentRisk: 'read' | 'mutation' | 'destructive'
  hasPendingConfirmation: boolean
}): boolean {
  if (input.hasPendingConfirmation) return false
  if (input.intentRisk === 'read') return false
  if (input.intentRisk === 'destructive') return true
  return !AUTO_EXECUTE_MUTATION_INTENTS.has(input.intentKey)
}

export function estimateTokenUsage(text: string): number {
  if (!text.trim()) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

export function shouldResumeFromEvent(
  currentStatus: 'planning' | 'running' | 'paused' | 'needs_input' | 'completed' | 'failed',
  eventType: 'user_pause' | 'user_resume' | 'user_stop' | 'user_update_plan' | 'user_answer'
): boolean {
  if (eventType === 'user_answer') return currentStatus === 'needs_input'
  if (eventType === 'user_resume') return currentStatus === 'paused'
  if (eventType === 'user_update_plan') return currentStatus === 'running'
  return false
}

export function shouldBlockByBudget(
  currentTotalMicrocents: number,
  budgetLimitMicrocents: number,
  projectedStepMicrocents = 0
): boolean {
  const current = Number(currentTotalMicrocents || 0)
  const limit = Number(budgetLimitMicrocents || 0)
  const projected = Number(projectedStepMicrocents || 0)
  if (!Number.isFinite(limit) || limit <= 0) return false
  return current + projected > limit
}

function ensureObjectMemory(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  return { ...(value as Record<string, unknown>) }
}

export function applyModifiedPayloadToPendingIntent(input: {
  pendingConfirmation: unknown
  modifiedPayload: unknown
}): Record<string, unknown> | null {
  if (
    !input.pendingConfirmation ||
    typeof input.pendingConfirmation !== 'object' ||
    Array.isArray(input.pendingConfirmation)
  ) {
    return null
  }
  if (
    !input.modifiedPayload ||
    typeof input.modifiedPayload !== 'object' ||
    Array.isArray(input.modifiedPayload)
  ) {
    return input.pendingConfirmation as Record<string, unknown>
  }

  const pending = { ...(input.pendingConfirmation as Record<string, unknown>) }
  const intent =
    pending.intent && typeof pending.intent === 'object' && !Array.isArray(pending.intent)
      ? { ...(pending.intent as Record<string, unknown>) }
      : null
  if (!intent) return pending

  const basePayload =
    intent.payload && typeof intent.payload === 'object' && !Array.isArray(intent.payload)
      ? (intent.payload as Record<string, unknown>)
      : {}
  intent.payload = {
    ...basePayload,
    ...(input.modifiedPayload as Record<string, unknown>),
  }
  pending.intent = intent
  return pending
}

/**
 * ===========================================================================
 * FROZEN FOR CONSOLIDATION — agent0826 WS1 runtime-consolidation plan
 * ---------------------------------------------------------------------------
 * This is a THIRD agent execution system, parallel to the canonical runtime
 * kernel (`ai-employees/canonical/runtime/loop.ts`) and to
 * `AgentSessionService.runNativeToolLoop`. It carries its own OODA-style
 * engine, its own HTTP surface (`/api/agentic`, registered in `server.ts`),
 * and its own persistence schema (`agent_runs` / `agent_todos` /
 * `agent_steps` / `agent_events` / `process_queue`).
 *
 * NO NEW FEATURES HERE. Its disposition (adapter over the canonical kernel,
 * or retirement) is decided by WS1. Bug fixes that keep existing behavior
 * working are still fine; new capability belongs in the canonical kernel.
 *
 * Measured usage (8-day window over production and dev-preview Core logs,
 * 2026-08-05 -> 2026-08-13): every observed request hit the read-only
 * `GET /api/agentic/preflight` status probe. No run-lifecycle endpoint
 * (`POST /runs`, `/runs/:id/process`, `/todos`, `/steps`, `/events`) was
 * observed being called. Treat the engine's execution path as effectively
 * unexercised, and re-measure before assuming otherwise.
 *
 * The `withEphemeralEnv` helper that used to sit above this comment wrote
 * decrypted tenant secrets into process-global `process.env` as
 * `SARA_STEP_SECRET_1..3`. Those variables had ZERO readers anywhere in the
 * repository, so the injection was risk without function; it was deleted
 * outright in P04, together with its only caller and `SecretResolverService`,
 * rather than migrated to a new carrier. CoreEngine executors resolve
 * integration credentials from the database themselves. Do not reintroduce a
 * process-global secret carrier here.
 * ===========================================================================
 */
export class AgenticEngineService {
  private db = getDatabase()

  private registerAgentTodoBestEffort(tenantId: string, todoId: string): void {
    void preparedObjectRegistrationService.registerAgentTodoById(tenantId, todoId)
  }

  private async emitAgentTodoActivity(input: {
    tenantId: string
    userId: string | null
    hatId?: string | null
    runId: string
    todoId: string
    description?: string | null
    eventType:
      | 'todo.captured'
      | 'todo.classified'
      | 'todo.converted'
      | 'todo.ignored'
      | 'todo.updated'
    action: 'captured' | 'classified' | 'converted' | 'ignored' | 'updated'
    result?: 'success' | 'failure' | 'ignored' | 'unknown'
    metadata?: Record<string, unknown>
    executor?: Kysely<Database> | Transaction<Database>
  }) {
    await activityEventService.emitObjectLifecycleEventBestEffort(
      {
        eventType: input.eventType,
        tenantId: input.tenantId,
        workspaceId: input.tenantId,
        userId: input.userId,
        hatId: input.hatId ?? null,
        actorType: input.userId ? 'human_user' : 'system',
        objectType: 'todo',
        objectId: input.todoId,
        objectTitle: 'Agent todo',
        parentObjectType: 'agent_run',
        parentObjectId: input.runId,
        action: input.action,
        result: input.result ?? 'success',
        metadata: {
          run_id: input.runId,
          raw_text_length: input.description?.length ?? null,
          ...input.metadata,
        },
      },
      input.executor ?? this.db
    )
  }

  private async resolveRunOwnerContactId(
    tenantId: string,
    createdByUserId: string
  ): Promise<string | null> {
    const exact = await this.db
      .selectFrom('contact')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`metadata->>'user_id' = ${createdByUserId}`)
      .orderBy('created_at', 'asc')
      .executeTakeFirst()

    if (exact?.id) {
      return exact.id
    }

    const firstMappedUser = await this.db
      .selectFrom('contact')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`COALESCE(metadata->>'user_id', '') <> ''`)
      .orderBy('created_at', 'asc')
      .executeTakeFirst()

    return firstMappedUser?.id ?? null
  }

  private async synthesizeImportantTaskBlueprint(
    tenantId: string,
    hatId: string | null
  ): Promise<{ title: string; description: string }> {
    const now = new Date()
    const scoped = this.db
      .selectFrom('task')
      .select(['id', 'title', 'status', 'due_date'])
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .where('status', 'in', ['backlog', 'todo', 'in_progress', 'review'])
      .where(notInProjectInbox('task'))
    const scopedByHat = hatId ? scoped.where('hat_id', '=', hatId) : scoped

    const overdue = await scopedByHat
      .where('due_date', 'is not', null)
      .where('due_date', '<', now)
      .orderBy('due_date', 'asc')
      .limit(1)
      .executeTakeFirst()
    const looksSynthetic = (value: string | null | undefined) =>
      typeof value === 'string' && /\b(test|dummy|sample|placeholder)\b/i.test(value)

    if (overdue?.title && !looksSynthetic(overdue.title)) {
      return {
        title: `Unblock overdue work: ${overdue.title}`.slice(0, 180),
        description:
          'Review blockers and define the fastest recovery path. Confirm owner, next action, and realistic due date.',
      }
    }

    const statusCounts = await scopedByHat
      .select(({ fn }) => [
        fn.count<number>('id').as('count'),
        sql<string>`COALESCE(status, 'unknown')`.as('status'),
      ])
      .groupBy('status')
      .execute()
    const counts = new Map(statusCounts.map((row) => [String(row.status), Number(row.count || 0)]))
    const backlogCount = counts.get('backlog') || 0
    const todoCount = counts.get('todo') || 0
    if (backlogCount >= 20 && backlogCount > Math.max(1, todoCount) * 3) {
      return {
        title: 'Backlog reset: move top priorities to TO DO',
        description:
          'Review backlog items by urgency and business impact, then move the top 3 highest-impact tasks into TO DO with clear owner and next step.',
      }
    }

    const inProgress = await scopedByHat
      .where('status', '=', 'in_progress')
      .orderBy('updated_at', 'asc')
      .limit(1)
      .executeTakeFirst()
    if (inProgress?.title && !looksSynthetic(inProgress.title)) {
      return {
        title: `Unblock in-progress work: ${inProgress.title}`.slice(0, 180),
        description:
          'Identify the blocking dependency, decide the next concrete action, and set a check-in deadline to prevent further stall.',
      }
    }

    const nextTodo = await scopedByHat
      .where('status', 'in', ['backlog', 'todo', 'review'])
      .orderBy('updated_at', 'asc')
      .limit(1)
      .executeTakeFirst()
    if (nextTodo?.title && !looksSynthetic(nextTodo.title)) {
      return {
        title: `Advance priority task: ${nextTodo.title}`.slice(0, 180),
        description:
          'Split the work into a first deliverable and define a concrete completion signal for this task.',
      }
    }

    return {
      title: 'Weekly focus reset: define top 3 priorities',
      description:
        'Audit commitments, choose the top 3 priorities for this week, and add explicit success criteria for each.',
    }
  }

  async requeueStaleRuns(
    input: {
      tenantId?: string
      olderThanMs?: number
      limit?: number
    } = {}
  ) {
    const now = new Date()
    const olderThanMs = Math.max(30_000, input.olderThanMs ?? 90_000)
    const staleBefore = new Date(now.getTime() - olderThanMs)
    const limit = Math.max(1, Math.min(input.limit ?? 200, 1000))

    let query = this.db
      .selectFrom('agent_runs')
      .select(['id', 'tenant_id', 'status', 'updated_at', 'lease_owner', 'lease_expires_at'])
      .where('status', 'in', ['planning', 'running'])
      .where('updated_at', '<', staleBefore)
      .where((eb) => eb.or([eb('lease_owner', 'is', null), eb('lease_expires_at', '<', now)]))
      .orderBy('updated_at', 'asc')
      .limit(limit)

    if (input.tenantId) {
      query = query.where('tenant_id', '=', input.tenantId)
    }

    const rows = await query.execute()
    let requeued = 0
    const runIds: string[] = []

    for (const row of rows) {
      await this.enqueueRun({
        tenantId: row.tenant_id,
        runId: row.id,
        trigger: 'step',
      })
      requeued += 1
      runIds.push(row.id)
    }

    return {
      scanned: rows.length,
      requeued,
      run_ids: runIds,
      stale_before: staleBefore.toISOString(),
    }
  }

  private async acquireRunLease(tenantId: string, runId: string, leaseOwner: string) {
    const now = new Date()
    const leaseExpiresAt = new Date(now.getTime() + RUN_LEASE_MS)

    return this.db.transaction().execute(async (trx) => {
      const locked = await sql<{
        id: string
        status: string
        lease_owner: string | null
        lease_expires_at: Date | null
      }>`
        SELECT id, status, lease_owner, lease_expires_at
        FROM agent_runs
        WHERE id = ${runId}
          AND tenant_id = ${tenantId}
        FOR UPDATE SKIP LOCKED
      `.execute(trx)
      const row = locked.rows[0]
      if (!row) return null
      if (row.status === 'completed' || row.status === 'failed') return null
      if (row.lease_owner && row.lease_expires_at && row.lease_expires_at > now) return null

      await trx
        .updateTable('agent_runs')
        .set({
          lease_owner: leaseOwner,
          lease_expires_at: leaseExpiresAt,
          updated_at: now,
        })
        .where('id', '=', runId)
        .where('tenant_id', '=', tenantId)
        .execute()

      return trx
        .selectFrom('agent_runs')
        .selectAll()
        .where('id', '=', runId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst()
    })
  }

  private async releaseRunLease(tenantId: string, runId: string, leaseOwner: string) {
    await this.db
      .updateTable('agent_runs')
      .set({
        lease_owner: null,
        lease_expires_at: null,
        updated_at: new Date(),
      })
      .where('id', '=', runId)
      .where('tenant_id', '=', tenantId)
      .where('lease_owner', '=', leaseOwner)
      .execute()
  }

  async createRun(input: CreateRunInput) {
    const triaged = triage({
      goal: input.goal,
      source: input.source,
    })
    const hatId =
      input.hatId === undefined
        ? await getOrCreateUnassignedHatId(this.db, input.tenantId)
        : input.hatId

    const createdTodoIds: string[] = []
    const run = await this.db.transaction().execute(async (trx) => {
      const created = await trx
        .insertInto('agent_runs')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          created_by: input.createdBy,
          goal: input.goal,
          run_type: input.runType ?? 'general',
          status: triaged.decision === 'defer' ? 'paused' : 'planning',
          hat_id: hatId ?? null,
          acting_agent_id: null,
          current_step: 0,
          max_steps: Math.max(1, Math.min(input.maxSteps ?? 100, 200)),
          memory_context: {
            triage: triaged,
            run_type: input.runType ?? 'general',
            mode: input.mode ?? 'execute',
            context_refs: input.contextRefs ?? [],
            created_from_message_id: input.createdFromMessageId ?? null,
          },
          total_cost_microcents: 0,
          budget_limit_microcents: Math.max(0, input.budgetLimitMicrocents ?? 0),
          lease_owner: null,
          lease_expires_at: null,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      await trx
        .insertInto('process_queue')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          source: input.source,
          source_ref: created.id,
          hat_id: hatId ?? null,
          urgency_score: triaged.urgency_score,
          importance_score: triaged.importance_score,
          effort_score: triaged.effort_score,
          risk_score: triaged.risk_score,
          status: triaged.decision === 'defer' ? 'deferred' : 'queued',
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute()

      const initialTodos =
        input.initialTodos?.length &&
        input.initialTodos.some((todo) => todo.description.trim().length > 0)
          ? input.initialTodos
          : [{ description: input.goal, assigned_agent_id: null, dependency_ids: [] }]

      for (const todo of initialTodos) {
        const todoId = crypto.randomUUID()
        createdTodoIds.push(todoId)
        await trx
          .insertInto('agent_todos')
          .values({
            id: todoId,
            run_id: created.id,
            description: todo.description.trim(),
            status: 'pending',
            dependency_ids: todo.dependency_ids ?? [],
            assigned_agent_id: todo.assigned_agent_id ?? null,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .execute()
        await this.emitAgentTodoActivity({
          tenantId: input.tenantId,
          userId: input.createdBy,
          hatId,
          runId: created.id,
          todoId,
          description: todo.description.trim(),
          eventType: 'todo.captured',
          action: 'captured',
          metadata: {
            capture_source: input.source,
            created_from_message_id: input.createdFromMessageId ?? null,
            assigned_agent_id: todo.assigned_agent_id ?? null,
          },
          executor: trx,
        })
      }

      return created
    })

    for (const todoId of createdTodoIds) {
      this.registerAgentTodoBestEffort(run.tenant_id, todoId)
    }

    if (input.enqueue !== false && triaged.decision !== 'defer' && triaged.decision !== 'drop') {
      await this.enqueueRun({
        tenantId: run.tenant_id,
        runId: run.id,
        trigger: 'process_queue',
      })
    }

    return { run, triage: triaged }
  }

  async enqueueRun(input: {
    tenantId: string
    runId: string
    trigger: 'process_queue' | 'resume' | 'step'
  }) {
    const queue = getAgenticQueue()
    try {
      await queue.add(
        'agentic-run-step',
        {
          tenant_id: input.tenantId,
          run_id: input.runId,
          trigger: input.trigger,
        },
        {
          jobId: input.runId,
          attempts: 3,
          removeOnComplete: 1000,
          removeOnFail: failedJobRetention(),
        }
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!message.toLowerCase().includes('job') || !message.toLowerCase().includes('exists')) {
        throw error
      }
    }
  }

  async getRun(tenantId: string, runId: string) {
    const run = await this.db
      .selectFrom('agent_runs')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()
    if (!run) {
      return null
    }

    const lastStep = await this.db
      .selectFrom('agent_steps')
      .select([
        'id',
        'phase',
        'intent_key',
        'action_log_id',
        'model_used',
        'token_usage_input',
        'token_usage_output',
        'cost_estimate_microcents',
        'intent_result',
      ])
      .where('run_id', '=', runId)
      .orderBy('step_number', 'desc')
      .limit(1)
      .executeTakeFirst()

    const actingAgent = run.acting_agent_id
      ? await this.db
          .selectFrom('agent')
          .select(['name'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', run.acting_agent_id)
          .executeTakeFirst()
      : null

    const hat = run.hat_id
      ? await this.db
          .selectFrom('hats')
          .select(['name'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', run.hat_id)
          .executeTakeFirst()
      : null

    const lastControlEvent = await this.db
      .selectFrom('agent_events')
      .innerJoin('agent_runs', 'agent_runs.id', 'agent_events.run_id')
      .select(['agent_events.type', 'agent_events.created_at'])
      .where('agent_events.run_id', '=', runId)
      .where('agent_runs.tenant_id', '=', tenantId)
      .where('agent_events.type', 'in', ['user_pause', 'user_resume', 'user_stop', 'user_answer'])
      .orderBy('agent_events.created_at', 'desc')
      .limit(1)
      .executeTakeFirst()

    const memory = ensureObjectMemory(run.memory_context)
    const triage = ensureObjectMemory(memory.triage)
    const capabilitySummary = ensureObjectMemory(memory.capability_summary)
    const lastResult = ensureObjectMemory(lastStep?.intent_result)
    const lastErrors = Array.isArray(lastResult.errors) ? lastResult.errors : []
    const firstError = lastErrors[0] as { message?: unknown } | undefined
    const lastError =
      firstError && typeof firstError.message === 'string' ? firstError.message : null

    return {
      run: {
        id: run.id,
        created_by: run.created_by,
        status: run.status,
        goal: run.goal,
        hat_id: run.hat_id,
        hat_name: hat?.name ?? null,
        acting_agent_id: run.acting_agent_id,
        acting_agent_name: actingAgent?.name ?? null,
        run_type: run.run_type,
        current_step: run.current_step,
        max_steps: run.max_steps,
        model_used: lastStep?.model_used || null,
        token_usage_input: lastStep?.token_usage_input ?? null,
        token_usage_output: lastStep?.token_usage_output ?? null,
        cost_estimate_microcents: lastStep?.cost_estimate_microcents ?? null,
        total_cost_microcents: run.total_cost_microcents,
        budget_limit_microcents: run.budget_limit_microcents,
        last_error: lastError,
        awaiting_user_answer: run.status === 'needs_input',
        last_control_event_type: lastControlEvent?.type ?? null,
        last_control_event_at: lastControlEvent?.created_at ?? null,
        capability_summary: Object.keys(capabilitySummary).length > 0 ? capabilitySummary : null,
        updated_at: run.updated_at,
      },
      triage: {
        urgency_score:
          typeof triage.urgency_score === 'number' ? Number(triage.urgency_score) : null,
        importance_score:
          typeof triage.importance_score === 'number' ? Number(triage.importance_score) : null,
        effort_score: typeof triage.effort_score === 'number' ? Number(triage.effort_score) : null,
        risk_score: typeof triage.risk_score === 'number' ? Number(triage.risk_score) : null,
        quadrant: typeof triage.quadrant === 'string' ? triage.quadrant : null,
        next_action: typeof triage.next_action === 'string' ? triage.next_action : null,
      },
      pointers: {
        last_step_id: lastStep?.id ?? null,
        last_action_log_id: lastStep?.action_log_id ?? null,
        last_step_phase: lastStep?.phase ?? null,
        last_step_intent_key: lastStep?.intent_key ?? null,
      },
    }
  }

  async getRunSteps(tenantId: string, runId: string, limit = 20) {
    const rows = await this.db
      .selectFrom('agent_steps')
      .innerJoin('agent_runs', 'agent_runs.id', 'agent_steps.run_id')
      .select([
        'agent_steps.id',
        'agent_steps.step_number',
        'agent_steps.phase',
        'agent_steps.agent_id',
        'agent_steps.hat_id',
        'agent_steps.reasoning_summary',
        'agent_steps.intent_key',
        'agent_steps.intent_payload',
        'agent_steps.intent_result',
        'agent_steps.action_log_id',
        'agent_steps.created_at',
        'agent_steps.injection_hash',
        'agent_steps.hat_injection_hash',
      ])
      .where('agent_steps.run_id', '=', runId)
      .where('agent_runs.tenant_id', '=', tenantId)
      .orderBy('agent_steps.step_number', 'desc')
      .limit(Math.max(1, Math.min(limit, 100)))
      .execute()
    return rows.reverse()
  }

  async getRunEvents(tenantId: string, runId: string, limit = 50) {
    const rows = await this.db
      .selectFrom('agent_events')
      .innerJoin('agent_runs', 'agent_runs.id', 'agent_events.run_id')
      .select([
        'agent_events.id',
        'agent_events.type',
        'agent_events.payload',
        'agent_events.status',
        'agent_events.created_at',
      ])
      .where('agent_events.run_id', '=', runId)
      .where('agent_runs.tenant_id', '=', tenantId)
      .orderBy('agent_events.created_at', 'desc')
      .limit(Math.max(1, Math.min(limit, 200)))
      .execute()
    return rows.reverse()
  }

  async getRunActionLogs(tenantId: string, runId: string, limit = 50) {
    const rows = await this.db
      .selectFrom('agent_steps')
      .innerJoin('agent_runs', 'agent_runs.id', 'agent_steps.run_id')
      .innerJoin('action_log', 'action_log.id', 'agent_steps.action_log_id')
      .select([
        'agent_steps.id as step_id',
        'agent_steps.step_number',
        'agent_steps.intent_key',
        'action_log.id',
        'action_log.trace_id',
        'action_log.source',
        'action_log.actor_type',
        'action_log.actor_id',
        'action_log.status',
        'action_log.intent_json',
        'action_log.result_json',
        'action_log.error',
        'action_log.created_at',
      ])
      .where('agent_steps.run_id', '=', runId)
      .where('agent_runs.tenant_id', '=', tenantId)
      .orderBy('agent_steps.step_number', 'desc')
      .limit(Math.max(1, Math.min(limit, 200)))
      .execute()

    return rows.map((row) => ({
      step_id: row.step_id,
      step_number: row.step_number,
      intent_key: row.intent_key,
      action_log: {
        id: row.id,
        trace_id: row.trace_id,
        source: row.source,
        actor_type: row.actor_type,
        actor_id: row.actor_id,
        status: row.status,
        intent_json: row.intent_json,
        result_json: row.result_json,
        error: row.error,
        created_at: row.created_at,
      },
    }))
  }

  /** Goal, inputs and results of a run are for the member who created it. */
  async getRunDetail(tenantId: string, runId: string, userId: string) {
    const [run, steps, todos, events, actionLogs] = await Promise.all([
      this.getRun(tenantId, runId),
      this.getRunSteps(tenantId, runId, 100),
      this.getRunTodos(tenantId, runId),
      this.getRunEvents(tenantId, runId, 100),
      this.getRunActionLogs(tenantId, runId, 100),
    ])

    if (!run || run.run.created_by !== userId) {
      return null
    }

    return {
      ...run,
      steps,
      todos,
      events,
      action_logs: actionLogs,
    }
  }

  async getExecutionPreflight(tenantId: string) {
    const activeAgents = await this.db
      .selectFrom('agent')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'active')
      .execute()

    const routedAgentId = await selectAgentForRoute(tenantId, 'agentic.default')
    return {
      ready: activeAgents.length > 0,
      active_agent_count: activeAgents.length,
      has_routed_agent: Boolean(routedAgentId),
      routed_agent_id: routedAgentId ?? null,
      requires_seed: activeAgents.length === 0,
    }
  }

  async getRunTodos(tenantId: string, runId: string) {
    return this.db
      .selectFrom('agent_todos')
      .innerJoin('agent_runs', 'agent_runs.id', 'agent_todos.run_id')
      .select([
        'agent_todos.id',
        'agent_todos.description',
        'agent_todos.status',
        'agent_todos.dependency_ids',
        'agent_todos.assigned_agent_id',
        'agent_todos.updated_at',
      ])
      .where('agent_todos.run_id', '=', runId)
      .where('agent_runs.tenant_id', '=', tenantId)
      .orderBy('agent_todos.created_at', 'asc')
      .execute()
  }

  async publishEvent(input: PublishEventInput) {
    const run = await this.db
      .selectFrom('agent_runs')
      .select(['tenant_id', 'status'])
      .where('id', '=', input.runId)
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirst()

    if (!run) {
      throw new OperationError('Run not found', 'NOT_FOUND', 404)
    }

    if (input.type === 'user_resume' && run.status !== 'paused') {
      throw new OperationError('Run can only resume from paused state', 'INVALID_STATE', 409)
    }
    if (input.type === 'user_answer' && run.status !== 'needs_input') {
      throw new OperationError(
        'Run can only accept user_answer while in needs_input',
        'INVALID_STATE',
        409
      )
    }

    const created = await this.db
      .insertInto('agent_events')
      .values({
        id: crypto.randomUUID(),
        run_id: input.runId,
        type: input.type,
        payload: input.payload ?? {},
        status: 'pending',
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    if (run && shouldResumeFromEvent(run.status, input.type)) {
      await this.enqueueRun({
        tenantId: run.tenant_id,
        runId: input.runId,
        trigger: input.type === 'user_answer' ? 'resume' : 'step',
      })
    }

    return created
  }

  private async processPendingEvents(
    runId: string,
    memoryContext: Record<string, unknown>,
    currentStatus: 'planning' | 'running' | 'paused' | 'needs_input' | 'completed' | 'failed'
  ) {
    const events = await this.db
      .selectFrom('agent_events')
      .selectAll()
      .where('run_id', '=', runId)
      .where('status', '=', 'pending')
      .orderBy('created_at', 'asc')
      .execute()

    let statusOverride: 'running' | 'paused' | 'needs_input' | 'failed' | null = null
    let effectiveStatus = currentStatus
    let hasUserAnswer = false
    const processedIds: string[] = []

    for (const event of events) {
      switch (event.type) {
        case 'user_pause':
          statusOverride = 'paused'
          effectiveStatus = 'paused'
          processedIds.push(event.id)
          break
        case 'user_resume':
          if (shouldResumeFromEvent(effectiveStatus, event.type)) {
            statusOverride = 'running'
            effectiveStatus = 'running'
          }
          processedIds.push(event.id)
          break
        case 'user_stop':
          statusOverride = 'failed'
          effectiveStatus = 'failed'
          processedIds.push(event.id)
          break
        case 'user_answer':
          memoryContext.last_user_answer = event.payload
          memoryContext.pending_confirmation_decision = event.payload
          {
            const answerPayload = ensureObjectMemory(event.payload)
            const nextPending = applyModifiedPayloadToPendingIntent({
              pendingConfirmation: memoryContext.pending_confirmation,
              modifiedPayload: answerPayload.modified_payload,
            })
            if (nextPending) {
              memoryContext.pending_confirmation = nextPending
            }
          }
          statusOverride = 'running'
          effectiveStatus = 'running'
          hasUserAnswer = true
          processedIds.push(event.id)
          break
        case 'user_update_plan': {
          const payload = event.payload as {
            todos?: Array<{ description?: string; assigned_agent_id?: string | null }>
          }
          const todos = Array.isArray(payload?.todos) ? payload.todos : []
          for (const todo of todos) {
            const description = todo?.description?.trim()
            if (!description) continue
            const todoId = crypto.randomUUID()
            await this.db
              .insertInto('agent_todos')
              .values({
                id: todoId,
                run_id: runId,
                description,
                status: 'pending',
                dependency_ids: [],
                assigned_agent_id: todo.assigned_agent_id ?? null,
                created_at: new Date(),
                updated_at: new Date(),
              })
              .execute()
            this.registerAgentTodoBestEffort(tenantId, todoId)
          }
          processedIds.push(event.id)
          break
        }
      }
    }

    if (processedIds.length > 0) {
      await this.db
        .updateTable('agent_events')
        .set({
          status: 'processed',
        })
        .where('id', 'in', processedIds)
        .execute()
    }

    return { statusOverride, hasUserAnswer }
  }

  private async recoverZombieStep(run: {
    id: string
    tenant_id: string
    current_step: number
    status: string
  }): Promise<boolean> {
    const zombie = await this.db
      .selectFrom('agent_steps')
      .selectAll()
      .where('run_id', '=', run.id)
      .where('phase', '=', 'act')
      .where('intent_key', 'is not', null)
      .where('intent_result', 'is', null)
      .executeTakeFirst()

    if (!zombie) {
      return false
    }

    const idempotencyKey = `${run.id}:${zombie.step_number}`
    const existingActionLog = await this.db
      .selectFrom('action_log')
      .selectAll()
      .where('tenant_id', '=', run.tenant_id)
      .where('source', '=', 'agent')
      .where('idempotency_key', '=', idempotencyKey)
      .where('status', '=', 'success')
      .where('result_json', 'is not', null)
      .executeTakeFirst()

    if (!existingActionLog) {
      return false
    }

    await this.db
      .updateTable('agent_steps')
      .set({
        intent_key: 'recovered_from_action_log',
        intent_result: existingActionLog.result_json,
        action_log_id: existingActionLog.id,
      })
      .where('id', '=', zombie.id)
      .execute()

    return true
  }

  private async resolveNextTodo(runId: string) {
    const todos = await this.db
      .selectFrom('agent_todos')
      .selectAll()
      .where('run_id', '=', runId)
      .orderBy('created_at', 'asc')
      .execute()

    const byId = new Map(todos.map((todo) => [todo.id, todo]))
    for (const todo of todos) {
      if (todo.status !== 'pending') continue
      const dependencies = Array.isArray(todo.dependency_ids) ? todo.dependency_ids : []
      const isReady = dependencies.every((id) => {
        const dep = byId.get(id)
        return !dep || dep.status === 'done' || dep.status === 'skipped'
      })
      if (isReady) return todo
    }
    return null
  }

  private async resolveRelevantTools(tenantId: string, text: string): Promise<ToolCandidate[]> {
    const trimmed = text.trim()
    if (!trimmed) return []

    const raw = sql<{
      tool_key: string
      schema_hash: string
      schema_version: string
      rank: number
    }>`
      SELECT
        tool_key,
        schema_hash,
        COALESCE(schema_json->>'version', '1') AS schema_version,
        ts_rank(
          search_vector,
          websearch_to_tsquery('english', unaccent(${trimmed}))
        ) AS rank
      FROM tool_catalog
      WHERE status = 'active'
        AND search_vector @@ websearch_to_tsquery('english', unaccent(${trimmed}))
      ORDER BY rank DESC, tool_key ASC
      LIMIT 8
    `
    const rows = await this.db.executeQuery(raw.compile(this.db))

    return rows.rows.map((row) => ({
      tool_key: row.tool_key,
      schema_hash: row.schema_hash,
      schema_version: row.schema_version,
    }))
  }

  private async selectActingAgent(tenantId: string, assignedAgentId?: string | null) {
    if (assignedAgentId) return assignedAgentId
    const routed = await selectAgentForRoute(tenantId, 'agentic.default')
    if (routed) return routed

    const firstActive = await this.db
      .selectFrom('agent')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'active')
      .orderBy('created_at', 'asc')
      .executeTakeFirst()

    return firstActive?.id ?? null
  }

  private async markRunCompleted(runId: string) {
    await this.db
      .updateTable('agent_runs')
      .set({
        status: 'completed',
      })
      .where('id', '=', runId)
      .execute()
  }

  private async writePhaseStep(input: {
    runId: string
    stepNumber: number
    phase: 'observe' | 'plan' | 'act' | 'reflect'
    agentId: string
    hatId: string | null
    reasoning: string
    intentKey?: string | null
    intentPayload?: unknown
    intentResult?: unknown
    actionLogId?: string | null
    tokenUsageInput?: number
    tokenUsageOutput?: number
    modelUsed?: string
    costEstimateMicrocents?: number
    injectionHash?: string | null
    hatInjectionHash?: string | null
  }) {
    await this.db
      .insertInto('agent_steps')
      .values({
        id: crypto.randomUUID(),
        run_id: input.runId,
        step_number: input.stepNumber,
        phase: input.phase,
        agent_id: input.agentId,
        hat_id: input.hatId,
        reasoning_summary: input.reasoning,
        intent_key: input.intentKey ?? null,
        intent_payload: input.intentPayload ?? null,
        intent_result: input.intentResult ?? null,
        action_log_id: input.actionLogId ?? null,
        token_usage_input: input.tokenUsageInput ?? 0,
        token_usage_output: input.tokenUsageOutput ?? 0,
        model_used: input.modelUsed ?? '',
        cost_estimate_microcents: input.costEstimateMicrocents ?? 0,
        injection_hash: input.injectionHash ?? null,
        hat_injection_hash: input.hatInjectionHash ?? null,
        created_at: new Date(),
      })
      .execute()
  }

  private async createAskStep(input: {
    run: {
      id: string
      current_step: number
      hat_id: string | null
      memory_context: unknown
    }
    agentId: string
    stepNumber?: number
    question: string
    options?: string[]
    context?: Record<string, unknown>
  }) {
    const stepNumber = Math.max(1, input.stepNumber ?? input.run.current_step + 1)
    const askPayload = {
      question: input.question,
      options: input.options ?? ['Yes', 'No'],
      timeout_ms: 86_400_000,
      context: input.context ?? {},
    }

    await this.writePhaseStep({
      runId: input.run.id,
      stepNumber,
      phase: 'plan',
      agentId: input.agentId,
      hatId: input.run.hat_id ?? null,
      reasoning: 'Agent requested user input before mutating state.',
      intentKey: 'system.ask_user',
      intentPayload: askPayload,
      intentResult: {
        status: 'needs_input',
      },
    })

    const memory = ensureObjectMemory(input.run.memory_context)
    memory.pending_confirmation = input.context ?? {}
    await this.db
      .updateTable('agent_runs')
      .set({
        status: 'needs_input',
        current_step: stepNumber,
        memory_context: memory,
        updated_at: new Date(),
      })
      .where('id', '=', input.run.id)
      .execute()
  }

  async processRunStep(input: ProcessRunInput) {
    const leaseOwner = `agentic:${process.pid}:${crypto.randomUUID()}`
    const run = await this.acquireRunLease(input.tenantId, input.runId, leaseOwner)

    if (!run) {
      return { status: 'lease_not_acquired' as const, run_id: input.runId }
    }

    try {
      if (run.status === 'completed' || run.status === 'failed') {
        return { status: 'terminal' as const, run_id: run.id, run_status: run.status }
      }

      const recovered = await this.recoverZombieStep(run)
      if (recovered) {
        return { status: 'recovered' as const, run_id: run.id }
      }

      const memoryContext = ensureObjectMemory(run.memory_context)
      const eventState = await this.processPendingEvents(run.id, memoryContext, run.status)
      if (eventState.statusOverride) {
        await this.db
          .updateTable('agent_runs')
          .set({
            status: eventState.statusOverride,
            memory_context: memoryContext,
            updated_at: new Date(),
          })
          .where('id', '=', run.id)
          .execute()
      }

      const refreshed = await this.db
        .selectFrom('agent_runs')
        .selectAll()
        .where('id', '=', run.id)
        .executeTakeFirstOrThrow()
      const runTotalCost = Number(refreshed.total_cost_microcents || 0)
      const runBudgetLimit = Number(refreshed.budget_limit_microcents || 0)

      if (refreshed.status === 'paused') {
        return {
          status: 'awaiting_event' as const,
          run_id: refreshed.id,
          run_status: refreshed.status,
        }
      }
      if (refreshed.status === 'needs_input' && !eventState.hasUserAnswer) {
        return {
          status: 'awaiting_event' as const,
          run_id: refreshed.id,
          run_status: refreshed.status,
        }
      }

      if (refreshed.current_step >= refreshed.max_steps) {
        await this.db
          .updateTable('agent_runs')
          .set({
            status: 'failed',
          })
          .where('id', '=', refreshed.id)
          .execute()
        return { status: 'max_steps_reached' as const, run_id: refreshed.id }
      }

      if (shouldBlockByBudget(runTotalCost, runBudgetLimit)) {
        await this.db
          .updateTable('agent_runs')
          .set({
            status: 'failed',
          })
          .where('id', '=', refreshed.id)
          .execute()
        return { status: 'budget_exhausted' as const, run_id: refreshed.id }
      }

      if (
        refreshed.run_type === 'capability_build' ||
        refreshed.run_type === 'capability_execute' ||
        refreshed.run_type === 'capability_evaluate'
      ) {
        if (refreshed.run_type !== 'capability_build') {
          await this.db
            .updateTable('agent_runs')
            .set({
              status: 'failed',
              outputs_summary: {
                error: `${refreshed.run_type}_not_implemented_v1`,
              },
              updated_at: new Date(),
            })
            .where('id', '=', refreshed.id)
            .execute()
          return {
            status: 'capability_run_type_not_implemented' as const,
            run_id: refreshed.id,
            run_type: refreshed.run_type,
          }
        }
        return capabilityEngineService.advanceRun({
          tenantId: refreshed.tenant_id,
          runId: refreshed.id,
        })
      }

      const pendingConfirmation = memoryContext.pending_confirmation as
        | { todo_id?: string; intent?: unknown; preview?: unknown }
        | undefined

      let nextTodo = pendingConfirmation?.todo_id
        ? await this.db
            .selectFrom('agent_todos')
            .selectAll()
            .where('id', '=', pendingConfirmation.todo_id)
            .where('run_id', '=', refreshed.id)
            .executeTakeFirst()
        : null

      if (!nextTodo || (nextTodo.status !== 'pending' && nextTodo.status !== 'in_progress')) {
        nextTodo = await this.resolveNextTodo(refreshed.id)
      }
      if (!nextTodo) {
        await this.markRunCompleted(refreshed.id)
        return { status: 'completed' as const, run_id: refreshed.id }
      }

      const agentId = await this.selectActingAgent(refreshed.tenant_id, nextTodo.assigned_agent_id)
      if (!agentId) {
        await this.db
          .updateTable('agent_runs')
          .set({
            status: 'failed',
          })
          .where('id', '=', refreshed.id)
          .execute()
        return { status: 'no_agent_available' as const, run_id: refreshed.id }
      }

      const pendingDecision = memoryContext.pending_confirmation_decision as
        | { confirm?: boolean; decision?: string }
        | undefined
      const runOwnerContactId = await this.resolveRunOwnerContactId(
        refreshed.tenant_id,
        refreshed.created_by
      )
      if (pendingConfirmation && pendingDecision) {
        const explicitCancel =
          pendingDecision.confirm === false || pendingDecision.decision?.toLowerCase() === 'cancel'
        if (explicitCancel) {
          const cancelTodoId =
            typeof pendingConfirmation.todo_id === 'string'
              ? pendingConfirmation.todo_id
              : nextTodo.id
          await this.db.transaction().execute(async (trx) => {
            await trx
              .updateTable('agent_todos')
              .set({
                status: 'skipped',
                updated_at: new Date(),
              })
              .where('id', '=', cancelTodoId)
              .execute()

            await this.emitAgentTodoActivity({
              tenantId: refreshed.tenant_id,
              userId: refreshed.created_by,
              hatId: refreshed.hat_id,
              runId: refreshed.id,
              todoId: cancelTodoId,
              description: nextTodo?.description ?? null,
              eventType: 'todo.ignored',
              action: 'ignored',
              result: 'ignored',
              metadata: {
                reason: 'cancelled_by_user',
              },
              executor: trx,
            })

            await trx
              .updateTable('agent_steps')
              .set({
                intent_result: {
                  status: 'cancelled_by_user',
                },
              })
              .where('run_id', '=', refreshed.id)
              .where('step_number', '=', refreshed.current_step)
              .where('intent_key', '=', 'system.ask_user')
              .execute()

            await trx
              .updateTable('agent_runs')
              .set({
                status: 'running',
                memory_context: {
                  ...memoryContext,
                  pending_confirmation: null,
                  pending_confirmation_decision: null,
                },
                updated_at: new Date(),
              })
              .where('id', '=', refreshed.id)
              .execute()
          })

          this.registerAgentTodoBestEffort(refreshed.tenant_id, cancelTodoId)
          await this.enqueueRun({
            tenantId: refreshed.tenant_id,
            runId: refreshed.id,
            trigger: 'step',
          })
          return { status: 'todo_skipped' as const, run_id: refreshed.id, todo_id: cancelTodoId }
        }
      }

      let resolvedInferredIntent: {
        intent: 'tasks.create'
        payload: {
          title: string
          description?: string
          status: 'todo'
          hat_id?: string
          assignee_id?: string
        }
      } | null = null
      if (!pendingConfirmation) {
        if (isGenericImportantTaskPrompt(nextTodo.description)) {
          const synthesized = await this.synthesizeImportantTaskBlueprint(
            refreshed.tenant_id,
            refreshed.hat_id ?? null
          )
          resolvedInferredIntent = {
            intent: 'tasks.create',
            payload: {
              title: synthesized.title,
              description: synthesized.description,
              status: 'todo',
              ...(refreshed.hat_id ? { hat_id: refreshed.hat_id } : {}),
              ...(runOwnerContactId ? { assignee_id: runOwnerContactId } : {}),
            },
          }
        } else {
          resolvedInferredIntent = inferIntentFromTodoDescription({
            text: nextTodo.description,
            hatId: refreshed.hat_id ?? null,
            defaultAssigneeId: runOwnerContactId,
          })
        }
      }

      const parseResult =
        resolvedInferredIntent && !pendingConfirmation
          ? null
          : parseIntent({
              raw_intent: pendingConfirmation
                ? (pendingConfirmation.intent ?? undefined)
                : undefined,
              message_text: pendingConfirmation ? null : nextTodo.description,
            })

      if (!resolvedInferredIntent && parseResult && !parseResult.ok) {
        await this.createAskStep({
          run: refreshed,
          agentId,
          question:
            'I need a structured intent before execution. Please confirm the exact action to run.',
          options: ['Provide intent JSON', 'Skip todo'],
          context: {
            todo_id: nextTodo.id,
            parse_error: parseResult.code,
          },
        })
        return { status: 'needs_input' as const, run_id: refreshed.id }
      }

      const intent = resolvedInferredIntent ?? parseResult!.intent
      const intentRisk = classifyIntentRisk(intent.intent)
      await this.emitAgentTodoActivity({
        tenantId: refreshed.tenant_id,
        userId: refreshed.created_by,
        hatId: refreshed.hat_id,
        runId: refreshed.id,
        todoId: nextTodo.id,
        description: nextTodo.description,
        eventType: 'todo.classified',
        action: 'classified',
        metadata: {
          detected_intent: intent.intent,
          risk: intentRisk,
          classified_by: resolvedInferredIntent ? 'agentic_synthesis' : 'intent_parser',
        },
      })
      if (
        shouldRequireUserConfirmation({
          intentKey: intent.intent,
          intentRisk,
          hasPendingConfirmation: Boolean(pendingConfirmation),
        })
      ) {
        await this.createAskStep({
          run: refreshed,
          agentId,
          question: `Preview for ${intent.intent} is ready. Do you want me to execute this mutation?`,
          options: ['Execute', 'Cancel'],
          context: {
            todo_id: nextTodo.id,
            intent,
            preview: {
              affected_entity_type: intent.intent.split('.')[0],
              affected_count: 1,
              scope_description: `Todo: ${nextTodo.description}`,
              irreversible: intentRisk === 'destructive',
              requires_confirmation: true,
              preview_generated_at: new Date().toISOString(),
            },
          },
        })
        return { status: 'needs_input' as const, run_id: refreshed.id, preview_only: true }
      }

      const runtime = await agentRuntimeService.getResolvedPromptPreview(
        refreshed.tenant_id,
        agentId,
        refreshed.hat_id
      )
      const modelUsed = runtime.effective_model_config_id || 'default'
      const inputTokens = estimateTokenUsage(runtime.resolved.final_prompt)
      const projectedStepCost = Math.max(1, inputTokens * 3)
      if (shouldBlockByBudget(runTotalCost, runBudgetLimit, projectedStepCost)) {
        await this.db
          .updateTable('agent_runs')
          .set({
            status: 'failed',
            updated_at: new Date(),
          })
          .where('id', '=', refreshed.id)
          .execute()
        return { status: 'budget_exhausted' as const, run_id: refreshed.id }
      }

      const relevantTools = await this.resolveRelevantTools(
        refreshed.tenant_id,
        nextTodo.description
      )
      const observeStepNumber = refreshed.current_step + 1
      const planStepNumber = observeStepNumber + 1
      const actStepNumber = planStepNumber + 1
      const reflectStepNumber = actStepNumber + 1
      const idempotencyKey = `${refreshed.id}:${actStepNumber}`

      await this.writePhaseStep({
        runId: refreshed.id,
        stepNumber: observeStepNumber,
        phase: 'observe',
        agentId,
        hatId: refreshed.hat_id,
        reasoning: `Observed todo ${nextTodo.id} and resolved ${relevantTools.length} relevant tools.`,
        intentKey: 'system.observe',
        intentPayload: {
          todo_id: nextTodo.id,
          todo_description: nextTodo.description,
          relevant_tools: relevantTools,
        },
      })

      await this.writePhaseStep({
        runId: refreshed.id,
        stepNumber: planStepNumber,
        phase: 'plan',
        agentId,
        hatId: refreshed.hat_id,
        reasoning: `Planned execution strategy for ${intent.intent}.`,
        intentKey: 'system.plan',
        intentPayload: {
          todo_id: nextTodo.id,
          intent,
          risk: intentRisk,
        },
      })

      await this.db.transaction().execute(async (trx) => {
        await trx
          .insertInto('agent_steps')
          .values({
            id: crypto.randomUUID(),
            run_id: refreshed.id,
            step_number: actStepNumber,
            phase: 'act',
            agent_id: agentId,
            hat_id: refreshed.hat_id,
            reasoning_summary: `Executing ${intent.intent} from todo ${nextTodo.id}`,
            intent_key: intent.intent,
            intent_payload: intent,
            intent_result: null,
            action_log_id: null,
            token_usage_input: inputTokens,
            token_usage_output: 0,
            model_used: modelUsed,
            cost_estimate_microcents: 0,
            injection_hash: runtime.injection_hash ?? null,
            hat_injection_hash: runtime.hat_injection_hash ?? null,
            created_at: new Date(),
          })
          .execute()

        await trx
          .updateTable('agent_todos')
          .set({
            status: 'in_progress',
            updated_at: new Date(),
          })
          .where('id', '=', nextTodo.id)
          .execute()

        await trx
          .updateTable('agent_runs')
          .set({
            status: 'running',
            acting_agent_id: agentId,
            current_step: actStepNumber,
            updated_at: new Date(),
          })
          .where('id', '=', refreshed.id)
          .execute()
      })

      this.registerAgentTodoBestEffort(refreshed.tenant_id, nextTodo.id)

      let result: Awaited<ReturnType<typeof coreEngine.execute>>
      try {
        result = await coreEngine.execute({
          source: 'agent',
          lane: 'execution',
          tenant_id: refreshed.tenant_id,
          principal_type: 'agent',
          principal_id: agentId,
          active_hat_id: refreshed.hat_id,
          idempotency_key: idempotencyKey,
          raw_intent: intent,
        })
      } catch (error) {
        const failureMessage = error instanceof Error ? error.message : String(error)
        await this.db.transaction().execute(async (trx) => {
          await trx
            .updateTable('agent_steps')
            .set({
              reasoning_summary: `Execution failed for ${intent.intent} from todo ${nextTodo.id}`,
              intent_result: {
                execution: { status: 'error', mutation_count: 0 },
                errors: [{ code: 'AGENTIC_EXECUTION_FAILED', message: failureMessage }],
              },
              token_usage_output: 0,
              cost_estimate_microcents: 0,
            })
            .where('run_id', '=', refreshed.id)
            .where('step_number', '=', actStepNumber)
            .where('phase', '=', 'act')
            .execute()

          await trx
            .insertInto('agent_steps')
            .values({
              id: crypto.randomUUID(),
              run_id: refreshed.id,
              step_number: reflectStepNumber,
              phase: 'reflect',
              agent_id: agentId,
              hat_id: refreshed.hat_id,
              reasoning_summary: `Reflection: execution failed for ${intent.intent}.`,
              intent_key: 'system.reflect',
              intent_payload: {
                todo_id: nextTodo.id,
                intent: intent.intent,
              },
              intent_result: {
                status: 'failed',
                next_action: 'stop_run',
              },
              action_log_id: null,
              token_usage_input: 0,
              token_usage_output: 0,
              model_used: modelUsed,
              cost_estimate_microcents: 0,
              injection_hash: runtime.injection_hash ?? null,
              hat_injection_hash: runtime.hat_injection_hash ?? null,
              created_at: new Date(),
            })
            .execute()

          await trx
            .updateTable('agent_todos')
            .set({
              status: 'failed',
              updated_at: new Date(),
            })
            .where('id', '=', nextTodo.id)
            .execute()

          await this.emitAgentTodoActivity({
            tenantId: refreshed.tenant_id,
            userId: refreshed.created_by,
            hatId: refreshed.hat_id,
            runId: refreshed.id,
            todoId: nextTodo.id,
            description: nextTodo.description,
            eventType: 'todo.updated',
            action: 'updated',
            result: 'failure',
            metadata: {
              status_after: 'failed',
              detected_intent: intent.intent,
              error_code: 'AGENTIC_EXECUTION_FAILED',
            },
            executor: trx,
          })

          await trx
            .updateTable('agent_runs')
            .set({
              status: 'failed',
              acting_agent_id: agentId,
              current_step: reflectStepNumber,
              memory_context: {
                ...memoryContext,
                pending_confirmation: null,
                pending_confirmation_decision: null,
                last_tool_candidates: relevantTools,
                last_execution: {
                  todo_id: nextTodo.id,
                  intent_key: intent.intent,
                  step_number: actStepNumber,
                  failed: true,
                },
              },
              updated_at: new Date(),
            })
            .where('id', '=', refreshed.id)
            .execute()
        })

        this.registerAgentTodoBestEffort(refreshed.tenant_id, nextTodo.id)
        return {
          status: 'failed_step' as const,
          run_id: refreshed.id,
          step_number: actStepNumber,
          intent: intent.intent,
        }
      }

      const outputTokens = estimateTokenUsage(result.assistant_text)
      const stepCost = Math.max(1, (inputTokens + outputTokens) * 3)
      const actionLog = await this.db
        .selectFrom('action_log')
        .select(['id', 'result_json'])
        .where('tenant_id', '=', refreshed.tenant_id)
        .where('source', '=', 'agent')
        .where('idempotency_key', '=', idempotencyKey)
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst()

      let runStatusAfterStep: 'running' | 'completed' | 'failed' =
        result.execution.status === 'error' ? 'failed' : 'running'
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable('agent_steps')
          .set({
            reasoning_summary: `Executed ${intent.intent} from todo ${nextTodo.id}`,
            intent_result: result,
            action_log_id: actionLog?.id ?? null,
            token_usage_output: outputTokens,
            cost_estimate_microcents: result.execution.status === 'error' ? 0 : stepCost,
          })
          .where('run_id', '=', refreshed.id)
          .where('step_number', '=', actStepNumber)
          .where('phase', '=', 'act')
          .execute()

        await trx
          .insertInto('agent_steps')
          .values({
            id: crypto.randomUUID(),
            run_id: refreshed.id,
            step_number: reflectStepNumber,
            phase: 'reflect',
            agent_id: agentId,
            hat_id: refreshed.hat_id,
            reasoning_summary:
              result.execution.status === 'error'
                ? `Reflection: ${intent.intent} failed; run marked failed.`
                : `Reflection: ${intent.intent} completed; deciding continuation.`,
            intent_key: 'system.reflect',
            intent_payload: {
              todo_id: nextTodo.id,
              intent: intent.intent,
              execution_status: result.execution.status,
            },
            intent_result: {
              status: result.execution.status === 'error' ? 'failed' : 'ok',
              next_action:
                runStatusAfterStep === 'completed'
                  ? 'complete_run'
                  : result.execution.status === 'error'
                    ? 'stop_run'
                    : 'continue',
            },
            action_log_id: actionLog?.id ?? null,
            token_usage_input: 0,
            token_usage_output: 0,
            model_used: modelUsed,
            cost_estimate_microcents: 0,
            injection_hash: runtime.injection_hash ?? null,
            hat_injection_hash: runtime.hat_injection_hash ?? null,
            created_at: new Date(),
          })
          .execute()

        await trx
          .updateTable('agent_todos')
          .set({
            status: result.execution.status === 'error' ? 'failed' : 'done',
            updated_at: new Date(),
          })
          .where('id', '=', nextTodo.id)
          .execute()

        await this.emitAgentTodoActivity({
          tenantId: refreshed.tenant_id,
          userId: refreshed.created_by,
          hatId: refreshed.hat_id,
          runId: refreshed.id,
          todoId: nextTodo.id,
          description: nextTodo.description,
          eventType: result.execution.status === 'error' ? 'todo.updated' : 'todo.converted',
          action: result.execution.status === 'error' ? 'updated' : 'converted',
          result: result.execution.status === 'error' ? 'failure' : 'success',
          metadata: {
            status_after: result.execution.status === 'error' ? 'failed' : 'done',
            detected_intent: intent.intent,
            action_log_id: actionLog?.id ?? null,
            execution_status: result.execution.status,
            target_object_refs: result.system_actions ?? [],
          },
          executor: trx,
        })

        if (result.execution.status !== 'error') {
          const remaining = await trx
            .selectFrom('agent_todos')
            .select(({ fn }) => fn.count<number>('id').as('count'))
            .where('run_id', '=', refreshed.id)
            .where('status', 'in', ['pending', 'in_progress'])
            .executeTakeFirst()
          if (Number(remaining?.count || 0) === 0) {
            runStatusAfterStep = 'completed'
          }
        }

        await trx
          .updateTable('agent_runs')
          .set({
            status: runStatusAfterStep,
            acting_agent_id: agentId,
            current_step: reflectStepNumber,
            total_cost_microcents:
              result.execution.status === 'error' ? runTotalCost : runTotalCost + stepCost,
            memory_context: {
              ...memoryContext,
              pending_confirmation: null,
              pending_confirmation_decision: null,
              last_tool_candidates: relevantTools,
              last_execution: {
                todo_id: nextTodo.id,
                intent_key: intent.intent,
                step_number: actStepNumber,
                result_summary:
                  result.execution.status === 'error' ? 'failed' : `executed:${intent.intent}`,
                created_entities: result.system_actions,
              },
            },
            updated_at: new Date(),
          })
          .where('id', '=', refreshed.id)
          .execute()
      })

      this.registerAgentTodoBestEffort(refreshed.tenant_id, nextTodo.id)
      if (result.execution.status !== 'error' && runStatusAfterStep !== 'completed') {
        await this.enqueueRun({
          tenantId: refreshed.tenant_id,
          runId: refreshed.id,
          trigger: 'step',
        })
      }

      return {
        status:
          result.execution.status === 'error'
            ? ('failed_step' as const)
            : ('step_executed' as const),
        run_id: refreshed.id,
        step_number: actStepNumber,
        intent: intent.intent,
      }
    } finally {
      await this.releaseRunLease(input.tenantId, input.runId, leaseOwner)
    }
  }

  async listProcessQueue(tenantId: string) {
    return this.db
      .selectFrom('process_queue')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .limit(200)
      .execute()
  }
}

export const agenticEngineService = new AgenticEngineService()
