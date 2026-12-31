import { countPendingCommands, findAddressedCommandReceipt, findOpenInputRequest } from '../../../db/repositories/agentSessionEvents'
import { agentSessionScope, applyAddressedCommandSessionVersion, getLiveCommandRunLease, getRedirectCommandActiveRun, lockAddressedCommandSession, lockCommandRunInputLease, lockCommandRunInputSession, lockRedirectTaskCommandSession, receiveAddressedCommandSessionVersion } from '../../../db/repositories/agentSession'
/**
 * Durable command inbox v0 (P09).
 *
 * `redirect_current_run` is a closed runtime mechanic over already-authorized user input. The
 * task comment is persisted through CoreEngine first; this module only records when that input is
 * admitted to an existing canonical task session and when one safe iteration boundary consumes it.
 * It never starts a run, resolves a wait, changes scheduling state, or interrupts a provider call.
 */

import { createHash } from 'node:crypto'

import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { persistRuntimeEventInTransaction, runtimeEventDedupId } from './emitRuntimeEvent'
import { type RunLeaseFencePredicate } from './runTerminalGuards'
import {
  assertAgentRuntimeDurabilityAvailable,
  isAgentRuntimeDurabilityReady,
} from './schemaReadiness'
import type { RuntimeEventEnvelope } from './runtimeEvents'
import { SUBPROCESS_RESULT_PENDING_EVENT_TYPE } from '../subprocess/resultPendingInput'
import {
  dueSessionWakeCausesFromRows,
  SESSION_WAKE_CAUSE_PAYLOAD_KEY,
  SESSION_WAKE_CAUSE_SCHEMA,
} from './SessionWakeInbox'

export const REDIRECT_CURRENT_RUN_COMMAND_KEY = 'redirect_current_run' as const
export const REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE = 'command.redirect_current_run' as const
export const REDIRECT_CURRENT_RUN_PAYLOAD_SCHEMA = 'sara.command.redirect-current-run.v1' as const
export const ADDRESSED_COMMAND_PENDING_EVENT_TYPE = 'command.addressed' as const
export const ADDRESSED_COMMAND_PAYLOAD_SCHEMA = 'sara.command.addressed.v1' as const

const MAX_ADDRESSED_COMMAND_BYTES = 65_536
const MAX_ADDRESSED_COMMAND_TEXT_CHARS = 4_000
const DEFAULT_PENDING_ADDRESSED_COMMAND_LIMIT = 32
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FORBIDDEN_AUTHORITY_FIELD_KEYS = new Set([
  'tenant',
  'tenantid',
  'sessionid',
  'operationid',
  'targetoperationid',
  'targetsessionid',
  'sourceentityid',
  'actorid',
  'agentid',
  'principalid',
  'userid',
  'employeeid',
  'parentid',
  'childid',
  'actionlogid',
  'reportingrecipient',
  'reportingrecipientid',
])

export type AddressedCommandPayload =
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'cancel'; reason: string }
  | { kind: 'finish_now' }
  | { kind: 'amend'; scope: Record<string, unknown>; explanation: string }
  | { kind: 'provide_input'; inputRequestId: string; text: string }

export interface AddressedCommandEnvelope {
  schema: 'sara.research-control.v1'
  requestKey: string
  expectedVersion: number
  payload: AddressedCommandPayload
}

export interface AddressedCommandAuthorityContext {
  tenantId: string
  operationId: string
  sessionId: string
  actorId: string
  session: {
    sourceEntityType: string
    sourceEntityId: string
    agentId: string
    status: string
  }
}

export type AddressedCommandAuthorizer = (
  trx: Transaction<Database>,
  context: AddressedCommandAuthorityContext
) => Promise<boolean>

export type AddressedCommandReplayAuthorizer = (
  trx: Transaction<Database>,
  context: AddressedCommandAuthorityContext,
  receipt: AddressedCommandReceipt
) => Promise<boolean>

export interface AddressedCommandReceipt {
  commandId: string
  operationId: string
  requestKey: string
  payloadHash: string
  expectedVersion: number
  acceptedVersion: number
  kind: AddressedCommandPayload['kind']
  state: 'received' | 'applied'
  receivedAt: Date
}

export type ReceiveAddressedCommandResult =
  | { outcome: 'received' | 'replayed'; receipt: AddressedCommandReceipt }
  | {
      outcome: 'rejected'
      code:
        | 'ADDRESS_REQUIRED'
        | 'INVALID_COMMAND'
        | 'CONTROL_NOT_AUTHORIZED'
        | 'CONTROL_VERSION_CONFLICT'
        | 'IDEMPOTENCY_MISMATCH'
        | 'INPUT_REQUEST_STALE'
        | 'COMMAND_BACKPRESSURE'
        | 'OPERATION_NOT_FOUND'
      actualVersion?: number
    }

interface AddressedCommandReceiptPayload {
  schema: typeof ADDRESSED_COMMAND_PAYLOAD_SCHEMA
  command_id: string
  target_operation_id: string
  request_key: string
  payload_hash: string
  expected_version: number
  accepted_version: number
  kind: AddressedCommandPayload['kind']
  state: 'received' | 'applied'
  issued_by: string
  command: AddressedCommandPayload
  received_at: string
}

export class AddressedCommandAtomicApplyError extends Error {
  constructor(readonly code: 'CONTROL_VERSION_CONFLICT') {
    super(code)
    this.name = 'AddressedCommandAtomicApplyError'
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('INVALID_COMMAND')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value !== 'object') throw new Error('INVALID_COMMAND')
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new Error('INVALID_COMMAND')
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function containsForbiddenAuthorityField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsForbiddenAuthorityField)
  if (!value || typeof value !== 'object') return false
  return Object.entries(value as Record<string, unknown>).some(([key, nested]) => {
    const normalizedKey = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
    return (
      FORBIDDEN_AUTHORITY_FIELD_KEYS.has(normalizedKey) || containsForbiddenAuthorityField(nested)
    )
  })
}

function validateAddressedCommand(command: AddressedCommandEnvelope): string {
  const commandRecord = command as unknown as Record<string, unknown>
  if (!hasExactKeys(commandRecord, ['schema', 'requestKey', 'expectedVersion', 'payload'])) {
    throw new Error('INVALID_COMMAND')
  }
  if (
    command.schema !== 'sara.research-control.v1' ||
    typeof command.requestKey !== 'string' ||
    !command.requestKey.trim() ||
    command.requestKey.length > 200 ||
    !Number.isSafeInteger(command.expectedVersion) ||
    command.expectedVersion < 0 ||
    !command.payload ||
    typeof command.payload !== 'object'
  ) {
    throw new Error('INVALID_COMMAND')
  }

  const payload = command.payload as unknown as Record<string, unknown>
  switch (payload.kind) {
    case 'pause':
    case 'resume':
    case 'finish_now':
      if (!hasExactKeys(payload, ['kind'])) throw new Error('INVALID_COMMAND')
      break
    case 'cancel':
      if (
        !hasExactKeys(payload, ['kind', 'reason']) ||
        typeof payload.reason !== 'string' ||
        !payload.reason.trim()
      ) {
        throw new Error('INVALID_COMMAND')
      }
      break
    case 'amend':
      if (
        !hasExactKeys(payload, ['kind', 'scope', 'explanation']) ||
        !payload.scope ||
        typeof payload.scope !== 'object' ||
        Array.isArray(payload.scope) ||
        containsForbiddenAuthorityField(payload.scope) ||
        typeof payload.explanation !== 'string' ||
        !payload.explanation.trim()
      ) {
        throw new Error('INVALID_COMMAND')
      }
      break
    case 'provide_input':
      if (
        !hasExactKeys(payload, ['kind', 'inputRequestId', 'text']) ||
        typeof payload.inputRequestId !== 'string' ||
        !payload.inputRequestId.trim() ||
        !UUID_PATTERN.test(payload.inputRequestId) ||
        typeof payload.text !== 'string' ||
        !payload.text.trim() ||
        payload.text.length > MAX_ADDRESSED_COMMAND_TEXT_CHARS
      ) {
        throw new Error('INVALID_COMMAND')
      }
      break
    default:
      throw new Error('INVALID_COMMAND')
  }

  const canonical = canonicalJson(command)
  if (Buffer.byteLength(canonical, 'utf8') > MAX_ADDRESSED_COMMAND_BYTES) {
    throw new Error('INVALID_COMMAND')
  }
  return createHash('sha256').update(canonical).digest('hex')
}

function parseAddressedCommandReceipt(
  row: { id: string; event_payload: unknown; created_at: Date },
  operationId: string
): AddressedCommandReceiptPayload {
  const payload = row.event_payload as Partial<AddressedCommandReceiptPayload> | null
  if (
    !payload ||
    payload.schema !== ADDRESSED_COMMAND_PAYLOAD_SCHEMA ||
    payload.command_id !== row.id ||
    payload.target_operation_id !== operationId ||
    typeof payload.request_key !== 'string' ||
    typeof payload.payload_hash !== 'string' ||
    typeof payload.expected_version !== 'number' ||
    typeof payload.accepted_version !== 'number' ||
    typeof payload.kind !== 'string' ||
    (payload.state !== 'received' && payload.state !== 'applied') ||
    typeof payload.issued_by !== 'string' ||
    typeof payload.received_at !== 'string'
  ) {
    throw new Error(`Malformed ${ADDRESSED_COMMAND_PENDING_EVENT_TYPE} row ${row.id}`)
  }
  return payload as AddressedCommandReceiptPayload
}

function toAddressedCommandReceipt(
  payload: AddressedCommandReceiptPayload
): AddressedCommandReceipt {
  return {
    commandId: payload.command_id,
    operationId: payload.target_operation_id,
    requestKey: payload.request_key,
    payloadHash: payload.payload_hash,
    expectedVersion: payload.expected_version,
    acceptedVersion: payload.accepted_version,
    kind: payload.kind,
    state: payload.state,
    receivedAt: new Date(payload.received_at),
  }
}

/**
 * Durably admits one explicitly addressed control command.
 *
 * The caller supplies the current authority check, which runs inside the same transaction and
 * before receipt replay is exposed. Locking the tenant-qualified session serializes request-key
 * replay, backlog admission, and the session-version CAS without requiring another persistence
 * mechanism.
 */
export async function receiveAddressedCommand(params: {
  db: Kysely<Database>
  tenantId: string
  operationId: string
  actorId: string
  command: AddressedCommandEnvelope
  authorize: AddressedCommandAuthorizer
  pendingLimit?: number
  now?: () => Date
  newId?: () => string
}): Promise<ReceiveAddressedCommandResult> {
  if (!params.operationId.trim() || !params.actorId.trim()) {
    return { outcome: 'rejected', code: 'ADDRESS_REQUIRED' }
  }

  let payloadHash: string
  try {
    payloadHash = validateAddressedCommand(params.command)
  } catch {
    return { outcome: 'rejected', code: 'INVALID_COMMAND' }
  }

  const pendingLimit = params.pendingLimit ?? DEFAULT_PENDING_ADDRESSED_COMMAND_LIMIT
  if (!Number.isSafeInteger(pendingLimit) || pendingLimit < 1) {
    return { outcome: 'rejected', code: 'INVALID_COMMAND' }
  }
  const now = params.now ?? (() => new Date())
  const newId = params.newId ?? (() => crypto.randomUUID())
  const dedupeKey = `${ADDRESSED_COMMAND_PENDING_EVENT_TYPE}:${params.command.requestKey}`

  if (params.command.payload.kind === 'provide_input') {
    await assertAgentRuntimeDurabilityAvailable({
      db: params.db,
      path: 'CommandInbox.receiveAddressedCommand.provide_input',
    })
  }

  return params.db.transaction().execute(async (trx) => {
    const session = await lockAddressedCommandSession(agentSessionScope(params.tenantId, trx), { sessionId: params.operationId })
    if (!session) return { outcome: 'rejected' as const, code: 'OPERATION_NOT_FOUND' as const }

    const authorized = await params.authorize(trx, {
      tenantId: params.tenantId,
      operationId: params.operationId,
      sessionId: params.operationId,
      actorId: params.actorId,
      session: {
        sourceEntityType: session.source_entity_type,
        sourceEntityId: session.source_entity_id,
        agentId: session.agent_id,
        status: session.status,
      },
    })
    if (!authorized) {
      return { outcome: 'rejected' as const, code: 'CONTROL_NOT_AUTHORIZED' as const }
    }

    const existing = await findAddressedCommandReceipt(agentSessionScope(params.tenantId, trx), {
      sessionId: params.operationId,
      eventType: ADDRESSED_COMMAND_PENDING_EVENT_TYPE,
      dedupeKey,
    })
    if (existing) {
      const receiptPayload = parseAddressedCommandReceipt(existing, params.operationId)
      if (receiptPayload.payload_hash !== payloadHash) {
        return { outcome: 'rejected' as const, code: 'IDEMPOTENCY_MISMATCH' as const }
      }
      return {
        outcome: 'replayed' as const,
        receipt: toAddressedCommandReceipt(receiptPayload),
      }
    }

    if (session.session_version !== params.command.expectedVersion) {
      return {
        outcome: 'rejected' as const,
        code: 'CONTROL_VERSION_CONFLICT' as const,
        actualVersion: session.session_version,
      }
    }

    if (params.command.payload.kind === 'provide_input') {
      const activeInput = await findOpenInputRequest(agentSessionScope(params.tenantId, trx), {
        sessionId: params.operationId,
        requestId: params.command.payload.inputRequestId,
      })
      if (!activeInput) {
        return { outcome: 'rejected' as const, code: 'INPUT_REQUEST_STALE' as const }
      }
    }

    const pending = await countPendingCommands(agentSessionScope(params.tenantId, trx), {
      sessionId: params.operationId,
      eventType: ADDRESSED_COMMAND_PENDING_EVENT_TYPE,
    })
    if (Number(pending.count) >= pendingLimit) {
      return { outcome: 'rejected' as const, code: 'COMMAND_BACKPRESSURE' as const }
    }

    const commandId = newId()
    const receivedAt = now()
    const acceptedVersion = session.session_version + 1
    const receiptPayload: AddressedCommandReceiptPayload = {
      schema: ADDRESSED_COMMAND_PAYLOAD_SCHEMA,
      command_id: commandId,
      target_operation_id: params.operationId,
      request_key: params.command.requestKey,
      payload_hash: payloadHash,
      expected_version: params.command.expectedVersion,
      accepted_version: acceptedVersion,
      kind: params.command.payload.kind,
      state: 'received',
      issued_by: params.actorId,
      command: params.command.payload,
      received_at: receivedAt.toISOString(),
    }

    await trx
      .insertInto('agent_session_pending_event')
      .values({
        id: commandId,
        session_id: params.operationId,
        tenant_id: params.tenantId,
        event_type: ADDRESSED_COMMAND_PENDING_EVENT_TYPE,
        dedupe_key: dedupeKey,
        merge_key: null,
        event_payload: receiptPayload,
        created_at: receivedAt,
        processed_at: null,
      })
      .execute()
    await receiveAddressedCommandSessionVersion(agentSessionScope(params.tenantId, trx), { sessionId: params.operationId, acceptedVersion: acceptedVersion, receivedAt: receivedAt, expectedVersion: session.session_version })

    return { outcome: 'received' as const, receipt: toAddressedCommandReceipt(receiptPayload) }
  })
}

/**
 * Applies a server-addressed control command in the same transaction as its productive owner
 * fences. The caller must already hold the operation's planner/node/broker locks before this
 * function takes the session lock, preserving the canonical P→N→B→Session order.
 */
export async function applyAddressedCommandInTransaction(params: {
  trx: Transaction<Database>
  tenantId: string
  targetOperationId: string
  sessionId: string
  actorId: string
  requestKey: string
  expectedVersion?: number
  payload: Extract<
    AddressedCommandPayload,
    { kind: 'cancel' | 'amend' | 'finish_now' | 'provide_input' }
  >
  authorize: AddressedCommandAuthorizer
  authorizeReplay?: AddressedCommandReplayAuthorizer
  apply: () => Promise<boolean>
  now?: () => Date
  newId?: () => string
}): Promise<
  | { outcome: 'applied' | 'replayed'; receipt: AddressedCommandReceipt }
  | { outcome: 'not_applied' }
  | {
      outcome: 'rejected'
      code:
        | 'CONTROL_NOT_AUTHORIZED'
        | 'IDEMPOTENCY_MISMATCH'
        | 'CONTROL_VERSION_CONFLICT'
        | 'INPUT_REQUEST_STALE'
        | 'OPERATION_NOT_FOUND'
    }
> {
  if (!params.targetOperationId.trim() || !params.sessionId.trim() || !params.actorId.trim()) {
    return { outcome: 'rejected', code: 'OPERATION_NOT_FOUND' }
  }
  const now = params.now ?? (() => new Date())
  const newId = params.newId ?? (() => crypto.randomUUID())
  const dedupeKey = `${ADDRESSED_COMMAND_PENDING_EVENT_TYPE}:${params.requestKey}`
  const session = await lockAddressedCommandSession(agentSessionScope(params.tenantId, params.trx), { sessionId: params.sessionId })
  if (!session) return { outcome: 'rejected', code: 'OPERATION_NOT_FOUND' }

  const authorized = await params.authorize(params.trx, {
    tenantId: params.tenantId,
    operationId: params.targetOperationId,
    sessionId: params.sessionId,
    actorId: params.actorId,
    session: {
      sourceEntityType: session.source_entity_type,
      sourceEntityId: session.source_entity_id,
      agentId: session.agent_id,
      status: session.status,
    },
  })
  if (!authorized) return { outcome: 'rejected', code: 'CONTROL_NOT_AUTHORIZED' }

  const existing = await params.trx
    .selectFrom('agent_session_pending_event')
    .select(['id', 'event_payload', 'created_at', 'processed_at'])
    .where('tenant_id', '=', params.tenantId)
    .where('session_id', '=', params.sessionId)
    .where('event_type', '=', ADDRESSED_COMMAND_PENDING_EVENT_TYPE)
    .where('dedupe_key', '=', dedupeKey)
    .limit(1)
    .executeTakeFirst()
  if (existing) {
    const receiptPayload = parseAddressedCommandReceipt(existing, params.targetOperationId)
    const replayCommand: AddressedCommandEnvelope = {
      schema: 'sara.research-control.v1',
      requestKey: params.requestKey,
      expectedVersion: params.expectedVersion ?? receiptPayload.expected_version,
      payload: params.payload,
    }
    let replayHash: string
    try {
      replayHash = validateAddressedCommand(replayCommand)
    } catch {
      return { outcome: 'rejected', code: 'IDEMPOTENCY_MISMATCH' }
    }
    if (
      receiptPayload.state !== 'applied' ||
      !existing.processed_at ||
      receiptPayload.request_key !== params.requestKey ||
      receiptPayload.kind !== params.payload.kind ||
      canonicalJson(receiptPayload.command) !== canonicalJson(params.payload) ||
      receiptPayload.issued_by !== params.actorId ||
      receiptPayload.payload_hash !== replayHash
    ) {
      return { outcome: 'rejected', code: 'IDEMPOTENCY_MISMATCH' }
    }
    if (
      params.payload.kind === 'provide_input' &&
      (!params.authorizeReplay ||
        !(await params.authorizeReplay(
          params.trx,
          {
            tenantId: params.tenantId,
            operationId: params.targetOperationId,
            sessionId: params.sessionId,
            actorId: params.actorId,
            session: {
              sourceEntityType: session.source_entity_type,
              sourceEntityId: session.source_entity_id,
              agentId: session.agent_id,
              status: session.status,
            },
          },
          toAddressedCommandReceipt(receiptPayload)
        )))
    ) {
      return { outcome: 'rejected', code: 'INPUT_REQUEST_STALE' }
    }
    return { outcome: 'replayed', receipt: toAddressedCommandReceipt(receiptPayload) }
  }

  if (params.expectedVersion !== undefined && params.expectedVersion !== session.session_version) {
    return { outcome: 'rejected', code: 'CONTROL_VERSION_CONFLICT' }
  }

  const command: AddressedCommandEnvelope = {
    schema: 'sara.research-control.v1',
    requestKey: params.requestKey,
    expectedVersion: params.expectedVersion ?? session.session_version,
    payload: params.payload,
  }
  const payloadHash = validateAddressedCommand(command)
  if (!(await params.apply())) return { outcome: 'not_applied' }

  const receivedAt = now()
  const acceptedVersion = session.session_version + 1
  const commandId = newId()
  const receiptPayload: AddressedCommandReceiptPayload = {
    schema: ADDRESSED_COMMAND_PAYLOAD_SCHEMA,
    command_id: commandId,
    target_operation_id: params.targetOperationId,
    request_key: params.requestKey,
    payload_hash: payloadHash,
    expected_version: session.session_version,
    accepted_version: acceptedVersion,
    kind: params.payload.kind,
    state: 'applied',
    issued_by: params.actorId,
    command: params.payload,
    received_at: receivedAt.toISOString(),
  }
  await params.trx
    .insertInto('agent_session_pending_event')
    .values({
      id: commandId,
      session_id: params.sessionId,
      tenant_id: params.tenantId,
      event_type: ADDRESSED_COMMAND_PENDING_EVENT_TYPE,
      dedupe_key: dedupeKey,
      merge_key: null,
      event_payload: receiptPayload,
      created_at: receivedAt,
      processed_at: receivedAt,
      disposition: 'consumed',
    })
    .execute()
  const updatedSession = await applyAddressedCommandSessionVersion(agentSessionScope(params.tenantId, params.trx), { sessionId: params.sessionId, acceptedVersion: acceptedVersion, receivedAt: receivedAt, expectedVersion: session.session_version })
  if (!updatedSession) throw new AddressedCommandAtomicApplyError('CONTROL_VERSION_CONFLICT')
  return { outcome: 'applied', receipt: toAddressedCommandReceipt(receiptPayload) }
}

const TERMINAL_SESSION_STATUSES = new Set([
  'done',
  'completed',
  'cancelled',
  'failed',
  'paused',
  'escalated',
])

class CommandInboxRunLeaseLostError extends Error {}

/**
 * The lease generation a boundary consumer must still hold, or `null` while the durability gate is
 * closed.
 *
 * The lease triple was withdrawn on 2026-08-17 because it was unapplied then and raised 42703 on
 * every task boundary. It is applied since the Schema-V1 cutover, and E08 Phase B restored it
 * behind `isAgentRuntimeDurabilityReady` in `stepRecovery.ts` and `runTerminalGuards.ts` — but not
 * here, so with durability on an expired or superseded worker could still consume a redirect. With
 * the gate closed the run row carries no lease (`createRunRecord` writes none), so fencing on it
 * then would refuse every consumption; `null` keeps that branch on the applied columns only.
 */
async function resolveCommandInboxLeaseFence(params: {
  db: Kysely<Database>
  runLeaseOwner: string
  runLeaseGeneration: number
}): Promise<RunLeaseFencePredicate | null> {
  return (await isAgentRuntimeDurabilityReady({ db: params.db }))
    ? { owner: params.runLeaseOwner, generation: params.runLeaseGeneration }
    : null
}

/**
 * Re-check, at write time, that the run this transaction is writing for is still live — and, with
 * a lease fence, still held by this worker's unexpired generation. The row lock taken at the
 * boundary already stops a takeover; this re-read additionally stops an unchanged generation from
 * consuming input after its own wall-clock lease ran out.
 */
async function assertCommandInboxRunLeaseAtWrite(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    sessionId: string
    runId: string
    leaseFence: RunLeaseFencePredicate | null
    testNow?: () => Date
  }
): Promise<void> {
  const liveRun = await getLiveCommandRunLease(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, runId: input.runId, leaseFence: input.leaseFence, now: input.testNow?.() })
  if (!liveRun) throw new CommandInboxRunLeaseLostError()
}

export type CommandInboxIngressSource = 'task_user_message' | 'chat_user_message' | 'heartbeat'

export type CommandInboxAdmission =
  | { action: 'persist_redirect_current_run'; parked: boolean }
  | { action: 'dispatch_next' }
  | {
      action: 'drop'
      reason:
        | 'heartbeat_cannot_issue_commands'
        | 'not_a_canonical_task_session'
        | 'session_terminal'
        | 'no_current_run'
        | 'run_not_active_or_parked'
    }

/** Pure routing decision: task redirects, chat queueing, and Heartbeat non-authority stay explicit. */
export function resolveCommandInboxAdmission(input: {
  source: CommandInboxIngressSource
  session?: {
    sessionType: string
    sourceEntityType: string
    agentLoopVersion: string
    status: string
    activeRunId: string | null
    runFinishedAt: Date | null
    hasOpenWait: boolean
  } | null
}): CommandInboxAdmission {
  if (input.source === 'chat_user_message') return { action: 'dispatch_next' }
  if (input.source === 'heartbeat') {
    return { action: 'drop', reason: 'heartbeat_cannot_issue_commands' }
  }

  const session = input.session
  if (
    !session ||
    session.sessionType !== 'task' ||
    session.sourceEntityType !== 'task' ||
    session.agentLoopVersion !== 'canonical'
  ) {
    return { action: 'drop', reason: 'not_a_canonical_task_session' }
  }
  if (TERMINAL_SESSION_STATUSES.has(session.status)) {
    return { action: 'drop', reason: 'session_terminal' }
  }
  if (!session.activeRunId) return { action: 'drop', reason: 'no_current_run' }
  if (session.runFinishedAt && !session.hasOpenWait) {
    return { action: 'drop', reason: 'run_not_active_or_parked' }
  }
  return {
    action: 'persist_redirect_current_run',
    parked: Boolean(session.runFinishedAt && session.hasOpenWait),
  }
}

export interface RedirectCurrentRunCommand {
  commandId: string
  sessionId: string
  receivedRunId: string
  commentId: string
  userId: string
  text: string
  createdAt: Date
}

interface RedirectCurrentRunPayload {
  schema: typeof REDIRECT_CURRENT_RUN_PAYLOAD_SCHEMA
  command_id: string
  target_session_id: string
  received_run_id: string
  source: {
    kind: 'task_comment'
    comment_id: string
    user_id: string
  }
  text: string
  received_sequence?: string | null
  application?: {
    run_id: string
    iteration: number
    applied_at: string
  }
}

export type ReceiveRedirectCurrentRunResult =
  | {
      outcome: 'received'
      parked: boolean
      command: RedirectCurrentRunCommand
      event: RuntimeEventEnvelope<'command.received'>
    }
  | { outcome: 'deduplicated'; commandId: string }
  | { outcome: 'ignored'; reason: string }

export async function receiveRedirectCurrentRunCommand(params: {
  db: Kysely<Database>
  tenantId: string
  taskId: string
  commentId: string
  userId: string
  text: string
  excludedSessionIds?: readonly string[]
  now?: () => Date
  newId?: () => string
}): Promise<ReceiveRedirectCurrentRunResult> {
  const text = params.text
  if (!text.trim()) return { outcome: 'ignored', reason: 'empty_user_message' }
  // Fail closed: the admission decision below reads `agent_session_wait`, a relation that is not
  // applied in any environment, so this path cannot run correctly and must say so rather than
  // raise a bare 42P01. This is P09 ingress from a task comment; it is not on the path a chat,
  // task or chore turn takes, so fencing it here does not gate the product.
  await assertAgentRuntimeDurabilityAvailable({
    db: params.db,
    path: 'CommandInbox.receiveRedirectCurrentRunCommand',
  })
  const now = params.now ?? (() => new Date())
  const newId = params.newId ?? (() => crypto.randomUUID())
  const dedupeKey = `${REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE}:task_comment:${params.commentId}`

  return params.db.transaction().execute(async (trx) => {
    const session = await lockRedirectTaskCommandSession(agentSessionScope(params.tenantId, trx), {
      taskId: params.taskId, commentId: params.commentId, text, excludedSessionIds: params.excludedSessionIds,
    })
    if (!session) return { outcome: 'ignored' as const, reason: 'not_a_canonical_task_session' }
    if (session.author_user_id !== params.userId) {
      return { outcome: 'ignored' as const, reason: 'comment_author_mismatch' }
    }

    const existing = await trx
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', session.id)
      .where('dedupe_key', '=', dedupeKey)
      .executeTakeFirst()
    if (existing) return { outcome: 'deduplicated' as const, commandId: existing.id }

    const run = session.active_run_id
      ? await getRedirectCommandActiveRun(agentSessionScope(params.tenantId, trx), { sessionId: session.id, runId: session.active_run_id })
      : null
    const openWait = await trx
      .selectFrom('agent_session_wait')
      .select('request_id')
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', session.id)
      .where('status', '=', 'open')
      .executeTakeFirst()
    const admission = resolveCommandInboxAdmission({
      source: 'task_user_message',
      session: {
        sessionType: session.session_type,
        sourceEntityType: session.source_entity_type,
        agentLoopVersion: session.agent_loop_version,
        status: session.status,
        activeRunId: session.active_run_id,
        runFinishedAt: run?.finished_at ?? null,
        hasOpenWait: Boolean(openWait),
      },
    })
    if (admission.action !== 'persist_redirect_current_run' || !run) {
      return {
        outcome: 'ignored' as const,
        reason: admission.action === 'drop' ? admission.reason : 'not_a_canonical_task_session',
      }
    }

    const commandId = newId()
    const createdAt = now()
    const payload: RedirectCurrentRunPayload = {
      schema: REDIRECT_CURRENT_RUN_PAYLOAD_SCHEMA,
      command_id: commandId,
      target_session_id: session.id,
      received_run_id: run.id,
      source: {
        kind: 'task_comment',
        comment_id: params.commentId,
        user_id: session.author_user_id,
      },
      text,
    }
    await trx
      .insertInto('agent_session_pending_event')
      .values({
        id: commandId,
        session_id: session.id,
        tenant_id: params.tenantId,
        event_type: REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE,
        dedupe_key: dedupeKey,
        merge_key: REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE,
        event_payload: payload,
        created_at: createdAt,
        processed_at: null,
      })
      .execute()

    const event = (
      await persistRuntimeEventInTransaction(trx, {
        event_id: runtimeEventDedupId('command', commandId, 'received'),
        tenant_id: params.tenantId,
        session_id: session.id,
        run_id: run.id,
        type: 'command.received',
        occurred_at: createdAt.toISOString(),
        payload_json: {
          status_key: 'queued',
          state: REDIRECT_CURRENT_RUN_COMMAND_KEY,
          command_key: REDIRECT_CURRENT_RUN_COMMAND_KEY,
          display: {
            display_key: 'commands.redirect_current_run.label',
            display_params: {},
          },
          issued_by: 'user',
        },
      })
    ).event

    await trx
      .updateTable('agent_session_pending_event')
      .set({ event_payload: { ...payload, received_sequence: event.sequence } })
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', session.id)
      .where('id', '=', commandId)
      .execute()

    return {
      outcome: 'received' as const,
      parked: admission.parked,
      command: {
        commandId,
        sessionId: session.id,
        receivedRunId: run.id,
        commentId: params.commentId,
        userId: session.author_user_id,
        text,
        createdAt,
      },
      event,
    }
  })
}

export type ConsumeRedirectCurrentRunResult =
  | {
      outcome: 'applied'
      commands: RedirectCurrentRunCommand[]
      events: RuntimeEventEnvelope<'command.applied'>[]
    }
  | {
      outcome: 'none' | 'fenced'
      commands: []
      events: []
    }

function parseRedirectCommand(
  row: {
    id: string
    session_id: string
    event_payload: unknown
    created_at: Date
  },
  expectedSessionId: string
): RedirectCurrentRunCommand {
  const payload = row.event_payload as Partial<RedirectCurrentRunPayload> | null
  if (
    !payload ||
    payload.schema !== REDIRECT_CURRENT_RUN_PAYLOAD_SCHEMA ||
    payload.command_id !== row.id ||
    payload.target_session_id !== expectedSessionId ||
    typeof payload.received_run_id !== 'string' ||
    payload.source?.kind !== 'task_comment' ||
    typeof payload.source.comment_id !== 'string' ||
    typeof payload.source.user_id !== 'string' ||
    typeof payload.text !== 'string' ||
    !payload.text.trim()
  ) {
    throw new Error(`Malformed ${REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE} row ${row.id}`)
  }
  return {
    commandId: row.id,
    sessionId: row.session_id,
    receivedRunId: payload.received_run_id,
    commentId: payload.source.comment_id,
    userId: payload.source.user_id,
    text: payload.text,
    createdAt: row.created_at,
  }
}

/** Consumes one boundary batch atomically with its authoritative `command.applied` events. */
export async function consumeRedirectCurrentRunCommands(params: {
  db: Kysely<Database>
  tenantId: string
  sessionId: string
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  iteration: number
  now?: () => Date
}): Promise<ConsumeRedirectCurrentRunResult> {
  if (!Number.isInteger(params.iteration) || params.iteration < 1) {
    throw new Error('Command application requires a positive iteration fence.')
  }
  const now = params.now ?? (() => new Date())
  const leaseFence = await resolveCommandInboxLeaseFence(params)

  const transaction = params.db.transaction().execute(async (trx) => {
    const session = await lockCommandRunInputSession(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId })
    if (
      !session ||
      session.active_run_id !== params.runId ||
      TERMINAL_SESSION_STATUSES.has(session.status)
    ) {
      return { outcome: 'fenced' as const, commands: [] as [], events: [] as [] }
    }

    // The `FOR UPDATE` row lock, the tenant/session/run identity and `finished_at` fence takeover
    // and late writers on the applied columns. With durability on, `leaseFence` additionally
    // requires this worker's exact unexpired lease generation (see `resolveCommandInboxLeaseFence`).
    const run = await lockCommandRunInputLease(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId, runId: params.runId, leaseFence: leaseFence, now: now() })
    if (!run || run.finished_at) {
      return { outcome: 'fenced' as const, commands: [] as [], events: [] as [] }
    }

    const rows = await trx
      .selectFrom('agent_session_pending_event')
      .select(['id', 'session_id', 'event_payload', 'created_at'])
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', params.sessionId)
      .where('event_type', '=', REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE)
      .where('processed_at', 'is', null)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()
    if (!rows.length) return { outcome: 'none' as const, commands: [] as [], events: [] as [] }

    const commands = rows.map((row) => parseRedirectCommand(row, params.sessionId))
    const events: RuntimeEventEnvelope<'command.applied'>[] = []
    for (const [index, command] of commands.entries()) {
      // The row lock prevents takeover; this fresh read additionally refuses to consume input into
      // a run that finished, or whose unchanged lease expired, between the lock and this write.
      await assertCommandInboxRunLeaseAtWrite(trx, {
        tenantId: params.tenantId,
        sessionId: params.sessionId,
        runId: params.runId,
        leaseFence,
        testNow: params.now,
      })
      const appliedAt = now()
      const payload = rows[index]!.event_payload as RedirectCurrentRunPayload
      const updated = await trx
        .updateTable('agent_session_pending_event')
        .set({
          processed_at: appliedAt,
          disposition: 'consumed',
          event_payload: {
            ...payload,
            application: {
              run_id: params.runId,
              iteration: params.iteration,
              applied_at: appliedAt.toISOString(),
            },
          },
        })
        .where('tenant_id', '=', params.tenantId)
        .where('session_id', '=', params.sessionId)
        .where('id', '=', command.commandId)
        .where('processed_at', 'is', null)
        .returning('id')
        .executeTakeFirst()
      if (!updated) throw new Error(`Command ${command.commandId} lost its consumption fence.`)

      events.push(
        (
          await persistRuntimeEventInTransaction(trx, {
            event_id: runtimeEventDedupId(
              'command',
              command.commandId,
              'applied',
              params.runId,
              String(params.iteration)
            ),
            tenant_id: params.tenantId,
            session_id: params.sessionId,
            run_id: params.runId,
            type: 'command.applied',
            occurred_at: appliedAt.toISOString(),
            payload_json: {
              status_key: 'completed',
              state: REDIRECT_CURRENT_RUN_COMMAND_KEY,
              command_key: REDIRECT_CURRENT_RUN_COMMAND_KEY,
              produced: [{ ref_kind: 'comment', ref_id: command.commentId }],
            },
          })
        ).event
      )
    }

    return { outcome: 'applied' as const, commands, events }
  })
  return transaction.catch((error: unknown) => {
    if (error instanceof CommandInboxRunLeaseLostError) {
      return { outcome: 'fenced' as const, commands: [] as [], events: [] as [] }
    }
    throw error
  })
}

export type PendingRunInputTerminalFenceResult<T> =
  | { outcome: 'terminalized'; value: T }
  | { outcome: 'pending_input' | 'fenced' }

/**
 * Makes the terminal handoff linearizable with task-message admission. Both paths lock the exact
 * session row first: an earlier redirect makes terminalization yield to the next loop boundary,
 * while a committed terminal state makes a later message ineligible instead of stranding it.
 */
export async function withPendingRunInputTerminalFence<T>(params: {
  db: Kysely<Database>
  tenantId: string
  sessionId: string
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  /** Due wake causes already presented to the provider by this exact run. */
  presentedWakeCauseIds?: readonly string[]
  terminalize: (trx: Transaction<Database>) => Promise<T>
  now?: () => Date
}): Promise<PendingRunInputTerminalFenceResult<T>> {
  const now = params.now ?? (() => new Date())
  const leaseFence = await resolveCommandInboxLeaseFence(params)
  return params.db.transaction().execute(async (trx) => {
    const session = await lockCommandRunInputSession(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId })
    if (
      !session ||
      session.active_run_id !== params.runId ||
      TERMINAL_SESSION_STATUSES.has(session.status)
    ) {
      return { outcome: 'fenced' as const }
    }

    // Same run fence as `consumeRedirectCurrentRunCommands`: applied columns always, the lease
    // generation only while the durability gate is open. This sits on the terminal handoff every
    // task run takes, so a closed gate must name no lease column here.
    const run = await lockCommandRunInputLease(agentSessionScope(params.tenantId, trx), { sessionId: params.sessionId, runId: params.runId, leaseFence: leaseFence, now: now() })
    if (!run || run.finished_at) {
      return { outcome: 'fenced' as const }
    }

    // One session-row lock linearizes every exact task-loop boundary input against terminalization.
    // P11 result delivery uses the same fence as P09 commands; adding a second terminal handoff
    // would leave a race between two otherwise-canonical consumers.
    const pendingRows = await trx
      .selectFrom('agent_session_pending_event')
      .select(['id', 'event_type', 'event_payload', 'created_at'])
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', params.sessionId)
      .where((expression) =>
        expression.or([
          expression('event_type', 'in', [
            REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE,
            SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
          ]),
          sql<boolean>`event_payload -> ${sql.lit(
            SESSION_WAKE_CAUSE_PAYLOAD_KEY
          )} ->> 'schema' = ${SESSION_WAKE_CAUSE_SCHEMA}`,
        ])
      )
      .where('processed_at', 'is', null)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()
    const pendingSpecializedInput = pendingRows.some(
      (row) =>
        row.event_type === REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE ||
        row.event_type === SUBPROCESS_RESULT_PENDING_EVENT_TYPE
    )
    const dueWakeCauses = dueSessionWakeCausesFromRows(pendingRows, {
      tenantId: params.tenantId,
      sessionId: params.sessionId,
      now: now(),
    })
    const presentedWakeCauseIds = new Set(params.presentedWakeCauseIds ?? [])
    const unpresentedDueWakeCause = dueWakeCauses.some(
      (cause) => !presentedWakeCauseIds.has(cause.causeId)
    )
    if (pendingSpecializedInput || unpresentedDueWakeCause) {
      return { outcome: 'pending_input' as const }
    }

    return { outcome: 'terminalized' as const, value: await params.terminalize(trx) }
  })
}

export interface RedirectTranscriptEntry {
  message: { role: 'user'; content: string }
  provenance: 'user_authored' | 'runtime_instruction'
  sourceIdentity: string | null
  observedAt: Date
}

/**
 * Preserves every user text as its own user-authored message. Arrival order makes the newest text
 * the current direction; the final mechanical instruction forces a new plan without inventing one.
 */
export function buildRedirectCurrentRunTranscript(
  commands: readonly RedirectCurrentRunCommand[],
  observedAt: Date = new Date()
): RedirectTranscriptEntry[] {
  if (!commands.length) return []
  return [
    ...commands.map((command) => ({
      message: { role: 'user' as const, content: command.text },
      provenance: 'user_authored' as const,
      sourceIdentity: `task_comment:${command.commentId}`,
      observedAt: command.createdAt,
    })),
    {
      message: {
        role: 'user' as const,
        content:
          '[RUNTIME INSTRUCTION]: Re-plan before the next action. The newest user-authored message immediately above is the current redirect. Preserve every earlier user message as context, while the newest redirect controls the current plan.',
      },
      provenance: 'runtime_instruction' as const,
      sourceIdentity: null,
      observedAt,
    },
  ]
}
