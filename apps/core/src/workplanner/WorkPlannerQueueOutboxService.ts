import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql, type Kysely, type Transaction } from 'kysely'
import { randomUUID } from 'node:crypto'

import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { env } from '../config/env'
import { EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION, EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM } from './EvidenceResearchChatReport'
import { getDatabase, type Database } from '../config/database'
import type { WorkPlannerJobData } from '../queues'
import { getRuntimeInteractiveQueueName, isReleaseSha } from '../queues/runtimeQueueNames'
import { isAfterBackgroundProcessingCutoff } from '../workers/processingCutoff'
import type { WorkPlannerEnvironment } from './types'
import {
  buildWorkPlannerQueueJobId,
  enqueueWorkPlannerQueueJob,
  type WorkPlannerQueueLike,
} from './WorkPlannerQueueTransport'

const DEFAULT_QUEUE_NAME = 'queue.workplanner.run'

type WorkPlannerQueueWithJobLookup = WorkPlannerQueueLike & {
  getJob?: (jobId: string) => Promise<unknown>
}

function queueName(queue: WorkPlannerQueueLike): string {
  const value = (queue as WorkPlannerQueueLike & { name?: unknown }).name
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : DEFAULT_QUEUE_NAME
}

/** Revalidate only report work already released by the existing producer, never business nodes. */
function releasedClosingReportIntent() {
  return sql<boolean>`workplanner_queue_intent.trigger = 'recover'
    AND planner.capability_id = 'workspace.evidence-research'
    AND planner.status = 'queued'
    AND planner.lease_owner IS NULL AND planner.lease_until IS NULL
    AND planner.cancel_requested_at IS NULL
    AND (planner.operation_deadline_at IS NULL OR planner.operation_deadline_at > now())
    AND planner.requested_by IS NOT DISTINCT FROM workplanner_queue_intent.user_id
    AND EXISTS (
      SELECT 1 FROM evidence_research_run AS research
      JOIN workplanner_node AS report_node
        ON report_node.tenant_id = research.tenant_id
       AND report_node.run_id = research.workplanner_run_id
      WHERE research.tenant_id = planner.tenant_id
        AND research.workplanner_run_id = planner.id
        AND research.execution_strategy = 'workplanner_v2'
        AND research.status <> 'cancelled' AND research.cancelled_at IS NULL
        AND research.final_message_id IS NULL
        AND (research.id = ${EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION}::uuid
          OR research.created_at >= ${new Date(EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM)})
        AND workplanner_queue_intent.intent_key =
          'report-closing/r' || COALESCE(research.input_json->>'_scope_revision', '0')
        AND report_node.node_key =
          'research_report_closing_r' || COALESCE(research.input_json->>'_scope_revision', '0')
        AND report_node.input_json->>'operation' = 'evidence_research.report_snapshot'
        AND report_node.input_json->>'report_kind' = 'closing'
        AND report_node.input_json->>'research_run_id' = research.id::text
        AND COALESCE(report_node.input_json->>'scope_revision', '0') =
          COALESCE(research.input_json->>'_scope_revision', '0')
        AND report_node.status = 'queued' AND report_node.attempt = 0
        AND report_node.attempt < report_node.max_attempts
        AND report_node.lease_owner IS NULL AND report_node.lease_until IS NULL
        AND report_node.run_after <= now()
        AND NOT EXISTS (
          SELECT 1 FROM workplanner_node AS business_node
          WHERE business_node.tenant_id = planner.tenant_id AND business_node.run_id = planner.id
            AND business_node.input_json->>'operation' IS DISTINCT FROM 'evidence_research.report_snapshot'
            AND COALESCE(business_node.input_json->>'scope_revision', '0') =
              COALESCE(research.input_json->>'_scope_revision', '0')
            AND business_node.status IN ('queued', 'dispatched', 'retry_scheduled', 'running',
              'waiting_for_background', 'waiting_for_user')
        )
    )`
}

function safeSequence(value: unknown): number {
  const sequence = Number(value)
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error('WORKPLANNER_QUEUE_INTENT_SEQUENCE_INVALID')
  }
  return sequence
}

function errorCode(error: unknown): string {
  const raw =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : 'QUEUE_ENQUEUE_FAILED'
  return (
    raw
      .toUpperCase()
      .replace(/[^A-Z0-9_:-]+/g, '_')
      .slice(0, 128) || 'QUEUE_ENQUEUE_FAILED'
  )
}

function terminalDeliveryReason(code: string, attemptsExhausted: boolean): string | null {
  if (code === 'WORKPLANNER_LEGACY_QUEUE_PROVENANCE_INVALID')
    return 'Beendet, Grund: Der alte Zustellweg passt nicht mehr zur Herkunft des Auftrags.'
  if (code === 'WORKPLANNER_QUEUE_INTENT_PROVENANCE_INVALID')
    return 'Beendet, Grund: Die Herkunft des Auftrags ist für diese Warteschlange ungültig.'
  return attemptsExhausted
    ? 'Beendet, Grund: Die Zustellung konnte innerhalb der zulässigen Versuche nicht bestätigt werden.' : null
}

function runtimeEnvironmentForCoordinatorQueue(
  selectedQueue: string
): WorkPlannerEnvironment | null {
  if (selectedQueue === getRuntimeInteractiveQueueName('demo', 'workplanner_coordinator')) {
    return 'demo'
  }
  if (selectedQueue === getRuntimeInteractiveQueueName('dev', 'workplanner_coordinator')) {
    return 'dev'
  }
  if (selectedQueue === getRuntimeInteractiveQueueName('production', 'workplanner_coordinator')) {
    return 'production'
  }
  return null
}

export interface WorkPlannerQueueIntentResult {
  intent_id: string
  continuation_sequence: number
  delivered: boolean
}

function deliveredRecoveryQuery(db: Kysely<Database>, selectedQueue: string) {
  const cutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  let query = db
    .selectFrom('workplanner_queue_intent')
    .innerJoin('workplanner_run as planner', (join) =>
      join
        .onRef('planner.tenant_id', '=', 'workplanner_queue_intent.tenant_id')
        .onRef('planner.id', '=', 'workplanner_queue_intent.run_id')
    )
    .where('workplanner_queue_intent.queue_name', '=', selectedQueue)
    .where('workplanner_queue_intent.status', '=', 'delivered')
    .where('planner.status', '=', 'queued')
    .where('planner.lease_owner', 'is', null)
    .where('planner.lease_until', 'is', null)
    .where('planner.cancel_requested_at', 'is', null)
    .whereRef('planner.requested_by', 'is not distinct from', 'workplanner_queue_intent.user_id')
    .where((eb) => eb.or([
      eb.and([
        eb('workplanner_queue_intent.intent_key', '=', 'initial'),
        eb('planner.started_at', 'is', null),
        eb('planner.lease_generation', '=', '0'),
      ]),
      releasedClosingReportIntent(),
    ]))
  if (cutoff) {
    query = query.where(
      'workplanner_queue_intent.created_at',
      '>',
      new Date(cutoff)
    )
  }
  return query
}

export async function listWorkPlannerRecoveryTenants(input: {
  db: Kysely<Database>
  queue: WorkPlannerQueueLike
  visit: (tenantId: string) => Promise<void>
  recoveryScope: WorkPlannerEnvironment | 'production_or_legacy'
  capabilityId: string
  adapterKey: string
}) {
  const selectedQueue = queueName(input.queue)
  const cutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  const delivered = deliveredRecoveryQuery(input.db, selectedQueue)
    .select(sql<number>`1`.as('found'))
  const turnId = sql`coalesce(broker.execution_snapshot_json #>> '{child_binding,source_chat_turn_id}',
    agent_run.chat_turn_id::text)`
  // The platform role can see staged broker runs across tenants. Queue intents
  // have stricter RLS, even for this role, and must be checked in tenant context.
  //
  // The turn key is materialized as a uuid column before joining chat_turn. Under
  // RLS, a join qual may become an index condition only when it contains no
  // non-LEAKPROOF expression; the inline CASE with the text regex was a join
  // filter, so every staged broker row scanned all of the tenant's chat_turn rows
  // (measured 22,331 s in 6 days). The materialized CTE also lets the evidence
  // anti-join run first, so chat_turn is only read for rows still needing recovery.
  const staged = await sql<{ tenant_id: string }>`
    WITH staged_broker_runs AS MATERIALIZED (
      SELECT
        broker.tenant_id,
        broker.id AS broker_id,
        CASE WHEN ${turnId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN ${turnId}::uuid END AS turn_id
      FROM tool_broker_run AS broker
      JOIN agent_session_run AS agent_run
        ON agent_run.tenant_id = broker.tenant_id AND agent_run.id = broker.agent_session_run_id
      JOIN agent_session AS child_session
        ON child_session.tenant_id = agent_run.tenant_id AND child_session.id = agent_run.session_id
      WHERE broker.capability_id = ${input.capabilityId} AND broker.adapter_key = ${input.adapterKey}
        ${cutoff ? sql`AND broker.created_at > ${new Date(cutoff)}` : sql``}
        AND NOT EXISTS (
          SELECT 1 FROM evidence_research_run AS done
          WHERE done.tenant_id = broker.tenant_id AND done.tool_broker_run_id = broker.id
            AND done.workplanner_run_id IS NOT NULL
        )
    )
    SELECT DISTINCT staged.tenant_id
    FROM staged_broker_runs AS staged
    JOIN chat_turn AS turn ON turn.tenant_id = staged.tenant_id AND turn.id = staged.turn_id
    WHERE ${input.recoveryScope === 'production_or_legacy'
      ? sql`(turn.ingress_environment = 'production' OR turn.ingress_environment IS NULL)`
      : sql`turn.ingress_environment = ${input.recoveryScope}`}
  `.execute(input.db)
  const stagedTenants = new Set(staged.rows.map(row => row.tenant_id))
  return scanWorkPlannerOutboxTenants({
    db: input.db,
    stagedTenants,
    visit: tenantId =>
      runWithDatabaseTenantContext({ tenantId, isPlatformAdmin: true }, async () => {
        if (!stagedTenants.has(tenantId)) {
          // Expired transport claims are cleared even before the processing cutoff.
          const candidate = await sql<{ found: boolean }>`
            SELECT EXISTS (
              SELECT 1 FROM workplanner_queue_intent
              WHERE tenant_id = ${tenantId}::uuid AND queue_name = ${selectedQueue} AND (
                (status = 'delivering' AND delivery_lease_until <= now())
                OR (status IN ('pending', 'pending_dependency')
                    ${cutoff ? sql`AND created_at > ${new Date(cutoff)}` : sql``})
              )
              UNION ALL
              ${delivered.where('workplanner_queue_intent.tenant_id', '=', tenantId)}
            ) AS found
          `.execute(input.db)
          if (!candidate.rows[0].found) return
        }
        await input.visit(tenantId)
      }),
  })
}

/** An intent always belongs to a run of the same tenant. Runs, unlike intents, may be read across
 * tenants, so a tenant without any run cannot hold an open intent and is not visited. */
export async function scanWorkPlannerOutboxTenants(input: {
  db: Kysely<Database>
  /** Staged broker operations that never reached a run are visited as well. */
  stagedTenants?: ReadonlySet<string>
  visit: (tenantId: string) => Promise<void>
  pageSize?: number
}): Promise<{ scanned: number }> {
  const pageSize = Math.min(Math.max(Math.floor(input.pageSize ?? 128), 1), 512)
  let afterTenantId: string | null = null
  let scanned = 0
  const visitErrors: Error[] = []
  while (true) {
    const staged = [...input.stagedTenants ?? []]
    let query = input.db.selectFrom('tenant').select('id')
      .where(eb => eb.or([
        eb.exists(eb.selectFrom('workplanner_run as planner').select('planner.id')
          .whereRef('planner.tenant_id', '=', 'tenant.id')),
        ...(staged.length ? [eb('tenant.id', 'in', staged)] : []),
      ]))
      .orderBy('id', 'asc').limit(pageSize)
    if (afterTenantId) query = query.where('id', '>', afterTenantId)
    const tenants = await query.execute()
    for (const tenant of tenants) {
      scanned += 1
      try {
        await input.visit(tenant.id)
      } catch (error) {
        visitErrors.push(
          Object.assign(new Error('WORKPLANNER_OUTBOX_TENANT_VISIT_FAILED'), {
            cause: error,
            tenantId: tenant.id,
          })
        )
      }
    }
    if (tenants.length < pageSize) break
    afterTenantId = tenants.at(-1)?.id ?? null
    if (!afterTenantId) break
  }
  if (visitErrors.length > 0) {
    throw new AggregateError(
      visitErrors,
      `WORKPLANNER_OUTBOX_TENANT_SCAN_PARTIAL_FAILURE:${visitErrors.length}`
    )
  }
  return { scanned }
}

export class WorkPlannerQueueOutboxService {
  constructor(
    private readonly queue: WorkPlannerQueueLike,
    private readonly db: Kysely<Database> = getDatabase()
  ) {}

  async requestInitial(input: {
    tenantId: string
    userId?: string | null
    runId: string
    trigger?: Extract<WorkPlannerJobData['trigger'], 'start' | 'recover'>
  }): Promise<WorkPlannerQueueIntentResult> {
    const intent = await this.persistIntent({
      ...input,
      intentKey: 'initial',
      trigger: input.trigger ?? 'start',
      initialStatus: 'pending_dependency',
    })
    return {
      intent_id: String(intent.id),
      continuation_sequence: safeSequence(intent.id),
      delivered: intent.status === 'delivered',
    }
  }

  async request(input: {
    tenantId: string
    userId?: string | null
    runId: string
    intentKey: string
    trigger: Extract<WorkPlannerJobData['trigger'], 'start' | 'recover'>
  }): Promise<WorkPlannerQueueIntentResult> {
    const intent = await this.persistIntent({ ...input, initialStatus: 'pending' })
    if (intent.status === 'delivered') {
      return {
        intent_id: String(intent.id),
        continuation_sequence: safeSequence(intent.id),
        delivered: true,
      }
    }
    return this.deliver(intent)
  }

  async persistRequestInTransaction(
    transaction: Transaction<Database>,
    input: {
      tenantId: string
      userId?: string | null
      runId: string
      intentKey: string
      trigger: Extract<WorkPlannerJobData['trigger'], 'start' | 'recover'>
    }
  ): Promise<WorkPlannerQueueIntentResult> {
    const intent = await this.persistIntent({ ...input, initialStatus: 'pending' }, transaction)
    return {
      intent_id: String(intent.id),
      continuation_sequence: safeSequence(intent.id),
      delivered: intent.status === 'delivered',
    }
  }

  async deliverIntent(input: {
    tenantId: string
    intentId: string
  }): Promise<WorkPlannerQueueIntentResult> {
    const intent = await (this.db as any)
      .selectFrom('workplanner_queue_intent')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.intentId)
      .where('queue_name', '=', queueName(this.queue))
      .executeTakeFirstOrThrow()
    if (intent.status === 'delivered') {
      return {
        intent_id: String(intent.id),
        continuation_sequence: safeSequence(intent.id),
        delivered: true,
      }
    }
    if (intent.status !== 'pending') {
      return {
        intent_id: String(intent.id),
        continuation_sequence: safeSequence(intent.id),
        delivered: false,
      }
    }
    return this.deliver(intent)
  }

  async activateIntent(input: { tenantId: string; intentId: string }): Promise<boolean> {
    let activation = (this.db as any)
      .updateTable('workplanner_queue_intent')
      .set({ status: 'pending', updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.intentId)
      .where('queue_name', '=', queueName(this.queue))
      .where('status', '=', 'pending_dependency')
    if (env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC) {
      activation = activation.where(
        'created_at',
        '>',
        new Date(env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC)
      )
    }
    const updated = await activation.returning('id').executeTakeFirst()
    return Boolean(updated)
  }

  private async persistIntent(
    input: {
      tenantId: string
      userId?: string | null
      runId: string
      intentKey: string
      trigger: Extract<WorkPlannerJobData['trigger'], 'start' | 'recover'>
      initialStatus: 'pending_dependency' | 'pending'
    },
    database: Kysely<Database> | Transaction<Database> = this.db
  ): Promise<any> {
    const selectedQueue = queueName(this.queue)
    const trigger = input.trigger
    const intentKey = input.intentKey.trim().slice(0, 128)
    if (!/^[a-zA-Z0-9._:/-]+$/.test(intentKey)) {
      throw new Error('WORKPLANNER_QUEUE_INTENT_KEY_INVALID')
    }
    const row = await (database as any)
      .insertInto('workplanner_queue_intent')
      .values({
        tenant_id: input.tenantId,
        run_id: input.runId,
        intent_key: intentKey,
        queue_name: selectedQueue,
        user_id: input.userId ?? null,
        trigger,
        status: input.initialStatus,
        delivery_attempts: 0,
      })
      .onConflict((conflict: any) =>
        conflict.columns(['tenant_id', 'run_id', 'intent_key']).doNothing()
      )
      .returningAll()
      .executeTakeFirst()
    const intent =
      row ??
      (await (database as any)
        .selectFrom('workplanner_queue_intent')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .where('intent_key', '=', intentKey)
        .executeTakeFirstOrThrow())
    if (
      intent.queue_name !== selectedQueue ||
      intent.user_id !== (input.userId ?? null) ||
      intent.trigger !== trigger
    ) {
      throw new Error('WORKPLANNER_QUEUE_INTENT_CAUSAL_IDENTITY_MISMATCH')
    }
    return intent
  }

  async recoverPending(input: {
    tenantId: string
    limit?: number
  }): Promise<{ scanned: number; delivered: number; pending: number }> {
    const cutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 32), 1), 128)
    // Recover only the expired transport claim, never a business/model lease.
    await sql`UPDATE workplanner_queue_intent SET
      status=CASE WHEN delivery_attempts>=max_delivery_attempts THEN 'skipped' ELSE 'pending' END,
      terminal_reason=CASE WHEN delivery_attempts>=max_delivery_attempts
        THEN ${terminalDeliveryReason('', true)} ELSE NULL END,
      finished_at=CASE WHEN delivery_attempts>=max_delivery_attempts THEN now() ELSE NULL END,
      last_error_code='WORKPLANNER_DELIVERY_CONFIRMATION_EXPIRED',
      delivery_lease_token=NULL, delivery_lease_until=NULL, updated_at=now()
      WHERE tenant_id=${input.tenantId}::uuid AND queue_name=${queueName(this.queue)}
        AND status='delivering' AND delivery_lease_until<=now()`.execute(this.db)
    // The activation statement below joins ~15 tables and costs 1.5-2.5 s of PLANNING per call
    // (execution is milliseconds), and this method runs per tenant every few seconds per queue
    // worker. Almost always there is no pending_dependency intent at all, so ask a single-table,
    // index-friendly question first and only pay for the heavy statement when it can matter.
    // The predicate mirrors the heavy statement's intent-side filters exactly (tenant, queue,
    // status, creation cutoff), so a skipped statement could not have updated any row.
    let activationCandidateQuery = (this.db as any)
      .selectFrom('workplanner_queue_intent')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('queue_name', '=', queueName(this.queue))
      .where('status', '=', 'pending_dependency')
    if (cutoff) {
      activationCandidateQuery = activationCandidateQuery.where('created_at', '>', new Date(cutoff))
    }
    const hasActivationCandidate = Boolean(
      await activationCandidateQuery.limit(1).executeTakeFirst()
    )
    if (hasActivationCandidate) {
      await agentSessionRepository.activateBrokerWorkPlannerDependencies({ tenantId: input.tenantId, ...( this.db.isTransaction ? { trx: this.db as never } : {}) }, { queueName: queueName(this.queue), cutoff })
    }
    let pendingQuery = (this.db as any)
      .selectFrom('workplanner_queue_intent')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('queue_name', '=', queueName(this.queue))
      .where('status', '=', 'pending')
    if (cutoff) {
      pendingQuery = pendingQuery.where('created_at', '>', new Date(cutoff))
    }
    const pendingRows = await pendingQuery
      .orderBy('delivery_attempts', 'asc')
      .orderBy('id', 'asc')
      .limit(limit)
      .execute()

    const deliveredRecoveryRows = await deliveredRecoveryQuery(this.db, queueName(this.queue))
      .selectAll('workplanner_queue_intent')
      .where('workplanner_queue_intent.tenant_id', '=', input.tenantId)
      .orderBy('workplanner_queue_intent.updated_at', 'asc')
      .orderBy('workplanner_queue_intent.id', 'asc')
      .limit(limit)
      .execute()

    // Keep the total recovery work bounded by the same limit as before. Pending delivery retains
    // its existing delivery-attempt/id ordering; delivered initial/report intents rotate on updated_at
    // after each queue inspection, so live jobs at the head cannot starve later missing jobs.
    const rows = [...pendingRows, ...deliveredRecoveryRows]
      .sort((left: any, right: any) => {
        const attempts = Number(left.delivery_attempts ?? 0) - Number(right.delivery_attempts ?? 0)
        if (attempts !== 0) return attempts
        const leftPending = left.status === 'pending'
        const rightPending = right.status === 'pending'
        if (leftPending !== rightPending) return leftPending ? -1 : 1
        if (leftPending) return String(left.id).localeCompare(String(right.id))
        const leftUpdatedAt =
          left.updated_at instanceof Date ? left.updated_at.getTime() : Number.NEGATIVE_INFINITY
        const rightUpdatedAt =
          right.updated_at instanceof Date ? right.updated_at.getTime() : Number.NEGATIVE_INFINITY
        return leftUpdatedAt - rightUpdatedAt || String(left.id).localeCompare(String(right.id))
      })
      .slice(0, limit)
    let delivered = 0
    const deliveryErrors: Error[] = []
    for (const row of rows) {
      try {
        const result = await this.deliver(row, row.status === 'delivered')
        if (result.delivered) delivered += 1
      } catch (error) {
        deliveryErrors.push(
          Object.assign(new Error('WORKPLANNER_QUEUE_INTENT_RECOVERY_FAILED'), {
            cause: error,
            intentId: String(row.id),
          })
        )
      }
    }
    if (deliveryErrors.length > 0) {
      throw new AggregateError(
        deliveryErrors,
        `WORKPLANNER_QUEUE_INTENT_RECOVERY_PARTIAL_FAILURE:${deliveryErrors.length}`
      )
    }
    return { scanned: rows.length, delivered, pending: rows.length - delivered }
  }

  private async touchDeliveredIntentInspection(intent: any, database: Kysely<Database> = this.db): Promise<void> {
    await (database as any)
      .updateTable('workplanner_queue_intent')
      .set({ updated_at: new Date() })
      .where('tenant_id', '=', intent.tenant_id)
      .where('id', '=', intent.id)
      .where('status', '=', 'delivered')
      .execute()
  }

  private async recordDeliveryFailure(intent: any, database: Kysely<Database>, error: unknown) {
    const code = errorCode(error)
    const nonRetryReason = terminalDeliveryReason(code, false)
    const increment = intent.status === 'delivering' ? 0 : 1
    const terminal = sql<boolean>`${nonRetryReason !== null} OR delivery_attempts + ${increment} >= max_delivery_attempts`
    let update = (database as any).updateTable('workplanner_queue_intent').set({
      delivery_attempts: sql`LEAST(delivery_attempts + ${increment}, 1000000)`,
      last_error_code: code,
      status: sql`CASE WHEN ${terminal} THEN 'skipped' ELSE 'pending' END`,
      terminal_reason: sql`CASE WHEN ${terminal}
        THEN ${nonRetryReason ?? terminalDeliveryReason('', true)} ELSE terminal_reason END`,
      finished_at: sql`CASE WHEN ${terminal} THEN now() ELSE finished_at END`,
      delivery_lease_token: null, delivery_lease_until: null,
      updated_at: new Date(),
    }).where('tenant_id', '=', intent.tenant_id).where('id', '=', intent.id)
      .where('status', '=', intent.status).where('delivery_attempts', '=', Number(intent.delivery_attempts))
    if (intent.status === 'delivering')
      update = update.where('delivery_lease_token', '=', intent.delivery_lease_token)
    await update.execute()
  }

  private async deliver(
    intent: any,
    recoverDelivered = false
  ): Promise<WorkPlannerQueueIntentResult> {
    const database = this.db
    const continuationSequence = safeSequence(intent.id)
    const isDeliveredInitial =
      recoverDelivered && intent.status === 'delivered' && intent.intent_key === 'initial'
    const isDeliveredReport = recoverDelivered && intent.status === 'delivered' &&
      /^report-closing\/r(0|[1-9][0-9]*)$/.test(String(intent.intent_key))
    const isDeliveredRecovery = isDeliveredInitial || isDeliveredReport
    if (intent.status !== 'pending' && !isDeliveredRecovery) {
      return {
        intent_id: String(intent.id),
        continuation_sequence: continuationSequence,
        delivered: false,
      }
    }
    if (
      !isAfterBackgroundProcessingCutoff(
        intent.created_at,
        env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
      )
    ) {
      return {
        intent_id: String(intent.id),
        continuation_sequence: continuationSequence,
        delivered: false,
      }
    }
    try {
      const runQuery = (database as any)
        .selectFrom('workplanner_run')
        .select([
          'requested_by',
          'ingress_environment',
          'ingress_release_sha',
          'status',
          'started_at',
          'lease_owner',
          'lease_until',
          'lease_generation',
          'cancel_requested_at',
        ])
        .where('tenant_id', '=', intent.tenant_id)
        .where('id', '=', intent.run_id)
      const run = isDeliveredRecovery
        ? await runQuery.executeTakeFirst()
        : await runQuery.executeTakeFirstOrThrow()
      if (!run) {
        await this.touchDeliveredIntentInspection(intent, database)
        return {
          intent_id: String(intent.id),
          continuation_sequence: continuationSequence,
          delivered: false,
        }
      }
      if (isDeliveredInitial && run.requested_by !== (intent.user_id ?? null)) {
        await this.touchDeliveredIntentInspection(intent, database)
        return {
          intent_id: String(intent.id),
          continuation_sequence: continuationSequence,
          delivered: false,
        }
      }
      if (
        isDeliveredInitial &&
        (run.status !== 'queued' ||
          run.started_at != null ||
          run.lease_owner != null ||
          run.lease_until != null ||
          Number(run.lease_generation) !== 0 ||
          run.cancel_requested_at != null)
      ) {
        await this.touchDeliveredIntentInspection(intent, database)
        return {
          intent_id: String(intent.id),
          continuation_sequence: continuationSequence,
          delivered: false,
        }
      }
      if (isDeliveredReport) {
        const released = await (database as any).selectFrom('workplanner_queue_intent')
          .innerJoin('workplanner_run as planner', (join: any) => join
            .onRef('planner.tenant_id', '=', 'workplanner_queue_intent.tenant_id')
            .onRef('planner.id', '=', 'workplanner_queue_intent.run_id'))
          .select('workplanner_queue_intent.id')
          .where('workplanner_queue_intent.tenant_id', '=', intent.tenant_id)
          .where('workplanner_queue_intent.id', '=', intent.id)
          .where('workplanner_queue_intent.status', '=', 'delivered')
          .where(releasedClosingReportIntent()).executeTakeFirst()
        if (!released) {
          await this.touchDeliveredIntentInspection(intent, database)
          return { intent_id: String(intent.id), continuation_sequence: continuationSequence, delivered: false }
        }
      }
      const selectedQueue = queueName(this.queue)
      const queueEnvironment = runtimeEnvironmentForCoordinatorQueue(selectedQueue)
      const ingressEnvironment = run.ingress_environment as WorkPlannerEnvironment | null
      const ingressReleaseSha = run.ingress_release_sha as string | null
      if (
        queueEnvironment &&
        (ingressEnvironment !== queueEnvironment || !isReleaseSha(ingressReleaseSha))
      ) {
        throw Object.assign(new Error('WORKPLANNER_QUEUE_INTENT_PROVENANCE_INVALID'), {
          code: 'WORKPLANNER_QUEUE_INTENT_PROVENANCE_INVALID',
        })
      }
      if (
        !queueEnvironment &&
        !(
          (ingressEnvironment === null && ingressReleaseSha === null) ||
          (ingressEnvironment === 'production' && isReleaseSha(ingressReleaseSha))
        )
      ) {
        throw Object.assign(new Error('WORKPLANNER_LEGACY_QUEUE_PROVENANCE_INVALID'), {
          code: 'WORKPLANNER_LEGACY_QUEUE_PROVENANCE_INVALID',
        })
      }
      if (isDeliveredRecovery) {
        const queueWithLookup = this.queue as WorkPlannerQueueWithJobLookup
        if (typeof queueWithLookup.getJob !== 'function') {
          await this.touchDeliveredIntentInspection(intent, database)
          return {
            intent_id: String(intent.id),
            continuation_sequence: continuationSequence,
            delivered: false,
          }
        }
        const jobId = buildWorkPlannerQueueJobId({
          tenantId: intent.tenant_id,
          runId: intent.run_id,
          continuationSequence,
          queueIntentId: continuationSequence,
        })
        let existingJob: unknown
        try {
          existingJob = await queueWithLookup.getJob.call(this.queue, jobId)
          if ((existingJob === null || existingJob === undefined) && isDeliveredInitial) {
            // Untouched pre-upgrade initial jobs are legitimate legacy identities, not collisions
            // with an earlier continuation (that would require a previously started run).
            existingJob = await queueWithLookup.getJob.call(this.queue, buildWorkPlannerQueueJobId({
              tenantId: intent.tenant_id, runId: intent.run_id, continuationSequence,
            }))
          }
        } catch {
          // An unavailable or unknown queue inspection is not evidence that the job is absent.
          await this.touchDeliveredIntentInspection(intent, database)
          return {
            intent_id: String(intent.id),
            continuation_sequence: continuationSequence,
            delivered: false,
          }
        }
        if (existingJob !== null && existingJob !== undefined) {
          await this.touchDeliveredIntentInspection(intent, database)
          return {
            intent_id: String(intent.id),
            continuation_sequence: continuationSequence,
            delivered: true,
          }
        }
      }
      if (Number(intent.delivery_attempts) >= Number(intent.max_delivery_attempts ?? 3)) {
        await (database as any).updateTable('workplanner_queue_intent').set({
          status: 'skipped', terminal_reason: terminalDeliveryReason('', true),
          finished_at: new Date(), updated_at: new Date(),
        }).where('tenant_id', '=', intent.tenant_id).where('id', '=', intent.id)
          .where('status', '=', isDeliveredRecovery ? 'delivered' : 'pending').execute()
        return { intent_id: String(intent.id), continuation_sequence: continuationSequence, delivered: false }
      }
      // One short, atomic claim; the Redis call holds no database connection or transaction.
      const claimed = await (database as any).updateTable('workplanner_queue_intent').set({
        status: 'delivering', delivery_attempts: sql`delivery_attempts + 1`,
        delivery_lease_token: randomUUID(), delivery_lease_until: new Date(Date.now() + 60_000),
        updated_at: new Date(),
      }).where('tenant_id', '=', intent.tenant_id).where('id', '=', intent.id)
        .where('status', '=', intent.status).where('delivery_attempts', '=', Number(intent.delivery_attempts))
        .whereRef('delivery_attempts', '<', 'max_delivery_attempts').returningAll().executeTakeFirst()
      if (!claimed) return { intent_id: String(intent.id), continuation_sequence: continuationSequence, delivered: false }
      intent = claimed
      await enqueueWorkPlannerQueueJob({
        queue: this.queue,
        data: {
          tenant_id: intent.tenant_id,
          user_id: intent.user_id ?? null,
          run_id: intent.run_id,
          trigger: intent.trigger,
          continuation_sequence: continuationSequence,
          queue_intent_id: continuationSequence,
          ...(ingressEnvironment && isReleaseSha(ingressReleaseSha)
            ? {
                runtime_environment: ingressEnvironment,
                ingress_release_sha: ingressReleaseSha,
              }
            : {}),
        },
      })
      const delivered = await (database as any)
        .updateTable('workplanner_queue_intent')
        .set({
          status: 'delivered',
          last_error_code: null,
          delivery_lease_token: null, delivery_lease_until: null,
          delivered_at: new Date(),
          updated_at: new Date(),
        })
        .where('tenant_id', '=', intent.tenant_id)
        .where('id', '=', intent.id)
        .where('status', '=', 'delivering')
        .where('delivery_lease_token', '=', intent.delivery_lease_token)
        .returning('id').executeTakeFirst()
      return {
        intent_id: String(intent.id),
        continuation_sequence: continuationSequence,
        delivered: Boolean(delivered),
      }
    } catch (error) {
      const code = errorCode(error)
      if (database.isTransaction && /^[0-9A-Z]{5}$/.test(code)) throw error
      await this.recordDeliveryFailure(intent, database, error)
      return {
        intent_id: String(intent.id),
        continuation_sequence: continuationSequence,
        delivered: false,
      }
    }
  }
}
