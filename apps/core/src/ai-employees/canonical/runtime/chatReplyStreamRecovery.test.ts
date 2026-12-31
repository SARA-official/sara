import { describe, expect, it } from 'vitest'
import { validateRecoveredChatReply, interruptedChatReplyText, silentChatReplyText } from './chatReplyStreamRecovery'

const prefix = 'Guten Morgen 🙂 das ist die sichtbare Antwort'
const call = (content: string) => ({ id: 'new-physical-call', name: 'chat_message_create', arguments: { content } })
const verify = (calls = [call(prefix + ' und ihre vollständige Fortsetzung.')], outputLimit = false) =>
  validateRecoveredChatReply({ prefix, calls, outputLimit, wrapperToolName: 'capability_use', filterText: text => text })

describe('recovered reply uses the existing stream framer', () => {
  it('retains the exact prefix and names the silence in the user locale, including an empty reply', () => {
    expect(silentChatReplyText(prefix, 'de-AT')).toBe(prefix + '\n\nDas Modell hat 3 Minuten lang nichts geliefert; bisheriger Text bleibt stehen. Diese Antwort ist unvollständig.')
    expect(silentChatReplyText('', 'en')).toBe('The model delivered nothing for 3 minutes; any existing text is retained. This answer is incomplete.')
  })
  it('accepts a complete new physical call only with the unchanged public prefix', async () => {
    await expect(verify()).resolves.toBeUndefined()
  })
  it('rejects rewritten prefixes, non-reply actions, multiple tools and output limits without executing any tool', async () => {
    await expect(verify([call('Andere Antwort.')])).rejects.toBeDefined()
    await expect(verify([{ ...call(prefix), name: 'email_send' }])).rejects.toBeDefined()
    await expect(verify([call(prefix), call(prefix)])).rejects.toBeDefined()
    await expect(verify(undefined, true)).rejects.toBeDefined()
    await expect(verify([{ ...call(prefix), arguments: { content: prefix, private_debug: 'not public' } }])).rejects.toBeDefined()
  })
  it('retains exactly the existing prefix and explicitly discloses incomplete delivery after exhaustion', () => {
    const text = interruptedChatReplyText(prefix, 'de-AT')
    expect(text.startsWith(prefix + '\n\n')).toBe(true)
    expect(text).toContain('diese Antwort ist unvollständig')
    expect(interruptedChatReplyText(prefix, 'en')).toContain('this answer is incomplete')
  })
})
