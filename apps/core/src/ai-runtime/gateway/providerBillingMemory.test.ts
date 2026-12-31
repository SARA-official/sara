import { describe, expect, it } from 'vitest'
import { billingRejection } from './providerBillingMemory'
import { ProviderCallError, isFailoverEligibleProviderError } from './ProviderClientDispatcher'
import { classifyProviderFailure, describeProviderFailure } from '../usage/providerKeyIssue'
import { AIModelRuntimeConfigurationError } from '../../services/AIModelRuntimeResolver'

const rejected = (status: number, errorStatus = '', message = '') => Object.assign(
  new ProviderCallError('PROVIDER_HTTP_ERROR', 'Provider rejected the request', status),
  { providerDetail: { errorStatus, message } })

describe('4.20 real outage boundary', () => {
  it.each([401, 402, 403, 500, 503, 599])('permits outage HTTP %s', status => {
    expect(isFailoverEligibleProviderError(rejected(status), 'deepseek')).toBe(true)
  })
  it.each([400, 404, 408, 413, 422, 429])('keeps ordinary HTTP %s on the selected model', status => {
    expect(isFailoverEligibleProviderError(rejected(status), 'deepseek')).toBe(false)
  })
  it('distinguishes exhausted quota from short throttling', () => {
    expect(isFailoverEligibleProviderError(rejected(429, 'insufficient_quota'), 'openai')).toBe(true)
    expect(isFailoverEligibleProviderError(rejected(429, 'Throttling', 'retry in 1s'), 'qwen')).toBe(false)
  })
  it('allows an absent credential but refuses stale or invalid model preparation', () => {
    for (const code of ['AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING', 'AI_RUNTIME_STALE_MODEL_OVERRIDE',
      'AI_RUNTIME_CHAT_MODEL_UNAVAILABLE', 'AI_RUNTIME_MODEL_NOT_CONFIGURED'] as const) {
      expect(isFailoverEligibleProviderError(new AIModelRuntimeConfigurationError(code, 'Unavailable', 'model', 'deepseek')))
        .toBe(code === 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING')
    }
    expect(isFailoverEligibleProviderError(new ProviderCallError('PROVIDER_MODEL_BINDING_MISMATCH', 'Wrong binding'))).toBe(false)
  })
  it.each(['Arrearage', 'PostpaidBillOverdue'])('remembers only Qwen billing 400 %s', errorStatus => {
    const error = rejected(400, errorStatus)
    expect(isFailoverEligibleProviderError(error, 'qwen')).toBe(true)
    expect(billingRejection('qwen', 400, error.providerDetail)).toEqual({ httpStatus: 400, errorStatus })
    expect(billingRejection('deepseek', 400, error.providerDetail)).toBeNull()
    expect(isFailoverEligibleProviderError(error, 'deepseek')).toBe(false)
  })
  it('never remembers transient, malformed or lookalike billing rejections', () => {
    for (const status of [400, 401, 403, 429, 503]) {
      expect(billingRejection('qwen', status, { errorStatus: 'NotArrearage', message: 'invalid parameter' })).toBeNull()
    }
    expect(isFailoverEligibleProviderError(new ProviderCallError('PROVIDER_TIMEOUT', 'slow'), 'qwen')).toBe(false)
    expect(billingRejection('qwen', 400, { errorStatus: 'InvalidParameter', message: 'Unknown parameter Arrearage' })).toBeNull()
  })
  it('explains content inspection separately in German and switches to the configured fallback', () => {
    const error = rejected(400, 'data_inspection_failed')
    expect(isFailoverEligibleProviderError(error, 'qwen')).toBe(true)
    expect(billingRejection('qwen', 400, error.providerDetail)).toBeNull()
    const failure = classifyProviderFailure(error, 'qwen')!
    expect(failure.reason).toBe('data_inspection_failed')
    expect(describeProviderFailure(failure, 'de').body).toContain('Inhaltsprüfung')
    expect(describeProviderFailure(failure, 'de').body).toContain('Modell bleibt unverändert')
    expect(classifyProviderFailure(rejected(400, 'invalid_parameter'), 'qwen')?.reason).toBe('request_rejected')
    expect(isFailoverEligibleProviderError(rejected(403, 'data_inspection_failed'), 'qwen')).toBe(true)
  })
})
