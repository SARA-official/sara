import { normalizeLegacyToolName } from '@sara/contracts'
import * as crypto from 'crypto'
import { setImmediate } from 'node:timers/promises'
import { withDatabaseConnectionScope } from '../../../config/database-connection-scope'
import { agentSessionScope, listSessionStepDetailsPage } from '../../../db/repositories/agentSession'
import type { ChatMessage, NativeToolDefinition } from '../../../ai-runtime/messages/chatTurnTypes'
import type { ArtifactReadCoverage } from '../../../artifacts/types'
import { artifactAuthoringReadCoverageProjection, collectArtifactReadCoverage, isArtifactAuthoringTool, requestsArtifactAuthoring } from '../tools/executor/artifactReadCoverage'
import { estimateTextTokensConservative } from './contextBudget'
import { hashText, type resolveSourceRuntime } from './loopLifecycle'
import { captureSentTranscriptMessages, pushLoopMessage, type LoopState } from './loopPromptCompaction'
import { CHAT_SENT_TRANSCRIPT_BLOCK, chatMessageReplayFingerprint, representedChatReplyMessageIds } from './loopToolSupport'
import { MODEL_REQUESTED_SCHEMA_NAMES } from './toolSchemaProjection'
import { markStepTiming, timeStepAwait } from './stepTimings'
import type { Db } from './loopHelpers'
import type { prepareLoopBootstrap } from './loopBootstrap'
import type { createChatSentTranscriptWriter } from './chatSentTranscriptStore'
import { snapshotTranscriptValue } from './chatSentTranscriptCodec'

type LoopSentTranscriptContext = {
  db: Db
  normalizedInput: Awaited<ReturnType<typeof prepareLoopBootstrap>>['normalizedInput']
  activeUserId: Awaited<ReturnType<typeof prepareLoopBootstrap>>['activeUserId']
  sourceRuntime: ReturnType<typeof resolveSourceRuntime>
  state: LoopState
  run: LoopState['run']
  appendOnlyChat: boolean
  ownerPrefix: string
  chatStablePrefix: string
  chatFixedTools: NativeToolDefinition[]
  priorSentTranscript: Record<string, any> | null | undefined
  contextSessionRunIds: () => string[]
  representedInitialStepIds: Set<string>
  directSavedMessageIds: Set<string>
  argumentRepairDetails: Map<string, string>
  argumentRepairsHydrated: boolean
  artifactReadCoverage: ArtifactReadCoverage
  writeSentTranscript: ReturnType<typeof createChatSentTranscriptWriter>
  wireBlockId: string
  pendingSentTranscriptCheckpoint: Promise<void>
  lastArtifactAuthoringReadMessage: ChatMessage | null
  lastArtifactAuthoringReadCount: number
  rememberArgumentRepairs: (toolCallId: string, repairs: readonly { kind: string; detail: string }[]) => void
  logSentTranscriptCheckpointFailure: (error: unknown) => void
  collectLoopSessionPages: <Row>(load: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) => Promise<Row[]>
}

export const rememberArgumentRepairs = (ctx: LoopSentTranscriptContext, toolCallId: string, repairs: readonly { kind: string; detail: string }[]) => {
    repairs.forEach((repair, index) => {
      // Only the runtime normalizer's fixed German disclosure, never a source body or input value.
      if (typeof repair?.kind === 'string' && typeof repair.detail === 'string' && repair.detail.startsWith('angepasst:')) {
        ctx.argumentRepairDetails.set(JSON.stringify([toolCallId, index]), repair.detail)
      }
    })
  }

const readTools = ['workspace_read', 'connected_system_read', 'connected_result_read']
const queues = new WeakMap<LoopState, Promise<void>>()
const resultIdsForMessage = new WeakMap<ChatMessage, string[]>()
const fixedToolSnapshots = new WeakMap<NativeToolDefinition[], NativeToolDefinition[]>()
type CoveredChatMessage = Parameters<typeof chatMessageReplayFingerprint>[0] & { id: string }

function checkpointSnapshot(ctx: LoopSentTranscriptContext) {
  const { state } = ctx
  const { messages, metadata, allowAppend } = captureSentTranscriptMessages(state)
  let tools = fixedToolSnapshots.get(ctx.chatFixedTools)
  if (!tools) {
    tools = snapshotTranscriptValue(ctx.chatFixedTools)
    fixedToolSnapshots.set(ctx.chatFixedTools, tools)
  }
  return {
    messages, metadata, generation: state.session.compaction_generation,
    allowAppend: allowAppend && state.context.sent_transcript_source_resolution_boundary !== true,
    sessionId: state.session.id, runId: ctx.run.id, turnId: ctx.normalizedInput.chatTurnId,
    tenantId: ctx.normalizedInput.tenantId, threadId: ctx.sourceRuntime.sourceEntityId,
    actorUserId: ctx.normalizedInput.requestedByUserId ?? null,
    sourceMessageId: state.context.chat_source_message_id,
    ownerPrefix: ctx.ownerPrefix, systemPrompt: ctx.chatStablePrefix,
    tools,
    wireBlockId: ctx.wireBlockId, contextMessages: (state.context.messages ?? []) as readonly CoveredChatMessage[],
    requestedSchemaNames: snapshotTranscriptValue(state.run.tool_scope_snapshot_json?.[MODEL_REQUESTED_SCHEMA_NAMES] ?? []),
    originResolutions: snapshotTranscriptValue(ctx.priorSentTranscript?.compaction_origin_resolutions ?? []),
    sourceResolutionBoundary: state.context.sent_transcript_source_resolution_boundary === true,
    contextRunIds: ctx.contextSessionRunIds(),
    priorRunIds: ctx.priorSentTranscript?.run_ids ?? [],
    priorCoveredMessages: (ctx.priorSentTranscript?.covered_messages ?? []) as Array<{ id: string; fingerprint: string }>,
    initialStepIds: [...ctx.representedInitialStepIds, ...(ctx.priorSentTranscript?.covered_step_ids ?? [])] as string[],
    representedOutputIds: new Set(ctx.directSavedMessageIds),
  }
}

type Snapshot = ReturnType<typeof checkpointSnapshot>

async function readCheckpointInventory(ctx: LoopSentTranscriptContext, snapshot: Snapshot) {
  // Both inventories belong to this exact run. Drain both and preserve error precedence.
  const [messageRows, stepRows] = await withDatabaseConnectionScope(() => Promise.allSettled([
    timeStepAwait('turn.transcript.checkpoint_messages_ms', () => ctx.db.selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id').selectAll('message')
      .where('thread.tenant_id', '=', snapshot.tenantId).where('message.thread_id', '=', snapshot.threadId)
      .where('message.deleted_at', 'is', null)
      .where('message.agent_session_run_id', '=', snapshot.runId).execute()),
    timeStepAwait('turn.transcript.checkpoint_steps_ms', () => ctx.collectLoopSessionPages(after => listSessionStepDetailsPage(
      agentSessionScope(snapshot.tenantId, ctx.db), snapshot.sessionId, snapshot.runId, { after }))),
  ]))
  if (messageRows.status === 'rejected') throw messageRows.reason
  if (stepRows.status === 'rejected') throw stepRows.reason
  if (!ctx.argumentRepairsHydrated) {
    for (const step of stepRows.value) {
      try {
        const envelope = step.result_json as Record<string, unknown> | null
        const raw = envelope && typeof envelope === 'object' && 'tool_result' in envelope ? envelope.tool_result : envelope
        if (typeof raw === 'string' && !raw.includes('"argument_repairs"')) continue
        const result = typeof raw === 'string' ? JSON.parse(raw) : raw
        if (typeof step.tool_call_id === 'string' && Array.isArray(result?.argument_repairs)) {
          ctx.rememberArgumentRepairs(step.tool_call_id, result.argument_repairs)
        }
      } catch { /* An opaque/source result cannot mint a normalization receipt. */ }
    }
    ctx.argumentRepairsHydrated = true
  }
  return { messages: messageRows.value, steps: stepRows.value }
}

type Inventory = Awaited<ReturnType<typeof readCheckpointInventory>>

function toolResultIds(message: ChatMessage): string[] {
  const known = resultIdsForMessage.get(message)
  if (known) return known
  const ids: string[] = []
  try {
    const envelope = JSON.parse(message.content)
    const results = envelope.type === 'tool_results' ? envelope.tool_results : envelope.type === 'tool_result' ? [envelope] : []
    for (const result of results ?? []) {
      if (typeof result.tool_use_id === 'string') ids.push(result.tool_use_id)
    }
  } catch { /* Prose has no completed tool receipt. */ }
  resultIdsForMessage.set(message, ids)
  return ids
}

function coveredStepIds(snapshot: Snapshot, steps: Inventory['steps']): string[] {
  const covered = new Set(snapshot.initialStepIds)
  if (steps.every(step => covered.has(step.id))) return [...covered]
  const results = new Set<string>()
  for (const [index, message] of snapshot.messages.entries()) {
    if (snapshot.metadata[index]?.provenance !== 'structured_tool_result') continue
    for (const id of toolResultIds(message)) results.add(id)
  }
  for (const step of steps) {
    if (results.has(step.tool_call_id) || results.has(step.tool_call_id.split('/read/')[0]!) ||
        (step.result_json && typeof step.result_json === 'object' &&
          typeof (step.result_json as Record<string, unknown>).fallback_reason === 'string')) covered.add(step.id)
  }
  return [...covered]
}

async function writeCheckpoint(ctx: LoopSentTranscriptContext, snapshot: Snapshot, inventory: Inventory, stepIds: string[]) {
  const sourceProofs = new Map(snapshot.priorCoveredMessages.map(proof => [proof.id, proof]))
  const sourceIds = new Set(sourceProofs.keys())
  const runIds = new Set<string>([...snapshot.priorRunIds, ...snapshot.contextRunIds])
  for (const metadata of snapshot.metadata) {
    if (metadata.source_identity?.startsWith('chat_message:')) sourceIds.add(metadata.source_identity.slice(13))
    if (metadata.source_run_ref?.startsWith('agent_session_run:')) runIds.add(metadata.source_run_ref.slice(18))
  }
  runIds.add(snapshot.runId)
  if (inventory.messages.length && inventory.steps.some(step => step.tool_key === 'chat_message_create')) {
    for (const id of representedChatReplyMessageIds({
      tenantId: snapshot.tenantId, threadId: snapshot.threadId, sessionId: snapshot.sessionId,
      savedMessages: inventory.messages, steps: inventory.steps,
      trustedMessages: snapshot.messages.filter((_message, index) =>
        ['structured_tool_call', 'structured_tool_result'].includes(snapshot.metadata[index]?.provenance ?? '')),
    })) snapshot.representedOutputIds.add(id)
  }
  const covered = [
    ...snapshot.contextMessages.filter(message => sourceIds.has(message.id)),
    ...inventory.messages.filter(message => !sourceIds.has(message.id) && snapshot.representedOutputIds.has(message.id)),
  ]
  const coveredIds = new Set(covered.map(message => message.id))
  const coveredMessages = [...snapshot.priorCoveredMessages.filter(proof => !coveredIds.has(proof.id)),
    ...covered.map(message => {
      const prior = sourceProofs.get(message.id)
      const fingerprint = chatMessageReplayFingerprint(message)
      return prior?.fingerprint === fingerprint ? prior : Object.freeze({ id: message.id, fingerprint })
    })]
  // The checkpoint is the authorized logical source. chat_frozen_wire owns the provider bytes.
  await ctx.writeSentTranscript({ id: crypto.randomUUID(), tenant_id: snapshot.tenantId, session_id: snapshot.sessionId,
    block_type: CHAT_SENT_TRANSCRIPT_BLOCK, generation: snapshot.generation, immutableSnapshot: true,
    allowAppend: snapshot.allowAppend,
    content: '[Authorized logical source transcript; physical provider bytes are in chat_frozen_wire]',
    metadata: Object.freeze({ schema: 'sara.chat-sent-transcript.v1', thread_id: snapshot.threadId,
      transcript_kind: 'logical_source_checkpoint', physical_wire_block_id: snapshot.wireBlockId,
      actor_user_id: snapshot.actorUserId,
      ...(snapshot.sourceMessageId === undefined ? {} : { source_message_id: snapshot.sourceMessageId }),
      owner_prefix: snapshot.ownerPrefix, system_prompt: snapshot.systemPrompt, tools: snapshot.tools,
      messages: Object.freeze(snapshot.messages), message_metadata: Object.freeze(snapshot.metadata),
      covered_messages: Object.freeze(coveredMessages), run_ids: Object.freeze([...runIds]),
      requested_schema_names: snapshot.requestedSchemaNames, covered_step_ids: Object.freeze(stepIds),
      compaction_generation: snapshot.generation, compaction_origin_resolutions: snapshot.originResolutions,
      source_resolution_boundary: snapshot.sourceResolutionBoundary,
    }), created_at: new Date(),
  })
}

function enqueueCheckpoint(ctx: LoopSentTranscriptContext, snapshot: Snapshot, inventory?: Inventory, stepIds?: string[]): Promise<void> {
  const previous = queues.get(ctx.state) ?? Promise.resolve()
  const operation = previous.then(async () => {
    if (ctx.state.sentTranscriptCheckpointFailed) return
    // Hand the event loop back to the transport before synchronous checkpoint work.
    await setImmediate()
    markStepTiming('turn.transcript.checkpoint_started_offset_ms')
    const durable = inventory ?? await readCheckpointInventory(ctx, snapshot)
    await writeCheckpoint(ctx, snapshot, durable, stepIds ?? coveredStepIds(snapshot, durable.steps))
  })
  // Keep the serial chain drainable and prevent any queued successor from publishing after failure.
  queues.set(ctx.state, operation.catch(() => { ctx.state.sentTranscriptCheckpointFailed = true }))
  return operation
}

export const persistSentChatTranscript = async (ctx: LoopSentTranscriptContext): Promise<void> => {
  if (!ctx.appendOnlyChat || ctx.state.sentTranscriptCheckpointFailed) return
  await enqueueCheckpoint(ctx, checkpointSnapshot(ctx))
}

function checkpointOnTransport(ctx: LoopSentTranscriptContext, snapshot: Snapshot,
  inventory?: Inventory, stepIds?: string[]): () => void {
  let started = false
  return () => {
    if (started || ctx.state.sentTranscriptCheckpointFailed) return
    started = true
    markStepTiming('turn.transcript.checkpoint_transport_started_offset_ms')
    ctx.pendingSentTranscriptCheckpoint = timeStepAwait('turn.transcript.checkpoint_ms',
      () => enqueueCheckpoint(ctx, snapshot, inventory, stepIds)).catch(ctx.logSentTranscriptCheckpointFailure)
  }
}

export const prepareSentTranscriptCheckpoint = (ctx: LoopSentTranscriptContext): (() => void) | undefined => {
  if (!ctx.appendOnlyChat || ctx.state.sentTranscriptCheckpointFailed) return
  try {
    return checkpointOnTransport(ctx, checkpointSnapshot(ctx))
  } catch (error) {
    ctx.logSentTranscriptCheckpointFailure(error)
  }
}

export const logSentTranscriptCheckpointFailure = (ctx: LoopSentTranscriptContext, error: unknown): void => {
  ctx.state.sentTranscriptCheckpointFailed = true
  markStepTiming('turn.transcript.checkpoint_write_settled_offset_ms')
  console.warn('[Canonical chat transcript]', { event: 'sent_transcript_checkpoint_failed',
    run_ref_hash: hashText(ctx.run.id), exact_replay_available: false,
    error_name: error instanceof Error ? error.name : 'UnknownError' })
}

/** The turn's own owner message, read over the same source identity the model projection uses. */
function currentOwnerMessageText(ctx: LoopSentTranscriptContext): string {
  const sourceId = (ctx.state.context as { chat_source_message_id?: unknown } | null | undefined)?.chat_source_message_id
  if (typeof sourceId !== 'string') return ''
  const message = ctx.state.messages.findLast(candidate => candidate.role === 'user' &&
    ctx.state.messageCompactionMetadata.get(candidate)?.source_identity === `chat_message:${sourceId}`)
  return typeof message?.content === 'string' ? message.content : ''
}

/** Coverage is authoring evidence: an artifact order carries it, every other turn carries the directory line. */
function hasArtifactAuthoringOrder(ctx: LoopSentTranscriptContext): boolean {
  return ctx.state.attemptedToolNames.some(isArtifactAuthoringTool) ||
    requestsArtifactAuthoring(currentOwnerMessageText(ctx))
}

export const prepareArtifactAuthoringCoverage = async (ctx: LoopSentTranscriptContext): Promise<(() => void) | null> => {
  if (!ctx.appendOnlyChat || !hasArtifactAuthoringOrder(ctx)) return null
  const readMessage = ctx.state.messages.findLast(message => {
    const metadata = ctx.state.messageCompactionMetadata.get(message)
    if (metadata?.provenance !== 'structured_tool_result' ||
        metadata.source_run_ref !== `agent_session_run:${ctx.run.id}`) return false
    try {
      const envelope = JSON.parse(message.content)
      const results = envelope.type === 'tool_results' ? envelope.tool_results
        : envelope.type === 'tool_result' ? [envelope] : []
      return results.some((result: any) => readTools.includes(normalizeLegacyToolName(String(result.tool))) ||
        readTools.includes(normalizeLegacyToolName(String(result.payload?.operation ?? result.payload?.tool_name))) ||
        (Array.isArray(result.read_coverage) && result.read_coverage.length > 0))
    } catch { return false }
  }) ?? null
  const readCount = ctx.state.attemptedToolNames.filter(name => readTools.includes(name)).length
  const hasReadHistory = readCount > 0 || ctx.representedInitialStepIds.size > 0
  if ((!readMessage && !hasReadHistory) ||
      (readMessage === ctx.lastArtifactAuthoringReadMessage && readCount === ctx.lastArtifactAuthoringReadCount)) return null

  let readCoverage = collectArtifactReadCoverage(null, [])
  let inventory: Inventory | undefined
  let stepIds: string[] | undefined
  let checkpointCapture: Snapshot | undefined
  let sourceIdentity = `artifact_authoring_read_coverage:${ctx.run.id}:unknown`
  try {
    checkpointCapture = checkpointSnapshot(ctx)
    inventory = await readCheckpointInventory(ctx, checkpointCapture)
    stepIds = coveredStepIds(checkpointCapture, inventory.steps)
    const covered = new Set(stepIds)
    const representedReads = inventory.steps.filter(step =>
      readTools.includes(normalizeLegacyToolName(step.tool_key)) && covered.has(step.id))
    readCoverage = collectArtifactReadCoverage(ctx.activeUserId && checkpointCapture.turnId && representedReads.length ? {
      tenant_id: checkpointCapture.tenantId, actor_user_id: ctx.activeUserId, session_id: checkpointCapture.sessionId,
      turn_id: checkpointCapture.turnId, run_id: checkpointCapture.runId, read_step_ids: representedReads.map(step => step.id),
    } : null, representedReads)
    sourceIdentity = `artifact_authoring_read_coverage:${ctx.run.id}:${hashText(JSON.stringify(stepIds))}`
  } catch (error) {
    ctx.logSentTranscriptCheckpointFailure(error)
  }
  const message: ChatMessage = { role: 'user', content: JSON.stringify({
    type: 'artifact_authoring_read_coverage', authority: 'canonical_chat_runtime',
    ...artifactAuthoringReadCoverageProjection(readCoverage, estimateTextTokensConservative),
  }) }
  pushLoopMessage(ctx.state, message, 'runtime_context', { source_identity: sourceIdentity })
  ctx.artifactReadCoverage = readCoverage
  ctx.lastArtifactAuthoringReadMessage = readMessage
  ctx.lastArtifactAuthoringReadCount = readCount
  if (!checkpointCapture || !inventory || !stepIds || ctx.state.sentTranscriptCheckpointFailed) return null
  const appended = captureSentTranscriptMessages(ctx.state)
  const captured = { ...checkpointCapture, messages: appended.messages, metadata: appended.metadata,
    allowAppend: checkpointCapture.allowAppend && appended.allowAppend }
  return checkpointOnTransport(ctx, captured, inventory, stepIds)
}
