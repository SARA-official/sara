import { normalizeLegacyToolName } from '@sara/contracts'
import {
  createSubprocessAgentSession,
  correlateSubprocessSpawnStep,
  cancelSubprocessChildRun,
  cancelSubprocessChildSession,
  lockAgentSession,
  lockAgentSessionRun,
  getFencedAgentSessionStep,
  getSubprocessParentChatRun,
  getSubprocessParentPolicySession,
  getSubprocessParentEvidenceRun,
  lockSubprocessCancellationSession,
  lockSubprocessCancellationRun,
  isSubprocessParentLeaseAlive,
  getSubprocessParentStepIdentity,
  lockSubprocessHumanCancellationSession,
  lockSubprocessChildSessionForHumanCancellation,
  lockActiveSubprocessChildRun,
} from '../db/repositories/agentSession'
import { auditLogService } from '../services/logging/AuditLogService'
import { randomUUID } from 'node:crypto'

import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'
import { z } from 'zod'

import { getDatabase, type Database } from '../config/database'
import { getOrCreateUnassignedHatId } from '../services/hat-context'
import {
  SUBPROCESS_SPAWN_ACTION,
  SUBPROCESS_SPAWN_INTENT,
  SUBPROCESS_CANCEL_ACTION,
  SUBPROCESS_CANCEL_INTENT,
  subprocessBudgetSchema,
  subprocessDelegationEnvelopeSchema,
  rebuildSubprocessEnvelopeFromDispatchRow,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
  type SpawnSubprocessActionInput,
  type SubprocessAuthority,
  type SubprocessBudget,
} from '../ai-employees/canonical/subprocess/contracts'
import { DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS } from '../ai-employees/canonical/subprocess/policy'
import {
  getCanonicalAgentToolNamesForSource,
  type CanonicalAgentToolSourceScope,
} from '../ai-employees/canonical/tools/registry'
import {
  resolveAgentRuntimeSchemaReadiness,
  type AgentRuntimeSchemaReadiness,
} from '../ai-employees/canonical/runtime/schemaReadiness'
import { supersedeTerminalSubprocessTimerWakeCauses } from '../ai-employees/canonical/runtime/SessionWakeInbox'
// `SubprocessCancelRaceSnapshot` is defined in `subprocess/cancellation.ts` (the P12 module) and
// re-exported by the package barrel; `subprocessAuthority.ts` imports it the same way. It was not
// in `contracts.ts` when this file was interrupted mid-write.
import type { SubprocessCancelRaceSnapshot } from '../ai-employees/canonical/subprocess'
import {
  CoreEngineSubprocessAuthority,
  COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
  coreEngineSubprocessHumanCancelActionSchema,
  coreEngineSubprocessDispatchRecord,
  type CoreEngineSubprocessCancelAction,
  type CoreEngineSubprocessCancelCommand,
  type CoreEngineSubprocessHumanCancelCommand,
  type CoreEngineSubprocessHumanCancelAction,
  type CoreEngineSubprocessHumanCancellationSnapshot,
  type CoreEngineSubprocessHumanCancellationTransaction,
  type CoreEngineSubprocessHumanCancellationTransactionPort,
  type CoreEngineSubprocessHumanCancellationCommitOutcome,
  type CoreEngineSubprocessCancelIntent,
  type CoreEngineSubprocessCancellationCommitOutcome,
  type CoreEngineSubprocessCancellationFinalFence,
  type CoreEngineSubprocessCancellationSnapshot,
  type CoreEngineSubprocessCancellationTransaction,
  type CoreEngineSubprocessCancellationTransactionPort,
  type CoreEngineSubprocessDispatchRecord,
  type CoreEngineSubprocessParentSnapshot,
  type CoreEngineSubprocessSpawnCommand,
  type CoreEngineSubprocessSpawnIntent,
  type CoreEngineSubprocessSpawnPolicyEvidence,
  type CoreEngineSubprocessSpawnTransaction,
  type CoreEngineSubprocessSpawnTransactionPort,
  type PersistedCoreEngineSubprocessCancellation,
  type PersistedCoreEngineSubprocessHumanCancellation,
  type PersistedCoreEngineSubprocessSpawn,
} from './subprocessAuthority'

/**
 * Stable server-owned reference naming the subprocess spawn policy snapshot this authority
 * implements. It is the same identity the spawn policy evidence carries, so a persisted dispatch
 * names the exact policy decision that authorized it.
 */
export const SUBPROCESS_SPAWN_POLICY_SNAPSHOT_REF = 'core.agent_coordination.subprocess.spawn.v1'

/** Journal result_json wrapper for subprocess spawn actions; strict because persistence is untrusted. */
const persistedSpawnActionSchema = z
  .object({
    type: z.literal(SUBPROCESS_SPAWN_ACTION),
    envelope: subprocessDelegationEnvelopeSchema,
    idempotencyKey: z.string().min(1).max(256),
    correlationId: z.string().min(1).max(1_024),
  })
  .strict()

const spawnJournalResultSchema = z
  .object({
    subprocess_authority: z.object({ action: persistedSpawnActionSchema }).strict(),
  })
  .strict()

/**
 * Strict mirror of `coreEngineSubprocessCancelActionSchema` in `subprocessAuthority.ts` (which is
 * deliberately module-private there). The two schemas must stay field-for-field identical: this
 * one only guards the port's own terminal-winner derivation, while the authority re-validates the
 * full persisted replay itself.
 */
const cancellationReasonCodeMirrorSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-z][a-z0-9_.-]*$/)
const persistedCancellationActionMirrorSchema = z
  .object({
    type: z.literal(SUBPROCESS_CANCEL_ACTION),
    actionLogId: z.string().uuid(),
    idempotencyKey: z.string().regex(/^[a-f0-9]{64}$/),
    correlationId: z.string().min(1).max(1_024),
    commandFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    executionFence: z
      .object({
        tenantId: z.string().uuid(),
        ownerEmployeeId: z.string().uuid(),
        sessionId: z.string().uuid(),
        sessionVersion: z.number().int().nonnegative(),
        runId: z.string().uuid(),
        runLeaseOwner: z.string().min(1).max(256),
        runLeaseGeneration: z.number().int().positive(),
        stepId: z.string().uuid(),
        toolCallId: z.string().min(1).max(256),
      })
      .strict(),
    target: z
      .object({
        subprocessId: z.string().uuid(),
        expectedCancellationVersion: z.number().int().nonnegative(),
        nextCancellationVersion: z.number().int().positive(),
      })
      .strict(),
    cancellationState: z
      .object({
        resultId: z.string().uuid(),
        terminalStatus: z.literal('cancelled'),
        outboxState: z.literal('pending'),
        reasonCode: cancellationReasonCodeMirrorSchema,
        actionLogRef: z.string().regex(/^action_log:[0-9a-f-]{36}$/),
      })
      .strict(),
    contractAction: z
      .object({
        type: z.literal(SUBPROCESS_CANCEL_ACTION),
        tenantId: z.string().uuid(),
        ownerEmployeeId: z.string().uuid(),
        subprocessId: z.string().uuid(),
        reasonCode: cancellationReasonCodeMirrorSchema,
        expectedCancellationVersion: z.number().int().nonnegative(),
        idempotencyKey: z.string().regex(/^[a-f0-9]{64}$/),
        correlationId: z.string().min(1).max(1_024),
      })
      .strict(),
    policyEvidence: z
      .object({
        decision: z.literal('allow'),
        policy_key: z.literal('core.agent_coordination.subprocess.cancel.v1'),
        authority: z.literal('coreengine'),
        owner_employee_id: z.string().uuid(),
        parent_run_id: z.string().uuid(),
        target_scope: z.literal('same_employee_subprocess_only'),
        requester_run_employee_delegation_cascade: z.literal('forbidden'),
      })
      .strict(),
    runtimeAbort: z.literal('post_commit_deferred'),
  })
  .strict()

const cancellationJournalResultSchema = z
  .object({
    subprocess_authority: z.object({ action: z.unknown() }).strict(),
  })
  .strict()

function jsonValue<T>(value: T): RawBuilder<T> {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: JSON value is not serializable')
  }
  return sql<T>`${serialized}::jsonb`
}

/* ----------------------------------------------------------------------------------------------
 * Spawn port
 * -------------------------------------------------------------------------------------------- */

/**
 * Exact journal-backed replay lookup. The spawn journal row is written atomically with the
 * dispatch row and carries the full immutable action, so replay sees the byte-exact envelope
 * (including the original deadline string form) instead of a lossy timestamptz reconstruction.
 */
export async function findPersistedSubprocessSpawnInTransaction(
  trx: Transaction<Database>,
  tenantId: string,
  idempotencyKey: string
): Promise<PersistedCoreEngineSubprocessSpawn | null> {
  const row = await trx
    .selectFrom('action_log')
    .select(['id', 'result_json'])
    .where('tenant_id', '=', tenantId)
    .where('source', '=', 'agent')
    .where('idempotency_key', '=', idempotencyKey)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst()
  if (!row) return null
  const parsed = spawnJournalResultSchema.safeParse(row.result_json)
  if (!parsed.success) return null
  return {
    actionLogId: row.id,
    idempotencyKey,
    envelope: parsed.data.subprocess_authority.action.envelope,
  }
}

/**
 * Loads the immutable Hat pin from the exact spawn journal that owns this dispatch. Later cancel
 * journals must not silently switch scope if the parent Chat thread's Hat changes after spawn.
 */
async function loadPinnedSpawnHatIdInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    dispatchId: string
    rootSessionId: string
    ownerEmployeeId: string
    parentSessionId: string
    parentRunId: string
    parentStepId: string
    parentToolCallId: string
    childSessionId: string
    idempotencyKey: string
  }
): Promise<string | null> {
  const row = await trx
    .selectFrom('action_log')
    .select(['hat_id', 'result_json'])
    .where('tenant_id', '=', input.tenantId)
    .where('source', '=', 'agent')
    .where('actor_type', '=', 'agent')
    .where('actor_id', '=', input.ownerEmployeeId)
    .where('agent_id', '=', input.ownerEmployeeId)
    .where('idempotency_key', '=', input.idempotencyKey)
    .where('status', '=', 'success')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst()
  if (!row?.hat_id) return null

  const parsed = spawnJournalResultSchema.safeParse(row.result_json)
  if (!parsed.success) return null
  const spawnAction = parsed.data.subprocess_authority.action
  const envelope = spawnAction.envelope
  if (
    spawnAction.idempotencyKey !== input.idempotencyKey ||
    envelope.tenant_id !== input.tenantId ||
    envelope.owner_employee_id !== input.ownerEmployeeId ||
    envelope.idempotency_key !== input.idempotencyKey ||
    envelope.lineage.root_session_id !== input.rootSessionId ||
    envelope.lineage.dispatch_id !== input.dispatchId ||
    envelope.lineage.subprocess_id !== input.dispatchId ||
    envelope.lineage.parent_session_id !== input.parentSessionId ||
    envelope.lineage.parent_run_id !== input.parentRunId ||
    envelope.lineage.parent_step_id !== input.parentStepId ||
    envelope.lineage.parent_tool_call_id !== input.parentToolCallId ||
    envelope.lineage.child_session_id !== input.childSessionId
  ) {
    return null
  }

  const hat = await trx
    .selectFrom('hats')
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', row.hat_id)
    .executeTakeFirst()
  return hat?.id ?? null
}

/** Resolve the same tenant-scoped Hat order as canonical Chat writes for a persisted Chat run. */
async function resolveChatParentHatInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    sessionId: string
    agentId: string
    runId: string
    threadId: string
  }
): Promise<string | null> {
  const thread = await trx
    .selectFrom('chat_threads')
    .select(['id', 'owner_user_id', 'hat_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.threadId)
    .executeTakeFirst()
  if (!thread || !thread.owner_user_id) return null

  const run = await getSubprocessParentChatRun({ tenantId: input.tenantId, trx }, input.sessionId, input.runId)
  if (!run?.chat_turn_id || run.finished_at !== null) return null

  const turn = await trx
    .selectFrom('chat_turn')
    .select([
      'id',
      'thread_id',
      'requested_by_user_id',
      'agent_id',
      'agent_session_id',
      'active_run_id',
      'status',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', run.chat_turn_id)
    .executeTakeFirst()
  if (
    !turn ||
    turn.thread_id !== thread.id ||
    !turn.requested_by_user_id ||
    turn.requested_by_user_id !== thread.owner_user_id ||
    turn.agent_id !== input.agentId ||
    turn.agent_session_id !== input.sessionId ||
    turn.active_run_id !== input.runId ||
    turn.status !== 'running'
  ) {
    return null
  }

  if (thread.hat_id !== null) {
    const hat = await trx
      .selectFrom('hats')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', thread.hat_id)
      .executeTakeFirst()
    return hat?.id ?? null
  }
  return getOrCreateUnassignedHatId(trx, input.tenantId)
}

/**
 * The server-owned half of `CoreEngineSubprocessParentSnapshot`, loaded under the transaction's
 * row locks: session, run lease, step/tool-call identity, owning-employee hat, subprocess lineage
 * (root session and nesting probe), and the still-unterminated sibling reservations.
 *
 * Returns null when any required server-owned row is missing or no canonical hat can be resolved
 * from the owning employee or the session's Task.
 */
export async function loadSubprocessParentServerOwnedStateInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineSubprocessSpawnCommand
): Promise<
  | (Pick<
      CoreEngineSubprocessParentSnapshot,
      | 'tenantId'
      | 'ownerEmployeeId'
      | 'rootSessionId'
      | 'parentSessionId'
      | 'parentSessionVersion'
      | 'parentRunId'
      | 'parentRunLeaseOwner'
      | 'parentRunLeaseGeneration'
      | 'parentRunLeaseExpiresAt'
      | 'parentRunFinishedAt'
      | 'parentStepId'
      | 'parentToolCallId'
      | 'parentSubprocessId'
      | 'ownerHatId'
      | 'parentAgentLoopVersion'
      | 'parentPolicyId'
      | 'parentModelId'
    > & {
      activeSiblingReservedBudget: SubprocessBudget
      activeSiblingCount: number
    })
  | null
> {
  // The owning session is the canonical serialization lock for this business mutation.
  const session = await lockAgentSession({ tenantId: command.tenantId, trx }, command.sessionId)
  if (!session) return null

  const run = await lockAgentSessionRun({ tenantId: command.tenantId, trx }, command.sessionId, command.runId)
  if (!run) return null

  const step = await getFencedAgentSessionStep({ tenantId: command.tenantId, trx }, command.runId, command.stepId)
  if (!step) return null

  const agent = await trx
    .selectFrom('agent')
    .select(['hat_id'])
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', session.agent_id)
    .executeTakeFirst()
  if (!agent) return null
  let ownerHatId: string | null
  if (session.session_type === 'chat' || session.source_entity_type === 'chat_thread') {
    if (session.session_type !== 'chat' || session.source_entity_type !== 'chat_thread') return null
    ownerHatId = await resolveChatParentHatInTransaction(trx, {
      tenantId: command.tenantId,
      sessionId: session.id,
      agentId: session.agent_id,
      runId: run.id,
      threadId: session.source_entity_id,
    })
  } else {
    ownerHatId = agent.hat_id
  }
  if (ownerHatId === null && session.source_entity_type === 'task') {
    const task = await trx
      .selectFrom('task')
      .select('hat_id')
      .where('tenant_id', '=', command.tenantId)
      .where('id', '=', session.source_entity_id)
      .where('assigned_agent_id', '=', session.agent_id)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    ownerHatId = task?.hat_id ?? null
  }
  if (ownerHatId === null) return null

  // Subprocess lineage: a session that is itself a dispatch child carries its root and its own
  // subprocess identity; every other session is a root. Nesting is rejected later by policy, but
  // the snapshot must report the server-owned truth so the authority can reject it typed.
  const parentDispatch = await trx
    .selectFrom('agent_subprocess_dispatch')
    .select(['id', 'root_session_id'])
    .where('tenant_id', '=', command.tenantId)
    .where('child_session_id', '=', command.sessionId)
    .executeTakeFirst()

  // Active sibling reservations are every dispatch of this parent session that still has no
  // terminal result row, regardless of which run created them: budget accounting must never
  // under-count a live reservation.
  const siblingRows = await trx
    .selectFrom('agent_subprocess_dispatch as dispatch')
    .leftJoin('agent_subprocess_result as terminal', (join) =>
      join
        .onRef('terminal.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('terminal.subprocess_id', '=', 'dispatch.id')
    )
    .select(['dispatch.budget_reserved_json'])
    .where('dispatch.tenant_id', '=', command.tenantId)
    .where('dispatch.parent_session_id', '=', command.sessionId)
    .where('terminal.id', 'is', null)
    .execute()

  const activeSiblingReservedBudget: SubprocessBudget = {
    input_tokens: 0,
    output_tokens: 0,
    tool_calls: 0,
    cost_micros: 0,
  }
  for (const sibling of siblingRows) {
    const reserved = subprocessBudgetSchema.safeParse(sibling.budget_reserved_json)
    if (!reserved.success) return null
    activeSiblingReservedBudget.input_tokens += reserved.data.input_tokens
    activeSiblingReservedBudget.output_tokens += reserved.data.output_tokens
    activeSiblingReservedBudget.tool_calls += reserved.data.tool_calls
    activeSiblingReservedBudget.cost_micros += reserved.data.cost_micros
  }

  return {
    tenantId: session.tenant_id,
    ownerEmployeeId: session.agent_id,
    rootSessionId: parentDispatch?.root_session_id ?? session.id,
    parentSessionId: session.id,
    parentSessionVersion: session.session_version,
    parentRunId: run.id,
    parentRunLeaseOwner: run.lease_owner ?? '',
    // `agent_session_run.lease_generation` is `bigint` in Postgres; node-postgres returns bigint
    // columns as strings by default, so a `typeof value === 'number'` guard here would silently
    // read every real lease generation as 0 and desynchronize the exact-generation fence this
    // value exists to enforce. `Number(...)` is the convention used for this same column
    // elsewhere (`runtime/RunLeaseService.ts`, `runtime/loop.ts`, `runtime/CommandInbox.ts`).
    parentRunLeaseGeneration: Number(run.lease_generation),
    parentRunLeaseExpiresAt: run.lease_expires_at ? run.lease_expires_at.toISOString() : '',
    parentRunFinishedAt: run.finished_at ? run.finished_at.toISOString() : null,
    parentStepId: step.id,
    parentToolCallId: step.tool_call_id,
    parentSubprocessId: parentDispatch?.id ?? null,
    ownerHatId,
    parentAgentLoopVersion: session.agent_loop_version,
    parentPolicyId: session.policy_id,
    parentModelId: session.model_id,
    activeSiblingReservedBudget,
    activeSiblingCount: siblingRows.length,
  }
}

/**
 * Ref type every parent-visible context ref carries. One stable literal rather than the block's own
 * `block_type`: the task prompt renders `id` and `generation` of each `agent_session_context_block`
 * (`sources/task/prompt.ts` `renderContextBlock`), so a model can name exactly this triple back,
 * and `validateSubprocessPolicy` compares `{ref_type, ref_id, version_ref}` byte-for-byte.
 */
export const SUBPROCESS_PARENT_CONTEXT_REF_TYPE = 'session_context_block'

/**
 * Upper bound on the parent-visible context refs the snapshot enumerates. Matches the 256-element
 * cap `subprocessDelegationEnvelopeSchema` puts on `context_refs`, so a subprocess can never name a
 * ref the snapshot could not have listed for length reasons alone.
 */
const SUBPROCESS_PARENT_CONTEXT_REF_LIMIT = 256

/** Relation carrying the governed subprocess budget authority; probed before it is read. */
const SUBPROCESS_BUDGET_POLICY_RELATION = 'public.agent_subprocess_budget_policy'

const ZERO_SUBPROCESS_BUDGET: SubprocessBudget = {
  input_tokens: 0,
  output_tokens: 0,
  tool_calls: 0,
  cost_micros: 0,
}

/**
 * The parent session's own tool surface, narrowed by its `ai_policy` row.
 *
 * Both halves are server-owned: the scoped registry list is what the parent's own run may call
 * (`tools/registry.ts` `scopeMap`), and `ai_policy.allowed_tools` narrows it exactly the way
 * `middleware/resolveTools.ts` `getAgentAllowedTools` already does in production — an empty list or
 * `'*'` means "not narrowed", any other list is an allowlist. `denied_tools` is the complement, so
 * a reader of a persisted dispatch sees what the parent could not delegate, not just what it could.
 *
 * `data_scopes` names the `ai_policy.data_scope` families that actually carry at least one id;
 * `agent-policy.ts` `canAccessData` treats an absent or empty family as denial, so an empty family
 * must not become a delegable scope. `write_scopes` is empty on purpose: no applied table carries a
 * server-owned write-scope grant for a session, and the policy validator rejects any subprocess
 * that asks for one. That is fail-closed, not a placeholder.
 */
export function deriveSubprocessParentAuthority(input: {
  sourceScope: CanonicalAgentToolSourceScope
  policyAllowedTools: unknown
  policyDataScope: unknown
}): SubprocessAuthority {
  const scopedTools = getCanonicalAgentToolNamesForSource(input.sourceScope).map(String)
  const policyAllowList = Array.isArray(input.policyAllowedTools)
    ? input.policyAllowedTools.map(String)
    : []
  const narrowed =
    policyAllowList.length === 0 || policyAllowList.includes('*')
      ? scopedTools
      : scopedTools.filter((tool) => policyAllowList.includes(tool))
  const allowed = new Set(narrowed)

  const dataScope =
    input.policyDataScope && typeof input.policyDataScope === 'object'
      ? (input.policyDataScope as Record<string, unknown>)
      : {}
  const dataScopes = Object.keys(dataScope)
    .filter((family) => Array.isArray(dataScope[family]) && (dataScope[family] as unknown[]).length)
    .sort()

  return {
    allowed_tools: [...allowed],
    denied_tools: scopedTools.filter((tool) => !allowed.has(tool)),
    data_scopes: dataScopes,
    write_scopes: [],
  }
}

/**
 * Picks the governed budget row that applies to one tenant: the tenant's own row when it has one,
 * the platform row otherwise.
 *
 * `enabled` is read AFTER the most specific row has won, never as part of the selection. Selecting
 * only enabled rows would make a disabled tenant row fall through to the platform default — the
 * exact opposite of a per-tenant stop switch, and silently so. A disabled winner returns null and
 * the spawn fails closed.
 */
export function resolveSubprocessBudgetPolicy<
  TRow extends { scope: 'platform' | 'tenant'; tenant_id: string | null; enabled: boolean },
>(candidates: readonly TRow[], tenantId: string): TRow | null {
  const winner =
    candidates.find((row) => row.scope === 'tenant' && row.tenant_id === tenantId) ??
    candidates.find((row) => row.scope === 'platform') ??
    null
  return winner?.enabled ? winner : null
}

/** `agent_session.session_type` values that map onto a canonical tool surface. */
function resolveSubprocessParentSourceScope(
  sessionType: string
): CanonicalAgentToolSourceScope | null {
  return sessionType === 'task' || sessionType === 'chore' || sessionType === 'chat'
    ? sessionType
    : null
}

/**
 * Governed policy, context and budget half of the parent snapshot, read inside the spawn
 * transaction after `loadSubprocessParentServerOwnedStateInTransaction` has taken the session lock.
 *
 * Every field is server-owned and none is fabricated:
 *
 * - `parentAuthority` — `deriveSubprocessParentAuthority` over the parent session's own canonical
 *   tool scope and its `ai_policy` row.
 * - `parentContextRefs` — the parent session's `agent_session_context_block` rows, the same rows the
 *   parent's prompt renders. `parentEvidenceRefs` is empty because no applied relation enumerates
 *   session-visible evidence in the `{ref_type, ref_id, version_ref}` shape; a subprocess naming an
 *   evidence ref is therefore rejected as scope widening rather than granted an unbacked claim.
 * - `policyBudgetCeiling` / `parentPreReservationRemainingBudget` — `agent_subprocess_budget_policy`
 *   (a tenant row wins over the platform row, and a disabled winner stops spawns for that tenant
 *   rather than falling back), with the pool reduced by what this parent
 *   session's already-terminal dispatches reserved. Active siblings are NOT subtracted here: the
 *   authority deducts `activeSiblingReservedBudget`, computed from live dispatch rows, when it
 *   narrows the envelope, and subtracting them twice would shrink every concurrent spawn.
 *
 * Returns null — fail closed, no fabricated value — when the relation is not applied, when no
 * enabled policy row resolves, when the session type has no canonical tool surface, or when a
 * persisted budget fails its schema.
 */
export async function loadSubprocessParentPolicyBudgetStateInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineSubprocessSpawnCommand
): Promise<{
  parentAuthority: CoreEngineSubprocessParentSnapshot['parentAuthority']
  parentContextRefs: CoreEngineSubprocessParentSnapshot['parentContextRefs']
  parentEvidenceRefs: CoreEngineSubprocessParentSnapshot['parentEvidenceRefs']
  evidenceResearchParentBinding: NonNullable<
    CoreEngineSubprocessParentSnapshot['evidenceResearchParentBinding']
  > | null
  parentPreReservationRemainingBudget: SubprocessBudget
  policyBudgetCeiling: SubprocessBudget
} | null> {
  // `to_regclass` rather than a plain select: the migration is not applied by CD, and a query
  // against a missing relation would abort the surrounding transaction instead of failing closed.
  // Same probe shape as `getMemoryFirewallReadiness` in `toolbroker/runtime.ts`.
  const relationProbe = await sql<{ relation: string | null }>`
    SELECT to_regclass(${SUBPROCESS_BUDGET_POLICY_RELATION})::text AS relation
  `.execute(trx)
  if (!relationProbe.rows[0]?.relation) return null

  const session = await getSubprocessParentPolicySession({ tenantId: command.tenantId, trx }, command.sessionId)
  if (!session) return null

  const sourceScope = resolveSubprocessParentSourceScope(session.session_type)
  if (!sourceScope) return null

  const policy = session.policy_id
    ? ((await trx
        .selectFrom('ai_policy')
        .select(['allowed_tools', 'data_scope'])
        .where('tenant_id', '=', command.tenantId)
        .where('id', '=', session.policy_id)
        .executeTakeFirst()) ?? null)
    : null

  const parentAuthority = deriveSubprocessParentAuthority({
    sourceScope,
    policyAllowedTools: policy?.allowed_tools ?? null,
    policyDataScope: policy?.data_scope ?? null,
  })

  // A Research-child selector is available only when this exact parent run was an authenticated
  // Chat turn whose pinned semantic Broker snapshot included the exact capability. The turn is
  // read from the run's persisted chat_turn_id; none of these references can come from the model.
  let evidenceResearchParentBinding: {
    sourceChatTurnId: string
    requestedByUserId: string
    capabilityGraphSnapshotId: string
  } | null = null
  if (
    session.session_type === 'chat' &&
    session.source_entity_type === 'chat_thread' &&
    session.source_entity_id &&
    parentAuthority.allowed_tools.some(tool => normalizeLegacyToolName(tool) === 'evidence_research_start')
  ) {
    const parentRun = await getSubprocessParentEvidenceRun({ tenantId: command.tenantId, trx }, session.id, command.runId)
    const turn = parentRun?.chat_turn_id
      ? await trx
          .selectFrom('chat_turn')
          .select([
            'id',
            'tenant_id',
            'thread_id',
            'requested_by_user_id',
            'agent_id',
            'agent_session_id',
            'active_run_id',
            'status',
          ])
          .where('tenant_id', '=', command.tenantId)
          .where('id', '=', parentRun.chat_turn_id)
          .forNoKeyUpdate()
          .executeTakeFirst()
      : null
    const runScope = parentRun?.tool_scope_snapshot_json
    const runScopeRecord =
      runScope && typeof runScope === 'object' && !Array.isArray(runScope)
        ? (runScope as Record<string, unknown>)
        : null
    const semanticSurface = runScopeRecord?.semantic_broker_surface
    const semanticSurfaceRecord =
      semanticSurface && typeof semanticSurface === 'object' && !Array.isArray(semanticSurface)
        ? (semanticSurface as Record<string, unknown>)
        : null
    const capabilityGraphSnapshotId = semanticSurfaceRecord?.capability_graph_snapshot_id
    const capabilityRefs = semanticSurfaceRecord?.capability_refs
    const hasPinnedEvidenceCapability =
      Array.isArray(capabilityRefs) &&
      capabilityRefs.some(
        (ref) =>
          ref &&
          typeof ref === 'object' &&
          !Array.isArray(ref) &&
          (ref as Record<string, unknown>).id === 'workspace.evidence-research' &&
          (ref as Record<string, unknown>).version === '2.0.0'
      )
    if (
      parentRun &&
      !parentRun.finished_at &&
      parentRun.chat_turn_id &&
      turn &&
      turn.id === parentRun.chat_turn_id &&
      turn.tenant_id === command.tenantId &&
      turn.thread_id === session.source_entity_id &&
      turn.agent_id === session.agent_id &&
      turn.agent_session_id === session.id &&
      turn.active_run_id === command.runId &&
      turn.status === 'running' &&
      turn.requested_by_user_id &&
      typeof capabilityGraphSnapshotId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        capabilityGraphSnapshotId
      ) &&
      hasPinnedEvidenceCapability
    ) {
      evidenceResearchParentBinding = {
        sourceChatTurnId: turn.id,
        requestedByUserId: turn.requested_by_user_id,
        capabilityGraphSnapshotId,
      }
    }
  }

  const budgetPolicyCandidates = await trx
    .selectFrom('agent_subprocess_budget_policy')
    .selectAll()
    .where((eb) =>
      eb.or([
        eb.and([eb('scope', '=', 'tenant'), eb('tenant_id', '=', command.tenantId)]),
        eb('scope', '=', 'platform'),
      ])
    )
    .execute()
  const budgetPolicy = resolveSubprocessBudgetPolicy(budgetPolicyCandidates, command.tenantId)
  if (!budgetPolicy) return null

  const policyBudgetCeiling: SubprocessBudget = {
    input_tokens: budgetPolicy.per_subprocess_input_tokens,
    output_tokens: budgetPolicy.per_subprocess_output_tokens,
    tool_calls: budgetPolicy.per_subprocess_tool_calls,
    cost_micros: budgetPolicy.per_subprocess_cost_micros,
  }

  // Terminal dispatches are the complement of the authority's active-sibling set: a dispatch with a
  // result row no longer holds a live reservation, so its reserved budget is spent, not reserved.
  // Charging the full reservation rather than measured usage is deliberately conservative — no
  // applied relation settles actual subprocess consumption yet, and over-charging can only refuse a
  // spawn, never authorize one.
  const terminalRows = await trx
    .selectFrom('agent_subprocess_dispatch as dispatch')
    .innerJoin('agent_subprocess_result as terminal', (join) =>
      join
        .onRef('terminal.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('terminal.subprocess_id', '=', 'dispatch.id')
    )
    .select(['dispatch.budget_reserved_json'])
    .where('dispatch.tenant_id', '=', command.tenantId)
    .where('dispatch.parent_session_id', '=', command.sessionId)
    .execute()

  const spent: SubprocessBudget = { ...ZERO_SUBPROCESS_BUDGET }
  for (const row of terminalRows) {
    const reserved = subprocessBudgetSchema.safeParse(row.budget_reserved_json)
    if (!reserved.success) return null
    spent.input_tokens += reserved.data.input_tokens
    spent.output_tokens += reserved.data.output_tokens
    spent.tool_calls += reserved.data.tool_calls
    spent.cost_micros += reserved.data.cost_micros
  }

  const parentPreReservationRemainingBudget: SubprocessBudget = {
    input_tokens: Math.max(0, budgetPolicy.parent_session_input_tokens - spent.input_tokens),
    output_tokens: Math.max(0, budgetPolicy.parent_session_output_tokens - spent.output_tokens),
    tool_calls: Math.max(0, budgetPolicy.parent_session_tool_calls - spent.tool_calls),
    cost_micros: Math.max(0, budgetPolicy.parent_session_cost_micros - spent.cost_micros),
  }

  const contextBlocks = await trx
    .selectFrom('agent_session_context_block')
    .select(['id', 'generation'])
    .where('tenant_id', '=', command.tenantId)
    .where('session_id', '=', command.sessionId)
    // Only the next start of the chat itself may take over the conversation as it was sent, after its own check. The
    // pieces of a running turn are gone when it ends.
    .where('block_type', 'not in', ['chat_sent_conversation', 'chat_sent_piece'])
    .orderBy('generation', 'desc')
    .orderBy('created_at', 'desc')
    .limit(SUBPROCESS_PARENT_CONTEXT_REF_LIMIT)
    .execute()

  const childBindingRefs = evidenceResearchParentBinding
    ? [
        EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
        {
          ref_type: EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
          ref_id: evidenceResearchParentBinding.sourceChatTurnId,
        },
        {
          ref_type: EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
          ref_id: evidenceResearchParentBinding.capabilityGraphSnapshotId,
        },
      ]
    : []

  return {
    parentAuthority,
    parentContextRefs: [
      ...contextBlocks.map((block) => ({
        ref_type: SUBPROCESS_PARENT_CONTEXT_REF_TYPE,
        ref_id: block.id,
        version_ref: `generation:${block.generation}`,
      })),
      ...childBindingRefs,
    ],
    parentEvidenceRefs: [],
    evidenceResearchParentBinding,
    parentPreReservationRemainingBudget,
    policyBudgetCeiling,
  }
}

/**
 * Loads and fences the authoritative parent snapshot inside the spawn transaction. Returns null
 * when any required server-owned state — including the policy/budget seam — is unavailable; the
 * authority maps that to its typed state-conflict rejection without writing anything.
 */
export async function loadSubprocessParentSnapshotInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineSubprocessSpawnCommand
): Promise<CoreEngineSubprocessParentSnapshot | null> {
  // Server-owned state first: it takes the `FOR UPDATE` session and run locks that serialize
  // concurrent spawns, so the budget read below sees one consistent reservation picture.
  const serverOwned = await loadSubprocessParentServerOwnedStateInTransaction(trx, command)
  if (!serverOwned) return null
  const policyBudgetState = await loadSubprocessParentPolicyBudgetStateInTransaction(trx, command)
  if (!policyBudgetState) return null
  return {
    ...serverOwned,
    maxActiveSiblings: DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS,
    policySnapshotRef: SUBPROCESS_SPAWN_POLICY_SNAPSHOT_REF,
    parentAuthority: policyBudgetState.parentAuthority,
    parentContextRefs: policyBudgetState.parentContextRefs,
    parentEvidenceRefs: policyBudgetState.parentEvidenceRefs,
    evidenceResearchParentBinding: policyBudgetState.evidenceResearchParentBinding,
    parentPreReservationRemainingBudget: policyBudgetState.parentPreReservationRemainingBudget,
    policyBudgetCeiling: policyBudgetState.policyBudgetCeiling,
  }
}

/**
 * Canonical child-session factory: the one writer that creates a child canonical session bound to
 * subprocess lineage. The row follows the exact applied `agent_session` creation shape
 * (`services/AgentSessionService.ts:2587`, `canonical/runtime/loop.ts:1770`) with only
 * server-owned values: the child id and lineage come from the authority-generated envelope, the
 * source entity binding follows the P11 rehearsal child-session shape
 * (`subprocess/resultPersistence.integration.test.ts` seedDispatch), and policy/model/loop values
 * are inherited from the fenced parent snapshot — never from the model payload.
 */
export async function createSubprocessChildSessionInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    childSessionId: string
    ownerEmployeeId: string
    dispatchId: string
    agentLoopVersion: string
    policyId: string | null
    modelId: string | null
    now: Date
  }
): Promise<void> {
  const created = await createSubprocessAgentSession({ tenantId: input.tenantId, trx }, input)
  if (!created) {
    throw new Error('SUBPROCESS_CHILD_SESSION_CREATE_FAILED')
  }
}

export interface PersistSubprocessSpawnInTransactionInput {
  actionLogId: string
  intent: CoreEngineSubprocessSpawnIntent
  action: SpawnSubprocessActionInput
  snapshot: CoreEngineSubprocessParentSnapshot
  policyEvidence: CoreEngineSubprocessSpawnPolicyEvidence
}

/**
 * One atomic write: isolated child canonical session + immutable dispatch row + CoreEngine
 * action_log journal + exact parent step journal correlation. Throws on any fence loss so the
 * surrounding transaction rolls back without partial state.
 */
export async function persistSubprocessSpawnInTransaction(
  trx: Transaction<Database>,
  input: PersistSubprocessSpawnInTransactionInput
): Promise<void> {
  const command = input.intent.command
  const record: CoreEngineSubprocessDispatchRecord = coreEngineSubprocessDispatchRecord(
    input.action
  )
  // The adapter re-fences the record against the command it is about to persist; the envelope was
  // built by the authority, but persistence never trusts upstream identity claims.
  if (
    record.tenant_id !== command.tenantId ||
    record.owner_employee_id !== command.ownerEmployeeId ||
    record.parent_session_id !== command.sessionId ||
    record.parent_run_id !== command.runId ||
    record.parent_step_id !== command.stepId ||
    record.parent_tool_call_id !== command.toolCallId ||
    record.idempotency_key !== input.action.idempotencyKey ||
    record.child_session_id === command.sessionId
  ) {
    throw new Error('SUBPROCESS_SPAWN_FENCE_MISMATCH')
  }
  const now = new Date()

  await createSubprocessChildSessionInTransaction(trx, {
    tenantId: record.tenant_id,
    childSessionId: record.child_session_id,
    ownerEmployeeId: record.owner_employee_id,
    dispatchId: record.id,
    agentLoopVersion: input.snapshot.parentAgentLoopVersion,
    policyId: input.snapshot.parentPolicyId,
    modelId: input.snapshot.parentModelId,
    now,
  })

  await trx
    .insertInto('agent_subprocess_dispatch')
    .values({
      id: record.id,
      tenant_id: record.tenant_id,
      owner_employee_id: record.owner_employee_id,
      root_session_id: record.root_session_id,
      parent_session_id: record.parent_session_id,
      parent_run_id: record.parent_run_id,
      parent_step_id: record.parent_step_id,
      parent_tool_call_id: record.parent_tool_call_id,
      child_session_id: record.child_session_id,
      objective: record.objective,
      expected_output_schema_json: jsonValue(record.expected_output_schema_json),
      context_refs_json: jsonValue(record.context_refs_json),
      evidence_refs_json: jsonValue(record.evidence_refs_json),
      allowed_tools_json: jsonValue(record.allowed_tools_json),
      denied_tools_json: jsonValue(record.denied_tools_json),
      write_scope_json: jsonValue(record.write_scope_json),
      budget_reserved_json: jsonValue(record.budget_reserved_json),
      policy_snapshot_ref: record.policy_snapshot_ref,
      idempotency_key: record.idempotency_key,
      deadline_at: record.deadline_at,
    })
    .execute()

  await auditLogService.logPrincipalMailProvenance(trx, {
    tenantId: record.tenant_id, tableName: 'agent_subprocess_dispatch', recordPk: record.id,
  })

  await trx
    .insertInto('action_log')
    .values({
      id: input.actionLogId,
      tenant_id: record.tenant_id,
      hat_id: input.snapshot.ownerHatId,
      agent_id: record.owner_employee_id,
      agent_loop_version: input.snapshot.parentAgentLoopVersion,
      trace_id: randomUUID(),
      source: 'agent',
      actor_type: 'agent',
      actor_id: record.owner_employee_id,
      injection_hash: null,
      tool_schema_hash: null,
      idempotency_key: record.idempotency_key,
      intent_json: { intent: SUBPROCESS_SPAWN_INTENT, command },
      plan_json: { action: SUBPROCESS_SPAWN_ACTION, policy_evidence: input.policyEvidence },
      result_json: { subprocess_authority: { action: input.action } },
      status: 'success',
      approval_state: 'none',
      approved_by: null,
      approved_at: null,
      approval_comment: null,
      error: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  // Exact parent step journal correlation: the write-ahead step row is bound to this journal entry
  // under the same unfinished exact-lease predicate the durable step contract uses
  // (`canonical/runtime/stepRecovery.ts` writeStepRow/settleStepRecord).
  const correlatedStep = await correlateSubprocessSpawnStep(
    { tenantId: record.tenant_id, trx },
    {
      actionLogId: input.actionLogId, idempotencyKey: record.idempotency_key,
      runId: record.parent_run_id, stepId: record.parent_step_id,
      toolCallId: record.parent_tool_call_id,
      leaseOwner: command.runLeaseOwner, leaseGeneration: command.runLeaseGeneration, now,
    },
  )
  if (!correlatedStep) {
    throw new Error('SUBPROCESS_SPAWN_STEP_FENCE_MISMATCH')
  }
}

/** Kysely-backed spawn transaction port bound to one database handle. */
export class CoreEngineSubprocessSpawnPersistencePort implements CoreEngineSubprocessSpawnTransactionPort {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /**
   * Read-only census of the schema this port would write to, consulted by
   * `CoreEngineSubprocessAuthority.execute` before it enters `transaction()`.
   *
   * `resolveAgentRuntimeSchemaReadiness` covers both failure classes this path carries, not only the
   * obvious one: `agent_subprocess_dispatch` / `agent_subprocess_result` are absent RELATIONS
   * (Postgres `42P01`), while `agent_session_run.lease_owner` / `.lease_generation` /
   * `.lease_expires_at` and `agent_session_step.core_engine_idempotency_key` are absent COLUMNS on
   * otherwise-live tables (`42703`). Its required-column map
   * (`ai-employees/canonical/runtime/schemaReadiness.ts:15-83`) lists both, and a missing relation
   * yields no rows for any of its columns, so a single census catches both classes.
   *
   * It never throws: the authority's fail-closed contract wants a resolved "not ready" rather than
   * an escaping exception, and `resolveAgentRuntimeSchemaReadiness` already converts an inspection
   * failure into `reason: 'schema_inspection_failed'`.
   */
  resolveSchemaReadiness(): Promise<AgentRuntimeSchemaReadiness> {
    return resolveAgentRuntimeSchemaReadiness({ db: this.db })
  }

  transaction<T>(operation: (trx: CoreEngineSubprocessSpawnTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction().execute((trx) =>
      operation({
        findPersistedSpawn: (tenantId, idempotencyKey) =>
          findPersistedSubprocessSpawnInTransaction(trx, tenantId, idempotencyKey),
        loadParentSnapshot: (command) => loadSubprocessParentSnapshotInTransaction(trx, command),
        persistSpawn: (input) => persistSubprocessSpawnInTransaction(trx, input),
      })
    )
  }
}

/* ----------------------------------------------------------------------------------------------
 * Cancellation port
 * -------------------------------------------------------------------------------------------- */

// The pure dispatch-row -> envelope mapping lives with the envelope contract so the canonical
// result owner can derive the same server-owned envelope without importing CoreEngine.
export { rebuildSubprocessEnvelopeFromDispatchRow }

/**
 * Terminal-winner race state for one subprocess: none committed, a result won, or a cancellation
 * won. A committed cancellation is identified through its journal row, because the result table
 * carries no cancellation version or idempotency columns of its own.
 */
export async function loadSubprocessTerminalRaceStateInTransaction(
  trx: Transaction<Database>,
  tenantId: string,
  subprocessId: string
): Promise<SubprocessCancelRaceSnapshot | null> {
  const terminalRow = await trx
    .selectFrom('agent_subprocess_result')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('subprocess_id', '=', subprocessId)
    .forUpdate()
    .executeTakeFirst()
  if (!terminalRow) {
    return { terminalCommit: 'none', cancellationVersion: 0 }
  }
  if (terminalRow.terminal_status !== 'cancelled') {
    return { terminalCommit: 'result', cancellationVersion: 0, resultId: terminalRow.id }
  }
  const journalRow = await trx
    .selectFrom('action_log')
    .select(['id', 'source', 'result_json'])
    .where('tenant_id', '=', tenantId)
    .where('source', 'in', ['agent', 'ui'])
    .where(
      sql<string>`result_json->'subprocess_authority'->'action'->'cancellationState'->>'resultId'`,
      '=',
      terminalRow.id
    )
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst()
  if (!journalRow) return null
  const parsed = cancellationJournalResultSchema.safeParse(journalRow.result_json)
  if (!parsed.success) return null
  if (journalRow.source === 'ui') {
    const humanAction = coreEngineSubprocessHumanCancelActionSchema.safeParse(
      parsed.data.subprocess_authority.action
    )
    if (
      !humanAction.success ||
      humanAction.data.cancellationState.resultId !== terminalRow.id ||
      humanAction.data.target.tenantId !== tenantId ||
      humanAction.data.target.subprocessId !== subprocessId ||
      humanAction.data.target.nextCancellationVersion !==
        humanAction.data.target.expectedCancellationVersion + 1
    ) {
      return null
    }
    return {
      terminalCommit: 'cancellation',
      cancellationVersion: humanAction.data.target.nextCancellationVersion,
      cancellationIdempotencyKey: humanAction.data.idempotencyKey,
    }
  }
  if (journalRow.source !== 'agent') return null
  const action = persistedCancellationActionMirrorSchema.safeParse(
    parsed.data.subprocess_authority.action
  )
  if (!action.success || action.data.cancellationState.resultId !== terminalRow.id) return null
  return {
    terminalCommit: 'cancellation',
    cancellationVersion: action.data.target.nextCancellationVersion,
    cancellationIdempotencyKey: action.data.idempotencyKey,
  }
}

/**
 * Exact journal-backed cancellation replay lookup, scoped by tenant, owner, and the canonical
 * idempotency key. The full persisted action is returned for the authority's strict replay
 * validation; a malformed journal row fails closed as "no replay".
 */
export async function findPersistedSubprocessCancellationInTransaction(
  trx: Transaction<Database>,
  input: { tenantId: string; ownerEmployeeId: string; idempotencyKey: string }
): Promise<PersistedCoreEngineSubprocessCancellation | null> {
  const row = await trx
    .selectFrom('action_log')
    .select(['id', 'result_json'])
    .where('tenant_id', '=', input.tenantId)
    .where('source', '=', 'agent')
    .where('idempotency_key', '=', input.idempotencyKey)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst()
  if (!row) return null
  const parsed = cancellationJournalResultSchema.safeParse(row.result_json)
  if (!parsed.success) return null
  const fenced = z
    .object({ executionFence: z.object({ ownerEmployeeId: z.string() }).passthrough() })
    .safeParse(parsed.data.subprocess_authority.action)
  if (!fenced.success || fenced.data.executionFence.ownerEmployeeId !== input.ownerEmployeeId) {
    return null
  }
  return { actionLogId: row.id, action: parsed.data.subprocess_authority.action }
}

/**
 * Loads the server-owned cancellation snapshot inside the cancellation transaction: immutable
 * dispatch envelope, fenced parent session/run/step state (row-locked), and the terminal-winner
 * race state. Returns null when any required row is missing or fails strict parsing.
 */
export async function loadSubprocessCancellationSnapshotInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineSubprocessCancelCommand
): Promise<CoreEngineSubprocessCancellationSnapshot | null> {
  const dispatchRow = await trx
    .selectFrom('agent_subprocess_dispatch')
    .selectAll()
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', command.subprocessId)
    .executeTakeFirst()
  if (!dispatchRow) return null
  const dispatch = rebuildSubprocessEnvelopeFromDispatchRow(dispatchRow)
  if (!dispatch) return null

  const session = await lockAgentSession({ tenantId: command.tenantId, trx }, command.sessionId)
  if (!session) return null
  // The cancellation snapshot's contract pins `parentAgentLoopVersion` to the literal 'canonical'
  // (unlike the spawn snapshot, which accepts any string): `validateCancellationFence` would reject
  // any other value anyway, so failing closed here — before persistence work, not after — both
  // narrows the type and matches the authority's own fence one step earlier.
  if (session.agent_loop_version !== 'canonical') return null

  const run = await lockAgentSessionRun({ tenantId: command.tenantId, trx }, command.sessionId, command.runId)
  if (!run) return null

  const step = await getFencedAgentSessionStep({ tenantId: command.tenantId, trx }, command.runId, command.stepId)
  if (!step) return null

  const terminal = await loadSubprocessTerminalRaceStateInTransaction(
    trx,
    command.tenantId,
    command.subprocessId
  )
  if (!terminal) return null

  const ownerHatId = await loadPinnedSpawnHatIdInTransaction(trx, {
    tenantId: dispatchRow.tenant_id,
    dispatchId: dispatchRow.id,
    rootSessionId: dispatchRow.root_session_id,
    ownerEmployeeId: dispatchRow.owner_employee_id,
    parentSessionId: dispatchRow.parent_session_id,
    parentRunId: dispatchRow.parent_run_id,
    parentStepId: dispatchRow.parent_step_id,
    parentToolCallId: dispatchRow.parent_tool_call_id,
    childSessionId: dispatchRow.child_session_id,
    idempotencyKey: dispatchRow.idempotency_key,
  })

  return {
    dispatch,
    tenantId: dispatchRow.tenant_id,
    ownerEmployeeId: dispatchRow.owner_employee_id,
    parentSessionId: session.id,
    parentSessionVersion: session.session_version,
    parentRunId: run.id,
    parentRunLeaseOwner: run.lease_owner ?? '',
    // `agent_session_run.lease_generation` is `bigint` in Postgres; node-postgres returns bigint
    // columns as strings by default, so a `typeof value === 'number'` guard here would silently
    // read every real lease generation as 0 and desynchronize the exact-generation fence this
    // value exists to enforce. `Number(...)` is the convention used for this same column
    // elsewhere (`runtime/RunLeaseService.ts`, `runtime/loop.ts`, `runtime/CommandInbox.ts`).
    parentRunLeaseGeneration: Number(run.lease_generation),
    parentRunLeaseExpiresAt: run.lease_expires_at ? run.lease_expires_at.toISOString() : '',
    parentRunFinishedAt: run.finished_at ? run.finished_at.toISOString() : null,
    parentStepId: step.id,
    parentToolCallId: step.tool_call_id,
    parentAgentLoopVersion: session.agent_loop_version,
    ownerHatId,
    terminal,
  }
}

export interface PersistSubprocessCancellationInTransactionInput {
  intent: CoreEngineSubprocessCancelIntent
  action: CoreEngineSubprocessCancelAction
  snapshot: CoreEngineSubprocessCancellationSnapshot
  finalFence: CoreEngineSubprocessCancellationFinalFence
}

/**
 * One atomic write over the immutable cancelled result, the cancellation journal, and the action
 * log. Every `finalFence` condition is rechecked in this same write against database state and
 * database time; the preceding snapshot read is not authorization. A lost fence rolls nothing in
 * (nothing is written before the rechecks); a lost terminal race reports the winning snapshot.
 */
export async function persistSubprocessCancellationIfStillAuthorizedInTransaction(
  trx: Transaction<Database>,
  input: PersistSubprocessCancellationInTransactionInput
): Promise<CoreEngineSubprocessCancellationCommitOutcome> {
  const { action, finalFence, intent } = input
  const command = intent.command
  const runtimeFenceLost = { outcome: 'runtime_fence_lost' as const }

  const session = await lockSubprocessCancellationSession({ tenantId: finalFence.tenantId, trx }, finalFence.sessionId)
  if (
    !session ||
    session.agent_id !== finalFence.ownerEmployeeId ||
    session.session_version !== finalFence.sessionVersion
  ) {
    return runtimeFenceLost
  }

  const run = await lockSubprocessCancellationRun({ tenantId: finalFence.tenantId, trx }, finalFence.sessionId, finalFence.runId)
  if (
    !run ||
    run.finished_at !== null ||
    run.lease_owner !== finalFence.runLeaseOwner ||
    // Same bigint-as-string hazard as the snapshot loader above: compare numerically, not by
    // strict equality against the string node-postgres returns for this bigint column.
    Number(run.lease_generation) !== finalFence.runLeaseGeneration
  ) {
    return runtimeFenceLost
  }

  // Lease expiry is compared against database time, never caller time.
  const leaseUnexpired = await isSubprocessParentLeaseAlive(
    { tenantId: finalFence.tenantId, trx },
    { runId: finalFence.runId, owner: finalFence.runLeaseOwner, generation: finalFence.runLeaseGeneration },
  )
  if (!leaseUnexpired) return runtimeFenceLost

  const step = await getSubprocessParentStepIdentity({ tenantId: finalFence.tenantId, trx }, { runId: finalFence.runId, stepId: finalFence.stepId, toolCallId: finalFence.toolCallId })
  if (!step) return runtimeFenceLost

  // Terminal-winner OCC: the unique subprocess result row is the winner. A conflicting insert
  // means another terminal state committed first.
  const inserted = await trx
    .insertInto('agent_subprocess_result')
    .values({
      id: action.cancellationState.resultId,
      tenant_id: finalFence.tenantId,
      subprocess_id: finalFence.subprocessId,
      terminal_status: 'cancelled',
      result_json: jsonValue({ reason_code: command.reasonCode }),
      evidence_refs_json: jsonValue([]),
      artifact_refs_json: jsonValue([]),
      created_refs_json: jsonValue([]),
      unresolved_json: jsonValue([]),
      next_actions_json: jsonValue([]),
      schema_valid: false,
      outbox_state: 'pending',
      attempt: 0,
      lease_owner: null,
      lease_generation: 0,
      lease_until: null,
      blocked_reason: null,
      delivered_at: null,
    })
    .onConflict((conflict) => conflict.column('subprocess_id').doNothing())
    .returning('id')
    .executeTakeFirst()
  if (!inserted) {
    const terminal = await loadSubprocessTerminalRaceStateInTransaction(
      trx,
      finalFence.tenantId,
      finalFence.subprocessId
    )
    if (!terminal) return runtimeFenceLost
    return { outcome: 'terminal_race_lost', terminal }
  }

  const pinnedSpawnHatId = await loadPinnedSpawnHatIdInTransaction(trx, {
    tenantId: finalFence.tenantId,
    dispatchId: input.snapshot.dispatch.lineage.dispatch_id,
    rootSessionId: input.snapshot.dispatch.lineage.root_session_id,
    ownerEmployeeId: finalFence.ownerEmployeeId,
    parentSessionId: input.snapshot.dispatch.lineage.parent_session_id,
    parentRunId: input.snapshot.dispatch.lineage.parent_run_id,
    parentStepId: input.snapshot.dispatch.lineage.parent_step_id,
    parentToolCallId: input.snapshot.dispatch.lineage.parent_tool_call_id,
    childSessionId: input.snapshot.dispatch.lineage.child_session_id,
    idempotencyKey: input.snapshot.dispatch.idempotency_key,
  })
  if (input.snapshot.ownerHatId !== undefined && input.snapshot.ownerHatId !== pinnedSpawnHatId) {
    throw new Error('SUBPROCESS_CANCELLATION_SPAWN_HAT_PIN_CHANGED')
  }
  if (session.source_entity_type === 'chat_thread' && !pinnedSpawnHatId) {
    throw new Error('SUBPROCESS_CANCELLATION_CHAT_SPAWN_HAT_PIN_MISSING')
  }

  const ownerHat = await trx
    .selectFrom('agent')
    .select(['hat_id'])
    .where('tenant_id', '=', finalFence.tenantId)
    .where('id', '=', finalFence.ownerEmployeeId)
    .executeTakeFirst()
  const journalHatId = pinnedSpawnHatId ?? ownerHat?.hat_id ?? null
  if (journalHatId === null) {
    throw new Error('SUBPROCESS_CANCELLATION_JOURNAL_HAT_SOURCE_MISSING')
  }

  const now = new Date()
  await trx
    .insertInto('action_log')
    .values({
      id: action.actionLogId,
      tenant_id: finalFence.tenantId,
      hat_id: journalHatId,
      agent_id: finalFence.ownerEmployeeId,
      agent_loop_version: input.snapshot.parentAgentLoopVersion,
      trace_id: randomUUID(),
      source: 'agent',
      actor_type: 'agent',
      actor_id: finalFence.ownerEmployeeId,
      injection_hash: null,
      tool_schema_hash: null,
      idempotency_key: action.idempotencyKey,
      intent_json: { intent: SUBPROCESS_CANCEL_INTENT, command },
      plan_json: { action: SUBPROCESS_CANCEL_ACTION, policy_evidence: action.policyEvidence },
      result_json: { subprocess_authority: { action } },
      status: 'success',
      approval_state: 'none',
      approved_by: null,
      approved_at: null,
      approval_comment: null,
      error: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  return { outcome: 'committed' }
}

async function resolveHumanTaskCancellationAuthorization(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    actorUserId: string
    createdByUserProfileId: string | null
    assigneeUserProfileId: string | null
  }
): Promise<'task_owner' | 'tenant_admin' | null> {
  // These auth tables are in the Schema V1 baseline but intentionally absent from the
  // hand-maintained `Database` interface. Keep the exact queried columns typed locally instead
  // of dropping the transaction to `any`.
  interface HumanCancellationAuthTables {
    user_roles: { tenant_id: string; user_id: string; role: string }
    user_profiles: {
      id: string
      tenant_id: string
      user_id: string
      is_active: boolean | null
    }
  }
  const authTrx = trx as unknown as Transaction<Database & HumanCancellationAuthTables>
  const admin = await authTrx
    .selectFrom('user_roles')
    .select('user_id')
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.actorUserId)
    .where('role', '=', 'admin')
    .forUpdate()
    .executeTakeFirst()
  if (admin) return 'tenant_admin'

  const profileIds = [input.createdByUserProfileId, input.assigneeUserProfileId].filter(
    (profileId): profileId is string => Boolean(profileId)
  )
  if (profileIds.length === 0) return null
  const profiles = await authTrx
    .selectFrom('user_profiles')
    .select(['id', 'user_id', 'is_active'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', 'in', profileIds)
    .forUpdate()
    .execute()
  const userByProfileId = new Map<string, string>(
    profiles
      .filter((profile: { id: string; user_id: string | null; is_active: boolean | null }) =>
        Boolean(profile.user_id && profile.is_active === true)
      )
      .map((profile: { id: string; user_id: string }) => [profile.id, profile.user_id])
  )
  const creatorIsActor = input.createdByUserProfileId
    ? userByProfileId.get(input.createdByUserProfileId) === input.actorUserId
    : false
  const assigneeIsActor = input.assigneeUserProfileId
    ? userByProfileId.get(input.assigneeUserProfileId) === input.actorUserId
    : false
  return creatorIsActor || assigneeIsActor ? 'task_owner' : null
}

/** Resolves only the immutable direct parent-task lineage and current same-tenant human role. */
export async function loadHumanSubprocessCancellationSnapshotInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineSubprocessHumanCancelCommand
): Promise<CoreEngineSubprocessHumanCancellationSnapshot | null> {
  const dispatch = await trx
    .selectFrom('agent_subprocess_dispatch')
    .select([
      'id',
      'tenant_id',
      'root_session_id',
      'owner_employee_id',
      'parent_session_id',
      'parent_run_id',
      'parent_step_id',
      'parent_tool_call_id',
      'child_session_id',
      'idempotency_key',
    ])
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', command.subprocessId)
    .executeTakeFirst()
  if (!dispatch) return null

  const parent = await lockSubprocessHumanCancellationSession({ tenantId: command.tenantId, trx }, dispatch.parent_session_id)
  if (
    !parent ||
    parent.source_entity_type !== 'task' ||
    parent.agent_id !== dispatch.owner_employee_id
  ) {
    return null
  }

  const child = await lockSubprocessHumanCancellationSession({ tenantId: command.tenantId, trx }, dispatch.child_session_id)
  if (
    !child ||
    child.source_entity_type !== 'agent_subprocess_dispatch' ||
    child.source_entity_id !== dispatch.id ||
    child.agent_id !== dispatch.owner_employee_id
  ) {
    return null
  }

  const task = await trx
    .selectFrom('task')
    .select(['id', 'tenant_id', 'assignee_user_profile_id', 'created_by_user_profile_id'])
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', parent.source_entity_id)
    .forUpdate()
    .executeTakeFirst()
  // The immutable dispatch and its direct parent session establish the employee/task lineage.
  // Current assignment and soft-delete state are mutable task workflow state; neither may make an
  // already-running child impossible for its task owner/admin to stop.
  if (!task) return null

  const ownerHatId = await loadPinnedSpawnHatIdInTransaction(trx, {
    tenantId: dispatch.tenant_id,
    dispatchId: dispatch.id,
    rootSessionId: dispatch.root_session_id,
    ownerEmployeeId: dispatch.owner_employee_id,
    parentSessionId: dispatch.parent_session_id,
    parentRunId: dispatch.parent_run_id,
    parentStepId: dispatch.parent_step_id,
    parentToolCallId: dispatch.parent_tool_call_id,
    childSessionId: dispatch.child_session_id,
    idempotencyKey: dispatch.idempotency_key,
  })

  const actorAuthorizedAs = await resolveHumanTaskCancellationAuthorization(trx, {
    tenantId: command.tenantId,
    actorUserId: command.actorUserId,
    createdByUserProfileId: task.created_by_user_profile_id,
    assigneeUserProfileId: task.assignee_user_profile_id,
  })
  const terminal = await loadSubprocessTerminalRaceStateInTransaction(
    trx,
    command.tenantId,
    command.subprocessId
  )
  if (!terminal) return null

  return {
    tenantId: dispatch.tenant_id,
    subprocessId: dispatch.id,
    parentSessionId: parent.id,
    childSessionId: child.id,
    taskId: task.id,
    ownerEmployeeId: dispatch.owner_employee_id,
    ownerHatId,
    actorAuthorizedAs,
    terminal,
  }
}

/** UI/user cancellation replay is isolated from the source='agent' model execution namespace. */
export async function findPersistedHumanSubprocessCancellationInTransaction(
  trx: Transaction<Database>,
  input: { tenantId: string; actorUserId: string; idempotencyKey: string }
): Promise<PersistedCoreEngineSubprocessHumanCancellation | null> {
  const row = await trx
    .selectFrom('action_log')
    .select(['id', 'actor_id', 'result_json'])
    .where('tenant_id', '=', input.tenantId)
    .where('source', '=', 'ui')
    .where('actor_type', '=', 'user')
    .where('actor_id', '=', input.actorUserId)
    .where('idempotency_key', '=', input.idempotencyKey)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst()
  if (!row) return null
  const parsed = cancellationJournalResultSchema.safeParse(row.result_json)
  if (!parsed.success) return null
  const action = coreEngineSubprocessHumanCancelActionSchema.safeParse(
    parsed.data.subprocess_authority.action
  )
  if (
    !action.success ||
    action.data.actionLogId !== row.id ||
    action.data.actor.userId !== input.actorUserId ||
    action.data.target.tenantId !== input.tenantId ||
    action.data.idempotencyKey !== input.idempotencyKey ||
    action.data.target.nextCancellationVersion !==
      action.data.target.expectedCancellationVersion + 1
  ) {
    return null
  }
  return { actionLogId: row.id, action: action.data }
}

/** Atomic UI cancellation, with task ownership rechecked and the unique result row as winner. */
export async function persistHumanSubprocessCancellationInTransaction(
  trx: Transaction<Database>,
  input: {
    command: CoreEngineSubprocessHumanCancelCommand
    snapshot: CoreEngineSubprocessHumanCancellationSnapshot
    action: CoreEngineSubprocessHumanCancelAction
  }
): Promise<CoreEngineSubprocessHumanCancellationCommitOutcome> {
  const { command, snapshot } = input
  const action = coreEngineSubprocessHumanCancelActionSchema.parse(input.action)
  const current = await loadHumanSubprocessCancellationSnapshotInTransaction(trx, command)
  if (
    !current ||
    !current.actorAuthorizedAs ||
    current.tenantId !== snapshot.tenantId ||
    current.subprocessId !== snapshot.subprocessId ||
    current.parentSessionId !== snapshot.parentSessionId ||
    current.childSessionId !== snapshot.childSessionId ||
    current.taskId !== snapshot.taskId ||
    current.ownerEmployeeId !== snapshot.ownerEmployeeId ||
    (current.ownerHatId ?? null) !== (snapshot.ownerHatId ?? null) ||
    current.actorAuthorizedAs !== snapshot.actorAuthorizedAs ||
    current.actorAuthorizedAs !== action.policyEvidence.authorization
  ) {
    return { outcome: 'authorization_lost' }
  }
  if (
    action.actor.userId !== command.actorUserId ||
    action.target.tenantId !== command.tenantId ||
    action.target.subprocessId !== command.subprocessId ||
    action.target.parentSessionId !== current.parentSessionId ||
    action.target.childSessionId !== current.childSessionId ||
    action.target.taskId !== current.taskId ||
    action.target.ownerEmployeeId !== current.ownerEmployeeId ||
    action.cancellationState.reason !== command.reason ||
    action.target.expectedCancellationVersion !== current.terminal.cancellationVersion ||
    action.target.nextCancellationVersion !== current.terminal.cancellationVersion + 1
  ) {
    return { outcome: 'authorization_lost' }
  }
  if (current.terminal.terminalCommit !== 'none') {
    return { outcome: 'terminal_race_lost', terminal: current.terminal }
  }

  const inserted = await trx
    .insertInto('agent_subprocess_result')
    .values({
      id: action.cancellationState.resultId,
      tenant_id: command.tenantId,
      subprocess_id: command.subprocessId,
      terminal_status: 'cancelled',
      result_json: jsonValue({
        reason_code: 'human_requested',
        reason: command.reason,
        actor_user_id: command.actorUserId,
      }),
      evidence_refs_json: jsonValue([]),
      artifact_refs_json: jsonValue([]),
      created_refs_json: jsonValue([]),
      unresolved_json: jsonValue([]),
      next_actions_json: jsonValue([]),
      schema_valid: false,
      outbox_state: 'pending',
      attempt: 0,
      lease_owner: null,
      lease_generation: 0,
      lease_until: null,
      blocked_reason: null,
      delivered_at: null,
    })
    .onConflict((conflict) => conflict.column('subprocess_id').doNothing())
    .returning('id')
    .executeTakeFirst()
  if (!inserted) {
    const terminal = await loadSubprocessTerminalRaceStateInTransaction(
      trx,
      command.tenantId,
      command.subprocessId
    )
    return terminal
      ? { outcome: 'terminal_race_lost', terminal }
      : { outcome: 'authorization_lost' }
  }

  // The result row is now the unique terminal winner. Only after winning it do we stop this
  // dispatch's child session/run; a lost result race leaves all runtime state untouched.
  const childSession = await lockSubprocessChildSessionForHumanCancellation({ tenantId: command.tenantId, trx }, current.childSessionId, command.subprocessId)
  if (!childSession) throw new Error('SUBPROCESS_HUMAN_CANCELLATION_CHILD_SESSION_BINDING_LOST')

  const activeRun = await lockActiveSubprocessChildRun(
    { tenantId: command.tenantId, trx }, childSession.id, childSession.active_run_id,
  )
  const now = new Date()
  if (activeRun) {
    await cancelSubprocessChildRun(
      { tenantId: command.tenantId, trx },
      { sessionId: childSession.id, runId: activeRun.id, reason: command.reason, actorUserId: command.actorUserId, now },
    )

    await supersedeTerminalSubprocessTimerWakeCauses({
      db: trx,
      tenantId: command.tenantId,
      sessionId: childSession.id,
      terminalRunId: activeRun.id,
      supersededAt: now,
    })
  }

  await cancelSubprocessChildSession(
    { tenantId: command.tenantId, trx },
    { sessionId: childSession.id, sessionVersion: childSession.session_version, now },
  )

  await trx
    .updateTable('agent_session_pending_event')
    .set({ processed_at: now, disposition: 'session_ended' })
    .where('tenant_id', '=', command.tenantId)
    .where('session_id', '=', childSession.id)
    .where('processed_at', 'is', null)
    .where('created_at', '<=', now)
    .execute()

  const ownerHat = await trx
    .selectFrom('agent')
    .select(['hat_id'])
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', current.ownerEmployeeId)
    .executeTakeFirst()
  const journalHatId = current.ownerHatId ?? ownerHat?.hat_id ?? null
  if (!journalHatId) throw new Error('SUBPROCESS_HUMAN_CANCELLATION_JOURNAL_HAT_SOURCE_MISSING')

  await trx
    .insertInto('action_log')
    .values({
      id: action.actionLogId,
      tenant_id: command.tenantId,
      hat_id: journalHatId,
      agent_id: null,
      agent_loop_version: 'canonical',
      trace_id: randomUUID(),
      source: 'ui',
      actor_type: 'user',
      actor_id: command.actorUserId,
      injection_hash: null,
      tool_schema_hash: null,
      idempotency_key: action.idempotencyKey,
      intent_json: {
        intent: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
        command,
        target: action.target,
      },
      plan_json: {
        action: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
        policy_evidence: action.policyEvidence,
      },
      result_json: { subprocess_authority: { action } },
      status: 'success',
      approval_state: 'none',
      approved_by: null,
      approved_at: null,
      approval_comment: null,
      error: null,
      created_at: now,
      updated_at: now,
    })
    .execute()

  return { outcome: 'committed' }
}

/** Kysely-backed cancellation transaction port bound to one database handle. */
export class CoreEngineSubprocessCancellationPersistencePort implements CoreEngineSubprocessCancellationTransactionPort {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /** Cancel-side counterpart of the spawn port's census; see that method for what it covers. */
  resolveSchemaReadiness(): Promise<AgentRuntimeSchemaReadiness> {
    return resolveAgentRuntimeSchemaReadiness({ db: this.db })
  }

  transaction<T>(
    operation: (trx: CoreEngineSubprocessCancellationTransaction) => Promise<T>
  ): Promise<T> {
    return this.db.transaction().execute((trx) =>
      operation({
        findPersistedCancellation: (input) =>
          findPersistedSubprocessCancellationInTransaction(trx, input),
        loadCancellationSnapshot: (command) =>
          loadSubprocessCancellationSnapshotInTransaction(trx, command),
        persistCancellationIfStillAuthorized: (input) =>
          persistSubprocessCancellationIfStillAuthorizedInTransaction(trx, input),
      })
    )
  }
}

/** Task-bound human cancellation journal and terminal-winner port. */
export class CoreEngineSubprocessHumanCancellationPersistencePort implements CoreEngineSubprocessHumanCancellationTransactionPort {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  resolveSchemaReadiness(): Promise<AgentRuntimeSchemaReadiness> {
    return resolveAgentRuntimeSchemaReadiness({ db: this.db })
  }

  transaction<T>(
    operation: (trx: CoreEngineSubprocessHumanCancellationTransaction) => Promise<T>
  ): Promise<T> {
    return this.db.transaction().execute((trx) =>
      operation({
        findPersistedHumanCancellation: (input) =>
          findPersistedHumanSubprocessCancellationInTransaction(trx, input),
        loadHumanCancellationSnapshot: (command) =>
          loadHumanSubprocessCancellationSnapshotInTransaction(trx, command),
        persistHumanCancellation: (input) =>
          persistHumanSubprocessCancellationInTransaction(trx, input),
      })
    )
  }
}

/* ----------------------------------------------------------------------------------------------
 * Composition site
 * -------------------------------------------------------------------------------------------- */

export interface ComposeSubprocessAuthorityInput {
  /** Whether the composed authority may enter the spawn transaction port at all. */
  creationReady: boolean
  /** Technical integration gate; defaults false unless the caller explicitly passes true. */
  cancellationReady?: boolean
  now?: () => Date
  idFactory?: () => string
  /** Injectable for rehearsals; productive composition uses the shared `getDatabase()` handle. */
  db?: Kysely<Database>
}

/**
 * Builds a CoreEngineSubprocessAuthority with both persistence ports bound: a real Kysely-backed
 * `transactionPort`/`cancellationTransactionPort` over the given (or process-shared) database
 * handle, each carrying its own schema-readiness census consulted before any statement is issued
 * (`refuseWhenSubprocessSchemaUnavailable` in `subprocessAuthority.ts`).
 */
export function composeSubprocessAuthority(
  input: ComposeSubprocessAuthorityInput
): CoreEngineSubprocessAuthority {
  const db = input.db ?? getDatabase()
  return new CoreEngineSubprocessAuthority({
    creationReady: input.creationReady,
    transactionPort: new CoreEngineSubprocessSpawnPersistencePort(db),
    cancellationReady: input.cancellationReady ?? false,
    cancellationTransactionPort: new CoreEngineSubprocessCancellationPersistencePort(db),
    humanCancellationTransactionPort: new CoreEngineSubprocessHumanCancellationPersistencePort(db),
    ...(input.now ? { now: input.now } : {}),
    ...(input.idFactory ? { idFactory: input.idFactory } : {}),
  })
}

/**
 * Production singleton: `transactionPort`/`cancellationTransactionPort` are real Kysely-backed
 * ports over the shared `getDatabase()` handle, and `creationReady`/`cancellationReady` are both
 * `true`. This closes E09 Gate 2 (`status/design/E09-subprocess-three-gates.md` §2.2) — the same
 * wiring `plan-item:sara:unreachable-cancellation` tracks for the cancellation half.
 *
 * Flipping this flag does not by itself make a spawn succeed, because the other two independent
 * gates that design doc documents are untouched by this change:
 *   - Gate 1 (`loadSubprocessParentPolicyBudgetState` above) still returns `null`, so
 *     `loadSubprocessParentSnapshotInTransaction` still fails closed with a typed
 *     `SUBPROCESS_STATE_CONFLICT` inside the transaction — no budget/authority can be fabricated by
 *     this change, and no write happens before that check runs.
 *   - Gate 3 (`subprocessCreationReady` in `loadTaskToolCapabilities`,
 *     `ai-employees/canonical/sources/task/context.ts`) still never sets that capability `true`, so
 *     `helper_run_start` stays filtered out of the model-facing tool surface regardless of this
 *     singleton's readiness.
 * A schema-readiness census also runs before either transaction port is entered
 * (`CoreEngineSubprocessSpawnPersistencePort.resolveSchemaReadiness` /
 * `CoreEngineSubprocessCancellationPersistencePort.resolveSchemaReadiness`, both backed by
 * `resolveAgentRuntimeSchemaReadiness`), so an unmigrated database also fails this closed rather
 * than surfacing a raw Postgres error.
 */
export const coreEngineSubprocessAuthority = composeSubprocessAuthority({
  creationReady: true,
  cancellationReady: true,
})
