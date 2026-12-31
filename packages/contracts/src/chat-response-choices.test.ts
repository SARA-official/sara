import { describe, expect, it } from 'vitest'

import {
  CHAT_RESPONSE_CHOICES_MAX_OPTIONS,
  ChatResponseChoicesSchema,
  decodeChatResponseChoices,
  encodeChatResponseChoices,
} from './chat-contract'

describe('chat response choices', () => {
  it('round-trips typed labels and values without rewriting their text', () => {
    const choices = [
      { label: 'München · Büro', value: ' account:ä ' },
      { label: 'New message', value: 'new-message' },
    ]

    expect(decodeChatResponseChoices(encodeChatResponseChoices(choices))).toEqual(choices)
  })

  it('rejects overflow instead of silently truncating choices', () => {
    const choices = Array.from({ length: CHAT_RESPONSE_CHOICES_MAX_OPTIONS + 1 }, (_, index) => ({
      label: `Choice ${index + 1}`,
      value: `choice-${index + 1}`,
    }))

    expect(ChatResponseChoicesSchema.safeParse(choices).success).toBe(false)
    expect(() => encodeChatResponseChoices(choices)).toThrow()
  })

  it('rejects blank text and extra option fields', () => {
    expect(ChatResponseChoicesSchema.safeParse([{ label: ' ', value: 'x' }]).success).toBe(false)
    expect(
      ChatResponseChoicesSchema.safeParse([{ label: 'Choice', value: 'x', account_id: 'secret' }])
        .success
    ).toBe(false)
  })

  it('treats absent or malformed stored metadata as unreadable', () => {
    expect(decodeChatResponseChoices(undefined)).toBeNull()
    expect(decodeChatResponseChoices('{not-json')).toBeNull()
    expect(decodeChatResponseChoices('{"label":"one"}')).toBeNull()
  })
})
