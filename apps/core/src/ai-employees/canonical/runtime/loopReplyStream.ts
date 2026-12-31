import { withDatabaseConnectionScope } from '../../../config/database-connection-scope'
import { findCommittedReply } from '../../../db/repositories/chat'
import { agentSessionScope } from '../../../db/repositories/agentSession'
import { ProviderVisiblePartialError } from '../../../ai-runtime/gateway/types'
import { waitForChatDocumentPdfs } from '../tools/executor/documentOutputReadiness'
import type { CanonicalAgentExecutorInput } from '../tools/executor'
import { ChatReplyStream } from './chatReplyStream'
import { emitChatReplyDelta, emitChatReasoningDelta, emitChatReplyStreamInterrupted, emitChatReplyStreamReplaced, hashText, type resolveSourceRuntime } from './loopLifecycle'
import { safeRuntimeFailureName, type Db } from './loopHelpers'
import { CHAT_CAPABILITY_USE, CHAT_EXECUTE } from './toolSchemaProjection'
import { chatSourceCoverageReadsForFinalization, exhaustiveChatReadFinalizationFeedback, type OpenChatReadState } from './loopToolSupport'
import type { LoopState } from './loopPromptCompaction'
import type { prepareLoopBootstrap } from './loopBootstrap'

type LoopReplyStreamContext = {
  db: Db
  state: LoopState
  normalizedInput: Awaited<ReturnType<typeof prepareLoopBootstrap>>['normalizedInput']
  context: Awaited<ReturnType<typeof prepareLoopBootstrap>>['context']
  sourceRuntime: ReturnType<typeof resolveSourceRuntime>
  replyStreamBinding: { threadId: string; turnId: string; userMessageId: string; userId: string } | null
  activeReplyStream: ChatReplyStream | null
  replyStreamInterrupted: boolean
  replyStreamReplaced: boolean
  possiblyPublishedReplyOffset: number
  visibleReplyText: string
  recoveredReplyValidated: boolean
  chatFixedTools: Array<{ name: string }>
  streamScope: (streamId: string, offset: number) => Parameters<typeof emitChatReplyStreamInterrupted>[0]
  filterReplyStreamText: (text: string) => string
  currentReadState: () => OpenChatReadState
  throwIfStopped: () => Promise<void>
  restoreOpenReads: () => Promise<void>
  buildExecutorRuntime: (toolCallId: string | null, stepId?: string | null) => NonNullable<CanonicalAgentExecutorInput['runtime']>
}

/** Live thinking text; it never passes the reply filter and never owns the answer. */
export interface ChatReasoningStream {
  consume(text: string): Promise<void>
}

/** Withdraw an already visible draft; the terminal writer remains the answer owner. */
export const withdrawVisibleReplyStream = async (ctx: LoopReplyStreamContext): Promise<boolean> => {
    if (!ctx.replyStreamBinding || !ctx.activeReplyStream?.streamId || ctx.replyStreamReplaced ||
        (!ctx.activeReplyStream.visible && ctx.possiblyPublishedReplyOffset === 0)) return true
    try {
      await emitChatReplyStreamReplaced(ctx.streamScope(ctx.activeReplyStream.streamId,
        Math.max(ctx.activeReplyStream.offset, ctx.possiblyPublishedReplyOffset)))
      ctx.replyStreamReplaced = true
      return true
    } catch (error) {
      // Fail closed: a draft that could not be withdrawn must not be followed by a divergent final.
      console.warn('[Chat reply stream] replacement checkpoint unavailable', {
        run_ref_hash: hashText(ctx.state.run.id), error_name: safeRuntimeFailureName(error),
      })
      return false
    }
}

/**
 * A visible draft must match the final writer. A longer authoritative text is delivered as the
 * existing SSE tail; a divergent prefix or a claim review that changed the content is withdrawn
 * before the terminal row.
 */
export const reconcileVisibleReplyStream = async (ctx: LoopReplyStreamContext, finalContent: string,
  options: { forceReplace?: boolean } = {}): Promise<boolean> => {
    if (!ctx.replyStreamBinding || !ctx.activeReplyStream?.streamId || !ctx.activeReplyStream.visible ||
        ctx.replyStreamReplaced) return true
    if (!options.forceReplace &&
        ctx.filterReplyStreamText(finalContent.trimStart()).startsWith(ctx.visibleReplyText)) return true
    return withdrawVisibleReplyStream(ctx)
}

export const interruptReplyStream = async (ctx: LoopReplyStreamContext) => {
    if (!ctx.replyStreamBinding || !ctx.activeReplyStream?.streamId || ctx.replyStreamInterrupted || ctx.replyStreamReplaced ||
        (!ctx.activeReplyStream.visible && ctx.possiblyPublishedReplyOffset === 0)) return
    let replyCommitted = ctx.state.chatMessagesCreated > 0
    if (!replyCommitted) {
      try {
        replyCommitted = Boolean(await findCommittedReply(agentSessionScope(ctx.normalizedInput.tenantId, ctx.db), ctx.replyStreamBinding.turnId))
      } catch (error) {
        // Without a committed receipt, retain the existing interruption path.
        console.warn('[Chat reply stream] commit checkpoint unavailable', {
          run_ref_hash: hashText(ctx.state.run.id), error_name: safeRuntimeFailureName(error),
        })
      }
    }
    if (replyCommitted) {
      console.info('[Chat reply stream] reply_stream_interrupt_suppressed_after_commit', {
        run_ref_hash: hashText(ctx.state.run.id),
      })
      return
    }
    // The streamed text predates the claim review. An interrupted/unreviewed draft must not be
    // recovered as an answer: withdraw it explicitly instead of leaving it as a partial reply.
    if (process.env.CHAT_CLAIM_JUDGE !== '0' && chatSourceCoverageReadsForFinalization(ctx.currentReadState()).length) {
      if (await withdrawVisibleReplyStream(ctx)) return
      // The withdrawal row is unavailable; fall through to the visible interruption checkpoint.
    }
    ctx.replyStreamInterrupted = true
    try {
      await emitChatReplyStreamInterrupted(ctx.streamScope(ctx.activeReplyStream.streamId,
        Math.max(ctx.activeReplyStream.offset, ctx.possiblyPublishedReplyOffset)))
    } catch (error) {
      // The existing failed-run notice/stream-close remains the terminal owner if the DB is unavailable.
      console.warn('[Chat reply stream] interruption checkpoint unavailable', {
        run_ref_hash: hashText(ctx.state.run.id), error_name: safeRuntimeFailureName(error),
      })
    }
  }

export const createMainReplyStream = (ctx: LoopReplyStreamContext, lean?: { assertSource: () => Promise<void>; assertNotificationUnchanged?: () => void }): ChatReplyStream | null => {
    if (!ctx.replyStreamBinding || ctx.sourceRuntime.sourceType !== 'chat') return null
    // Settings/SARA "Antwort live streamen" off: no reply stream, so no onStreamDelta and the provider call is sent without stream.
    if (ctx.context.streaming === false) return null
    // Private B uses canonical committed-message delivery. Native argument fragments can
    // contain public content before later fields pass the authoritative reply schema;
    // exposing that prefix would prevent the existing in-run argument correction path.
    if (!lean && ctx.context.proactive_snapshot) return null
    let pdfReady: Promise<void> | undefined
    let lastPublishedAt = 0
    ctx.possiblyPublishedReplyOffset = 0
    ctx.visibleReplyText = ''
    ctx.recoveredReplyValidated = false
    ctx.replyStreamInterrupted = false
    ctx.replyStreamReplaced = false
    return new ChatReplyStream({
      wrapperToolName: ctx.chatFixedTools.some(tool => tool.name === CHAT_EXECUTE) ? [CHAT_CAPABILITY_USE, CHAT_EXECUTE] : CHAT_CAPABILITY_USE,
      ...(lean ? { leanText: true } : {}),
      streamIdPrefix: ctx.state.run.id,
      filterText: ctx.filterReplyStreamText,
      // Lean has its own source barrier. Only ordinary chat has this replacement path.
      withdrawDraft: lean ? undefined : async () => {
        await ctx.throwIfStopped()
        return withdrawVisibleReplyStream(ctx)
      },
      beforeRelease: async () => undefined,
      release: async delta => {
        // Coalesce short provider fragments; never add one durable write/read fence per token.
        // The first admitted prefix is immediate; withheld text remains in the canonical final writer.
        if (lastPublishedAt > 0 && Date.now() - lastPublishedAt < 150) return false
        await ctx.throwIfStopped()
        if (lean) await lean.assertSource()
        else {
          await ctx.restoreOpenReads()
          if (exhaustiveChatReadFinalizationFeedback(ctx.currentReadState())) return false
        }
        const binding = ctx.replyStreamBinding!
        // A source-validated Lean response has no artifact/tool work. Ordinary MAIN keeps
        // the existing PDF barrier; do not add that unrelated query to the Lean stream.
        if (!lean) pdfReady ??= waitForChatDocumentPdfs({ db: ctx.db, input: {
          tenantId: ctx.normalizedInput.tenantId, agentId: ctx.normalizedInput.agentId, userId: binding.userId,
          toolName: 'chat_message_create', payload: {},
          runtime: { ...ctx.buildExecutorRuntime(null), chatTurnId: binding.turnId,
            chatThreadId: binding.threadId, sourceMessageId: binding.userMessageId },
        } })
        if (pdfReady) await pdfReady
        // A fresh stop check, legacy lookup and section flush can share one checkout.
        // PDF, source and provider waits stay outside this database step.
        return withDatabaseConnectionScope(async () => {
          await ctx.throwIfStopped()
          // A source notification may arrive while the independent stop/lease query awaits.
          // Recheck only the synchronous flag here; cold/alternate DB paths do not add SQL.
          lean?.assertNotificationUnchanged?.()
          ctx.possiblyPublishedReplyOffset = delta.offset + Array.from(delta.content).length
          try {
            const published = await emitChatReplyDelta({ ...ctx.streamScope(delta.streamId, delta.offset), content: delta.content })
            if (published) { lastPublishedAt = Date.now(); ctx.visibleReplyText += delta.content }
            return published
          } catch (error) {
            // A lost INSERT receipt can follow COMMIT. Never retry another answer on that uncertainty.
            throw new ProviderVisiblePartialError(error)
          }
        })
      },
    })
  }

export const createMainReasoningStream = (ctx: LoopReplyStreamContext): ChatReasoningStream | null => {
    if (!ctx.replyStreamBinding || ctx.sourceRuntime.sourceType !== 'chat') return null
    // Private B and proactive runs never publish visible text; their reasoning stays private too.
    if (ctx.context.proactive_snapshot) return null
    // Settings/SARA "Denken live anzeigen" off: emitChatReasoningDelta stays silent, no rows.
    if (ctx.context.live_thinking === false) return null
    // A sibling of the answer stream: its own stream id and its own offset, so the SSE relay
    // can never interleave two offset sequences inside one stream.
    const streamId = `${ctx.state.run.id}:reasoning`
    let offset = 0, lastPublishedAt = 0, pending = '', timer: ReturnType<typeof setTimeout> | undefined
    const publish = async (): Promise<boolean> => {
      timer = undefined
      if (!pending) return false
      const content = pending
      pending = ''
      try {
        // The first fragment is immediate; later fragments coalesce into at most one row per 150 ms.
        const published = await withDatabaseConnectionScope(async () => {
          await ctx.throwIfStopped()
          return emitChatReasoningDelta({ ...ctx.streamScope(streamId, offset), content })
        })
        if (published) { lastPublishedAt = Date.now(); offset += Array.from(content).length }
        return published
      } catch (error) {
        pending = content + pending
        throw error
      }
    }
    const publishWhenDue = () => {
      // The timer carries the tail that arrived inside the throttle window, so thinking is
      // never truncated by the coalescing.
      void publish().catch(error => {
        console.warn('[Chat reasoning stream] publish unavailable', {
          run_ref_hash: hashText(ctx.state.run.id), error_name: safeRuntimeFailureName(error),
        })
      })
    }
    return {
      async consume(text: string) {
        if (!text) return
        pending += text
        const wait = lastPublishedAt > 0 ? 150 - (Date.now() - lastPublishedAt) : 0
        if (wait > 0) { timer ??= setTimeout(publishWhenDue, wait); return }
        if (timer) { clearTimeout(timer); timer = undefined }
        await publish()
      },
    }
  }
