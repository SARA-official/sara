import { describe, expect, it } from 'vitest'
import { fingerprintSecret, redactSettingsAuditValue } from './SettingsAuditService'

describe('settings audit redaction', () => {
  it('redacts nested secrets without hiding ordinary metadata', () => {
    expect(
      redactSettingsAuditValue({
        provider: 'openai',
        nested: { api_key: 'sk-secret', refreshToken: 'secret-too', model: 'gpt-test' },
      })
    ).toEqual({
      provider: 'openai',
      nested: { api_key: '[redacted]', refreshToken: '[redacted]', model: 'gpt-test' },
    })
  })

  it('produces a stable non-reversible short fingerprint', () => {
    expect(fingerprintSecret('same-secret')).toBe(fingerprintSecret('same-secret'))
    expect(fingerprintSecret('same-secret')).not.toContain('same-secret')
  })
})
