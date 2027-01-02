import { describe, expect, it } from 'vitest'
import { validateRecoveredChatReply } from './chatReplyStreamRecovery'

const prefix = 'Guten Morgen 🙂 das ist die sichtbare Antwort'
const call = (content: string) => ({ id: 'new-physical-call', name: 'chat_message_create', arguments: { content } })
const verify = (calls = [call(prefix + ' und ihre vollständige Fortsetzung.')], outputLimit = false) =>
  validateRecoveredChatReply({ prefix, calls, outputLimit, wrapperToolName: 'capability_use', filterText: text => text })

describe('recovered reply uses the existing stream framer', () => {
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
})
