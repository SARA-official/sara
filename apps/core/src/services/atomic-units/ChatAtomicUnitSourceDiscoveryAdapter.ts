import { listAtomicChatDiscoveryPage, agentSessionScope } from '../../db/repositories/agentSession'
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'
import { semanticMemoryLearningAllowed } from '../../settings/semantic-memory/SemanticMemoryLearningPolicy'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
  CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
} from '../chat/ChatAtomicUnitMaterializationContract'
import { createAtomicUnitProductionRollout } from './AtomicUnitProductionRollout'

import type { Database } from '../../config/database'
import {
  createChatAtomicUnitMaterializationTrigger,
  type ChatAtomicUnitMaterializationTrigger,
} from '../chat/ChatAtomicUnitMaterializationTrigger'
import { createChatAtomicUnitSourceRegistrationService } from '../chat/ChatAtomicUnitSourceRegistrationService'
import {
  CHAT_SOURCE_ADMISSION_POLICY_HASH,
  CHAT_SOURCE_ADMISSION_POLICY_REVISION,
  SOURCE_DISCOVERY_CURSOR_RESET_GAP_CODE,
  SOURCE_DISCOVERY_PENDING_GAP_CODE,
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
} from './AtomicUnitSourceAdmissionCheckpointContract'
import type {
  AtomicUnitSourceHistoryBoundary,
  AtomicUnitSourceDiscoveryAdapter,
  AtomicUnitSourceDiscoveryCandidate,
  AtomicUnitSourceDiscoveryDispatch,
} from './AtomicUnitSourceDiscoveryAdapter'

export const CHAT_SOURCE_HISTORY_BOUNDARY = Object.freeze({
  kind: 'processing_state',
  source: 'ChatAtomicUnitSourceDiscoveryAdapter',
} satisfies AtomicUnitSourceHistoryBoundary)
const MAX_DISCOVERY_TENANTS = 25
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

interface ChatDiscoveryRow {
  tenant_id: string
  thread_id: string
  turn_id: string
  run_id: string
  session_id: string
  user_message_id: string
  final_message_id: string
  requested_by_user_id: string
  completed_at: Date
}

export interface ChatDiscoveryCandidate extends AtomicUnitSourceDiscoveryCandidate {
  readonly row: ChatDiscoveryRow
  readonly pendingGeneration?: string
}

export interface ChatAdmissionPort {
  dispatch: ChatAtomicUnitMaterializationTrigger['dispatch']
}

/** Called under the thread owner's restore lock. The worker still owns paging, cutoff and admission. */
export async function reopenRestoredChatDiscovery(
  trx: Transaction<Database>, tenantId: string, threadId: string
) {
  // The history claim takes the same lock order (checkpoint, then pending identities).
  const gaps = sql<string[]>`ARRAY(
    SELECT DISTINCT code FROM unnest(gap_codes || ARRAY[${SOURCE_DISCOVERY_CURSOR_RESET_GAP_CODE}]::text[]) AS gap(code)
    ORDER BY code
  )`
  await trx.updateTable('semantic_source_admission_checkpoint')
    .set({
      lease_generation: sql<string>`lease_generation + 1`,
      coverage_state: sql`CASE WHEN coverage_state = 'current' THEN 'partial' ELSE coverage_state END`,
      gap_codes: gaps,
      gap_count: sql<string>`cardinality(${gaps})`,
    })
    .where('tenant_id', '=', tenantId).where('source_family', '=', 'chat')
    .where('scope_kind', '=', 'tenant').where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
    .where('owner_user_id', 'is', null).where('source_account_id', 'is', null)
    .where('external_container_id', 'is', null)
    .where('admission_policy_revision', '=', CHAT_SOURCE_ADMISSION_POLICY_REVISION)
    .where('admission_policy_hash', '=', CHAT_SOURCE_ADMISSION_POLICY_HASH)
    .execute()
  // The thread lock serializes restores. Publish only identities, never a permission to learn.
  await sql`
    INSERT INTO public.chat_discovery_pending (tenant_id, turn_id, completed_at)
    SELECT tenant_id, id, completed_at FROM public.chat_turn
    WHERE tenant_id = ${tenantId}::uuid AND thread_id = ${threadId}::uuid
      AND status = 'completed' AND terminal_reason = 'assistant_reply_persisted'
      AND completed_at IS NOT NULL AND cancel_requested_at IS NULL
      AND requested_by_user_id IS NOT NULL AND final_message_id IS NOT NULL
    ORDER BY id
    ON CONFLICT (tenant_id, turn_id) DO UPDATE SET
      generation = EXCLUDED.generation, completed_at = EXCLUDED.completed_at, history_only = false
  `.execute(trx)
}

/**
 * Discovery for the `chat` source family, the only registration currently in
 * `existing_compatibility` state.
 *
 * The candidate query deliberately excludes turns whose `object_ref` is soft-deleted or carries
 * `no_ai_usage`, so KNO-003 policy holds at discovery time rather than only at admission.
 */
export class ChatAtomicUnitSourceDiscoveryAdapter implements AtomicUnitSourceDiscoveryAdapter<ChatDiscoveryCandidate> {
  readonly sourceFamily = 'chat'
  readonly admissionPolicyRevision = CHAT_SOURCE_ADMISSION_POLICY_REVISION
  readonly admissionPolicyHash = CHAT_SOURCE_ADMISSION_POLICY_HASH
  readonly historyBoundary = CHAT_SOURCE_HISTORY_BOUNDARY
  private readonly admission?: ChatAdmissionPort

  constructor(private readonly db: Kysely<Database>, dependencies: { admission?: ChatAdmissionPort } = {}) {
    this.admission = dependencies.admission
  }

  // Compare only inputs that affect Chat. This is a wake-up identity, never an admission grant.
  private revisionSql(tenant: RawBuilder<string>, cutoff?: Date) {
    return sql<string>`jsonb_build_array(
      ${this.admissionPolicyHash}::text, ${CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID}::text,
      ${CHAT_ATOMIC_UNIT_PROCESSING_REVISION}::text, ${cutoff?.toISOString() ?? null}::text,
      (SELECT jsonb_build_array(value->'enabled', value->'chat'->'enabled', value->'learning'->'chat_statements')
        FROM public.tenant_settings WHERE tenant_id = ${tenant} AND key = 'semantic_memory.sources.v1'),
      (SELECT jsonb_build_array(value->'enabled', value->'dry_run', value->'catalog_variant')
        FROM public.tenant_settings WHERE tenant_id = ${tenant} AND key = 'chat.memory_pass'),
      (SELECT id FROM public.tool_broker_capability_rollout_decision
        WHERE tenant_id = ${tenant} AND capability_id = ${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID}
          AND capability_version = ${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION}
          AND decision = 'applied' ORDER BY decision_sequence DESC LIMIT 1)
    )::text`
  }

  async discoveryRevision(tenantId: string, cutoff?: Date): Promise<string> {
    const observation = await sql<{ revision: string }>`
      SELECT ${this.revisionSql(sql<string>`${tenantId}::uuid`, cutoff)} AS revision
    `.execute(this.db)
    const revision = observation.rows[0]!.revision
    const enabled = (this.admission || await createAtomicUnitProductionRollout(this.db).isExecutionAllowed({
      tenant_id: tenantId,
      capability_id: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
      capability_version: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
    }, 'materializer')) && await semanticMemoryLearningAllowed(this.db, tenantId, 'chat_statements')
    return enabled ? revision : 'disabled:' + revision
  }

  /** Claim and populate once, in the same statement. A concurrent live signal keeps its priority. */
  async claimHistory(tenantId: string, checkpointId: string, revision: string, cutoff?: Date, now = new Date()) {
    const result = await sql<{ floor: Date }>`
      WITH claimed AS (
        UPDATE public.semantic_source_admission_checkpoint
        SET coverage_state = 'scanning', lease_generation = lease_generation + 1,
          chat_discovery_revision = ${revision},
          cursor_completed_at = NULL, cursor_source_id = NULL,
          gap_codes = array_remove(gap_codes, ${SOURCE_DISCOVERY_PENDING_GAP_CODE}),
          gap_count = cardinality(array_remove(gap_codes, ${SOURCE_DISCOVERY_PENDING_GAP_CODE})),
          history_start_at = NULL, history_end_at = NULL,
          scan_floor_at = COALESCE((
            SELECT min(t.completed_at) FROM public.chat_turn t
            WHERE t.tenant_id = ${tenantId}::uuid AND t.status = 'completed'
              AND t.terminal_reason = 'assistant_reply_persisted'
              ${cutoff ? sql`AND t.completed_at > ${cutoff}::timestamptz` : sql``}
          ), ${now}::timestamptz)
        WHERE id = ${checkpointId}::uuid AND tenant_id = ${tenantId}::uuid
          AND source_family = 'chat' AND control_state = 'active' AND coverage_state = 'partial'
          AND admission_policy_hash = ${this.admissionPolicyHash}
          AND admission_policy_revision = ${this.admissionPolicyRevision}
          AND (chat_discovery_revision = ${revision} OR chat_discovery_revision IS NULL)
          AND ${SOURCE_DISCOVERY_PENDING_GAP_CODE} = ANY(gap_codes)
        RETURNING tenant_id, scan_floor_at
      ), marked AS (
        INSERT INTO public.chat_discovery_pending (tenant_id, turn_id, completed_at, history_only)
        SELECT t.tenant_id, t.id, t.completed_at, true
        FROM claimed c JOIN public.chat_turn t ON t.tenant_id = c.tenant_id
        WHERE t.status = 'completed' AND t.terminal_reason = 'assistant_reply_persisted'
          AND t.completed_at IS NOT NULL AND t.cancel_requested_at IS NULL
          AND t.requested_by_user_id IS NOT NULL AND t.final_message_id IS NOT NULL
          ${cutoff ? sql`AND t.completed_at > ${cutoff}::timestamptz` : sql``}
        ORDER BY t.id
        ON CONFLICT (tenant_id, turn_id) DO UPDATE SET generation = EXCLUDED.generation
      )
      SELECT scan_floor_at AS floor FROM claimed
    `.execute(this.db)
    return result.rows[0]?.floor
  }

  async listTenantIds(input: {
    scanFloorAt: Date
    sourceCutoffAt?: Date
    chatBackfillTenantIds?: string[] | null
    limit: number
    tenantIds?: readonly string[] | null
  }): Promise<readonly string[]> {
    const ids = input.tenantIds
    if (ids && (!ids.length || ids.some(id => !UUID_PATTERN.test(id)))) return []
    const authorized = input.chatBackfillTenantIds
    const history = authorized === null ? sql`true` : sql`t.id = ANY(${authorized ?? []}::uuid[])`
    const limit = Math.max(1, Math.min(input.limit, MAX_DISCOVERY_TENANTS))
    // Filter before paging. A paused, idle or denied tenant never occupies a runnable slot.
    const tenants = await sql<{ tenant_id: string }>`
      WITH scoped AS MATERIALIZED (
        SELECT t.id, c.id AS checkpoint_id, c.chat_discovery_revision, c.admission_policy_revision,
          c.admission_policy_hash, c.last_scanned_at, c.coverage_state, c.gap_codes,
          ${history} AS history, ${this.revisionSql(sql<string>`t.id`, input.sourceCutoffAt)} AS revision
        FROM public.tenant t
        LEFT JOIN public.semantic_source_admission_checkpoint c ON c.tenant_id = t.id
          AND c.source_family = 'chat' AND c.scope_kind = 'tenant'
        WHERE ${ids ? sql`t.id = ANY(${ids}::uuid[])` : sql`true`}
          AND ((c.id IS NULL AND EXISTS (SELECT 1 FROM public.chat_turn turn WHERE turn.tenant_id = t.id
            AND turn.status = 'completed' AND turn.terminal_reason = 'assistant_reply_persisted'))
            OR (c.control_state = 'active' AND c.coverage_state NOT IN
              ('invalidating', 'coverage_expanding', 'stale_reprocess_required', 'paused', 'cancelled', 'blocked')))
      )
      SELECT s.id AS tenant_id FROM scoped s
      WHERE s.checkpoint_id IS NULL OR s.admission_policy_hash <> ${this.admissionPolicyHash}
        OR s.admission_policy_revision <> ${this.admissionPolicyRevision}
        OR s.chat_discovery_revision IS NULL
        OR s.chat_discovery_revision NOT IN (s.revision, 'disabled:' || s.revision)
        OR (s.chat_discovery_revision = s.revision AND (
          (s.history AND ${SOURCE_DISCOVERY_PENDING_GAP_CODE} = ANY(s.gap_codes))
          OR ((s.coverage_state IN ('scanning', 'failed')
              OR ${SOURCE_DISCOVERY_CURSOR_RESET_GAP_CODE} = ANY(s.gap_codes))
            AND (s.history OR (NOT (${SOURCE_DISCOVERY_PENDING_GAP_CODE} = ANY(s.gap_codes))
              AND NOT EXISTS (SELECT 1 FROM public.chat_discovery_pending h
                WHERE h.tenant_id = s.id AND h.history_only
                ${input.sourceCutoffAt ? sql`AND h.completed_at > ${input.sourceCutoffAt}::timestamptz` : sql``}))))
          OR EXISTS (SELECT 1 FROM public.chat_discovery_pending p WHERE p.tenant_id = s.id
            AND (s.history OR NOT p.history_only)
            ${input.sourceCutoffAt ? sql`AND p.completed_at > ${input.sourceCutoffAt}::timestamptz` : sql``})))
      ORDER BY s.last_scanned_at NULLS FIRST, s.id LIMIT ${limit + 1}
    `.execute(this.db)
    return tenants.rows.map((row) => row.tenant_id)
  }

  async readCandidates(input: {
    tenantId: string
    pendingChat?: { includeHistory: boolean; sourceCutoffAt?: Date }
    /** Trusted caller scope. Null preserves the existing manual entry's absence of an age filter. */
    scanFloorAt: Date | null
    cursorAt: Date | null
    cursorSourceId: string | null
    limit: number
  }): Promise<readonly ChatDiscoveryCandidate[]> {
    // PostgreSQL compares the exact timestamp before JS Date rounds it to milliseconds.
    const pending = input.pendingChat
    const marks = pending ? (await sql<{ turn_id: string; generation: string; history_only: boolean }>`
      SELECT turn_id, generation, history_only FROM public.chat_discovery_pending
      WHERE tenant_id = ${input.tenantId}::uuid
        ${pending.sourceCutoffAt ? sql`AND completed_at > ${pending.sourceCutoffAt}::timestamptz` : sql``}
        ${pending.includeHistory ? sql`` : sql`AND NOT history_only`}
      ORDER BY completed_at, turn_id LIMIT ${input.limit}
    `.execute(this.db)).rows : undefined
    if (marks?.length === 0) return []
    const result = await listAtomicChatDiscoveryPage(agentSessionScope(input.tenantId, this.db),
      marks ? { ...input, pendingTurnIds: marks.map(m => m.turn_id),
        refreshTurnIds: marks.filter(m => !m.history_only).map(m => m.turn_id),
        sourceCutoffAt: pending?.sourceCutoffAt, scanFloorAt: null, cursorAt: null, cursorSourceId: null } : input)
    const generations = new Map(marks?.map(m => [m.turn_id, m.generation]))
    if (marks && result.rows.length < marks.length) {
      // Existing jobs and denied sources consume no admission. A new grant writes a fresh generation.
      const eligible = new Set(result.rows.map(row => row.turn_id))
      const excluded = marks.filter(m => !eligible.has(m.turn_id))
      await sql`DELETE FROM public.chat_discovery_pending p
        USING unnest(${excluded.map(m => m.turn_id)}::uuid[], ${excluded.map(m => m.generation)}::uuid[]) AS mark(id, generation)
        WHERE p.tenant_id = ${input.tenantId}::uuid AND p.turn_id = mark.id AND p.generation = mark.generation`
        .execute(this.db)
    }
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      sourceId: row.turn_id,
      cursorAt: row.completed_at,
      pendingGeneration: generations.get(row.turn_id),
      afterCutoff: row.after_cutoff,
      row,
    }))
  }

  /** The list the discovery itself works through. Its cursor stays empty, so a search from there reads every chat. */
  async readWaiting(input: { tenantId: string; sourceCutoffAt?: Date }): Promise<{ sourceId: string } | null> {
    const waiting = (await sql<{ sourceId: string }>`
      SELECT turn_id AS "sourceId" FROM public.chat_discovery_pending
      WHERE tenant_id = ${input.tenantId}::uuid
        ${input.sourceCutoffAt ? sql`AND completed_at > ${input.sourceCutoffAt}::timestamptz` : sql``}
      ORDER BY completed_at, turn_id LIMIT 1
    `.execute(this.db)).rows[0]
    // Nothing waits where learning from chats is switched off: the discovery leaves the list alone then.
    if (!waiting || (await this.discoveryRevision(input.tenantId, input.sourceCutoffAt)).startsWith('disabled:')) return null
    return waiting
  }

  async dispatch(candidate: ChatDiscoveryCandidate): Promise<AtomicUnitSourceDiscoveryDispatch> {
    const { row } = candidate
    // Keep the terminal identity, policy locks and admission together for this one turn only.
    if (!this.admission && !this.db.isTransaction) {
      return this.db.transaction().execute(trx => new ChatAtomicUnitSourceDiscoveryAdapter(trx).dispatch(candidate))
    }
    const admission = this.admission ?? createChatAtomicUnitMaterializationTrigger(
      this.db, createChatAtomicUnitSourceRegistrationService(this.db)
    )
    const result = await admission.dispatch({
      tenantId: row.tenant_id,
      threadId: row.thread_id,
      turnId: row.turn_id,
      runId: row.run_id,
      sessionId: row.session_id,
      userMessageId: row.user_message_id,
      finalMessageId: row.final_message_id,
      requestedByUserId: row.requested_by_user_id,
      discoveredCompletion: row.completed_at,
      ...(candidate.pendingGeneration ? { discoveryGeneration: candidate.pendingGeneration } : {}),
    })
    if (result.status === 'failed') {
      return { status: 'failed', idempotent: false, reason: result.reason }
    }
    // An unregistered source means admission never happened. Reporting it as `skipped` would
    // advance the cursor past work that was never admitted, so it is a failure for discovery.
    if (result.status === 'skipped' && result.reason === 'source_not_registered') {
      return { status: 'failed', idempotent: false, reason: result.reason }
    }
    if (result.status === 'skipped' && result.reason === 'source_generation_changed') {
      // Only the generation check can identify a superseded mark. A malformed run stays failed.
      return { status: 'skipped', idempotent: false, reason: result.reason }
    }
    if (candidate.pendingGeneration && !(result.status === 'skipped' && result.reason === 'capability_disabled')) {
      // Registration may itself refresh this message's ref in our transaction. A different
      // transaction's generation must survive, even when it committed during this dispatch.
      await sql`DELETE FROM public.chat_discovery_pending
        WHERE tenant_id = ${row.tenant_id}::uuid AND turn_id = ${row.turn_id}::uuid
          AND (generation = ${candidate.pendingGeneration}::uuid
            OR xmin = pg_current_xact_id_if_assigned()::xid)`.execute(this.db)
    }
    if (result.status === 'queued') {
      return { status: 'queued', idempotent: result.idempotent === true }
    }
    return { status: 'skipped', idempotent: false, reason: result.reason }
  }
}
