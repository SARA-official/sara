// Bind domain operations to one chat actor and one live lease. No model-provided
// value may choose a principal, tool scope, transaction or delivery identity.
import type { NativeToolCall, NativeToolTurnResult } from '../../../ai-runtime/messages/chatTurnTypes'
import { getChatTurnSnapshotScope } from '../../../services/chat/ChatTurnSnapshot'
import { createKnowledgeSearch } from '../runtime/knowledgeSearch'
import { createChatKnowledgeReader } from '../runtime/chatKnowledge'
import { getDatabase } from '../../../config/database'
import { ToolBrokerSessionService } from '../../../toolbroker/ToolBrokerSessionService'
import { ToolBrokerRunConstants } from '../../../toolbroker/ToolBrokerRunConstants'
import { type ChatStart } from '../start/prepareChatStart'
import type { openChatRun } from '../session'
import { resolveCatalogOperationHandles } from '../tools/executor/capabilityTools'
import type { CanonicalAgentExecutorInput } from '../tools/executor'
import type { ChatTurnExecutorRuntime } from '../tools/executor/shared'
import { createCanonicalAgentToolReferenceStore } from '../runtime/loopPromptCompaction'
import { admitChatExecutionCarrier, normalizeProviderToolCallName, projectChatToolSchemas } from '../runtime/toolSchemaProjection'
import { writeRunToolScopeSnapshot } from '../runtime/runTerminalGuards'
import { hashText } from '../runtime/loopLifecycle'
import { createProgramCursors } from '../sdk/sdkHost'
import { resolveNowInReads } from '../sdk/chatReads'
import { bindAnswerPaths } from '../tools/executor/chatPaths'
import { createMailPaths } from './mailWave'
import { rememberEarlierMailRead } from '../tools/executor/principalMailExposure'
import { LATEST_MAIL, latestMailCall } from './latestMail'
import { CHAT_PROGRAM } from '../sdk/chatProgram'
import { answerIdentity } from './model'
import { prepareWorkspacePin } from './workspacePin'
import { createTurnCosts } from './turnCosts'
import { readsOfRun } from '../../../db/operations/chatRunReads'
import { TOOLS_WITHOUT_FOREIGN_CONTENT } from '../../../db/repositories/agentSession'
import { collectArtifactReadCoverage } from '../tools/executor/artifactReadCoverage'
import { createRecordChanges } from './recordChanges'

export type ActiveChat = Awaited<ReturnType<typeof openChatRun>>

export function createChatBroker(start: ChatStart, active: ActiveChat, openRecords: <T>(args: T) => T = args => args,
  /** False when somebody else changed a rule after the request that asked for the write had left. */
  mayWrite: () => Promise<boolean> = async () => true) {
  const db = getDatabase()
  const { threadId, tenantId, messageId, turnId, agentId, actorId, sessionId } = start.key
  const { runId, leaseOwner: owner, leaseGeneration: generation } = active
  const turn = getChatTurnSnapshotScope()
  if (!turn || turn.turnId !== turnId || turn.sessionId !== sessionId || turn.threadId !== threadId || turn.tenantId !== tenantId)
    throw new Error('CHAT_START_DISPATCH_SCOPE_MISMATCH')
  const previous = start.exchange
  const before = previous?.status === 'available' && previous.request && previous.answer
    ? [previous.request.text, previous.answer.text] : []
  const costs = createTurnCosts()
  const search = createKnowledgeSearch(db, {
    settling: costs.settling, beforeSettlement: costs.beforeSettlement,
    sessionId, threadId, turnId, agentId, sourceMessageId: messageId,
    before,
    revalidate: async () => {
      await active.assertActive()
      await start.revalidate('exchange')
      // The search and its retry hold this same array. Never forward a withdrawn exchange.
      if (before.length && !start.exchangeVisible()) before.length = 0
    },
  })
  turn.readOrderedKnowledge = costs.whileReading(
    createChatKnowledgeReader(db, { tenantId, actorId, runId, userText: start.input.userText }, search))
  const referenceStore = createCanonicalAgentToolReferenceStore()
  rememberEarlierMailRead(referenceStore, start.originals, actorId)
  bindAnswerPaths(referenceStore, { tenantId, userId: actorId, runtime: { runId } }, threadId,
    start.exchange?.answer?.id, start.selection?.answer.id)
  // Bind only rechecked originals from this session. A title in a previous message is not a grant.
  if (start.previous) referenceStore.currentTurnWorkspaceSources.push(...start.previous.sources)
  const mailPaths = createMailPaths()
  // Reads name the run they belong to. The turn wrote that row and holds its lease, so no read has to ask for it.
  const run = { ...active.run }
  const constants = new ToolBrokerRunConstants(tenantId, runId, run)
  const offered = new Set(start.wireTools.map(t => t.name))
  // The broker already has each complete authorized definition. Only its delivery to the model is deferred.
  const authorized = start.availableTools
  if (!active.capabilityGraphSnapshotId && authorized.includes('workspace_read')) {
    void prepareWorkspacePin(db, { tenantId, actorId, runId, turnId, loop: constants })
  }
  let snapshot = active.run.tool_scope_snapshot_json as Record<string, unknown>
  let loaded = snapshot.model_requested_native_schema_names as string[]
  let session: Promise<string> | undefined
  let foreignContentRead = Boolean(start.previous?.sources.length || start.files?.current.length || start.files?.earlier.length)

  function brokerSession() {
    session ??= new ToolBrokerSessionService(db).startOrReuse({
      tenantId, agentSessionId: sessionId, chatThreadId: threadId, originChatTurnId: turnId,
      capabilityGraphSnapshotId: active.capabilityGraphSnapshotId,
      goal: 'Authorized workspace operations for the current conversation',
      state: { source_message_id: messageId }, summary: { route: 'model_guided' },
      sourceRefs: [{ kind: 'chat_message', entity_type: 'chat_message', entity_id: messageId }],
    }).then(bound => bound.session.id)
    return session
  }

  const runtimeOf = (toolCallId: string | null): ChatTurnExecutorRuntime => ({
    sessionId, runId, toolCallId, sourceMessageId: messageId,
    expectedSessionVersion: active.sessionVersion, runLeaseOwner: owner, runLeaseGeneration: generation,
    chatTurnId: turnId, chatThreadId: threadId, readSurface: 'chat' as const,
    chatReplyRequestText: start.input.userText, chatSourceSentAt: start.source.sentAt, profileLanguage: start.source.primaryLanguage,
    profileTimeZone: start.source.timeZone,
    capabilityGraphSnapshotId: active.capabilityGraphSnapshotId,
    // The area of the chat, else the default area of the workspace. What SARA creates here belongs there.
    activeHatId: 'hatId' in active.input && typeof active.input.hatId === 'string' ? active.input.hatId : null,
    taskOrigin: { origin_kind: 'conversation' as const, origin_ref: threadId },
    toolBrokerRunConstants: constants, throwIfStopped: active.assertActive,
  })
  const changes = createRecordChanges({
    db, tenantId, agentId, userId: actorId, referenceStore, open: openRecords as never, runtime: runtimeOf,
    authorizedTools: start.authorizedTools, loadedTools: () => loaded, executeOffered: offered.has('execute'),
    timeZone: start.source.timeZone ?? undefined, brokerSession, signal: active.signal,
  })

  type Operation = { tool: string; defaults?: Record<string, unknown> } | null
  const operations = new Map<string, Promise<Operation>>()
  /** What an operation handle stands for, asked once per turn. It only sorts the calls, admission resolves it again. */
  function resolveOperation(operation: string): Promise<Operation> {
    if (!operation.startsWith('operation:')) return Promise.resolve({ tool: operation })
    let found = operations.get(operation)
    if (!found) operations.set(operation, found = resolveCatalogOperationHandles({
      db, tenantId, availableTools: authorized, loadedTools: authorized }, [operation]).then(all => {
      const target = all.get(operation)
      return target?.toolName ? { tool: target.toolName, defaults: target.defaults } : null
    }))
    return found
  }

  async function admit(wire: NativeToolCall) {
    wire = normalizeProviderToolCallName(wire)
    if (!offered.has(wire.name) && !(offered.has('execute') && authorized.includes(wire.name)))
      return { ...wire, validationError: { code: 'TOOL_NOT_OFFERED', message: offered.has('get_my_capabilities')
        ? 'This name is unavailable here. Find an allowed operation with get_my_capabilities(), then use its exact name.'
        : 'This name is unavailable here. Use one of the offered tools.' } }
    if (wire.name === CHAT_PROGRAM) return { ...wire, name: 'code.run' }
    wire = { ...wire, arguments: openRecords(wire.arguments) }
    if (wire.name === 'workspace_read') wire = { ...wire,
      arguments: resolveNowInReads(mailPaths.resolve(wire.arguments), start.source.sentAt) }
    if (wire.name === LATEST_MAIL) wire = latestMailCall(wire, offered)
    const catalogOperations = await resolveCatalogOperationHandles({
      db, tenantId, availableTools: authorized, loadedTools: authorized,
    }, [wire.arguments.operation])
    const call = admitChatExecutionCarrier(wire, {
      authorizedTools: start.authorizedTools, loadedTools: authorized,
      executeOffered: offered.has('execute'), codeRunAllowed: offered.has(CHAT_PROGRAM), catalogOperations,
    })
    if (!call.validationError) await loadSchema(call.name)
    return call
  }

  // Parallel reads share one leased snapshot. Merge each new selection after the preceding write.
  let schemaWrite = Promise.resolve()
  function loadSchema(name: string) {
    if (authorized.includes(name)) return loadNames([name])
  }
  function loadNames(names: string[]) {
    if (names.every(name => loaded.includes(name))) return
    const write = schemaWrite.then(async () => {
      if (!names.every(name => loaded.includes(name))) await persistSchemas([...new Set([...loaded, ...names])].sort())
    })
    // Report this failure to its caller. The next selection still starts from the last persisted snapshot.
    schemaWrite = write.catch(() => undefined)
    return write
  }

  /** `results` are the calls of one batch as the executor returned them. SARA reads a text made from them,
   * which does not carry the loaded names, so that text can never stand in here. Loading grants nothing. */
  async function registerSchemas(results: readonly { tool: string; payload: unknown; result: string; status: string }[]) {
    const { requestedNames } = projectChatToolSchemas({
      authorizedTools: start.authorizedTools, deliveredTools: start.wireTools,
      persistedNames: loaded, runId, sessionId,
      trustedResults: [{ role: 'user', content: JSON.stringify({ type: 'tool_results',
        tool_results: results.map(({ tool, payload, result, status }) => ({ tool, payload, result, status })) }) }],
    })
    await loadNames(requestedNames)
  }

  async function persistSchemas(requestedNames: string[]) {
    const next = { ...snapshot, model_requested_native_schema_names: requestedNames }
    const toolScopeHash = hashText(JSON.stringify(next))
    if (!await writeRunToolScopeSnapshot({
      db, tenantId, sessionId, runId, toolScopeSnapshot: next, toolScopeHash, leaseFence: { owner, generation },
    })) throw new Error('CHAT_SCOPE_LEASE_CHANGED')
    run.tool_scope_hash = toolScopeHash
    loaded = requestedNames
    snapshot = next
  }

  /** A document says what could not be read for it. Without a read there is nothing to say. */
  async function readCoverage() {
    const reads = await readsOfRun(db, { tenantId, sessionId, runId })
    return reads.length ? collectArtifactReadCoverage({ tenant_id: tenantId, actor_user_id: actorId, session_id: sessionId,
      turn_id: turnId, run_id: runId, read_step_ids: reads.map(step => step.id) }, reads) : undefined
  }

  async function bind(call: NativeToolCall, stepId: string, served: NativeToolTurnResult['servedRuntime'],
    viaExecute: boolean): Promise<CanonicalAgentExecutorInput & { runtime: ChatTurnExecutorRuntime }> {
    const domainRead = call.name === 'workspace_read' || call.name === 'code.run' || call.name === 'connected_system_read'
    const toolBrokerSessionId = domainRead ? await brokerSession() : undefined
    // What a page, a mail or a connector says must not become a note of SARA's own without the user's words.
    if (!TOOLS_WITHOUT_FOREIGN_CONTENT.includes(call.name)) foreignContentRead = true
    return {
      tenantId, agentId, userId: actorId, referenceStore, payload: call.arguments,
      toolName: call.name as CanonicalAgentExecutorInput['toolName'],
      runtime: {
        ...runtimeOf(call.id), stepId, answeredBy: answerIdentity(served), toolBrokerSessionId,
        ...(call.name === 'artifact_create' ? { artifactReadCoverage: await readCoverage() } : {}),
        routineStateExecuteAdmitted: viaExecute, dataChangeContract: changes.contract(call.id),
        ...(served ? { knowledgeWriteContext: {
          classifierRuntime: { provider: served.provider, model: served.model, promptVersion: served.promptVersion },
          readRunSafety: async () => { await active.assertActive(); return { runId, foreignContentRead } },
        } } : {}),
      },
    }
  }
  return { constants, referenceStore, openRecords, mayWrite, resolveOperation, admit, changes, bind, registerSchemas, loadSchema, mailPaths, cursors: createProgramCursors(), settled: costs.settled }
}

export type ChatBroker = ReturnType<typeof createChatBroker>
