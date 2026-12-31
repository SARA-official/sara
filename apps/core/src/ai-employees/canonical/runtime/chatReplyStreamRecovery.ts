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

/** Technical delivery notice only; no new business claim or fabricated model continuation. */
export function interruptedChatReplyText(prefix: string, language: string): string {
  return `${prefix}\n\n${language.toLowerCase().startsWith('de')
    ? 'Die Antwort wurde unterbrochen. Der bereits sichtbare Teil bleibt erhalten; diese Antwort ist unvollständig.'
    : 'The reply was interrupted. The visible part is retained; this answer is incomplete.'}`
}

const streamSilenceNotices = {
  de: 'Das Modell hat 3 Minuten lang nichts geliefert; bisheriger Text bleibt stehen. Diese Antwort ist unvollständig.',
  en: 'The model delivered nothing for 3 minutes; any existing text is retained. This answer is incomplete.',
} as const

/** Localized technical stop notice, also used when no public prefix was delivered. */
export function silentChatReplyText(prefix: string, language: string): string {
  const locale = language.toLowerCase().startsWith('de') ? 'de' : 'en'
  return [prefix, streamSilenceNotices[locale]].filter(Boolean).join('\n\n')
}
