import { agentSessionScope, getLiveSubprocessPendingInputRun, getTerminalSubprocessPendingInputParentRun, lockSubprocessPendingInputRun, lockSubprocessPendingInputSession, lockTerminalSubprocessPendingInputReceiptRun, lockTerminalSubprocessPendingInputSession } from '../../../db/repositories/agentSession'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { z } from 'zod'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { whereRunLeaseHeld, type RunLeaseFencePredicate } from '../runtime/runTerminalGuards'
import {
  assertAgentRuntimeDurabilityAvailable,
  isAgentRuntimeDurabilityReady,
} from '../runtime/schemaReadiness'
import { assertBoundedCanonicalSubprocessJson } from './boundedJson'
import { subprocessReviewedResultIdentity, subprocessTerminalResultCandidateSchema } from './result'

export const SUBPROCESS_RESULT_PENDING_EVENT_TYPE = 'subprocess.result.available' as const
export const SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE = 'subprocess_result_ref' as const
export const SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA =
  'sara.subprocess-result-pending-input.v1' as const
// Task prompt context renders at most five 4 KiB context blocks. The typed runtime input follows
// the same aggregate envelope instead of allowing each historically stored 128 KiB result to
// accumulate into an unbounded provider request.
export const SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_COUNT = 5
export const SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_CANONICAL_BYTES = 5 * 4_000

const TERMINAL_SESSION_STATUSES = new Set([
  'done',
  'completed',
  'cancelled',
  'failed',
  'paused',
  'escalated',
])

class SubprocessPendingInputRunLeaseLostError extends Error {}

/**
 * Write-time re-check that the run is still live — and, with a lease fence, still held by this
 * worker's unexpired owner/generation at the injected clock or `statement_timestamp()`. The lease
 * half was withdrawn on 2026-08-17 while its columns were unapplied (42703 on every task boundary);
 * they are in the Schema V1 baseline now, so it is back behind the durability gate exactly as in
 * `CommandInbox.ts`. With the gate closed `leaseFence` is `null` and this is the applied half only.
 */
async function assertSubprocessPendingInputRunLeaseAtWrite(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    sessionId: string
    runId: string
    leaseFence: RunLeaseFencePredicate | null
    testNow?: () => Date
  }
): Promise<void> {
  const liveRun = await getLiveSubprocessPendingInputRun(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, runId: input.runId, leaseFence: input.leaseFence, observedAt: input.testNow?.() })
  if (!liveRun) throw new SubprocessPendingInputRunLeaseLostError()
}

const refSchema = (kind: 'subprocess' | 'subprocess_result') =>
  z
    .object({
      ref_kind: z.literal(kind),
      ref_id: z.string().uuid(),
    })
    .strict()

export const subprocessResultPendingPayloadSchema = z
  .object({
    subprocess_ref: refSchema('subprocess'),
    result_ref: refSchema('subprocess_result'),
    terminal_status: z.enum([
      'completed',
      'failed',
      'needs_input',
      'budget_exhausted',
      'deadline_exceeded',
      'cancelled',
    ]),
  })
  .strict()

export const chatSubprocessResultDeliveryReceiptSchema = z
  .object({
    schema: z.literal('sara.chat-subprocess-result-delivery-receipt.v1'),
    outcome: z.enum(['assistant_message', 'owner_inbox_only']),
    reason: z.enum(['thread_unavailable', 'requester_access_unavailable']).nullable(),
    tenant_id: z.string().uuid(),
    thread_id: z.string().uuid(),
    requester_user_id: z.string().uuid(),
    dispatch_id: z.string().uuid(),
    result_id: z.string().uuid(),
    result_kind: z.string().min(1).max(128),
    review_revision_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    parent_session_id: z.string().uuid(),
    parent_session_version: z.number().int().nonnegative(),
    parent_active_run_id: z.string().uuid().nullable(),
    parent_run_id: z.string().uuid(),
    child_session_id: z.string().uuid(),
    child_run_id: z.string().uuid(),
    evidence_research_run_id: z.string().uuid(),
    workplanner_run_id: z.string().uuid(),
    message_id: z.string().uuid().nullable(),
  })
  .strict()
  .superRefine((receipt, context) => {
    if (receipt.outcome === 'assistant_message' && (!receipt.message_id || receipt.reason)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['message_id'],
        message: 'Assistant-message receipts require one message id and no fallback reason.',
      })
    }
    if (receipt.outcome === 'owner_inbox_only' && (!receipt.reason || receipt.message_id)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: 'Inbox-only receipts require a reason and no message id.',
      })
    }
  })

export type ChatSubprocessResultDeliveryReceipt = z.infer<
  typeof chatSubprocessResultDeliveryReceiptSchema
>

/** Canonical idempotent owner-inbox event writer shared by the normal and terminal-Chat paths. */
export async function appendSubprocessResultPendingEventInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    sessionId: string
    subprocessId: string
    resultId: string
    terminalStatus: z.infer<typeof subprocessResultPendingPayloadSchema>['terminal_status']
    now: Date
  }
): Promise<string> {
  const dedupeKey = `subprocess.result:${input.resultId}`
  const existing = await trx
    .selectFrom('agent_session_pending_event')
    .select(['id', 'event_type', 'event_payload'])
    .where('tenant_id', '=', input.tenantId)
    .where('session_id', '=', input.sessionId)
    .where('dedupe_key', '=', dedupeKey)
    .limit(1)
    .executeTakeFirst()
  const payload = {
    subprocess_ref: { ref_kind: 'subprocess' as const, ref_id: input.subprocessId },
    result_ref: { ref_kind: 'subprocess_result' as const, ref_id: input.resultId },
    terminal_status: input.terminalStatus,
  }
  if (existing) {
    const parsed = subprocessResultPendingPayloadSchema.safeParse(existing.event_payload)
    if (
      existing.event_type !== SUBPROCESS_RESULT_PENDING_EVENT_TYPE ||
      !parsed.success ||
      !isDeepStrictEqual(parsed.data, payload)
    ) {
      throw new Error('SUBPROCESS_RESULT_CONFLICT: pending-input dedupe identity mismatch')
    }
    return existing.id
  }

  const insertedId = randomUUID()
  await trx
    .insertInto('agent_session_pending_event')
    .values({
      id: insertedId,
      tenant_id: input.tenantId,
      session_id: input.sessionId,
      event_type: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
      dedupe_key: dedupeKey,
      merge_key: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
      event_payload: payload,
      created_at: input.now,
      processed_at: null,
    })
    .execute()
  return insertedId
}

const contextMetadataSchema = z
  .object({
    schema: z.literal(SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA),
    pending_event_id: z.string().uuid(),
    subprocess_ref: refSchema('subprocess'),
    result_ref: refSchema('subprocess_result'),
    terminal_status: subprocessResultPendingPayloadSchema.shape.terminal_status,
  })
  .strict()

export interface SubprocessResultRuntimeInput {
  contextBlockId: string
  pendingEventId: string
  subprocessId: string
  resultId: string
  terminalStatus:
    | 'completed'
    | 'failed'
    | 'needs_input'
    | 'budget_exhausted'
    | 'deadline_exceeded'
    | 'cancelled'
  resultJson: unknown
  evidenceRefs: unknown[]
  artifactRefs: unknown[]
  createdRefs: unknown[]
  unresolved: unknown[]
  nextActions: unknown[]
  createdAt: Date
}

export type ConsumeSubprocessResultPendingInputsResult =
  | { outcome: 'fenced'; inputs: [] }
  | {
      outcome: 'ready' | 'none'
      inputs: SubprocessResultRuntimeInput[]
      newlyProcessed: number
    }

function failClosed(message: string): never {
  throw new Error(`SUBPROCESS_RESULT_PENDING_INPUT_INVALID: ${message}`)
}

function exactRefContent(payload: z.infer<typeof subprocessResultPendingPayloadSchema>): string {
  return JSON.stringify({
    schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
    subprocess_ref: payload.subprocess_ref,
    result_ref: payload.result_ref,
    terminal_status: payload.terminal_status,
  })
}

async function materializePendingRows(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    sessionId: string
    sessionAgentId: string
    runId: string
    runLeaseOwner: string
    runLeaseGeneration: number
    leaseFence: RunLeaseFencePredicate | null
    testNow?: () => Date
    now: Date
    onlyResultId?: string
  }
): Promise<number> {
  let pendingQuery = trx
    .selectFrom('agent_session_pending_event')
    .select(['id', 'event_payload', 'created_at'])
    .where('tenant_id', '=', input.tenantId)
    .where('session_id', '=', input.sessionId)
    .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
    .where('processed_at', 'is', null)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
  if (input.onlyResultId) {
    pendingQuery = pendingQuery.where(
      sql<boolean>`event_payload @> ${JSON.stringify({
        result_ref: { ref_kind: 'subprocess_result', ref_id: input.onlyResultId },
      })}::jsonb`
    )
  }
  const pendingRows = await pendingQuery.forUpdate().execute()

  // Fail closed before the first `agent_subprocess_*` read. Those relations are not applied in any
  // environment, so a pending row can only be reached in a world where P10/P11 is real. The check
  // is deliberately *after* the pending-event scan: that table IS applied, it is empty of these
  // events today, and every task iteration boundary runs this function — fencing above this line
  // would take the task loop down, which is the outage this change exists to end.
  if (pendingRows.length) {
    await assertAgentRuntimeDurabilityAvailable({
      db: trx,
      path: 'subprocess.resultPendingInput.materializePendingRows',
    })
  }

  for (const pending of pendingRows) {
    const parsed = subprocessResultPendingPayloadSchema.safeParse(pending.event_payload)
    if (!parsed.success) failClosed(`malformed pending event ${pending.id}`)
    const payload = parsed.data

    const binding = await trx
      .selectFrom('agent_subprocess_result as result')
      .innerJoin('agent_subprocess_dispatch as dispatch', (join) =>
        join
          .onRef('dispatch.id', '=', 'result.subprocess_id')
          .onRef('dispatch.tenant_id', '=', 'result.tenant_id')
      )
      .select([
        'result.id as result_id',
        'result.subprocess_id',
        'result.terminal_status',
        'result.outbox_state',
        'dispatch.parent_session_id',
        'dispatch.owner_employee_id',
      ])
      .where('result.tenant_id', '=', input.tenantId)
      .where('result.id', '=', payload.result_ref.ref_id)
      .where('result.subprocess_id', '=', payload.subprocess_ref.ref_id)
      .executeTakeFirst()
    if (
      !binding ||
      binding.parent_session_id !== input.sessionId ||
      binding.owner_employee_id !== input.sessionAgentId ||
      binding.terminal_status !== payload.terminal_status ||
      binding.outbox_state !== 'delivered'
    ) {
      failClosed(`foreign, forged, or undelivered pending event ${pending.id}`)
    }

    const metadata = {
      schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
      pending_event_id: pending.id,
      subprocess_ref: payload.subprocess_ref,
      result_ref: payload.result_ref,
      terminal_status: payload.terminal_status,
    } satisfies z.infer<typeof contextMetadataSchema>
    await assertSubprocessPendingInputRunLeaseAtWrite(trx, input)
    const existingBlock = await trx
      .selectFrom('agent_session_context_block')
      .select(['id', 'session_id', 'tenant_id', 'block_type', 'content', 'metadata'])
      .where('id', '=', binding.result_id)
      .executeTakeFirst()
    if (existingBlock) {
      const existingMetadata = contextMetadataSchema.safeParse(existingBlock.metadata)
      if (
        existingBlock.tenant_id !== input.tenantId ||
        existingBlock.session_id !== input.sessionId ||
        existingBlock.block_type !== SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE ||
        existingBlock.content !== exactRefContent(payload) ||
        !existingMetadata.success ||
        existingMetadata.data.result_ref.ref_id !== binding.result_id ||
        existingMetadata.data.subprocess_ref.ref_id !== binding.subprocess_id
      ) {
        failClosed(`context identity conflict for result ${binding.result_id}`)
      }
    } else {
      await trx
        .insertInto('agent_session_context_block')
        .values({
          // The authoritative result UUID is also the projection identity. A duplicate pending
          // row therefore cannot create a second model input or a second semantic state machine.
          id: binding.result_id,
          tenant_id: input.tenantId,
          session_id: input.sessionId,
          block_type: SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE,
          generation: 0,
          content: exactRefContent(payload),
          metadata,
          created_at: pending.created_at,
        })
        .execute()
    }

    await assertSubprocessPendingInputRunLeaseAtWrite(trx, input)
    const processed = await trx
      .updateTable('agent_session_pending_event')
      .set({ processed_at: input.now, disposition: 'consumed' })
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.sessionId)
      .where('id', '=', pending.id)
      .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
      .where('processed_at', 'is', null)
      .returning('id')
      .executeTakeFirst()
    if (!processed) failClosed(`pending event ${pending.id} lost its processing fence`)
  }
  return pendingRows.length
}

async function loadBoundInputs(
  trx: Transaction<Database>,
  input: { tenantId: string; sessionId: string; sessionAgentId: string; onlyResultId?: string }
): Promise<SubprocessResultRuntimeInput[]> {
  let blockQuery = trx
    .selectFrom('agent_session_context_block')
    .select(['id', 'metadata', 'created_at'])
    .where('tenant_id', '=', input.tenantId)
    .where('session_id', '=', input.sessionId)
    .where('block_type', '=', SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE)
    // Newest bounded reconstruction window. UUID ordering is binary and collation-independent;
    // reversing below gives the model stable oldest-to-newest synthesis order.
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_COUNT)
  if (input.onlyResultId) blockQuery = blockQuery.where('id', '=', input.onlyResultId)
  const blocks = await blockQuery.execute()

  // Same shape as `materializePendingRows`: `agent_session_context_block` is applied and is scanned
  // on every task iteration boundary, but resolving a block back to its result row reads the
  // unapplied `agent_subprocess_*` relations, so that step fails closed.
  if (blocks.length) {
    await assertAgentRuntimeDurabilityAvailable({
      db: trx,
      path: 'subprocess.resultPendingInput.loadBoundInputs',
    })
  }

  const runtimeInputs: SubprocessResultRuntimeInput[] = []
  for (const block of blocks.reverse()) {
    const parsedMetadata = contextMetadataSchema.safeParse(block.metadata)
    if (!parsedMetadata.success) failClosed(`malformed result context block ${block.id}`)
    const metadata = parsedMetadata.data
    if (block.id !== metadata.result_ref.ref_id) {
      failClosed(`result context block ${block.id} does not match its result ref`)
    }

    const row = await trx
      .selectFrom('agent_subprocess_result as result')
      .innerJoin('agent_subprocess_dispatch as dispatch', (join) =>
        join
          .onRef('dispatch.id', '=', 'result.subprocess_id')
          .onRef('dispatch.tenant_id', '=', 'result.tenant_id')
      )
      .select([
        'result.id',
        'result.tenant_id',
        'result.subprocess_id',
        'result.terminal_status',
        'result.result_json',
        'result.evidence_refs_json',
        'result.artifact_refs_json',
        'result.created_refs_json',
        'result.unresolved_json',
        'result.next_actions_json',
        'result.outbox_state',
        'result.created_at',
        'dispatch.parent_session_id',
        'dispatch.owner_employee_id',
      ])
      .where('result.tenant_id', '=', input.tenantId)
      .where('result.id', '=', metadata.result_ref.ref_id)
      .where('result.subprocess_id', '=', metadata.subprocess_ref.ref_id)
      .executeTakeFirst()
    if (
      !row ||
      row.parent_session_id !== input.sessionId ||
      row.owner_employee_id !== input.sessionAgentId ||
      row.outbox_state !== 'delivered' ||
      row.terminal_status !== metadata.terminal_status
    ) {
      failClosed(`result context block ${block.id} lost its exact owner binding`)
    }

    const bounded = subprocessTerminalResultCandidateSchema.safeParse({
      id: row.id,
      tenant_id: row.tenant_id,
      subprocess_id: row.subprocess_id,
      terminal_status: row.terminal_status,
      result_json: row.result_json,
      evidence_refs: row.evidence_refs_json,
      artifact_refs: row.artifact_refs_json,
      created_refs: row.created_refs_json,
      unresolved: row.unresolved_json,
      next_actions: row.next_actions_json,
    })
    if (!bounded.success) failClosed(`result ${row.id} violates the bounded result contract`)
    runtimeInputs.push({
      contextBlockId: block.id,
      pendingEventId: metadata.pending_event_id,
      subprocessId: bounded.data.subprocess_id,
      resultId: bounded.data.id,
      terminalStatus: bounded.data.terminal_status,
      resultJson: bounded.data.result_json,
      evidenceRefs: bounded.data.evidence_refs,
      artifactRefs: bounded.data.artifact_refs,
      createdRefs: bounded.data.created_refs,
      unresolved: bounded.data.unresolved,
      nextActions: bounded.data.next_actions,
      createdAt: row.created_at,
    })
  }
  assertSubprocessResultRuntimeInputBudget(runtimeInputs)
  return runtimeInputs
}

export function assertSubprocessResultRuntimeInputBudget(
  inputs: readonly SubprocessResultRuntimeInput[]
): void {
  if (inputs.length > SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_COUNT) {
    failClosed(
      `historical result count ${inputs.length} exceeds ${SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_COUNT}`
    )
  }
  let totalBytes = 0
  for (const input of inputs) {
    const canonical = assertBoundedCanonicalSubprocessJson(
      {
        subprocess_ref: { ref_kind: 'subprocess', ref_id: input.subprocessId },
        result_ref: { ref_kind: 'subprocess_result', ref_id: input.resultId },
        terminal_status: input.terminalStatus,
        result_json: input.resultJson,
        evidence_refs: input.evidenceRefs,
        artifact_refs: input.artifactRefs,
        created_refs: input.createdRefs,
        unresolved: input.unresolved,
        next_actions: input.nextActions,
      },
      {
        label: 'subprocess runtime input',
        maxBytes: SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_CANONICAL_BYTES,
      }
    )
    totalBytes += Buffer.byteLength(canonical, 'utf8')
    if (totalBytes > SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_CANONICAL_BYTES) {
      failClosed(
        `aggregate result input exceeds ${SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_CANONICAL_BYTES} canonical JSON bytes`
      )
    }
  }
}

/**
 * Converts ref-only delivery inputs into durable ref-only context projections and reloads every
 * exposed value from the exact authoritative result row. Processing and projection happen under
 * the current parent run lease, so restart reconstruction never depends on in-memory transcript.
 */
export async function consumeSubprocessResultPendingInputs(params: {
  db: Kysely<Database>
  tenantId: string
  sessionId: string
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  expectedSessionVersion: number
  now?: () => Date
}): Promise<ConsumeSubprocessResultPendingInputsResult> {
  return params.db
    .transaction()
    .execute((trx) => consumeSubprocessResultPendingInputsInTransaction({ ...params, db: trx }))
    .catch((error: unknown) => {
      if (error instanceof SubprocessPendingInputRunLeaseLostError) {
        return { outcome: 'fenced', inputs: [] as [] }
      }
      throw error
    })
}

/**
 * Transaction-local companion for owners that atomically append the pending result event, ACK its
 * outbox row, and materialize the exact result into a newly-created run. This intentionally shares
 * the same row materializers and lease fences as the standalone consumer above.
 */
export async function consumeSubprocessResultPendingInputsInTransaction(params: {
  db: Transaction<Database>
  tenantId: string
  sessionId: string
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  expectedSessionVersion: number
  now?: () => Date
}): Promise<ConsumeSubprocessResultPendingInputsResult> {
  const observedAt = (params.now ?? (() => new Date()))()
  const leaseFence: RunLeaseFencePredicate | null = (await isAgentRuntimeDurabilityReady({
    db: params.db,
  }))
    ? { owner: params.runLeaseOwner, generation: params.runLeaseGeneration }
    : null
  const session = await lockSubprocessPendingInputSession(agentSessionScope(params.tenantId, params.db), { sessionId: params.sessionId })
  if (
    !session ||
    session.active_run_id !== params.runId ||
    session.lock_status !== 'processing' ||
    Number(session.session_version) !== params.expectedSessionVersion ||
    TERMINAL_SESSION_STATUSES.has(session.status)
  ) {
    return { outcome: 'fenced', inputs: [] as [] }
  }

  const run = await lockSubprocessPendingInputRun(agentSessionScope(params.tenantId, params.db), { sessionId: params.sessionId, runId: params.runId, leaseFence: leaseFence, observedAt: params.now ? observedAt : undefined })
  if (!run || run.finished_at) return { outcome: 'fenced', inputs: [] as [] }

  const newlyProcessed = await materializePendingRows(params.db, {
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    sessionAgentId: session.agent_id,
    runId: params.runId,
    runLeaseOwner: params.runLeaseOwner,
    runLeaseGeneration: params.runLeaseGeneration,
    leaseFence,
    testNow: params.now,
    now: observedAt,
  })
  const inputs = await loadBoundInputs(params.db, {
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    sessionAgentId: session.agent_id,
  })
  return {
    outcome: inputs.length > 0 ? 'ready' : 'none',
    inputs,
    newlyProcessed,
  }
}

/**
 * The terminal-Chat receipt run consumes only its exact delivered child result. Unlike the normal
 * loop consumer above, it is intentionally allowed to run while the parent session remains
 * completed and still points at the immutable parent run. The receipt run's own live lease and
 * the persisted parent-session version are both revalidated; this does not reopen or rewrite the
 * parent session.
 */
export async function consumeTerminalChatSubprocessResultPendingInputInTransaction(params: {
  db: Transaction<Database>
  tenantId: string
  sessionId: string
  parentRunId: string
  expectedParentSessionVersion: number
  expectedParentActiveRunId: string | null
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  resultId: string
  expectedReceipt: ChatSubprocessResultDeliveryReceipt
  now: Date
}): Promise<SubprocessResultRuntimeInput> {
  const session = await lockTerminalSubprocessPendingInputSession(agentSessionScope(params.tenantId, params.db), { sessionId: params.sessionId })
  const assistantMessageOutcome = params.expectedReceipt.outcome === 'assistant_message'
  if (
    !session ||
    session.session_type !== 'chat' ||
    session.source_entity_type !== 'chat_thread' ||
    (assistantMessageOutcome &&
      (session.status !== 'completed' || session.lock_status !== 'idle')) ||
    session.active_run_id !== params.expectedParentActiveRunId ||
    Number(session.session_version) !== params.expectedParentSessionVersion
  ) {
    throw new Error('SUBPROCESS_RESULT_PENDING_INPUT_INVALID: terminal Chat parent fence changed')
  }

  const parentRun = await getTerminalSubprocessPendingInputParentRun(agentSessionScope(params.tenantId, params.db), { sessionId: params.sessionId, runId: params.parentRunId })
  if (!parentRun?.finished_at) {
    throw new Error(
      'SUBPROCESS_RESULT_PENDING_INPUT_INVALID: terminal Chat parent run is not final'
    )
  }

  const receiptRun = await lockTerminalSubprocessPendingInputReceiptRun(agentSessionScope(params.tenantId, params.db), { sessionId: params.sessionId, runId: params.runId, leaseOwner: params.runLeaseOwner, leaseGeneration: params.runLeaseGeneration })
  const scope = receiptRun?.tool_scope_snapshot_json as Record<string, unknown> | undefined
  const storedReceipt = chatSubprocessResultDeliveryReceiptSchema.safeParse(scope?.delivery_receipt)
  if (
    !receiptRun ||
    scope?.source_type !== 'chat' ||
    !Array.isArray(scope.tools) ||
    scope.tools.length !== 0 ||
    !storedReceipt.success ||
    !isDeepStrictEqual(storedReceipt.data, params.expectedReceipt) ||
    storedReceipt.data.result_id !== params.resultId ||
    storedReceipt.data.parent_session_id !== params.sessionId ||
    storedReceipt.data.parent_run_id !== params.parentRunId ||
    storedReceipt.data.parent_session_version !== params.expectedParentSessionVersion ||
    storedReceipt.data.parent_active_run_id !== params.expectedParentActiveRunId
  ) {
    throw new Error('SUBPROCESS_RESULT_PENDING_INPUT_INVALID: terminal Chat receipt run mismatch')
  }

  const newlyProcessed = await materializePendingRows(params.db, {
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    sessionAgentId: session.agent_id,
    runId: params.runId,
    runLeaseOwner: params.runLeaseOwner,
    runLeaseGeneration: params.runLeaseGeneration,
    leaseFence: { owner: params.runLeaseOwner, generation: params.runLeaseGeneration },
    now: params.now,
    onlyResultId: params.resultId,
  })
  const inputs = await loadBoundInputs(params.db, {
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    sessionAgentId: session.agent_id,
    onlyResultId: params.resultId,
  })
  if (inputs.length !== 1 || inputs[0]?.resultId !== params.resultId || newlyProcessed > 1) {
    throw new Error(
      'SUBPROCESS_RESULT_PENDING_INPUT_INVALID: exact terminal Chat result is missing'
    )
  }
  return inputs[0]
}

/** The child transcript/objective are intentionally absent; only the bounded result contract enters. */
export function buildSubprocessResultRuntimeMessage(input: SubprocessResultRuntimeInput): {
  role: 'user'
  content: string
} {
  let reviewRevisionHash: string | null = null
  let hashUnavailableReason = 'result_json_schema_missing_or_invalid'
  const resultKind =
    input.resultJson && typeof input.resultJson === 'object' && !Array.isArray(input.resultJson)
      ? (input.resultJson as Record<string, unknown>).schema
      : null
  if (typeof resultKind === 'string' && resultKind.length > 0 && resultKind.length <= 128) {
    try {
      reviewRevisionHash = subprocessReviewedResultIdentity(input.resultJson).review_revision_hash
    } catch {
      hashUnavailableReason = 'canonical_result_json_identity_unavailable'
    }
  }
  return {
    role: 'user',
    content: JSON.stringify(
      {
        type: 'subprocess_result_available',
        subprocess_ref: { ref_kind: 'subprocess', ref_id: input.subprocessId },
        result_ref: { ref_kind: 'subprocess_result', ref_id: input.resultId },
        review_revision_hash: reviewRevisionHash,
        ...(reviewRevisionHash
          ? {
              review_revision_hash_scope:
                'SHA-256 of canonical result_json only; excludes evidence_refs, artifact_refs, created_refs, unresolved, next_actions, terminal_status, and delivery state.',
            }
          : { review_revision_hash_unavailable_reason: hashUnavailableReason }),
        terminal_status: input.terminalStatus,
        result_json: input.resultJson,
        evidence_refs: input.evidenceRefs,
        artifact_refs: input.artifactRefs,
        created_refs: input.createdRefs,
        unresolved: input.unresolved,
        next_actions: input.nextActions,
        semantics:
          input.terminalStatus === 'needs_input'
            ? 'Child execution ended with input required. This is result availability, not successful work completion.'
            : 'Terminal child execution result is available. Parent work completion remains server-gated.',
      },
      null,
      2
    ),
  }
}
