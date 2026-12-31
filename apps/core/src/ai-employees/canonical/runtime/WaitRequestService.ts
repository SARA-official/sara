import { findWaitByRequest } from '../../../db/repositories/agentSessionEvents'
import { agentSessionScope, endedWaitSessionPredicate, getWaitDiagnosisSessionVersion, getWaitRequestSessionVersion, lockWaitSiblingSessionVersion, waitSessionVersionPredicate } from '../../../db/repositories/agentSession'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { assertAgentRuntimeDurabilityAvailable } from './schemaReadiness'

/**
 * Generic wait/park record service (P07).
 *
 * A parked agent session holds no compute. When the loop cannot make progress it writes one
 * `agent_session_wait` row describing *what* it is waiting on and *how to come back*, then yields.
 * Something external — a human answering, a dependency completing, the heartbeat firing a timer —
 * later calls {@link WaitRequestService.resolveWait} with the row's opaque resume token, and the
 * session re-enters through the existing `ai_employee.runtime_reentry` heartbeat lane. Only a
 * SHA-256 verifier is stored; Core returns the plaintext capability once when the wait opens.
 *
 * This module is deliberately free of any import from `loop.ts` or `AgentSessionService.ts`. It
 * owns the wait table and nothing else; the loop-side and ask-flow wiring lands separately.
 *
 * Content ownership: `agent_session_ask` remains the store for human-question content. A
 * `human_question` wait row references its ask via `payload_json.ask_id` and duplicates nothing.
 */

/** Every wait kind the table is schema-ready for. */
export const WAIT_KINDS = [
  'human_question',
  'human_approval',
  'oauth_authorization',
  'timer',
  'dependency',
  'subprocess',
  'message_reply',
  'external_event',
  'rate_limit',
] as const

export type WaitKind = (typeof WAIT_KINDS)[number]

/**
 * Kinds that an actual producer will open once P07 wiring lands. Everything else in
 * {@link WAIT_KINDS} is schema-ready but has no caller — a named gap, not dark plumbing. Nothing
 * in this repository writes those rows today, and this constant exists so that fact stays
 * greppable instead of being inferred from the absence of call sites.
 */
export const WAIT_KINDS_WITH_PLANNED_PRODUCER: readonly WaitKind[] = [
  'human_question',
  'dependency',
  'timer',
]

/** Kinds with no producer in this repository. Opening one is legal but currently unreachable. */
export const WAIT_KINDS_WITHOUT_PRODUCER: readonly WaitKind[] = WAIT_KINDS.filter(
  (kind) => !WAIT_KINDS_WITH_PLANNED_PRODUCER.includes(kind)
)

export type WaitStatus = 'open' | 'resolved' | 'expired' | 'cancelled'
export type SystemWaitMechanic = 'timer' | 'dependency' | 'reply' | 'result' | 'session_ended'

const SYSTEM_WAIT_MECHANIC_KINDS: Record<SystemWaitMechanic, readonly WaitKind[]> = {
  timer: ['timer'],
  dependency: ['dependency'],
  reply: ['human_question', 'message_reply'],
  result: ['subprocess', 'external_event'],
  session_ended: ['human_question'],
}

export function systemWaitMechanicAllowsKind(
  mechanic: SystemWaitMechanic,
  kind: WaitKind
): boolean {
  return SYSTEM_WAIT_MECHANIC_KINDS[mechanic].includes(kind)
}

/**
 * What happens when a wait sits unanswered.
 * - `none`     — nobody is told; the wait just sits (timers, dependencies).
 * - `notify`   — surface it to the owning human once.
 * - `escalate` — surface it and keep raising it until answered (approvals).
 */
export type WaitEscalation = 'none' | 'notify' | 'escalate'

export interface WaitRefs {
  tenantId: string
  sessionId: string
  runId?: string | null
  stepId?: string | null
  callId?: string | null
}

export interface WaitRequest {
  requestId: string
  tenantId: string
  sessionId: string
  runId: string | null
  stepId: string | null
  callId: string | null
  kind: WaitKind
  payload: Record<string, unknown>
  wakeAt: Date | null
  deadlineAt: Date | null
  escalation: WaitEscalation
  /** Plaintext capability is present only on the immediate `openWait` result. */
  resumeToken: string | null
  expectedSessionVersion: number
  status: WaitStatus
  resolution: Record<string, unknown> | null
  createdAt: Date
  updatedAt: Date
  resolvedAt: Date | null
}

export interface OpenedWaitRequest extends WaitRequest {
  resumeToken: string
}

export interface WaitKindDefaults {
  escalation: WaitEscalation
  /** Default lifetime of the wait in milliseconds, or `null` for "never expires on its own". */
  deadlineMs: number | null
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/**
 * Per-kind defaults. Approvals escalate and expire; timers neither escalate nor carry a deadline
 * (their `wake_at` already says when they end). Callers may override both per call.
 */
const KIND_DEFAULTS: Record<WaitKind, WaitKindDefaults> = {
  human_question: { escalation: 'notify', deadlineMs: null },
  human_approval: { escalation: 'escalate', deadlineMs: 24 * HOUR },
  oauth_authorization: { escalation: 'notify', deadlineMs: HOUR },
  timer: { escalation: 'none', deadlineMs: null },
  dependency: { escalation: 'none', deadlineMs: null },
  subprocess: { escalation: 'notify', deadlineMs: null },
  // A reply wait never invents a timer. The sender either keeps working (`expects_reply=false`,
  // no wait row) or deliberately parks on an open-ended, notify-only wait.
  message_reply: { escalation: 'notify', deadlineMs: null },
  external_event: { escalation: 'none', deadlineMs: null },
  rate_limit: { escalation: 'none', deadlineMs: 15 * MINUTE },
}

export function waitKindDefaults(kind: WaitKind): WaitKindDefaults {
  return KIND_DEFAULTS[kind]
}

/**
 * Mailbox-facing policy for the optional reply wait. This is kept in WS2 so future mailbox
 * producers cannot silently turn `expects_reply=false` into a park, or invent an implicit timer
 * for `expects_reply=true`.
 */
export function messageReplyWaitPolicy(expectsReply: boolean):
  | { openWait: false }
  | {
      openWait: true
      kind: 'message_reply'
      wakeAt: null
      deadlineAt: null
      escalation: 'notify'
    } {
  return expectsReply
    ? {
        openWait: true,
        kind: 'message_reply',
        wakeAt: null,
        deadlineAt: null,
        escalation: 'notify',
      }
    : { openWait: false }
}

export function isWaitKind(value: string): value is WaitKind {
  return (WAIT_KINDS as readonly string[]).includes(value)
}

/** Opaque, single-use resume capability. 32 bytes of CSPRNG, base64url, no structure to parse. */
export function generateResumeToken(): string {
  return randomBytes(32).toString('base64url')
}

/** One-way verifier persisted instead of the plaintext resume capability. */
export function hashResumeToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export interface OpenWaitInput {
  kind: WaitKind
  refs: WaitRefs
  /** Kind-specific *references*, never content. See the migration draft for the per-kind shape. */
  payload?: Record<string, unknown>
  /** When this wait becomes due. Required for `timer`. Drives the heartbeat wake sweep. */
  wakeAt?: Date | null
  /** Hard stop. Defaults to the per-kind default lifetime; pass `null` to opt out explicitly. */
  deadlineAt?: Date | null
  escalation?: WaitEscalation
  /**
   * OCC fence value. Defaults to the session's current `session_version`, which is what a loop
   * parking its own session always wants. An explicit value is only for callers that already read
   * the session and want to fence against exactly that read.
   */
  expectedSessionVersion?: number
  requestId?: string
  resumeToken?: string
  now?: Date
}

export type OpenWaitResult =
  | { outcome: 'opened'; wait: OpenedWaitRequest }
  | { outcome: 'session_not_found'; sessionId: string }
  | { outcome: 'invalid'; reason: OpenWaitRejection }

export type OpenWaitRejection =
  | 'unknown_kind'
  | 'timer_requires_wake_at'
  | 'wake_at_after_deadline'
  | 'session_version_mismatch'

export interface ResolveWaitInput {
  requestId: string
  tenantId: string
  /** The opaque token handed out by {@link WaitRequestService.openWait}. */
  resumeToken: string
  /**
   * Optional extra fence. When given it must match the value stored at park time *in addition* to
   * the stored value still matching the session's live `session_version`.
   */
  expectedSessionVersion?: number
  /** Resolution detail recorded on the row (the answer reference, the dependency outcome, …). */
  resolution?: Record<string, unknown>
  now?: Date
}

export interface ResolveSystemWaitInput {
  requestId: string
  tenantId: string
  /** Closed mechanics allowlist. This names an already-authorized trigger; it is not new policy. */
  mechanic: SystemWaitMechanic
  /** Resolution detail recorded by a trusted Core scheduler/comment consumer. */
  resolution?: Record<string, unknown>
  now?: Date
}

export interface WorkPlannerInputSiblingNodeBinding {
  nodeId: string
  leaseGeneration: number
  scopeRevision: number
}

export interface AdvanceWorkPlannerInputSiblingWaitsInput {
  tenantId: string
  sessionId: string
  /** The real canonical runtime run referenced by the wait, not a WorkPlanner run id. */
  agentSessionRunId: string
  threadId: string
  researchRunId: string
  workPlannerRunId: string
  brokerRunId: string
  expectedSessionVersion: number
  acceptedSessionVersion: number
  /** Only current, locked waiting nodes from this exact planner operation. */
  siblingNodes: readonly WorkPlannerInputSiblingNodeBinding[]
  now?: Date
}

/**
 * `resolved` is the only outcome that authorizes the caller to re-enter the session.
 * `already_resolved` is the idempotent repeat of a resolve that already happened — the wait is
 * intact and correct, but the caller must NOT re-enter a second time. That pair is what makes the
 * resume token single-use without making a duplicate delivery look like an error.
 */
export type ResolveWaitResult =
  | { outcome: 'resolved'; wait: WaitRequest }
  | { outcome: 'already_resolved'; wait: WaitRequest }
  | { outcome: 'not_found' }
  | { outcome: 'token_mismatch' }
  | {
      outcome: 'mechanic_not_authorized'
      wait: WaitRequest
      mechanic: ResolveSystemWaitInput['mechanic']
    }
  | { outcome: 'stale_session_version'; wait: WaitRequest; expected: number; actual: number | null }
  | { outcome: 'not_open'; wait: WaitRequest; status: WaitStatus }

export interface ExpireDueWaitsInput {
  now?: Date
  limit?: number
  tenantId?: string
}

export interface ExpireDueWaitsResult {
  expired: WaitRequest[]
}

export interface CancelWaitsInput {
  tenantId: string
  sessionId: string
  reason: string
  /** Restrict the cancellation to specific waits. Omit to cancel every open wait of the session. */
  requestIds?: string[]
  now?: Date
}

export interface CancelWaitsResult {
  cancelled: WaitRequest[]
}

export interface ListDueWakesInput {
  now?: Date
  kinds?: readonly WaitKind[]
  limit?: number
  tenantId?: string
}

export interface ListOpenWaitsInput {
  kinds?: readonly WaitKind[]
  limit?: number
  tenantId?: string
}

export interface ListSubprocessWaitsInput {
  tenantId: string
  sessionId: string
  subprocessId: string
  dispatchId: string
  statuses?: readonly WaitStatus[]
  limit?: number
}

type WaitRow = {
  request_id: string
  tenant_id: string
  session_id: string
  run_id: string | null
  step_id: string | null
  call_id: string | null
  kind: string
  payload_json: unknown
  wake_at: Date | null
  deadline_at: Date | null
  escalation: string
  resume_token_hash: string
  expected_session_version: number
  status: string
  resolution_json: unknown
  created_at: Date
  updated_at: Date
  resolved_at: Date | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Widen the unconstrained text columns back into their unions. The database deliberately carries
 * no CHECK constraint on `kind`/`status`/`escalation` (not deparse-stable), so an unexpected value
 * is possible in principle and is surfaced rather than silently coerced.
 */
export function mapWaitRow(row: WaitRow): WaitRequest {
  if (!isWaitKind(row.kind)) {
    throw new Error(`agent_session_wait ${row.request_id} has unknown kind "${row.kind}"`)
  }
  const status = row.status as WaitStatus
  if (!['open', 'resolved', 'expired', 'cancelled'].includes(status)) {
    throw new Error(`agent_session_wait ${row.request_id} has unknown status "${row.status}"`)
  }
  const escalation = row.escalation as WaitEscalation
  if (!['none', 'notify', 'escalate'].includes(escalation)) {
    throw new Error(
      `agent_session_wait ${row.request_id} has unknown escalation "${row.escalation}"`
    )
  }
  return {
    requestId: row.request_id,
    tenantId: row.tenant_id,
    sessionId: row.session_id,
    runId: row.run_id,
    stepId: row.step_id,
    callId: row.call_id,
    kind: row.kind,
    payload: asRecord(row.payload_json),
    wakeAt: row.wake_at,
    deadlineAt: row.deadline_at,
    escalation,
    resumeToken: null,
    expectedSessionVersion: row.expected_session_version,
    status,
    resolution: row.resolution_json === null ? null : asRecord(row.resolution_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
  }
}

/**
 * Pure part of {@link WaitRequestService.openWait}: everything that does not need the database.
 * Split out so the kind defaults and the shape invariants are unit-testable without a connection.
 */
export function planOpenWait(
  input: OpenWaitInput,
  context: { sessionVersion: number; now: Date }
):
  | {
      ok: true
      row: Omit<WaitRow, 'created_at' | 'updated_at'>
      /** Returned to the opener only; never persisted. */
      resumeToken: string
    }
  | { ok: false; reason: OpenWaitRejection } {
  if (!isWaitKind(input.kind)) return { ok: false, reason: 'unknown_kind' }

  const defaults = waitKindDefaults(input.kind)
  const wakeAt = input.wakeAt ?? null
  if (input.kind === 'timer' && !wakeAt) {
    // A timer with no wake time can never fire; it would park the session forever.
    return { ok: false, reason: 'timer_requires_wake_at' }
  }

  const deadlineAt =
    input.deadlineAt !== undefined
      ? input.deadlineAt
      : defaults.deadlineMs === null
        ? null
        : new Date(context.now.getTime() + defaults.deadlineMs)

  if (wakeAt && deadlineAt && wakeAt.getTime() > deadlineAt.getTime()) {
    // The wait would expire before it could ever wake.
    return { ok: false, reason: 'wake_at_after_deadline' }
  }

  if (
    input.expectedSessionVersion !== undefined &&
    input.expectedSessionVersion !== context.sessionVersion
  ) {
    return { ok: false, reason: 'session_version_mismatch' }
  }

  const resumeToken = input.resumeToken ?? generateResumeToken()
  return {
    ok: true,
    resumeToken,
    row: {
      request_id: input.requestId ?? randomUUID(),
      tenant_id: input.refs.tenantId,
      session_id: input.refs.sessionId,
      run_id: input.refs.runId ?? null,
      step_id: input.refs.stepId ?? null,
      call_id: input.refs.callId ?? null,
      kind: input.kind,
      payload_json: input.payload ?? {},
      wake_at: wakeAt,
      deadline_at: deadlineAt,
      escalation: input.escalation ?? defaults.escalation,
      resume_token_hash: hashResumeToken(resumeToken),
      expected_session_version: context.sessionVersion,
      status: 'open',
      resolution_json: null,
      resolved_at: null,
    },
  }
}

export class WaitRequestService {
  constructor(private readonly db: Kysely<Database>) {}

  /**
   * Fail closed before touching `agent_session_wait`.
   *
   * The relation is part of the applied Schema V1 surface. Durable wait operations still require the
   * activation flag and the complete runtime-schema census to pass; this path-local fence avoids
   * putting the former `canonicalAgentLoopStrategy.execute` gate in front of every AI-employee turn.
   */
  private async assertDurabilityAvailable(path: string): Promise<void> {
    await assertAgentRuntimeDurabilityAvailable({ db: this.db, path })
  }

  /**
   * Park the session on a new wait. Reads the session's current `session_version` and stores it as
   * the OCC fence, so a resume that arrives after the session has been re-locked for another run
   * is rejected rather than replaying a stale continuation.
   */
  async openWait(input: OpenWaitInput): Promise<OpenWaitResult> {
    await this.assertDurabilityAvailable('WaitRequestService.openWait')
    const now = input.now ?? new Date()

    const session = await getWaitRequestSessionVersion(agentSessionScope(input.refs.tenantId, this.db), { sessionId: input.refs.sessionId })

    if (!session) return { outcome: 'session_not_found', sessionId: input.refs.sessionId }

    const planned = planOpenWait(input, { sessionVersion: session.session_version, now })
    if (!planned.ok) return { outcome: 'invalid', reason: planned.reason }

    const inserted = await this.db
      .insertInto('agent_session_wait')
      .values({ ...planned.row, created_at: now, updated_at: now })
      .returningAll()
      .executeTakeFirstOrThrow()

    return {
      outcome: 'opened',
      wait: { ...mapWaitRow(inserted as unknown as WaitRow), resumeToken: planned.resumeToken },
    }
  }

  /**
   * Consume the resume token exactly once.
   *
   * The transition is a single conditional UPDATE guarded by `status = 'open'`, the token, and the
   * OCC fence (the stored `expected_session_version` must still equal the session's live
   * `session_version`). Because the guard is inside the UPDATE, two concurrent resumes cannot both
   * win regardless of interleaving — the loser sees zero affected rows and is then classified by a
   * follow-up read. That classification read is best-effort diagnosis only; correctness never
   * depends on it.
   */
  async resolveWait(input: ResolveWaitInput): Promise<ResolveWaitResult> {
    await this.assertDurabilityAvailable('WaitRequestService.resolveWait')
    const now = input.now ?? new Date()

    let update = this.db
      .updateTable('agent_session_wait')
      .set({
        status: 'resolved',
        resolution_json: input.resolution ?? {},
        resolved_at: now,
        updated_at: now,
      })
      .where('request_id', '=', input.requestId)
      .where('tenant_id', '=', input.tenantId)
      .where('resume_token_hash', '=', hashResumeToken(input.resumeToken))
      .where('status', '=', 'open')
      .where('expected_session_version', '=', waitSessionVersionPredicate(input.tenantId)
      )

    if (input.expectedSessionVersion !== undefined) {
      update = update.where('expected_session_version', '=', input.expectedSessionVersion)
    }

    const updated = await update.returningAll().executeTakeFirst()
    if (updated) return { outcome: 'resolved', wait: mapWaitRow(updated as unknown as WaitRow) }

    return await this.diagnoseResolveMiss(input)
  }

  private async diagnoseResolveMiss(input: ResolveWaitInput): Promise<ResolveWaitResult> {
    const row = await findWaitByRequest(agentSessionScope(input.tenantId, this.db), input.requestId)

    if (!row) return { outcome: 'not_found' }
    if (row.resume_token_hash !== hashResumeToken(input.resumeToken)) {
      return { outcome: 'token_mismatch' }
    }

    const wait = mapWaitRow(row as unknown as WaitRow)
    if (wait.status === 'resolved') return { outcome: 'already_resolved', wait }
    if (wait.status !== 'open') return { outcome: 'not_open', wait, status: wait.status }

    const session = await getWaitDiagnosisSessionVersion(agentSessionScope(input.tenantId, this.db), { sessionId: wait.sessionId })

    return {
      outcome: 'stale_session_version',
      wait,
      expected:
        input.expectedSessionVersion !== undefined
          ? input.expectedSessionVersion
          : wait.expectedSessionVersion,
      actual: session ? session.session_version : null,
    }
  }

  /**
   * Resolve a wait from trusted Core-owned scheduling or comment-consumption code.
   *
   * No capability is accepted because Core may resume a timer after a process restart and the
   * plaintext token is intentionally not stored. Live resumption retains the external resolution
   * fences. Terminal cleanup instead requires an ended session or deleted task; it never resumes.
   */
  async resolveWaitAsSystem(input: ResolveSystemWaitInput): Promise<ResolveWaitResult> {
    await this.assertDurabilityAvailable('WaitRequestService.resolveWaitAsSystem')
    const now = input.now ?? new Date()
    const allowedKinds = SYSTEM_WAIT_MECHANIC_KINDS
    const updated = await this.db
      .updateTable('agent_session_wait')
      .set({
        status: 'resolved',
        resolution_json: input.resolution ?? {},
        resolved_at: now,
        updated_at: now,
      })
      .where('request_id', '=', input.requestId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'open')
      .where('kind', 'in', allowedKinds[input.mechanic])
      .where(input.mechanic === 'session_ended'
        ? endedWaitSessionPredicate(input.tenantId)
        : sql<boolean>`expected_session_version = ${waitSessionVersionPredicate(input.tenantId)}`)
      .returningAll()
      .executeTakeFirst()

    if (updated) return { outcome: 'resolved', wait: mapWaitRow(updated as unknown as WaitRow) }

    const row = await findWaitByRequest(agentSessionScope(input.tenantId, this.db), input.requestId)
    if (!row) return { outcome: 'not_found' }
    const wait = mapWaitRow(row as unknown as WaitRow)
    if (!allowedKinds[input.mechanic].includes(wait.kind)) {
      return { outcome: 'mechanic_not_authorized', wait, mechanic: input.mechanic }
    }
    if (wait.status === 'resolved') return { outcome: 'already_resolved', wait }
    if (wait.status !== 'open') return { outcome: 'not_open', wait, status: wait.status }

    if (input.mechanic === 'session_ended') {
      return { outcome: 'mechanic_not_authorized', wait, mechanic: input.mechanic }
    }

    const session = await getWaitDiagnosisSessionVersion(agentSessionScope(input.tenantId, this.db), { sessionId: wait.sessionId })
    return {
      outcome: 'stale_session_version',
      wait,
      expected: wait.expectedSessionVersion,
      actual: session ? session.session_version : null,
    }
  }

  /**
   * Stage a same-operation sibling OCC-fence advance inside the accepted input's command Tx. The
   * command helper invokes this from its apply callback while the owning session is still at the
   * receipt's expected version; its final session-version CAS advances the session to the new
   * version before commit. The caller must already hold the operation, node, Broker and session
   * fences in canonical order and pass only current locked sibling nodes. Task asks, other
   * Research operations, stale generations, stale scopes and waits not open at the old version are
   * deliberately untouched.
   */
  async advanceWorkPlannerInputSiblingWaits(
    input: AdvanceWorkPlannerInputSiblingWaitsInput,
    trx: Transaction<Database>
  ): Promise<number> {
    await this.assertDurabilityAvailable('WaitRequestService.advanceWorkPlannerInputSiblingWaits')
    if (
      !Number.isSafeInteger(input.expectedSessionVersion) ||
      input.expectedSessionVersion < 0 ||
      !Number.isSafeInteger(input.acceptedSessionVersion) ||
      input.acceptedSessionVersion !== input.expectedSessionVersion + 1
    ) {
      throw new Error('WORKPLANNER_INPUT_WAIT_REBASE_INVALID_VERSION')
    }

    const session = await lockWaitSiblingSessionVersion(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId })
    if (!session || session.session_version !== input.expectedSessionVersion) {
      throw new Error('WORKPLANNER_INPUT_WAIT_REBASE_STALE_SESSION')
    }

    const siblings = new Map<string, WorkPlannerInputSiblingNodeBinding>()
    for (const sibling of input.siblingNodes) {
      if (
        !sibling.nodeId ||
        !Number.isSafeInteger(sibling.leaseGeneration) ||
        sibling.leaseGeneration < 0 ||
        !Number.isSafeInteger(sibling.scopeRevision) ||
        sibling.scopeRevision < 0 ||
        siblings.has(sibling.nodeId)
      ) {
        throw new Error('WORKPLANNER_INPUT_WAIT_REBASE_INVALID_SIBLING')
      }
      siblings.set(sibling.nodeId, sibling)
    }
    if (siblings.size === 0) return 0

    const asks = await trx
      .selectFrom('agent_session_ask')
      .select(['id', 'tool_call_id', 'surface_ref'])
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.sessionId)
      .where('surface_type', '=', 'workplanner_input')
      .where('status', '=', 'open')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()
    const matchingAsks = asks.filter((ask) => {
      const ref = asRecord(ask.surface_ref)
      const sibling = typeof ref.node_id === 'string' ? siblings.get(ref.node_id) : undefined
      return Boolean(
        sibling &&
        ref.schema === 'sara.workplanner.input-request.v1' &&
        ref.thread_id === input.threadId &&
        ref.research_run_id === input.researchRunId &&
        ref.workplanner_run_id === input.workPlannerRunId &&
        ref.broker_run_id === input.brokerRunId &&
        ref.node_id === sibling.nodeId &&
        ref.lease_generation === sibling.leaseGeneration &&
        ref.scope_revision === sibling.scopeRevision &&
        ask.tool_call_id === `workplanner-input:${sibling.nodeId}:${sibling.leaseGeneration}`
      )
    })
    if (matchingAsks.length === 0) return 0

    const waits = await trx
      .selectFrom('agent_session_wait')
      .select(['request_id', 'payload_json', 'call_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.sessionId)
      .where('run_id', '=', input.agentSessionRunId)
      .where('kind', '=', 'human_question')
      .where('status', '=', 'open')
      .where('expected_session_version', '=', input.expectedSessionVersion)
      .orderBy('request_id', 'asc')
      .forUpdate()
      .execute()

    let advanced = 0
    const now = input.now ?? new Date()
    for (const ask of matchingAsks) {
      const siblingWait = waits.find((wait) => {
        const payload = asRecord(wait.payload_json)
        return payload.ask_id === ask.id && wait.call_id === ask.tool_call_id
      })
      if (!siblingWait) continue
      const updated = await trx
        .updateTable('agent_session_wait')
        .set({
          expected_session_version: input.acceptedSessionVersion,
          updated_at: now,
        })
        .where('request_id', '=', siblingWait.request_id)
        .where('tenant_id', '=', input.tenantId)
        .where('session_id', '=', input.sessionId)
        .where('run_id', '=', input.agentSessionRunId)
        .where('call_id', '=', ask.tool_call_id)
        .where('kind', '=', 'human_question')
        .where('status', '=', 'open')
        .where('expected_session_version', '=', input.expectedSessionVersion)
        .returning('request_id')
        .executeTakeFirst()
      if (updated) advanced += 1
    }
    return advanced
  }

  /**
   * Heartbeat sweep: mark every open wait whose hard deadline has passed as `expired`.
   * Expiry is a status change only — deciding what an expired wait *means* for the session (fail,
   * nudge, continue without the answer) is the loop's call at wiring time.
   */
  async expireDueWaits(input: ExpireDueWaitsInput = {}): Promise<ExpireDueWaitsResult> {
    await this.assertDurabilityAvailable('WaitRequestService.expireDueWaits')
    const now = input.now ?? new Date()
    const limit = input.limit ?? 200

    let due = this.db
      .selectFrom('agent_session_wait')
      .select('request_id')
      .where('status', '=', 'open')
      .where('deadline_at', 'is not', null)
      .where('deadline_at', '<=', now)
      .orderBy('deadline_at', 'asc')
      .limit(limit)

    if (input.tenantId) due = due.where('tenant_id', '=', input.tenantId)

    const dueIds = (await due.execute()).map((entry) => entry.request_id)
    if (dueIds.length === 0) return { expired: [] }

    const rows = await this.db
      .updateTable('agent_session_wait')
      .set({ status: 'expired', updated_at: now, resolution_json: { reason: 'deadline_exceeded' } })
      .where('request_id', 'in', dueIds)
      .where('status', '=', 'open')
      .returningAll()
      .execute()

    return { expired: rows.map((row) => mapWaitRow(row as unknown as WaitRow)) }
  }

  /**
   * Cancel outstanding waits, e.g. because the session was aborted or took a different path.
   * Only `open` rows are touched, so cancelling twice is a no-op and cancelling never rewrites a
   * wait that was already resolved or expired.
   */
  async cancelWaits(input: CancelWaitsInput): Promise<CancelWaitsResult> {
    await this.assertDurabilityAvailable('WaitRequestService.cancelWaits')
    const now = input.now ?? new Date()

    if (input.requestIds && input.requestIds.length === 0) return { cancelled: [] }

    let update = this.db
      .updateTable('agent_session_wait')
      .set({
        status: 'cancelled',
        updated_at: now,
        resolution_json: { reason: input.reason },
      })
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.sessionId)
      .where('status', '=', 'open')

    if (input.requestIds) update = update.where('request_id', 'in', input.requestIds)

    const rows = await update.returningAll().execute()
    return { cancelled: rows.map((row) => mapWaitRow(row as unknown as WaitRow)) }
  }

  /**
   * Read-only due-wake query for the heartbeat timer sweep. Returns open waits whose `wake_at` has
   * passed; firing them (resolving and re-entering the session) is the caller's job, so this stays
   * a pure read and claims nothing.
   */
  async listDueWakes(input: ListDueWakesInput = {}): Promise<WaitRequest[]> {
    await this.assertDurabilityAvailable('WaitRequestService.listDueWakes')
    const now = input.now ?? new Date()

    let query = this.db
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('status', '=', 'open')
      .where('wake_at', 'is not', null)
      .where('wake_at', '<=', now)
      .orderBy('wake_at', 'asc')
      .limit(input.limit ?? 50)

    if (input.kinds && input.kinds.length > 0) {
      query = query.where('kind', 'in', input.kinds as string[])
    }
    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)

    const rows = await query.execute()
    return rows.map((row) => mapWaitRow(row as unknown as WaitRow))
  }

  /**
   * Bounded operational scan used by the runtime-reentry lane for waits whose readiness is
   * derived from another durable row (currently dependency tasks/subtasks). This remains a read;
   * the caller must still win {@link resolveWait} before it may wake the session.
   */
  async listOpenWaitsByKind(input: ListOpenWaitsInput = {}): Promise<WaitRequest[]> {
    await this.assertDurabilityAvailable('WaitRequestService.listOpenWaitsByKind')
    let query = this.db
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('status', '=', 'open')
      .orderBy('created_at', 'asc')
      .limit(input.limit ?? 50)

    if (input.kinds && input.kinds.length > 0) {
      query = query.where('kind', 'in', input.kinds as string[])
    }
    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)

    const rows = await query.execute()
    return rows.map((row) => mapWaitRow(row as unknown as WaitRow))
  }

  /**
   * Exact P11 result binding. Both immutable dispatch identifiers must match; callers may never
   * resolve a generic subprocess wait merely because it belongs to the same session.
   */
  async listSubprocessWaits(input: ListSubprocessWaitsInput): Promise<WaitRequest[]> {
    await this.assertDurabilityAvailable('WaitRequestService.listSubprocessWaits')
    const rows = await this.db
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.sessionId)
      .where('kind', '=', 'subprocess')
      .where('status', 'in', [...(input.statuses ?? ['open'])])
      .where(sql<boolean>`payload_json ->> 'subprocess_id' = ${input.subprocessId}`)
      .where(sql<boolean>`payload_json ->> 'dispatch_id' = ${input.dispatchId}`)
      .orderBy('created_at', 'asc')
      .limit(input.limit ?? 2)
      .execute()

    return rows.map((row) => mapWaitRow(row as unknown as WaitRow))
  }

  /** Open waits for a session — "what is this session parked on right now". */
  async listOpenWaits(params: { tenantId: string; sessionId: string }): Promise<WaitRequest[]> {
    await this.assertDurabilityAvailable('WaitRequestService.listOpenWaits')
    const rows = await this.db
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', params.sessionId)
      .where('status', '=', 'open')
      .orderBy('created_at', 'desc')
      .execute()

    return rows.map((row) => mapWaitRow(row as unknown as WaitRow))
  }
}

export function createWaitRequestService(db: Kysely<Database>): WaitRequestService {
  return new WaitRequestService(db)
}
