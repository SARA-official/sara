import { ProviderVisiblePartialError } from '../../../ai-runtime/gateway/types'
import { ChatReplyStream, chatReplyStreamArguments, type ChatReplyStreamToolCall } from './chatReplyStream'

/** Reuse the sole stream parser/presenter without publishing a second stream or executing a tool. */
export async function validateRecoveredChatReply(input: {
  prefix: string
  calls: readonly ChatReplyStreamToolCall[]
  outputLimit: boolean
  wrapperToolName: string | readonly string[]
  filterText: (text: string) => string
}): Promise<void> {
  if (!input.prefix || input.calls.length !== 1) throw new ProviderVisiblePartialError(new Error('Recovery did not return one reply.'))
  let recovered = ''
  const verifier = new ChatReplyStream({ wrapperToolName: input.wrapperToolName,
    filterText: input.filterText, beforeRelease: async () => undefined,
    release: async delta => { recovered += delta.content; return true } })
  const call = input.calls[0]!
  await verifier.consume({ type: 'start', attemptId: 'validated-recovery' })
  const wireArguments = chatReplyStreamArguments(call)
  await verifier.consume({ type: 'tool_call', index: 0, id: call.id, name: call.name,
    arguments: typeof wireArguments === 'string' ? wireArguments : JSON.stringify(wireArguments) })
  verifier.assertComplete(input.calls, input.outputLimit)
  if (!verifier.visible || !recovered.startsWith(input.prefix)) {
    throw new ProviderVisiblePartialError(new Error('Recovery changed the already visible reply prefix.'))
  }
}
