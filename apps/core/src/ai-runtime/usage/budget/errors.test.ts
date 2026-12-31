import OpenAI from 'openai'
import { describe, expect, it } from 'vitest'
import {
  AIBudgetExceededError,
  findAIBudgetExceededError,
  unwrapAIBudgetExceededError,
} from './errors'

describe('AI budget error propagation', () => {
  it('recovers the stable denial from a provider SDK connection wrapper', async () => {
    const denial = new AIBudgetExceededError()
    const client = new OpenAI({
      apiKey: 'test-only',
      maxRetries: 0,
      fetch: async () => {
        throw denial
      },
    })

    const sdkOperation = client.models.list()

    await expect(unwrapAIBudgetExceededError(sdkOperation)).rejects.toBe(denial)
  })

  it('does not promote an unrelated provider error by message or code alone', () => {
    expect(
      findAIBudgetExceededError({ code: 'AI_BUDGET_EXCEEDED', message: 'provider-controlled' })
    ).toBeNull()
  })
})
