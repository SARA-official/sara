import { describe, expect, it } from 'vitest'
import { buildChatModelSelection } from '../capabilities/modelRegistry'
import {
  classifyProviderFailure,
  classifyProviderKeyIssue,
  describeProviderFailure,
  describeProviderKeyIssue,
  parseProviderDelayMs,
} from './providerKeyIssue'

const GOOGLE_DAILY =
  'You exceeded your current quota, please check your plan and billing details. ' +
  '* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash\nPlease retry in 8h17m6.6s'

describe('classifyProviderKeyIssue', () => {
  it('reads a daily free-tier quota from the provider message', () => {
    expect(
      classifyProviderKeyIssue({
        httpStatus: 429,
        detail: { errorStatus: 'RESOURCE_EXHAUSTED', message: GOOGLE_DAILY },
      })
    ).toEqual({
      reason: 'PROVIDER_QUOTA_EXHAUSTED',
      retryAfterMs: 29_826_600,
      quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
      quotaLimit: 20,
      freeTier: true,
    })
  })

  it('keeps a short window a rate limit even when a quota metric is named', () => {
    const issue = classifyProviderKeyIssue({
      httpStatus: 429,
      detail: {
        message:
          'Quota exceeded for metric: x.googleapis.com/requests, limit: 10\nPlease retry in 31s',
      },
    })
    expect(issue).toMatchObject({ reason: 'PROVIDER_RATE_LIMITED', retryAfterMs: 31_000 })
  })

  it('treats a bare 429 as a rate limit and says nothing it was not told', () => {
    expect(classifyProviderKeyIssue({ httpStatus: 429 })).toEqual({
      reason: 'PROVIDER_RATE_LIMITED',
      retryAfterMs: null,
      quotaMetric: null,
      quotaLimit: null,
      freeTier: null,
    })
  })

  it('recognises billing and credential problems', () => {
    expect(classifyProviderKeyIssue({ httpStatus: 402 })?.reason).toBe('PROVIDER_BILLING_REQUIRED')
    expect(
      classifyProviderKeyIssue({
        httpStatus: 403,
        detail: { message: 'Billing account is disabled for this project.' },
      })?.reason
    ).toBe('PROVIDER_BILLING_REQUIRED')
    expect(classifyProviderKeyIssue({ httpStatus: 401 })?.reason).toBe(
      'PROVIDER_CREDENTIAL_INVALID'
    )
    expect(
      classifyProviderKeyIssue({
        httpStatus: 400,
        detail: { message: 'API key not valid. Please pass a valid API key.' },
      })?.reason
    ).toBe('PROVIDER_CREDENTIAL_INVALID')
    expect(
      classifyProviderKeyIssue({ httpStatus: 429, detail: { message: 'insufficient_quota' } })
        ?.reason
    ).toBe('PROVIDER_QUOTA_EXHAUSTED')
  })

  it('does not call an ordinary failure a key issue', () => {
    expect(classifyProviderKeyIssue({ httpStatus: 503 })).toBeNull()
    expect(
      classifyProviderKeyIssue({ httpStatus: 400, detail: { message: 'bad audio' } })
    ).toBeNull()
    expect(classifyProviderKeyIssue({ httpStatus: null })).toBeNull()
  })

  it('parses provider delays', () => {
    expect(parseProviderDelayMs('8h17m6.6s')).toBe(29_826_600)
    expect(parseProviderDelayMs('45s')).toBe(45_000)
    expect(parseProviderDelayMs('soon')).toBeNull()
  })

  it('writes the German sentence with limit, tier and time', () => {
    const issue = classifyProviderKeyIssue({ httpStatus: 429, detail: { message: GOOGLE_DAILY } })!
    const text = describeProviderKeyIssue({
      locale: 'de',
      provider: 'Google',
      model: 'gemini-3.8-flash',
      issue,
      availableAgainAt: new Date('2026-10-09T00:01:00Z'),
      timeZone: 'Europe/Vienna',
    })
    expect(text.title).toBe('Google-Kontingent erschöpft: Gemini 3.8 Flash')
    expect(text.body).toContain('(Limit 20, kostenloser Tarif)')
    expect(text.body).toContain('Wieder verfügbar ab 02:01.')
  })

  it.each(['de', 'en'] as const)('uses the catalog name in every provider-key reason (%s)', (locale) => {
    for (const reason of ['PROVIDER_QUOTA_EXHAUSTED', 'PROVIDER_BILLING_REQUIRED',
      'PROVIDER_CREDENTIAL_INVALID', 'PROVIDER_RATE_LIMITED'] as const) {
      const text = describeProviderKeyIssue({ locale, provider: 'Google', model: 'models/gemini-3.8-flash',
        issue: { reason, retryAfterMs: null, quotaMetric: null, quotaLimit: null, freeTier: null },
        availableAgainAt: null, timeZone: 'Europe/Vienna' })
      expect(text.title).toContain('Gemini 3.8 Flash')
      expect(text.body).toContain('Gemini 3.8 Flash')
      expect(JSON.stringify(text)).not.toContain('models/')
    }
  })

  it.each([
    ['DeepSeek', 'deepseek-v4-flash', 'DeepSeek V4 Flash'],
    ['Google', 'models/future-model', 'future-model'],
    ['Google', buildChatModelSelection({ credentialId: 'fixture-credential', provider: 'google',
      protocol: 'openai_chat_completions', nativeModel: 'models/gemini-3.8-flash' }).selectionModel,
      'Gemini 3.8 Flash'],
  ])('keeps catalog identity or the readable unknown handle for %s', (provider, model, expected) => {
    const text = describeProviderKeyIssue({ locale: 'de', provider, model,
      issue: { reason: 'PROVIDER_BILLING_REQUIRED', retryAfterMs: null, quotaMetric: null,
        quotaLimit: null, freeTier: null }, availableAgainAt: null, timeZone: 'Europe/Vienna' })
    expect(text.title).toContain(expected)
    expect(text.body).toContain(expected)
    expect(JSON.stringify(text)).not.toMatch(/models\/|chat-model:v1:/u)
  })

  it('keeps unavailable budget admission distinct from actual budget exhaustion', () => {
    const unavailable = classifyProviderFailure(
      { code: 'PROVIDER_TRANSPORT_NOT_STARTED', cause: { code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED' } },
      'deepseek'
    )
    const exhausted = classifyProviderFailure(
      { code: 'PROVIDER_TRANSPORT_NOT_STARTED', cause: { code: 'AI_BUDGET_EXCEEDED' } },
      'deepseek'
    )

    expect(unavailable).toEqual({ provider: 'DeepSeek', reason: 'budget_unavailable' })
    expect(exhausted).toEqual({ provider: 'DeepSeek', reason: 'budget_exhausted' })
    expect(describeProviderFailure(unavailable!, 'de')).toMatchObject({
      title: 'KI-Budget nicht verfügbar',
      body: expect.stringContaining('kein nutzbares KI-Budget'),
    })
    expect(describeProviderFailure(unavailable!, 'de').body).not.toContain('Preis')
    expect(describeProviderFailure(exhausted!, 'en').body).toContain('AI budget does not cover this request')
  })
})


describe('billing provider explanation', () => {
  it('retains the stored Google 402 explanation in the notification body, with secrets redacted', () => {
    const message = 'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects'
    const issue = classifyProviderKeyIssue({ httpStatus: 402, detail: {
      message: `${message}; api_key=synthetic-secret`, errorStatus: 'RESOURCE_EXHAUSTED' } })!
    const text = describeProviderKeyIssue({ locale: 'de', provider: 'Google', model: 'gemini-3.8-flash',
      issue, availableAgainAt: null, timeZone: 'Europe/Vienna' })
    expect(text.body).toContain(message)
    expect(text.body).not.toContain('synthetic-secret')
  })
})
