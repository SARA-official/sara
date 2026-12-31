import { describe, expect, it } from 'vitest'
import { SemanticSourceDataError, semanticSourceDataCode, semanticSourceInfrastructureCode } from './SemanticSourceFailure'

describe('source error boundary', () => {
  it.each(['40001', '40P01', '55P03', '08006', '53300', 'ETIMEDOUT'])('keeps structured %s as infrastructure', code => {
    const error = { cause: Object.assign(new Error('content must not become a reason'), { code }) }
    expect(semanticSourceInfrastructureCode(error)).toBe(code)
    expect(semanticSourceDataCode(error)).toBeNull()
  })
  it('does not turn arbitrary system errors or message keywords into source reasons', () => {
    expect(semanticSourceInfrastructureCode(new Error('database 40001 timeout'))).toBeNull()
    expect(semanticSourceDataCode(new TypeError('missing field'))).toBeNull()
    expect(semanticSourceDataCode(Object.assign(new Error('bad SQL'), { code: '42703' }))).toBeNull()
    expect(semanticSourceDataCode(new SemanticSourceDataError('EMAIL_ATTACHMENT_ASSET_VERSION_REF_MISSING')))
      .toBe('EMAIL_ATTACHMENT_ASSET_VERSION_REF_MISSING')
  })
})
