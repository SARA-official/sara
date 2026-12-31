// Protect the same public rendering across arbitrary provider fragment boundaries.
// Canonical persistence and claims review are exercised by the independent replay.
import { describe, expect, it, vi } from 'vitest'
import { ProviderVisiblePartialError, ProviderVisiblePartialRecoveryError } from '../../../ai-runtime/gateway/types'
import { sanitizeAssistantOutput, sanitizeAssistantPresentationText } from '../../../coreengine/presenter/sanitizeAssistantOutput'
import { ChatReplyStream } from './chatReplyStream'

const identity = { id: 'answer', name: 'chat_message_create' }
const startText = 'This ordinary beginning should reach the reader before the end of the reply. '
const present = (text: string) => sanitizeAssistantPresentationText(
  sanitizeAssistantOutput({ responseText: text, hasExecutedToolResult: true }).responseText,
).responseText

async function begin(filterText: (text: string) => string, withdrawDraft?: () => Promise<boolean>) {
  let text = ''
  const stream = new ChatReplyStream({
    wrapperToolName: 'capability_use', filterText, withdrawDraft,
    beforeRelease: async () => undefined,
    release: async delta => { text += delta.content; return true },
  })
  await stream.consume({ type: 'start', attemptId: 'original' })
  await stream.consume({ type: 'tool_call', index: 0, ...identity, arguments: JSON.stringify({ content: startText }).slice(0, -2) })
  expect(text.length).toBeGreaterThan(0)
  return {
    text: () => text,
    send: (fragment: string) => stream.consume({ type: 'tool_call', index: 0, arguments: fragment }),
    finish: (content: string) => stream.assertComplete([{ ...identity, arguments: { content } }]),
  }
}

describe('reply presentation', () => {
  it.each([['"', '"'], ["'", "'"], ['„', '“'], ['“', '”'], ['‘', '’'], ['«', '»']])(
    'holds the undecided %s quote through its closing %s', async (left, right) => {
      const feed = await begin(present)
      const quote = left + 'An example with unit_id inside the original source and more words here.' + right
      const suffix = quote + " Don't replace literal text. The answer continues to the very end."
      const whole = present(startText + suffix)
      for (const piece of JSON.stringify(suffix).slice(1) + '}') {
        await feed.send(piece)
        expect(whole.startsWith(feed.text())).toBe(true)
      }
      feed.finish(startText + suffix)
      expect(feed.text()).toContain(quote)
    },
  )

  const conflict = (value: string) => value.endsWith('changed') ? 'Different text' : value
  it('lets only a verified original go to the writer after a durable withdrawal', async () => {
    const withdraw = vi.fn(async () => true)
    const feed = await begin(conflict, withdraw)
    const draft = feed.text()
    await feed.send('changed')
    await feed.send(' and now complete"}')
    expect(withdraw).toHaveBeenCalledTimes(1)
    expect(feed.text()).toBe(draft)
    feed.finish(startText + 'changed and now complete')
    expect(() => feed.finish('different')).toThrow(ProviderVisiblePartialError)
  })

  it('never promotes an unwithdrawn draft to a recoverable partial reply', async () => {
    const feed = await begin(conflict, async () => false)
    const sent = feed.send('changed')
    await expect(sent).rejects.toBeInstanceOf(ProviderVisiblePartialError)
    await expect(sent).rejects.not.toBeInstanceOf(ProviderVisiblePartialRecoveryError)
    await expect(sent).rejects.toMatchObject({ cause: { code: 'CHAT_REPLY_STREAM_REPLACE_FAILED' } })
  })
})
