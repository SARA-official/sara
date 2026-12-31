import { describe, expect, it } from 'vitest'
import { isOwnerTokenPlanDeepSeekModel } from './ownerTenant'

describe('isOwnerTokenPlanDeepSeekModel', () => {
  it('returns true for deepseek-v4.1-flash-1017', () => {
    expect(isOwnerTokenPlanDeepSeekModel('deepseek-v4.1-flash-1017')).toBe(true)
  })
  it('returns true for deepseek-v4.1-flash-1214', () => {
    expect(isOwnerTokenPlanDeepSeekModel('deepseek-v4.1-flash-1214')).toBe(true)
  })
  it('returns true for deepseek-v4-pro-0813', () => {
    expect(isOwnerTokenPlanDeepSeekModel('deepseek-v4-pro-0813')).toBe(true)
  })
  it('returns false for qwen4-max', () => {
    expect(isOwnerTokenPlanDeepSeekModel('qwen4-max')).toBe(false)
  })
  it('returns false for glm-5.3', () => {
    expect(isOwnerTokenPlanDeepSeekModel('glm-5.3')).toBe(false)
  })
  it('returns false for undefined', () => {
    expect(isOwnerTokenPlanDeepSeekModel(undefined)).toBe(false)
  })
  it('returns false for null', () => {
    expect(isOwnerTokenPlanDeepSeekModel(null)).toBe(false)
  })
})
