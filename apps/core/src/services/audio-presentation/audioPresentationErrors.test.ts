import { describe, expect, it } from 'vitest'
import { AIBudgetExceededError } from '../../ai-runtime/usage/budget/errors'
import {
  AudioPresentationRunStopped,
  classifyAudioPresentationFailure,
} from './audioPresentationErrors'

const coded = (code: string, message = code, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { code, ...extra })
const outlining = { phase: 'outlining' as const, aborted: false }
const transcribing = { phase: 'transcribing' as const, aborted: false }

describe('classifyAudioPresentationFailure', () => {
  it('reads a budget refusal as a hold, from every owner that can raise one', () => {
    expect(classifyAudioPresentationFailure(coded('AI_BUDGET_EXCEEDED'), transcribing)).toEqual({
      kind: 'budget',
      source_code: 'AI_BUDGET_EXCEEDED',
    })
    expect(classifyAudioPresentationFailure(new AIBudgetExceededError(), outlining).kind).toBe(
      'budget'
    )
    // A failover wraps the refusal; it is still a refusal.
    const wrapped = Object.assign(new Error('failover exhausted'), {
      code: 'PROVIDER_FAILOVER_EXHAUSTED',
      cause: new AIBudgetExceededError(),
    })
    expect(classifyAudioPresentationFailure(wrapped, outlining).kind).toBe('budget')
    expect(
      classifyAudioPresentationFailure(coded('AI_PROVIDER_BUDGET_COVERAGE_REQUIRED'), outlining).kind
    ).toBe('budget')
  })

  it('reads key, quota and billing problems of the outline request as a key issue', () => {
    for (const [status, reason] of [
      [401, 'PROVIDER_CREDENTIAL_INVALID'],
      [402, 'PROVIDER_BILLING_REQUIRED'],
    ] as const) {
      const failure = classifyAudioPresentationFailure(
        coded('PROVIDER_HTTP_ERROR', `HTTP ${status}`, { httpStatus: status }),
        outlining
      )
      expect(failure).toMatchObject({
        kind: 'provider_key',
        error: { code: 'PROVIDER_KEY_ISSUE' },
        outline_issue: { reason },
      })
    }
  })

  it('does not turn a short rate limit or a server error into a key issue', () => {
    expect(
      classifyAudioPresentationFailure(
        coded('PROVIDER_HTTP_ERROR', 'HTTP 500', { httpStatus: 500 }),
        outlining
      )
    ).toMatchObject({ kind: 'failed', error: { code: 'PROVIDER_HTTP_ERROR' } })
    expect(
      classifyAudioPresentationFailure(
        coded('PROVIDER_HTTP_ERROR', 'HTTP 429', { httpStatus: 429 }),
        outlining
      ).kind
    ).toBe('failed')
  })

  it('keeps the transcription service codes and never copies a transcript into the job record', () => {
    const key = classifyAudioPresentationFailure(
      coded('VOICE_PROVIDER_KEY_ISSUE', 'Quota used up', {
        details: { reason: 'PROVIDER_QUOTA_EXHAUSTED' },
      }),
      transcribing
    )
    expect(key).toMatchObject({
      kind: 'provider_key',
      error: { code: 'VOICE_PROVIDER_KEY_ISSUE', details: { reason: 'PROVIDER_QUOTA_EXHAUSTED' } },
      outline_issue: null,
    })
    const stored = classifyAudioPresentationFailure(
      coded('VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED', 'not stored', {
        details: { reason: 'db', transcript: { text: 'private words' } },
      }),
      transcribing
    )
    expect(stored).toEqual({
      kind: 'failed',
      error: {
        code: 'VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED',
        message: 'not stored',
        message_de:
          'Die Aufnahme konnte nicht transkribiert werden (VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED). Starte die Präsentation erneut; bereits transkribierte Abschnitte werden wiederverwendet.',
        details: { reason: 'db' },
      },
      // A transcript the database would not keep is that database's answer, not a moment: the job
      // fails terminally instead of paying for the same transcript again.
      retryable: false,
    })
  })

  it('reads a stop as a stop', () => {
    expect(classifyAudioPresentationFailure(new AudioPresentationRunStopped(), outlining)).toEqual({
      kind: 'cancelled',
    })
    expect(classifyAudioPresentationFailure(coded('VOICE_INPUT_CANCELLED'), transcribing)).toEqual({
      kind: 'cancelled',
    })
  })

  it('gives everything else a code and its own message', () => {
    expect(classifyAudioPresentationFailure(new Error('disk full'), transcribing)).toEqual({
      kind: 'failed',
      error: {
        code: 'AUDIO_PRESENTATION_FAILED',
        message: 'disk full',
        message_de:
          'Die Aufnahme konnte nicht transkribiert werden (unerwarteter Fehler). Starte die Präsentation erneut; bereits transkribierte Abschnitte werden wiederverwendet.',
        details: undefined,
      },
      // The unclassified case — the shape job `79aea1a4` arrived in, as "fetch failed". Not knowing
      // what broke is exactly why the whole job gets its one automatic retry.
      retryable: true,
    })
  })

  it('retries a failure of the moment once, and never a refusal that would fail the same way', () => {
    const retryable = (error: unknown) =>
      classifyAudioPresentationFailure(error, transcribing) as { retryable?: boolean }
    // The transport broke, the provider did not deliver, the model did not answer in time.
    expect(retryable(new TypeError('fetch failed')).retryable).toBe(true)
    expect(retryable(coded('VOICE_INPUT_PROVIDER_ERROR', 'no transcript')).retryable).toBe(true)
    expect(retryable(coded('OUTLINE_MODEL_TIMEOUT', 'no answer')).retryable).toBe(true)
    expect(retryable(coded('OUTLINE_MODEL_UNAVAILABLE', 'overloaded')).retryable).toBe(true)
    // Deterministic: the same input, the same answer, on every retry.
    expect(retryable(coded('OUTLINE_INVALID', 'not a deck')).retryable).toBe(false)
    expect(retryable(coded('TEMPLATE_NOT_FOUND', 'gone')).retryable).toBe(false)
    expect(retryable(coded('TRANSCRIPT_EMPTY', 'no speech')).retryable).toBe(false)
    // And the classes that never reach this verdict at all: they are their own kind.
    expect(retryable(coded('AI_BUDGET_EXCEEDED', 'no budget')).retryable).toBeUndefined()
    expect(retryable(coded('VOICE_PROVIDER_KEY_ISSUE', 'quota')).retryable).toBeUndefined()
  })

  it('has a German sentence for every failure, so a notification is never half English', () => {
    const timeout = classifyAudioPresentationFailure(
      Object.assign(new Error('The model m did not answer within 600 seconds…'), {
        code: 'OUTLINE_MODEL_TIMEOUT',
      }),
      outlining
    )
    expect(timeout).toMatchObject({
      kind: 'failed',
      error: { code: 'OUTLINE_MODEL_TIMEOUT' },
    })
    expect((timeout as { error: { message_de: string } }).error.message_de).toContain(
      'nicht rechtzeitig geantwortet'
    )
    const key = classifyAudioPresentationFailure(
      Object.assign(new Error('HTTP 402'), { code: 'PROVIDER_HTTP_ERROR', httpStatus: 402 }),
      outlining
    )
    expect((key as { error: { message_de: string } }).error.message_de).toContain(
      'Abrechnung eingerichtet'
    )
    const voice = classifyAudioPresentationFailure(
      Object.assign(new Error('x'), { code: 'VOICE_PROVIDER_KEY_ISSUE' }),
      transcribing
    )
    expect((voice as { error: { message_de: string } }).error.message_de).toContain(
      'Einstellungen → KI'
    )
  })
})
