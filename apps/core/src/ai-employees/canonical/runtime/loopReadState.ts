import { generateChatCalendarCoverageHint } from '../../../services/chat/chatSemanticMessages'
import { chatReadBundleFollowupRefusal } from '../../../toolbroker/ChatReadBundle'
import { canonicalJson } from '../../../toolbroker/capabilities/CapabilityGraphContracts'
import { normalizeToolArguments, getModelVisibleIdentifiers } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { workspaceReadSingleSchema } from '../tools/schemas'
import { RunLeaseLostError } from './RunLeaseService'
import { writeRunToolScopeSnapshot } from './runTerminalGuards'
import { timeStepAwait } from './stepTimings'
import { OPEN_CHAT_READ_STATE, currentOpenChatReadState, loadOpenChatReadState, observeOpenChatRead, takeOpenChatReadFinalizationNote, admitExhaustiveChatRead, exhaustiveChatReadFinalizationFeedback, chatReadCoverageForAdvisory, type OpenChatReadState, type createCalendarCoverageAdvisory } from './loopToolSupport'
import type { retainCalendarCoverageHint } from './calendarCoverageHintCarrier'
import type { Db } from './loopHelpers'
import type { LoopState } from './loopPromptCompaction'
import type { prepareLoopBootstrap } from './loopBootstrap'
import type { resolveSourceRuntime } from './loopLifecycle'

type LoopReadStateContext = {
  db: Db
  state: LoopState
  normalizedInput: Awaited<ReturnType<typeof prepareLoopBootstrap>>['normalizedInput']
  context: Awaited<ReturnType<typeof prepareLoopBootstrap>>['context']
  sourceRuntime: ReturnType<typeof resolveSourceRuntime>
  run: LoopState['run']
  activeUserId: string | null
  throwIfStopped: () => Promise<void>
  runLeaseDurabilityReady: boolean
  restoredOpenReadAnchor: string | null
  calendarHintOrigin: Parameters<typeof retainCalendarCoverageHint>[1] | null
  calendarCoverageAdvisory: ReturnType<typeof createCalendarCoverageAdvisory>
  completedMainCalls: number
  closingDeliveryActive: boolean
  bundleFinalPolicy: { readDomains: Set<string>; missingDomains: Set<string>; briefingOnly: boolean; knowledgeSelectors: Set<string>; readSelectors: Set<string>; issuedPageSelectors: Set<string>; consumedPageSelectors: Set<string> } | null
  bundleSchedulerWave: boolean
  currentReadAnchor: () => { turn_id: string; source_message_id: string }
  currentReadState: () => OpenChatReadState
  persistOpenReads: (next: OpenChatReadState) => Promise<void>
  restoreOpenReads: () => Promise<void>
}

export const currentReadAnchor = (ctx: LoopReadStateContext) => ({
    turn_id: ctx.normalizedInput.chatTurnId ?? '',
    source_message_id: typeof ctx.state.context.chat_source_message_id === 'string'
      ? ctx.state.context.chat_source_message_id : '',
  })

export const currentReadState = (ctx: LoopReadStateContext) => currentOpenChatReadState(
    ctx.state.run.tool_scope_snapshot_json?.[OPEN_CHAT_READ_STATE], ctx.currentReadAnchor()
  )

export const persistOpenReads = async (ctx: LoopReadStateContext, next: OpenChatReadState): Promise<void> => {
    await timeStepAwait('turn.stop_fence_ms', async () => ctx.throwIfStopped())
    // Settlements and pre-MAIN notices are serialized by this run's existing lease.
    // Merge at write time with the latest in-memory directory/auth snapshot, never a captured copy.
    const snapshot = { ...ctx.state.run.tool_scope_snapshot_json, [OPEN_CHAT_READ_STATE]: next }
    if (canonicalJson(snapshot) === canonicalJson(ctx.state.run.tool_scope_snapshot_json)) return
    const refreshed = await writeRunToolScopeSnapshot({
      db: ctx.db, tenantId: ctx.normalizedInput.tenantId, sessionId: ctx.state.session.id, runId: ctx.state.run.id,
      toolScopeHash: ctx.state.run.tool_scope_hash!, toolScopeSnapshot: snapshot,
      leaseFence: ctx.runLeaseDurabilityReady
        ? { owner: ctx.state.run.lease_owner, generation: ctx.state.run.lease_generation } : null,
    })
    if (!refreshed) { await timeStepAwait('turn.stop_fence_ms', async () => ctx.throwIfStopped()); throw new RunLeaseLostError(ctx.state.run.id) }
    ctx.state.run.tool_scope_snapshot_json = snapshot
    await timeStepAwait('turn.stop_fence_ms', async () => ctx.throwIfStopped())
  }

export const restoreOpenReads = async (ctx: LoopReadStateContext): Promise<void> => {
    const anchor = ctx.currentReadAnchor()
    const key = canonicalJson(anchor)
    if (ctx.restoredOpenReadAnchor === key || !anchor.turn_id || !anchor.source_message_id) return
    await timeStepAwait('turn.stop_fence_ms', async () => ctx.throwIfStopped())
    const current = ctx.state.run.tool_scope_snapshot_json?.[OPEN_CHAT_READ_STATE]
    if (canonicalJson((current as OpenChatReadState | undefined)?.anchor) !== key) {
      const restored = await loadOpenChatReadState(ctx.db, {
        tenantId: ctx.normalizedInput.tenantId, sessionId: ctx.state.session.id, runId: ctx.state.run.id, anchor,
      })
      await timeStepAwait('turn.stop_fence_ms', async () => ctx.throwIfStopped())
      // Copy no earlier authorization/directory fields. Even a closed chain retains once-state.
      if (restored.open.length || restored.notified.length || restored.coverage_reads?.length || restored.count_reads?.length) await ctx.persistOpenReads(restored)
    }
    ctx.restoredOpenReadAnchor = key
  }

export const observeSettledChatRead = async (ctx: LoopReadStateContext, tool: string, request: Record<string, unknown>, result: string, failed: boolean) => {
    if (ctx.sourceRuntime.sourceType !== 'chat' || !['workspace_read', 'connected_system_read'].includes(tool)) return
    await ctx.restoreOpenReads()
    const current = ctx.currentReadState()
    const trackedRequest = tool === 'workspace_read' && request.domain === 'document' && request.read_mode === 'enumeration'
      ? normalizeToolArguments(tool, request, workspaceReadSingleSchema, undefined,
        getModelVisibleIdentifiers(ctx.state.referenceStore, ctx.state.run.id)) as Record<string, unknown> : request
    const next = observeOpenChatRead(current, { tool, request: trackedRequest, result, success: !failed })
    if (next !== current) await ctx.persistOpenReads(next)
  }

export const takeReadFinalizationNote = async (ctx: LoopReadStateContext): Promise<string | null> => {
    if (ctx.sourceRuntime.sourceType !== 'chat') return null
    await ctx.restoreOpenReads()
    const { state: next, note } = takeOpenChatReadFinalizationNote(ctx.currentReadState())
    if (!note) return null
    // Persist the once-state before delivering the notice to MAIN, including worker retry.
    await ctx.persistOpenReads(next)
    return JSON.stringify(note)
  }

export const admitChatReads = async (ctx: LoopReadStateContext, calls: Array<{ name: string; payload: Record<string, unknown>; validationError?: unknown }>) => {
    if (ctx.sourceRuntime.sourceType !== 'chat') return
    await ctx.restoreOpenReads()
    const current = ctx.currentReadState()
    const next = calls.reduce((value, call) => call.validationError || (ctx.bundleFinalPolicy && !ctx.bundleSchedulerWave &&
      chatReadBundleFollowupRefusal({ tool: call.name, payload: call.payload, readDomains: ctx.bundleFinalPolicy.readDomains,
        declaredMissingDomains: ctx.bundleFinalPolicy.missingDomains, finalMain: ctx.completedMainCalls >= 2,
        briefingOnly: ctx.bundleFinalPolicy.briefingOnly, knowledgeSelectors: ctx.bundleFinalPolicy.knowledgeSelectors,
        issuedPageSelectors: ctx.bundleFinalPolicy.issuedPageSelectors,
        readSelectors: ctx.bundleFinalPolicy.readSelectors })) ? value : admitExhaustiveChatRead(value, call.name,
      call.name === 'workspace_read' && call.payload.domain === 'document' && call.payload.read_mode === 'enumeration' ? normalizeToolArguments(call.name, call.payload, workspaceReadSingleSchema, undefined,
        getModelVisibleIdentifiers(ctx.state.referenceStore, ctx.state.run.id)) as Record<string, unknown> : call.payload), current)
    if (next !== current) await ctx.persistOpenReads(next)
  }

export const mandatoryReadFinalizationFeedback = async (ctx: LoopReadStateContext, proposed: { content?: unknown; details?: unknown }): Promise<string | null> => {
    if (ctx.sourceRuntime.sourceType !== 'chat' || ctx.state.chatMessagesCreated > 0) return null
    // Closing delivery uses facts already observed in this run; advice adds no restore wait.
    if (!ctx.closingDeliveryActive) await ctx.restoreOpenReads()
    // The Owner's bounded bundle pass delivers its real partial coverage, not a false
    // exhaustion claim. This is the existing closing-writer rule; source/NoAI/write fences remain.
    const feedback = ctx.closingDeliveryActive || (ctx.bundleFinalPolicy && ctx.completedMainCalls >= 2) ? null
      : exhaustiveChatReadFinalizationFeedback(ctx.currentReadState())
    if (feedback) return JSON.stringify(feedback)
    const current = ctx.currentReadState()
    const hintKey = 'calendar_coverage_jev_hint'
    // Respect an already-issued historical hint. New judgments use the same zero-wait,
    // run-private next-call lifetime as the first-read advisory; no second round is created.
    if (current.notified.includes(hintKey)) return null
    const reads = structuredClone(chatReadCoverageForAdvisory(current))
    if (!reads.length || typeof proposed.content !== 'string' || !proposed.content.trim()) return null
    const anchor = ctx.currentReadAnchor()
    if (!ctx.activeUserId || !anchor.turn_id || !anchor.source_message_id) return null
    const content = proposed.content
    const details = typeof proposed.details === 'string' ? proposed.details : null
    ctx.calendarHintOrigin ??= { tenantId: ctx.normalizedInput.tenantId, threadId: ctx.sourceRuntime.sourceEntityId,
      sessionId: ctx.state.session.id, actorUserId: ctx.activeUserId, sourceTurnId: anchor.turn_id,
      sourceMessageId: anchor.source_message_id, sourceRunId: ctx.run.id }
    ctx.calendarCoverageAdvisory.start(async () => {
      const hint = await timeStepAwait('turn.calendar_coverage.review_ms', async () => {
        await ctx.throwIfStopped()
        return generateChatCalendarCoverageHint(ctx.db, {
          tenantId: ctx.normalizedInput.tenantId, threadId: ctx.sourceRuntime.sourceEntityId,
          turnId: anchor.turn_id!, userMessageId: anchor.source_message_id!,
          userId: ctx.activeUserId!, agentId: ctx.normalizedInput.agentId, sessionId: ctx.state.session.id, runId: ctx.run.id,
          turnCreatedAt: ctx.run.started_at, settledReads: reads.map(read => ({ ...read })),
          proposed: { content, details },
          beforeDispatch: ctx.throwIfStopped,
        })
      })
      if (!hint) return null
      return JSON.stringify({ type: 'runtime_calendar_coverage_hint', authority: 'advisory_data',
        ...hint, options: ['read_more', 'qualify', 'deliver_unchanged'] })
    })
    return null
  }
