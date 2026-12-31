import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const root = process.cwd()

async function read(relativePath: string) {
  return readFile(path.resolve(root, relativePath), 'utf8')
}

function failClosedSlice(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start)
  const endIndex = source.indexOf(end, startIndex + start.length)
  expect(startIndex).toBeGreaterThanOrEqual(0)
  expect(endIndex).toBeGreaterThan(startIndex)
  return source.slice(startIndex, endIndex)
}

describe('chat turn lifecycle runtime contract', () => {
  it('routes new user messages through durable turns instead of direct thread queueing', async () => {
    const source = await read('src/routes/chat/messages.ts')
    expect(source).toContain('chatTurnLifecycleService.createOrGet')
    expect(source).toContain('chatTurnLifecycleService.dispatchNext')
    expect(source).not.toContain('async function enqueueChatThreadRun')
  })

  /**
   * `dispatchNext` moved out of `loop.ts` by the L1 reply-finalization cut. The run still claims
   * its turn in `loop.ts`, but every dispatch of the *next* turn now happens in
   * `sources/chat/replyFinalization.ts`, which owns the three closures that end a chat turn
   * (`completeChatRunAfterVisibleReply`, `yieldCurrentChatTurnForBackground`,
   * `finalizeCurrentChatTurnFailure`). The contract is unchanged -- a canonical run must hand the
   * thread to its next turn rather than leave it parked -- so the assertion follows the code
   * instead of being deleted.
   *
   * Read as a **union** on purpose: the pin stays green whether the dispatch lives in the loop or
   * in the finalization module, and stays red if it disappears from both. That is the property
   * worth pinning; which file holds it is a decomposition detail this test should not re-litigate
   * on every slice.
   *
   * A/B-verified against the new file, not assumed: deleting the `dispatchNext` block from
   * `sources/chat/replyFinalization.ts` turns this red.
   */
  it('binds a Canonical-agent run to one source message and finalizes through the turn service', async () => {
    const [loop, replyFinalization, context, executor] = await Promise.all([
      read('src/ai-employees/canonical/runtime/loop.ts'),
      read('src/ai-employees/canonical/sources/chat/replyFinalization.ts'),
      read('src/ai-employees/canonical/sources/chat/context.ts'),
      read('src/coreengine/executor/executePlan.ts'),
    ])

    expect(loop).toContain('chatTurnLifecycleService.claimRun')
    expect(loop).toContain('chat_turn_id: normalizedInput.chatTurnId')
    expect(`${loop}\n${replyFinalization}`).toContain('chatTurnLifecycleService.dispatchNext')
    expect(context).toContain('chatSourceMessageId')
    expect(context).toContain('targetUserMessage')
    expect(executor).toContain('chatTurnLifecycleService.finalizeAssistantReply')
  })

  /**
   * The background handoff placeholder is a keyed notice, never assistant prose.
   *
   * This assertion used to forbid persisting anything at all, because the placeholder that existed
   * then was an assistant message carrying the sentence "SARA is still working on this in the
   * background" — and the recovery service had to match that English back out of `content` to know
   * the row could be replaced. The prohibition was on that shape, not on the row.
   *
   * A placeholder is written again, and the two properties that made the old one a defect are what
   * is asserted now: it goes through the one emitter table, so no English is composed at the call
   * site, and it is resolved by `superseded_by_message_id` rather than by rewriting a body. The
   * handoff slice still emits the legacy working-state event for request-local consumers; its
   * `detail` remains null and is not what the row carries.
   */
  it('persists the background handoff placeholder as a keyed notice, not as assistant prose', async () => {
    const [stream, lifecycle] = await Promise.all([
      read('src/routes/chat/stream.ts'),
      read('src/services/chat/ChatTurnLifecycleService.ts'),
    ])
    const handoffSlice = failClosedSlice(
      stream,
      'const latestRuntimeForHandoff = await loadCanonicalAgentChatRuntime({',
      'sendSSEDone(reply)'
    )

    expect(handoffSlice).not.toContain('chatService.createMessage')
    expect(handoffSlice).not.toContain("insertInto('chat_messages')")
    expect(handoffSlice).toContain('backgroundHandoffSemanticFields(handoffRunId)')
    expect(handoffSlice).toContain('persistChatSemanticNotice')

    const emitters = await read('src/services/chat/chatSemanticMessages.ts')
    expect(emitters).toContain("role: 'system'")
    expect(emitters).toContain('content: null')

    expect(lifecycle).toContain('supersedeBackgroundHandoff')
  })

  it('rejects stale recovery ownership and exposes cancelled turn identities', async () => {
    const [lifecycle, recovery, messages] = await Promise.all([
      read('src/services/chat/ChatTurnLifecycleService.ts'),
      read('src/services/AiEmployeeChatRunRecoveryService.ts'),
      read('src/routes/chat/messages.ts'),
    ])

    expect(lifecycle).toContain('hasConflictingActiveOwner')
    expect(recovery).toContain("turnFinalization.kind === 'stale'")
    expect(messages).toContain('cancelled_chat_turn_ids')
  })

  it('serializes attributed source metadata and terminalizes failed reply persistence', async () => {
    const [lifecycle, chatService, loop, helpers, executor] = await Promise.all([
      read('src/services/chat/ChatTurnLifecycleService.ts'),
      read('src/services/ChatService.ts'),
      read('src/ai-employees/canonical/runtime/loop.ts'),
      read('src/ai-employees/canonical/runtime/loopHelpers.ts'),
      read('src/ai-employees/canonical/tools/executor/chatTools.ts'),
    ])

    expect(lifecycle).toContain('jsonbArray(dropOptionalMetadata ? [] : input.sources)')
    expect(lifecycle).toContain("event_type: 'chat.reply.metadata_dropped'")
    expect(chatService).toContain("import { jsonbArray, toJsonSafeArray } from './chat/chatJson'")
    expect(executor).toContain('plannerRetryable: false')
    // The reason is derived from the rejection, so the persistence value lives with the
    // classifier; the loop must still fail the run through its single finalizer.
    expect(loop).toContain('chatReplyRejectionReason')
    expect(helpers).toContain("'chat_reply_persistence_failed'")
    expect(loop).toContain("return await resultStatus('failed')")
  })
})
