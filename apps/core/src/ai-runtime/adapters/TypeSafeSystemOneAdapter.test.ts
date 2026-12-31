import { describe, expect, it } from 'vitest'
import { testResolvedProfile } from '../testHelpers'
import { getProviderAdapter } from './index'
import {
  TypeSafeSystemOneAdapter,
  assertTypeSafeEndpoint,
  typeSafeModelsEndpoint,
} from './TypeSafeSystemOneAdapter'

const profile = testResolvedProfile(
  { provider: 'typesafe', protocol: 'typesafe_systemone', model: 'jev-latest' },
  { provider: 'typesafe', protocol: 'typesafe_systemone', model: 'jev-latest' }
)
const questions = {
  is_urgent: {
    type: 'noul' as const,
    instructions: 'Does this convey urgency?',
    criteria: { true: 'Explicitly time-sensitive', false: 'No urgency expressed' },
  },
}
describe('TypeSafe native noul contract', () => {
  it('retains complete state/questions and parses official noul fields, actual model and actual usage', () => {
    const adapter = new TypeSafeSystemOneAdapter()
    const state = 'Help! My payouts have been failing for 3 days. '.repeat(300)
    const wire = adapter.buildRequest(profile, { state, questions })
    expect(wire).toMatchObject({
      provider: 'typesafe',
      protocol: 'typesafe_systemone',
      request: { model: 'jev-latest', state, questions },
    })
    expect(wire.request).not.toHaveProperty('messages')
    expect(wire.request).not.toHaveProperty('tools')
    expect(
      adapter.parseResponse(
        {
          model: 'jev-1.13.0',
          answers: { is_urgent: { type: 'noul', noul: 0.95 } },
          usage: { input_tokens: 296, output_tokens: 20 },
        },
        questions
      )
    ).toEqual({
      model: 'jev-1.13.0',
      answers: { is_urgent: { type: 'noul', noul: 0.95 } },
      usage: { input_tokens: 296, output_tokens: 20 },
    })
    expect(
      adapter.parseResponse(
        { model: 'jev-1.13.0', answers: { is_urgent: { type: 'noul', noul: 0 } } },
        questions
      )
    ).not.toHaveProperty('usage')
  })
  it('roundtrips multiple noul questions with their complete structured state', () => {
    const adapter = new TypeSafeSystemOneAdapter()
    const state = {
      mail: { subject: 'Payment timing', body: 'The transfer has not arrived.' },
      account: { plan: 'business', locale: 'en' },
    }
    const batchQuestions = {
      delayed_transfer: {
        type: 'noul' as const,
        instructions: {
          question: 'Does this sentence claim the transfer is delayed?',
          state: { sentence: 'The transfer has not arrived.', source: state.mail },
        },
        criteria: { true: 'The sentence claims a delay.', false: 'The sentence does not claim a delay.' },
      },
      urgent_request: {
        type: 'noul' as const,
        instructions: {
          question: 'Does this sentence request urgent action?',
          state: { sentence: 'Please resolve this today.', source: state.mail, account: state.account },
        },
        criteria: { true: 'Urgent action is requested.', false: 'Urgent action is not requested.' },
      },
    }
    const wire = adapter.buildRequest(profile, { state, questions: batchQuestions })
    expect(wire.request).toEqual({ model: 'jev-latest', state, questions: batchQuestions })
  })
  it('rejects malformed structured noul instructions and non-JSON nested state', () => {
    const adapter = new TypeSafeSystemOneAdapter()
    const invalidInstructions = [
      { question: '', state: { sentence: 'text' } },
      { question: 'valid question', state: ['not', 'a', 'record'] },
      { question: 'valid question', state: { nested: { probability: Number.NaN } } },
      { question: 'valid question', state: { nested: { probability: Infinity } } },
      { question: 'valid question', state: { sentence: 'text' }, extra: true },
    ]
    for (const instructions of invalidInstructions) {
      expect(() => adapter.buildRequest(profile, {
        state: 'complete source',
        questions: {
          x: {
            type: 'noul',
            instructions,
            criteria: { true: 'matches', false: 'does not match' },
          },
        },
      } as never)).toThrow()
    }
  })
  it('builds and parses a named choice answer with confidence and probabilities', () => {
    const adapter = new TypeSafeSystemOneAdapter()
    const choiceQuestions = {
      intent: {
        type: 'choice' as const,
        instructions: 'Does the request match this intent?',
        criteria: { fits: 'Clear semantic match.', different: 'Different or ambiguous intent.' },
      },
    }
    const state = { request: 'Find my upcoming meeting.', candidate: 'Calendar search' }
    expect(adapter.buildRequest(profile, { state, questions: choiceQuestions })).toMatchObject({
      request: { model: 'jev-latest', state, questions: choiceQuestions },
    })
    expect(adapter.parseResponse({
      model: 'jev-latest',
      answers: { intent: { type: 'choice', choice: 'different', confidence: 0.83, probabilities: { fits: 0.17, different: 0.83 } } },
    }, choiceQuestions)).toEqual({
      model: 'jev-latest',
      answers: { intent: { type: 'choice', choice: 'different', confidence: 0.83, probabilities: { fits: 0.17, different: 0.83 } } },
    })
  })
  it('rejects invented answer layouts, missing answers, unsupported questions and generic prose', () => {
    const adapter = new TypeSafeSystemOneAdapter()
    for (const answers of [
      {},
      { is_urgent: { type: 'noul', value: 0.9 } },
      { is_urgent: { type: 'noul', noul: 1.1 } },
    ])
      expect(() => adapter.parseResponse({ model: 'jev-1.13.0', answers }, questions)).toThrow()
    expect(() => adapter.buildRequest(profile, {
      state: 'complete',
      questions: { x: { type: 'choice', instructions: 'choose', criteria: { fits: 'match' } } },
    } as never)).toThrow()
    const choiceQuestion = { x: { type: 'choice' as const, instructions: 'choose', criteria: { fits: 'match', different: 'mismatch' } } }
    for (const answer of [
      { type: 'noul', noul: 0.9 },
      { type: 'choice', choice: 'unknown', confidence: 0.9 },
      { type: 'choice', choice: 'fits', confidence: 1.1 },
      { type: 'choice', choice: 'fits', confidence: 0.9, probabilities: { unknown: 1 } },
    ]) {
      expect(() => adapter.parseResponse({ model: 'jev-1.13.0', answers: { x: answer } }, choiceQuestion)).toThrow()
    }
    expect(() =>
      getProviderAdapter({ provider: 'typesafe', protocol: 'typesafe_systemone' })
    ).toThrow(/native intent judgments only/)
  })
  it('permits only the exact HTTPS native endpoints before credentials can be sent', () => {
    expect(typeSafeModelsEndpoint()).toBe('https://api.typesafe.ai/v1/models')
    expect(assertTypeSafeEndpoint('https://api.typesafe.ai/v1/systemone', 'systemone')).toBe(
      'https://api.typesafe.ai/v1/systemone'
    )
    for (const base of [
      'http://api.typesafe.ai/v1',
      'https://api.typesafe.ai.attacker.test/v1',
      'https://127.0.0.1/v1',
      'https://user:password' + '@api.typesafe.ai/v1',
      'https://api.typesafe.ai/other',
    ])
      expect(() => typeSafeModelsEndpoint(base)).toThrow()
  })
})
