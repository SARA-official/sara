import { markedAnswer } from '../start/previousMarks'
import { normalizeLegacyToolName } from '@sara/contracts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getOwnerThreadArchiveState } from '../../../db/repositories/chat'
import { agentSessionScope, getMemoryPassSourceRunOrder, getPlainLeanMemoryPassSourceMessage, getPreviousCommittedMemoryPass, listMemoryPassDeltaTurnsPage, listMemoryPassOwnStepsPage } from '../../../db/repositories/agentSession'
import { materializeChatSentTranscript } from './chatSentTranscriptStore'
import { sql, type Kysely, type RawBuilder, type InferResult } from 'kysely'
import type { Database } from '../../../config/database'
import { runtimeEventDedupId } from './emitRuntimeEvent'
import type { SerializedProviderRequest } from '../../../ai-runtime/gateway/types'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { ChatMemoryPassSource } from '../../../services/chat/memory-pass/ChatMemoryPassTrigger'
import { createHash } from 'node:crypto'

import type { ChatSdkReadEvidence } from '../sdk/sdkHost'
import { findRunSourceVisibility, findWithheldKnowledgeSources } from '../../../db/repositories/objectRef'

export interface ChatProgramMemoryEvidence {
  sessionId: string
  turnId: string
  sourceMessageId: string
  sources: ChatSdkReadEvidence
  reads: unknown[]
  result: unknown
}

export type ChatProgramMemoryStep = {
  id: string
  runId: string
  agentId: string
  turnId: string
  userMessageId: string
  replyId: string
  createdAt: Date
  evidence: ChatProgramMemoryEvidence | null
  failedProgramInReply?: boolean
}

const programRecord = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

function chatProgramMemoryEvidence(value: unknown, sessionId: string, turnId: string, sourceMessageId: string): ChatProgramMemoryEvidence | null {
  const receipt = programRecord(value)
  const sources = programRecord(receipt.sources)
  const strings = (items: unknown): items is string[] => Array.isArray(items) && items.every(item => typeof item === 'string')
  if (receipt.sessionId !== sessionId || receipt.turnId !== turnId || receipt.sourceMessageId !== sourceMessageId || !Object.hasOwn(receipt, 'result') ||
      !Array.isArray(receipt.reads) || !Array.isArray(sources.wikiReads) || !strings(sources.sourceRefs) ||
      !strings(sources.noteBodies) || !strings(sources.dealReceipts)) return null
  return { sessionId, turnId, sourceMessageId, sources: { sourceRefs: sources.sourceRefs, noteBodies: sources.noteBodies,
    wikiReads: sources.wikiReads, dealReceipts: sources.dealReceipts }, reads: receipt.reads, result: receipt.result }
}

/** Separate from the bounded diagnostic result; the ordinary step transaction owns the evidence. */
export async function persistChatProgramMemoryEvidence(db: Kysely<Database>, input: {
  tenantId: string; stepId: string; evidence: ChatProgramMemoryEvidence; generation: number
}) {
  await db.insertInto('agent_session_context_block').values({
    id: input.stepId, tenant_id: input.tenantId, session_id: input.evidence.sessionId,
    block_type: 'chat_program_memory_evidence', generation: input.generation,
    content: '[Chat program read evidence; never rendered as an instruction]',
    metadata: input.evidence, created_at: new Date(),
  }).onConflict(conflict => conflict.column('id').doNothing()).execute()
}

/** The sources of stored programs in the selected runs. A program without its stored evidence is absent here. */
export async function readStoredProgramSources(db: Kysely<Database>, tenantId: string, runId: string | readonly string[],
  stepIds: readonly string[], programs?: Map<string, ChatProgramMemoryEvidence>): Promise<Map<string, ChatSdkReadEvidence>> {
  if (!stepIds.length) return new Map()
  const rows = await db.selectFrom('agent_session_step as step')
    .innerJoin('agent_session_run as run', join => join.onRef('run.id', '=', 'step.run_id').onRef('run.tenant_id', '=', 'step.tenant_id'))
    .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.tenant_id', '=', 'run.tenant_id'))
    .innerJoin('agent_session_context_block as evidence', join => join.onRef('evidence.id', '=', 'step.id')
      .onRef('evidence.session_id', '=', 'step.session_id').onRef('evidence.tenant_id', '=', 'step.tenant_id')
      .on('evidence.block_type', '=', 'chat_program_memory_evidence'))
    .select(['step.id', 'step.session_id', 'turn.id as turn_id', 'turn.user_message_id', 'evidence.metadata'])
    .where('step.tenant_id', '=', tenantId).where('step.run_id', 'in', typeof runId === 'string' ? [runId] : runId).where('step.id', 'in', stepIds).execute()
  return new Map(rows.flatMap(row => {
    const evidence = row.user_message_id &&
      chatProgramMemoryEvidence(row.metadata, row.session_id, row.turn_id, row.user_message_id)
    if (evidence) programs?.set(row.id, evidence)
    return evidence ? [[row.id, evidence.sources] as const] : []
  }))
}

type ChatProgramMemoryScope = Pick<ChatMemoryPassSource, 'tenantId' | 'requestedByUserId' | 'threadId' | 'sessionId'>

export interface ChatProgramMemoryLineage {
  thread_id: string
  session_id: string
  steps: Array<{ step_id: string; reply_id: string }>
}

/** Resolve only successful steps of delivered replies in this owner's exact chat and session. */
export async function readChatProgramMemorySteps(db: Kysely<Database>, source: ChatProgramMemoryScope,
  replyIds: readonly string[]): Promise<ChatProgramMemoryStep[]> {
  if (!replyIds.length) return []
  return (await readProgramRows(db, source, replyIds)).map(row => row.step)
}

async function readProgramRows(db: Kysely<Database>, source: ChatProgramMemoryScope,
  replyIds: readonly string[], page?: readonly { thread: string; session: string; reply: string }[]) {
  const requested = page ? sql`SELECT thread, session, reply FROM jsonb_to_recordset(${JSON.stringify(page)}::jsonb)
    requested(thread uuid, session uuid, reply uuid)` : undefined
  return programSteps(await programRowsQuery(db, source, replyIds, requested).execute())
}

function programRowsQuery(db: Kysely<Database>, source: Pick<ChatProgramMemoryScope, 'tenantId' | 'requestedByUserId'> &
  Partial<Pick<ChatProgramMemoryScope, 'threadId' | 'sessionId'>>, replyIds: readonly string[] | RawBuilder<unknown>,
  page?: RawBuilder<unknown>) {
  return db.selectFrom('chat_turn as turn')
    .$if(!page, query => query.modifyFront(sql`/* named_plan:chat_program_steps_v1 */`))
    .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id').onRef('thread.tenant_id', '=', 'turn.tenant_id'))
    .innerJoin('chat_messages as reply', join => join.onRef('reply.id', '=', 'turn.final_message_id').onRef('reply.thread_id', '=', 'thread.id'))
    .innerJoin('agent_session_run as run', join => join.onRef('run.id', '=', 'reply.agent_session_run_id')
      .onRef('run.tenant_id', '=', 'turn.tenant_id').onRef('run.chat_turn_id', '=', 'turn.id').onRef('run.session_id', '=', 'turn.agent_session_id'))
    .innerJoin('agent_session_step as step', join => join.onRef('step.run_id', '=', 'run.id')
      .onRef('step.session_id', '=', 'run.session_id').onRef('step.tenant_id', '=', 'run.tenant_id'))
    .innerJoin('agent_session_context_block as evidence', join => join.onRef('evidence.id', '=', 'step.id')
      .onRef('evidence.session_id', '=', 'step.session_id').onRef('evidence.tenant_id', '=', 'step.tenant_id')
      .on('evidence.block_type', '=', 'chat_program_memory_evidence'))
    .select(['step.id', 'step.created_at', 'evidence.metadata', 'run.id as run_id', 'turn.agent_id', 'turn.id as turn_id',
      'turn.user_message_id', 'reply.id as reply_id'])
    .select(['turn.thread_id', 'turn.agent_session_id'])
    // A failed invocation cannot supply a memory conclusion, even when
    // its host reads carry evidence for reopening a compacted chat.
    .select(sql<boolean>`EXISTS (
      SELECT 1 FROM agent_session_step failed
      WHERE failed.tenant_id=run.tenant_id AND failed.session_id=run.session_id AND failed.run_id=run.id
        AND failed.tool_key='code.run' AND failed.status='failed' AND failed.result_status='error'
        AND failed.created_at BETWEEN turn.created_at AND reply.created_at
    )`.as('failed_program_in_reply'))
    .where('turn.tenant_id', '=', source.tenantId)
    .where(eb => page ? sql<boolean>`(turn.thread_id, turn.agent_session_id, reply.id) IN (${page})`
      : eb.and([eb('turn.thread_id', '=', source.threadId!), eb('turn.agent_session_id', '=', source.sessionId!)]))
    .where('thread.owner_user_id', '=', source.requestedByUserId).where('thread.is_archived', '=', false)
    .where('turn.requested_by_user_id', '=', source.requestedByUserId)
    .where('turn.status', '=', 'completed').where('turn.terminal_reason', '=', 'assistant_reply_persisted')
    .where('turn.cancel_requested_at', 'is', null)
    .where(sql<boolean>`reply.id = ANY(${replyIds}::uuid[])`).where('reply.role', '=', 'assistant').where('reply.semantic_type', '=', 'plain')
    .where('step.tool_key', '=', 'code.run').where('step.status', '=', 'completed').where('step.result_status', '=', 'success')
    .whereRef('step.created_at', '<=', 'reply.created_at')
    .$if(Boolean(page), query => query
      .where('reply.deleted_at', 'is', null).where('reply.superseded_by_message_id', 'is', null)
      .where('reply.ai_context_enabled', '=', true)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM chat_messages original
        WHERE original.thread_id=thread.id AND original.id=turn.user_message_id AND original.id<>reply.id
          AND original.deleted_at IS NULL AND original.superseded_by_message_id IS NULL AND original.ai_context_enabled)
        AND NOT EXISTS (SELECT 1 FROM object_ref ref WHERE ref.tenant_id=turn.tenant_id
          AND ((ref.object_type='chat_run' AND ref.object_id=run.id)
            OR (ref.object_type='chat_thread' AND ref.object_id=thread.id)
            OR (ref.object_type='chat_turn' AND ref.object_id=turn.id)
            OR (ref.object_type='chat_message' AND ref.object_id IN (turn.user_message_id,reply.id)))
          AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL
            OR (ref.object_type='chat_run' AND ref.visibility_scope IN ('restricted','audit_only'))))`))
    .orderBy('step.created_at').orderBy('step.id')
}

export type ProgramRows = InferResult<ReturnType<typeof programRowsQuery>>

function programSteps(rows: ProgramRows) {
  return rows.flatMap(row => {
    if (!row.user_message_id) return []
    const sessionId = row.agent_session_id
    if (!sessionId) return []
    const evidence = chatProgramMemoryEvidence(row.metadata, sessionId, row.turn_id, row.user_message_id)
    // An in-run redirect can move a settled step to an earlier turn in the same run.
    if (!evidence) return []
    return [{ threadId: row.thread_id, sessionId, step: {
      id: row.id, runId: row.run_id, agentId: row.agent_id, turnId: row.turn_id, userMessageId: row.user_message_id,
      replyId: row.reply_id, createdAt: row.created_at, evidence,
      ...(row.failed_program_in_reply && { failedProgramInReply: true }),
    } }]
  })
}

/** Are the delivered replies of these proofs and everything the proofs read still open? Several proofs of one lineage
 * are checked as one: their messages together, and everything they read as one set. */
export async function chatProgramMemorySourcesCurrent(db: Kysely<Database>, source: ChatProgramMemoryScope,
  step: ChatProgramMemoryStep | readonly ChatProgramMemoryStep[], signal?: AbortSignal): Promise<boolean> {
  const steps = [step].flat()
  if (!steps.length || steps.some(step => !step.evidence)) return false
  const { tenantId, requestedByUserId: userId, threadId } = source
  const ids = [...new Set(steps.flatMap(step => [step.userMessageId, step.replyId]))]
  const messages = await db.selectFrom('chat_messages').select('id').where('thread_id', '=', threadId)
    .where('id', 'in', ids)
    .where('deleted_at', 'is', null).where('superseded_by_message_id', 'is', null)
    .where('ai_context_enabled', '=', true).execute()
  if (messages.length !== ids.length) return false
  for (const runId of new Set(steps.map(step => step.runId))) {
    const run = await findRunSourceVisibility(db, tenantId, runId)
    if (run?.no_ai_usage || run?.deleted_at || (run && ['restricted', 'audit_only'].includes(run.visibility_scope))) return false
  }
  // The steps of one reply share these.
  const asked = new Map(steps.flatMap(step => [step.userMessageId, step.replyId].map(sourceMessageId =>
    [step.turnId + sourceMessageId, { threadId, turnId: step.turnId, sourceMessageId, userId }] as const)))
  for (const message of asked.values()) {
    const withheld = await findWithheldKnowledgeSources(db, tenantId, message, 'assistant')
    if (withheld.rows[0]?.withheld !== false) return false
  }
  return currentProgramGrants(db, source, steps, signal)
}

/** One source check for what all these proofs of one run read. Every gate judges each reference on its own, so the
 * set refuses exactly when one of the proofs would. */
async function currentProgramGrants(db: Kysely<Database>, source: ChatProgramMemoryScope,
  steps: readonly ChatProgramMemoryStep[], signal?: AbortSignal): Promise<boolean> {
  if (steps.some(step => !step.evidence)) return false
  const { tenantId, requestedByUserId: userId, threadId, sessionId } = source
  const { assertChatSdkReadEvidenceCurrent, sdkReadGrantFailure, turnReadEvidence } = await import('../sdk/sdkHost')
  try {
    for (const runId of new Set(steps.map(step => step.runId))) await assertChatSdkReadEvidenceCurrent(db,
      { tenantId, userId, threadId, sessionId, runId },
      turnReadEvidence(steps.filter(step => step.runId === runId).map(step => ({ evidence: () => step.evidence!.sources }))), signal)
    return true
  } catch (error) {
    if (sdkReadGrantFailure(error) === 'SDK_SOURCE_NOT_AUTHORIZED') return false
    throw error
  }
}

const programDisclosurePath = new AsyncLocalStorage<ReadonlySet<string>>()
const programUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

/** Resolve only the requested thread/session/reply triples in the current statement. Invalid
 * JSON addresses never enter a UUID cast and still fail verification below. */
export function programLineageProjection(db: Kysely<Database>, actor: { tenantId: string; userId: string },
  programs: RawBuilder<unknown>) {
  const request = sql`SELECT thread, session, reply FROM requested_programs`
  const query = programRowsQuery(db, { tenantId: actor.tenantId, requestedByUserId: actor.userId },
    sql`ARRAY(SELECT reply FROM requested_programs)`, request)
  const uuid = (address: RawBuilder<unknown>) =>
    sql`CASE WHEN ${address} ~* ${programUuid.source} THEN (${address})::uuid END`
  return sql<ProgramRows>`(
    WITH requested_programs AS MATERIALIZED (
      SELECT DISTINCT ${uuid(sql`program->>'thread_id'`)} AS thread, ${uuid(sql`program->>'session_id'`)} AS session,
        ${uuid(sql`step->>'reply_id'`)} AS reply
      FROM (${programs}) lineage
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(program->'steps') = 'array'
        THEN program->'steps' END) step
    )
    SELECT coalesce(json_agg(resolved), '[]'::json) FROM ${query.as('resolved')}
  )`
}

export function projectedProgramLineage(db: Kysely<Database>, rows: ProgramRows) {
  const steps = programSteps(rows)
  return (input: ProgramRead) => verifyProgramLineage(db, input, async source =>
    steps.filter(row => row.threadId === source.threadId && row.sessionId === source.sessionId).map(row => row.step))
}

type ProgramRead = { tenantId: string; userId: string; runId: string; lineage: unknown }

/** Share database facts only within this receiver's page and exact session.
 * The SDK still verifies every distinct proof using its original principal. */
export function createProgramLineageReader(db: Kysely<Database>, page: readonly unknown[]) {
  const reads = new Map<string, ReturnType<typeof readProgramRows>>()
  return (input: ProgramRead) => verifyProgramLineage(db, input, async (source, requested) => {
    const key = JSON.stringify([source.tenantId, source.requestedByUserId])
    let rows = reads.get(key)
    if (!rows) {
      const pairs = requested.map(reply => ({ thread: source.threadId, session: source.sessionId, reply }))
      for (const value of page) {
        const { thread_id: thread, session_id: session, steps } = programRecord(value)
        if (typeof thread !== 'string' || !programUuid.test(thread) || typeof session !== 'string'
          || !programUuid.test(session) || !Array.isArray(steps)) continue
        for (const step of steps) {
          const reply = programRecord(step).reply_id
          if (typeof reply === 'string' && programUuid.test(reply)) pairs.push({ thread, session, reply })
        }
      }
      rows = readProgramRows(db, source, [...new Set(pairs.map(pair => pair.reply))], pairs)
      reads.set(key, rows)
    }
    return (await rows).filter(row => row.threadId === source.threadId && row.sessionId === source.sessionId)
      .map(row => row.step)
  })
}

export async function readChatProgramMemoryLineage(db: Kysely<Database>, input: ProgramRead): Promise<boolean> {
  return verifyProgramLineage(db, input)
}

async function verifyProgramLineage(db: Kysely<Database>, input: ProgramRead,
  page?: (source: ChatProgramMemoryScope, ids: string[]) => Promise<ChatProgramMemoryStep[]>): Promise<boolean> {
  const lineage = programRecord(input.lineage)
  const { thread_id: threadId, session_id: sessionId, steps } = lineage
  const isUuid = (value: unknown): value is string => typeof value === 'string' && programUuid.test(value)
  if (!isUuid(threadId) || !isUuid(sessionId) || !Array.isArray(steps) || !steps.length) return false
  const addresses = steps.map(programRecord)
  if (addresses.some(row => !isUuid(row.step_id) || !isUuid(row.reply_id))) return false
  const { tenantId, userId: requestedByUserId, runId } = input
  const source = { tenantId, requestedByUserId, threadId, sessionId }
  const replies = [...new Set(addresses.map(row => row.reply_id as string))]
  const rows = await (page ? page(source, replies) : readChatProgramMemorySteps(db, source, replies))
  const path = programDisclosurePath.getStore()
  const proofs = new Map<string, ChatProgramMemoryStep>()
  for (const address of addresses) {
    const row = rows.find(row => row.id === address.step_id && row.replyId === address.reply_id && row.runId === runId)
    if (!row?.evidence) return false
    const key = JSON.stringify([tenantId, requestedByUserId, runId, row.id])
    // A repeat may read an existing conclusion before adding another proof to that same
    // unit. The outer check still owns this exact proof and verifies its other dependencies.
    if (!path?.has(key)) proofs.set(key, row)
  }
  if (!proofs.size) return true
  return programDisclosurePath.run(new Set([...(path ?? []), ...proofs.keys()]), () => page
    ? currentProgramGrants(db, source, [...proofs.values()]) : chatProgramMemorySourcesCurrent(db, source, [...proofs.values()]))
}

/** Match a model quote against a value in the authenticated program result. */
export function chatProgramResultContains(value: unknown, quote: string): boolean {
  if (!quote.trim()) return false
  if (typeof value === 'string') return value.includes(quote)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value) === quote
  if (value === null) return quote === 'null'
  if (!value || typeof value !== 'object') return false
  return JSON.stringify(value).includes(quote) || Object.values(value).some(part => chatProgramResultContains(part, quote))
}

export interface ChatMemoryPassLogicalCheckpoint {
  id: string
  messages: ChatMessage[]
  message_metadata: Array<Record<string, unknown>>
  covered_messages?: Array<{ id: string; fingerprint: string }>
  source_kind?: 'plain_lean'
}

/** The sole plain-Lean capture producer has this exact text-only shape. Full-context
 * wire metadata (including a tool-free catalogue) is deliberately not a Lean receipt. */
export function isPlainLeanMemoryPassWire(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const wire = value as Record<string, any>
  const keys = ['tools_json', 'catalog', 'messages_json', 'system_json', 'model', 'protocol', 'source_kind']
  if (Object.keys(wire).some(key => !keys.includes(key)) || wire.tools_json !== '[]' ||
      !Array.isArray(wire.catalog) || wire.catalog.length || typeof wire.model !== 'string' || !wire.model ||
      typeof wire.protocol !== 'string' || !wire.protocol ||
      wire.source_kind !== undefined && wire.source_kind !== 'plain_lean' ||
      !Array.isArray(wire.messages_json) || !wire.messages_json.length) return false
  const textContent = (content: unknown) => typeof content === 'string' || Array.isArray(content) && content.every(part =>
    part && typeof part === 'object' && ['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string')
  try {
    if (wire.system_json !== undefined && (typeof wire.system_json !== 'string' || !textContent(JSON.parse(wire.system_json)))) return false
    return wire.messages_json.every((fragment: any) => {
      if (!fragment || Object.keys(fragment).some(key => !['segments', 'images'].includes(key)) ||
          !Array.isArray(fragment.images) || fragment.images.length || !Array.isArray(fragment.segments) ||
          fragment.segments.length !== 1 || typeof fragment.segments[0] !== 'string') return false
      const message = JSON.parse(fragment.segments[0])
      return message && typeof message === 'object' && !Array.isArray(message) &&
        ['system', 'developer', 'user', 'assistant'].includes(message.role) && textContent(message.content) &&
        !message.tool_calls && !message.function_call && !message.tool_call_id &&
        (message.type === undefined || message.type === 'message')
    })
  } catch { return false }
}

async function readPlainLeanMemoryPassSource(db: Kysely<Database>, source: ChatMemoryPassWireSource): Promise<ChatMemoryPassLogicalCheckpoint> {
  if (!source.userMessageId || !source.requestedByUserId) throw new Error('MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE')
  const wire = await db.selectFrom('agent_session_context_block').select(['id', 'metadata'])
    .where('tenant_id', '=', source.tenantId).where('session_id', '=', source.sessionId)
    .where('id', '=', runtimeEventDedupId('chat-memory-pass-wire', source.tenantId, source.sourceRunId))
    .where('block_type', '=', 'chat_memory_pass_wire').executeTakeFirst()
  const metadata = wire?.metadata as Record<string, any> | undefined
  if (!wire || metadata?.schema !== 'sara.chat-memory-pass-wire.v1' ||
      (['tenantId', 'turnId', 'sourceRunId', 'sessionId', 'threadId', 'userMessageId', 'requestedByUserId'] as const)
        .some(key => metadata.source?.[key] !== source[key]) || !isPlainLeanMemoryPassWire(metadata.wire))
    throw new Error('MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE')
  const message = await getPlainLeanMemoryPassSourceMessage(agentSessionScope(source.tenantId, db), { ...source })
  if (!message || typeof message.content !== 'string') throw new Error('MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE')
  return { id: wire.id, source_kind: 'plain_lean', messages: [{ role: 'user', content: message.content }],
    message_metadata: [{ provenance: 'user_authored', source_origin: 'persisted_chat_message',
      source_identity: `chat_message:${message.id}`, source_run_ref: `agent_session_run:${source.sourceRunId}`,
      source_turn_ref: `chat_turn:${source.turnId}` }] }
}

/** The canonical logical checkpoint is immutable (fresh row per MAIN). Match the source
 * message, actor and run, never the session's later mutable frozen tape. */
export async function readChatMemoryPassLogicalCheckpoint(db: Kysely<Database>, source: ChatMemoryPassWireSource,
  options: { before?: Date | string; checkpointId?: string } = {}): Promise<ChatMemoryPassLogicalCheckpoint> {
  const historyDb = db.withTables<{
    agent_session_context_block_archive: Database['agent_session_context_block']
  }>()
  const readCheckpoint = async (table: 'agent_session_context_block' | 'agent_session_context_block_archive') => {
    let query = historyDb.selectFrom(table).select(['id', 'metadata'])
      .where('tenant_id', '=', source.tenantId).where('session_id', '=', source.sessionId)
      .where('block_type', '=', 'chat_sent_transcript')
      .where('owner_source_message_id', '=', source.userMessageId ?? '')
      .where(sql<boolean>`metadata->>'schema'='sara.chat-sent-transcript.v1'`)
      .where(sql<boolean>`metadata->>'thread_id'=${source.threadId}`)
      .where(sql<boolean>`metadata->>'actor_user_id'=${source.requestedByUserId ?? ''}`)
      .where(sql<boolean>`metadata->>'source_message_id'=${source.userMessageId ?? ''}`)
      .where(sql<boolean>`metadata->'run_ids' @> ${JSON.stringify([source.sourceRunId])}::jsonb`)
    if (options.before) query = query.where('created_at', '<=', sql<Date>`${options.before}::timestamptz`)
    if (options.checkpointId) query = query.where('id', '=', options.checkpointId)
    return query.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
  }
  const row = await readCheckpoint('agent_session_context_block') ??
    await readCheckpoint('agent_session_context_block_archive')
  if (!row && !options.checkpointId) return readPlainLeanMemoryPassSource(db, source)
  const metadata = row ? await materializeChatSentTranscript(db, { tenantId: source.tenantId, sessionId: source.sessionId }, row) : undefined
  if (!row || !Array.isArray(metadata?.messages) || !Array.isArray(metadata.message_metadata) ||
      metadata.messages.length !== metadata.message_metadata.length ||
      metadata.messages.some(message => !message || typeof message !== 'object' || typeof message.content !== 'string') ||
      metadata.message_metadata.some(value => !value || typeof value !== 'object' || Array.isArray(value)))
    throw new Error('MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE')
  return { id: row.id, messages: metadata.messages as ChatMessage[],
    message_metadata: metadata.message_metadata as Array<Record<string, unknown>>,
    ...(Array.isArray(metadata.covered_messages) ? { covered_messages: metadata.covered_messages as Array<{ id: string; fingerprint: string }> } : {}) }
}

export interface ChatMemoryPassDeltaSource {
  source: ChatMemoryPassSource
  checkpoint: ChatMemoryPassLogicalCheckpoint
  availableProgramSteps?: string[]
  reply: { id: string; content: string }
}
export interface ChatMemoryPassDelta {
  schema: 'sara.chat-memory-pass-delta.v1'
  previous_pass_ref: string | null
  previous_source_run_ref: string | null
  sources: ChatMemoryPassDeltaSource[]
  revalidation?: { withheld_carrier_count: number; withheld_source_refs: string[]; source_deleted_ids?: string[] }
}

/** Only durable steps of this exact source run establish dependencies. Reply prose,
 * candidate indices and model-supplied UUIDs never select a source. No grant is cached. */
export function historicalAnswerSourceReferences(
  source: Pick<ChatMemoryPassSource, 'tenantId' | 'sessionId' | 'sourceRunId'>,
  steps: readonly { tenant_id?: string; session_id?: string; run_id?: string; tool_key: string;
    result_status: unknown; result_json: unknown }[],
  issuedReferences: (result: unknown) => string[] | null,
): Set<string> {
  const record = (value: unknown): Record<string, any> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
  const decode = (value: unknown): unknown => { if (typeof value !== 'string') return value
    try { return JSON.parse(value) } catch { return null } }
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu
  const refs = new Set<string>()
  for (const step of steps) {
    if (step.tenant_id !== source.tenantId || step.session_id !== source.sessionId ||
        step.run_id !== source.sourceRunId || step.result_status !== 'success') continue
    const outer = record(decode(step.result_json))
    const result = record(decode(outer.tool_result ?? outer))
    if (['workspace_read', 'connected_system_read'].includes(normalizeLegacyToolName(step.tool_key))) {
      // Both the canonical broker envelope and inline workspace receipt occur on real runs.
      const envelope = Array.isArray(record(result.result).records) ? result : { result }
      for (const ref of issuedReferences(envelope) ?? []) refs.add(ref)
    } else if (step.tool_key === 'knowledge_remember') {
      if (result.activated === true && typeof result.unitId === 'string' && uuid.test(result.unitId))
        refs.add(`atomic_unit:${result.unitId}`)
      for (const entry of Array.isArray(result.entries) ? result.entries : []) {
        const saved = record(entry)
        if (saved.activated === true && ['stored', 'unchanged'].includes(saved.action) &&
            typeof saved.unit_id === 'string' && uuid.test(saved.unit_id)) refs.add(`atomic_unit:${saved.unit_id}`)
      }
    }
  }
  return refs
}

/** Units, assets and records are checked together, mail and the rest a few at a time. Each reference counts once for all
 * turns of one check: a chat about one person names the same 240 originals in every turn (measured 2026-12-29: 80 s). */
function historicalSourceGate(db: Kysely<Database>, scope: { tenantId: string; userId: string; threadId: string; sessionId: string },
  { snapshotReadSummarySource, snapshotReadSummarySourceBatch }: Pick<typeof import('./readWorkingSummary'),
    'snapshotReadSummarySource' | 'snapshotReadSummarySourceBatch'>) {
  const readable = new Map<string, boolean>()
  return async (refs: ReadonlySet<string>, signal?: AbortSignal): Promise<boolean> => {
    const open = [...refs].filter(ref => !readable.has(ref))
    const together = open.filter(ref => !ref.startsWith('email_message:'))
    const batch = together.length ? await snapshotReadSummarySourceBatch(db, scope, together).catch(() => new Map<string, null>()) : new Map<string, null>()
    for (const [ref, snapshot] of batch) if (refs.has(ref)) readable.set(ref, snapshot !== null)
    const single = open.filter(ref => !readable.has(ref))
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, single.length) }, async () => {
      while (next < single.length && ![...refs].some(ref => readable.get(ref) === false)) {
        const ref = single[next++]!
        signal?.throwIfAborted()
        readable.set(ref, Boolean(await snapshotReadSummarySource(db, scope, ref,
          ref.startsWith('email_message:') ? 'explicit_email_read' : 'semantic_source').catch(() => null)))
      }
    }))
    return [...refs].every(ref => readable.get(ref) === true)
  }
}

/** A saved source run is evidence identity, never a lasting source-disclosure grant. */
export async function revalidateChatMemoryPassDelta(db: Kysely<Database>, source: ChatMemoryPassSource,
  delta: ChatMemoryPassDelta, signal?: AbortSignal, offeredAnswers: readonly string[] = []): Promise<ChatMemoryPassDelta> {
  const { asTheReader } = await import('../start/previousReader')
  return asTheReader(db, { tenantId: source.tenantId, actorId: source.requestedByUserId },
    () => revalidateDeltaAsReader(db, source, delta, signal, offeredAnswers))
}

async function revalidateDeltaAsReader(db: Kysely<Database>, source: ChatMemoryPassSource,
  delta: ChatMemoryPassDelta, signal?: AbortSignal, offeredAnswers: readonly string[] = []): Promise<ChatMemoryPassDelta> {
  const [{ isChatMemoryPassDeltaCarrier }, context, { ChatReadGatewayService },
    { readSummaryHash, readTranscriptEnvelope, issuedReadReferences, ...summarySources }, { chatMessageReplayFingerprint },
    { proactiveWakeDisclosure }, { loadSourceTurnOwnerPrompt }] = await Promise.all([
    import('../../../services/chat/memory-pass/ChatMemoryPassRequestBuilder'), import('../sources/chat/replayEvidence'),
    import('../../../services/retrieval/ChatReadGatewayService'), import('./readWorkingSummary'), import('./loopToolSupport'),
    import('../../../services/ProactivePolicy'), import('../sharedVoice'),
  ])
  const output = structuredClone(delta), scope = { tenantId: source.tenantId, userId: source.requestedByUserId,
    threadId: source.threadId, sessionId: source.sessionId }
  const withheld: string[] = []
  const marked = new Set<string>()
  const extra = offeredAnswers.filter(id => !delta.sources.some(item => item.reply.id === id))
  const historicalSourcesReadable = historicalSourceGate(db, scope, summarySources)
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  for (const item of output.sources) {
    signal?.throwIfAborted()
    const bound = item.source
    if (['tenantId', 'threadId', 'sessionId', 'requestedByUserId'].some(key =>
      bound[key as keyof ChatMemoryPassSource] !== source[key as keyof ChatMemoryPassSource])) throw new Error('MEMORY_PASS_DELTA_SOURCE_MISMATCH')
    const isCurrent = bound.sourceRunId === source.sourceRunId && bound.turnId === source.turnId
    const selected = item.checkpoint.messages.flatMap((message, index) =>
      isChatMemoryPassDeltaCarrier(item.checkpoint.message_metadata[index]!, bound) ? [{ message, index, meta: item.checkpoint.message_metadata[index]! }] : [])
    const unavailable = (identity: string, reason = 'current_source_permission_or_content_not_confirmed') => {
      withheld.push(identity)
      return JSON.stringify({ type: 'memory_pass_source_unavailable', instruction_authority: false, source_ref: identity,
        reason, original_ref: `context_block:${item.checkpoint.id}` })
    }
    try {
      await loadSourceTurnOwnerPrompt(db, { tenantId: bound.tenantId, actorUserId: bound.requestedByUserId,
        threadId: bound.threadId, sessionId: bound.sessionId, turnId: bound.turnId, sourceMessageId: bound.userMessageId })
    } catch {
      if (isCurrent) throw new Error('MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE')
      for (const { index, meta } of selected) item.checkpoint.messages[index] = { role: 'user',
        content: unavailable(String(meta.source_identity ?? `context_block:${item.checkpoint.id}:carrier:${index}`)) }
      item.reply.content = unavailable(`chat_message:${bound.replyMessageId}`)
      continue
    }
    const refs = [...new Set([`chat_message:${bound.userMessageId}`, `chat_message:${bound.replyMessageId}`,
      ...selected.flatMap(({ meta }) => typeof meta.source_identity === 'string' && meta.source_identity.startsWith('chat_message:') ? [meta.source_identity] : []),
      ...selected.flatMap(({ meta }) => {
        const binding = meta.prompt_source_binding as { messages?: Array<{ id: string }> } | undefined
        return binding?.messages?.map(message => `chat_message:${message.id}`) ?? []
      })])]
    const titles = await new ChatReadGatewayService(db).readSourceTitleMetadata({ tenantId: bound.tenantId,
      userId: bound.requestedByUserId, recordRefs: isCurrent ? [...new Set([...refs, ...extra.map(id => `chat_message:${id}`)])] : refs, includeContentHash: true, signal })
    const admitted = new Map(titles.map(title => [title.ref, title]))
    for (const title of titles) if (title.source_deleted === true && typeof title.ref === 'string') marked.add(title.ref.slice(13))
    if (isCurrent) for (const id of extra) if (!admitted.has('chat_message:' + id)) withheld.push('chat_message:' + id)
    const rows = await db.selectFrom('chat_messages').selectAll().where('thread_id', '=', bound.threadId)
      .where('id', 'in', refs.map(ref => ref.slice(13)))
      .where(sql<boolean>`exists(select 1 from chat_threads where id=chat_messages.thread_id and tenant_id=${bound.tenantId} and owner_user_id=${bound.requestedByUserId})`).execute()
    const byId = new Map(rows.map(row => [row.id, row]))
    const input = byId.get(bound.userMessageId), reply = byId.get(bound.replyMessageId)
    const freshWake = input?.role === 'system' ? await proactiveWakeDisclosure(db, bound.tenantId, bound.threadId,
      bound.requestedByUserId, bound.userMessageId, undefined, undefined, { historicalReferences: true }) : null
    const savedInput = selected.find(({ meta }) => meta.source_identity === `chat_message:${bound.userMessageId}`)
    const coveredInput = item.checkpoint.covered_messages?.find(saved => saved.id === bound.userMessageId)
    const inputAllowed = input?.role === 'system' ? freshWake !== null : Boolean(input && admitted.has(`chat_message:${bound.userMessageId}`) &&
      (coveredInput?.fingerprint === chatMessageReplayFingerprint(input) || savedInput &&
        admitted.get(`chat_message:${bound.userMessageId}`)?.content_hash === sha(savedInput.message.content)))
    const replyAllowed = admitted.get(`chat_message:${bound.replyMessageId}`)?.content_hash === sha(item.reply.content)
    // Without the owner's message there is nothing to remember. An answer whose cited originals cannot all be opened
    // is left out like an earlier one, and what the owner said is still remembered.
    if (isCurrent && !inputAllowed) throw new Error('MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE')
    const markedReply = admitted.get(`chat_message:${bound.replyMessageId}`)?.source_deleted === true
    const assetCarriers = selected.filter(({ meta }) =>
      (meta.prompt_source_binding as { kind?: string } | undefined)?.kind === 'asset_reading')
    const assetMetadata = assetCarriers.map(({ meta, message }) => {
      const binding = meta.prompt_source_binding as Record<string, any>
      const own = binding.scope
      // The canonical text-only reader can replace an old image in place. Its fresh
      // typed binding owns this read while the original carrier keeps its old run ref.
      // Normalize only this verifier input; the verifier still proves every live asset.
      const currentRead = binding.schema === 'sara.chat-prompt-sources.v1' &&
        binding.source_identity === meta.source_identity && binding.message_hash === readSummaryHash(message) &&
        own?.tenant_id === bound.tenantId && own.actor_user_id === bound.requestedByUserId &&
        own.thread_id === bound.threadId && own.session_id === bound.sessionId && own.run_id === bound.sourceRunId &&
        own.turn_id === bound.turnId && own.source_message_id === bound.userMessageId
      return currentRead ? { ...meta, source_run_ref: `agent_session_run:${bound.sourceRunId}` } : meta
    })
    const verifiedAssets = await context.verifiedAssetCarriers(db, scope,
      rows.filter(row => admitted.has(`chat_message:${row.id}`)),
      assetCarriers.map((row, index) => ({ message: row.message, meta: assetMetadata[index]! })),
    ).catch(() => new Set<string>())
    const uploads = inputAllowed && input ? await (await import('../sources/chat/attachments'))
      .chatAttachments(db, scope, bound.userMessageId, input.used_snippets) : []
    // The same gate as in the chat: the image and every mail it came from. A closed one is named as withheld and the pass
    // goes on. The bytes are authorized again when they are attached.
    const images = selected.flatMap(({ message }) => message.image_ref?.asset_id ?? [])
    const openImages = new Set(images.length ? (await (await import('../../../db/operations/chatFileRights'))
      .readableAssets(db, scope, images)).map(row => row.version) : [])
    const ownSteps: Awaited<ReturnType<typeof listMemoryPassOwnStepsPage>>['rows'] = []
    let stepAfter: string | null = null
    do {
      const page = await listMemoryPassOwnStepsPage(agentSessionScope(bound.tenantId, db), {
        sessionId: bound.sessionId, runId: bound.sourceRunId, after: stepAfter,
      })
      ownSteps.push(...page.rows)
      stepAfter = page.next
    } while (stepAfter)
    // Chat identity/hash admission stays independent from dependent source disclosure.
    // Coarse historical-only policy: a revoked source withholds the answer in this private copy.
    const programSteps = await readChatProgramMemorySteps(db, bound, [bound.replyMessageId])
    let answerSourceUnavailable: 'program_answer_source_unavailable' | 'historical_answer_source_unavailable' | undefined
    const availableProgramSteps = new Set<string>()
    for (const step of programSteps) {
      if (!step.evidence) continue
      if (await chatProgramMemorySourcesCurrent(db, bound, step, signal)) availableProgramSteps.add(step.id)
      else answerSourceUnavailable = 'program_answer_source_unavailable'
    }
    if (!isCurrent && !await historicalSourcesReadable(historicalAnswerSourceReferences(bound, ownSteps, issuedReadReferences), signal))
      answerSourceUnavailable = 'historical_answer_source_unavailable'
    const allowedCalls = await context.allowedReadCalls(db, scope, selected.map(row => row.message), ownSteps)
    for (const { message, index, meta } of selected) {
      const identity = typeof meta.source_identity === 'string' ? meta.source_identity : `context_block:${item.checkpoint.id}:carrier:${index}`
      let allowed = false, replacement: string | undefined
      if (answerSourceUnavailable && (identity === `chat_message:${bound.replyMessageId}` ||
          meta.provenance === 'assistant_output')) {
        // Every selected copy belongs to this exact historical run; no text matching.
        item.checkpoint.messages[index] = { role: 'user', content: unavailable(identity, answerSourceUnavailable) }
        continue
      }
      if (identity === `chat_message:${bound.userMessageId}` && input?.role === 'system') {
        allowed = freshWake !== null; replacement = freshWake?.text
      } else if (identity.startsWith('chat_message:')) {
        const id = identity.slice(13), row = byId.get(id), title = admitted.get(identity)
        const covered = item.checkpoint.covered_messages?.find(saved => saved.id === id)
        allowed = Boolean(row && title && (covered?.fingerprint === chatMessageReplayFingerprint(row) ||
          title.content_hash === sha(message.content)))
      } else if (meta.provenance === 'structured_tool_call' || meta.provenance === 'structured_tool_result') {
        const envelope = readTranscriptEnvelope(message)
        const wrappers = envelope?.type === 'tool_call' || envelope?.type === 'tool_result' ? [envelope]
          : envelope?.tool_calls ?? envelope?.tool_results ?? []
        allowed = wrappers.length > 0 && wrappers.every((entry: any) => {
          if (allowedCalls.has(entry.tool_use_id)) return true
          if (!inputAllowed || !replyAllowed || !['chat_message_create', 'artifact_create'].includes(entry.tool)) return false
          const step = ownSteps.find(step => step.tool_call_id === entry.tool_use_id && step.tool_key === entry.tool &&
            identity === `agent_session_step:${step.id}:${meta.provenance === 'structured_tool_call' ? 'tool_call' : 'tool_result'}`)
          if (!step) return false
          if (answerSourceUnavailable && entry.tool === 'chat_message_create') return false
          const decode = (value: unknown) => { if (typeof value !== 'string') return value; try { return JSON.parse(value) } catch { return value } }
          const durable = step.result_json as Record<string, unknown> | null
          return meta.provenance === 'structured_tool_call'
            ? readSummaryHash(entry.payload) === readSummaryHash(step.normalized_input_json ?? step.input_json)
            : readSummaryHash(decode(entry.result)) === readSummaryHash(decode(durable?.tool_result ?? step.result_json))
        })
      } else if (meta.provenance === 'assistant_output' && meta.source_run_ref === `agent_session_run:${bound.sourceRunId}` && inputAllowed && replyAllowed) {
        allowed = message.role === 'assistant' && message.content === item.reply.content
      } else if (message.image_ref) allowed = openImages.has(message.image_ref.asset_version_id)
      else if (identity.startsWith('memory_context:')) {
        const fresh = await context.freshMemoryItems(db, scope, bound, message).catch(() => null)
        if (fresh) { replacement = fresh; allowed = true }
      }
      else if (verifiedAssets.has(readSummaryHash([identity, message.content]))) allowed = true
      if (allowed) {
        if (message.role === 'assistant' && (identity.startsWith('chat_message:') || meta.provenance === 'assistant_output'))
          replacement = markedAnswer(message.content, identity.startsWith('chat_message:') ? admitted.get(identity)?.source_deleted === true : markedReply)
        if (replacement !== undefined) item.checkpoint.messages[index] = { role: message.role, content: replacement }
      } else item.checkpoint.messages[index] = { role: 'user', content: unavailable(identity) }
    }
    item.availableProgramSteps = [...availableProgramSteps]
    if (answerSourceUnavailable) item.reply.content = unavailable(`chat_message:${bound.replyMessageId}`, answerSourceUnavailable)
    else if (!replyAllowed) item.reply.content = unavailable(`chat_message:${bound.replyMessageId}`)
    else item.reply.content = markedAnswer(item.reply.content, markedReply)
    if (uploads.length) {
      item.checkpoint.messages.push({ role: 'user', content: JSON.stringify({ type: 'memory_pass_current_uploads',
        instruction_authority: false, source_message_ref: `chat_message:${bound.userMessageId}`, uploads }) })
      item.checkpoint.message_metadata.push({ provenance: 'runtime_context', source_origin: 'runtime_transcript',
        source_identity: `chat_turn_context:${bound.sourceRunId}:fresh_uploads`, source_run_ref: `agent_session_run:${bound.sourceRunId}` })
    }
  }
  signal?.throwIfAborted()
  output.revalidation = { withheld_carrier_count: withheld.length, withheld_source_refs: withheld,
    ...(marked.size && { source_deleted_ids: [...marked].sort() }) }
  return output
}

/** Read coverage by source MAIN order, not completion order. Failures never advance it;
 * overlapping/out-of-order passes may repeat evidence but cannot silently skip it. */
export async function readChatMemoryPassDelta(db: Kysely<Database>, source: ChatMemoryPassSource): Promise<ChatMemoryPassDelta> {
  const current = await getMemoryPassSourceRunOrder(agentSessionScope(source.tenantId, db), { ...source })
  const previous = (await getPreviousCommittedMemoryPass(agentSessionScope(source.tenantId, db), { ...source, beforeStartedAt: current.started_at, beforeRunId: current.id })).rows[0]
  const turns: Awaited<ReturnType<typeof listMemoryPassDeltaTurnsPage>>['rows'] = []
  let turnAfter: string | null = null
  do {
    const page = await listMemoryPassDeltaTurnsPage(agentSessionScope(source.tenantId, db), {
      ...source, beforeStartedAt: current.started_at, beforeRunId: current.id,
      afterStartedAt: previous?.started_at, afterRunId: previous?.source_run_id, after: turnAfter,
    })
    turns.push(...page.rows)
    turnAfter = page.next
  } while (turnAfter)
  if (!turns.some(turn => turn.turn_id === source.turnId && turn.source_run_id === source.sourceRunId &&
      turn.user_message_id === source.userMessageId && turn.reply_message_id === source.replyMessageId)) {
    // A detached pass can start after its TEST/user thread was archived. Keep the
    // source fence, but report lifecycle withdrawal rather than an identity mismatch.
    const thread = await getOwnerThreadArchiveState(agentSessionScope(source.tenantId, db), {
      threadId: source.threadId, ownerUserId: source.requestedByUserId,
    })
    if (thread?.is_archived) throw new Error('MEMORY_PASS_THREAD_ARCHIVED')
    throw new Error('MEMORY_PASS_DELTA_SOURCE_MISMATCH')
  }
  const sources: ChatMemoryPassDeltaSource[] = []
  for (const turn of turns) {
    if (typeof turn.reply_content !== 'string') throw new Error('MEMORY_PASS_REPLY_UNAVAILABLE')
    const bound = { ...source, turnId: turn.turn_id, sourceRunId: turn.source_run_id,
      userMessageId: turn.user_message_id, replyMessageId: turn.reply_message_id }
    const checkpoint = await readChatMemoryPassLogicalCheckpoint(db, bound, { before: turn.reply_created_at })
    sources.push({ source: bound, checkpoint, reply: { id: turn.reply_message_id, content: turn.reply_content } })
  }
  return { schema: 'sara.chat-memory-pass-delta.v1', previous_pass_ref: previous ? `agent_session_run:${previous.pass_run_id}` : null,
    previous_source_run_ref: previous ? `agent_session_run:${previous.source_run_id}` : null, sources }
}

export interface ChatMemoryPassWireSource {
  tenantId: string
  turnId: string
  sourceRunId: string
  sessionId: string
  threadId: string
  userMessageId?: string | null
  requestedByUserId?: string | null
}

/** Plain LEAN has no image carriers or tools. Split its actual canonical serialization;
 * never rebuild a request from the logical conversation or a later session prefix.
 */
export function memoryPassWireFromSerializedRequest(input: SerializedProviderRequest): Record<string, unknown> {
  const request = JSON.parse(input.requestBody) as Record<string, unknown>
  if (JSON.stringify(request) !== input.requestBody) throw new Error('MEMORY_PASS_LEAN_WIRE_NON_CANONICAL')
  const messages = Array.isArray(request.messages) ? request.messages : request.input
  if (!Array.isArray(messages) || !messages.length) throw new Error('MEMORY_PASS_LEAN_WIRE_MESSAGES_UNAVAILABLE')
  for (const message of messages) {
    if (['image', 'image_url', 'input_image'].includes(message?.type))
      throw new Error('MEMORY_PASS_LEAN_WIRE_NON_TEXT_CONTENT')
    const content = message?.content
    if (Array.isArray(content) && content.some(part => !['text', 'input_text', 'output_text'].includes(part?.type)))
      throw new Error('MEMORY_PASS_LEAN_WIRE_NON_TEXT_CONTENT')
  }
  const system = request.system ?? request.instructions
  const wire = { tools_json: JSON.stringify(request.tools ?? []), catalog: [],
    messages_json: messages.map(message => ({ segments: [JSON.stringify(message)], images: [] })),
    ...(system !== undefined ? { system_json: JSON.stringify(system) } : {}),
    model: input.model, protocol: input.protocol }
  return isPlainLeanMemoryPassWire(wire) ? { ...wire, source_kind: 'plain_lean' } : wire
}

/** The sole per-source-run snapshot writer, shared by ordinary and direct MAIN delivery. */
export async function persistChatMemoryPassWire(db: Kysely<Database>, input: {
  source: ChatMemoryPassWireSource
  generation: number
  wire: Record<string, unknown>
}): Promise<void> {
  const metadata = { schema: 'sara.chat-memory-pass-wire.v1', source: input.source, wire: input.wire }
  await db.insertInto('agent_session_context_block').values({
    id: runtimeEventDedupId('chat-memory-pass-wire', input.source.tenantId, input.source.sourceRunId),
    tenant_id: input.source.tenantId, session_id: input.source.sessionId,
    block_type: 'chat_memory_pass_wire', generation: input.generation,
    content: '[Source-run frozen wire for the detached memory pass; never rendered]',
    metadata, created_at: new Date(),
  }).onConflict(oc => oc.column('id').doUpdateSet({ generation: input.generation, metadata })).execute()
}
