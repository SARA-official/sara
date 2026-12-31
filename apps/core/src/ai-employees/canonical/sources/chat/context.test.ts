import { describe, expect, it } from 'vitest'
import {
  chatQuestionPackageKey,
  comparisonTestNeedsSequentialPath,
  earlyQuestionPackageNeedsBinding,
} from './context'

// An internal task started the question package beside the memory read; S32 keeps the sequential
// path only for an explicit comparison test. These cases pin the decision of that turn.
const ownerTurn = { sender: 'owner', receiver: 'owner', mode: 'package_dynamic', runtimeEnvironment: 'demo' }
const testTurn = { sender: 'owner_delegate', receiver: 'test', mode: 'package_dynamic', runtimeEnvironment: 'demo' }

describe('Early question package and the comparison binding', () => {
  it('reads no binding for an owner turn and keeps the early start', () => {
    expect(earlyQuestionPackageNeedsBinding(ownerTurn)).toBe(false)
    expect(comparisonTestNeedsSequentialPath(undefined)).toBe(false)
  })

  it('reads the binding for an owner_delegate TEST turn in Demo with package_dynamic', () => {
    expect(earlyQuestionPackageNeedsBinding(testTurn)).toBe(true)
  })

  it('starts early in a TEST turn without a binding, exactly like the owner turn', () => {
    const binding: { test: { mode: string } } | undefined = undefined
    const sequential = earlyQuestionPackageNeedsBinding(testTurn) &&
      comparisonTestNeedsSequentialPath(binding?.test.mode)
    expect(sequential).toBe(false)
  })

  it('takes the sequential path for a bound test with mode immediate', () => {
    const binding = { test: { mode: 'immediate' } }
    expect(earlyQuestionPackageNeedsBinding(testTurn)).toBe(true)
    expect(comparisonTestNeedsSequentialPath(binding.test.mode)).toBe(true)
  })

  it('takes the sequential path for a bound test with mode deferred', () => {
    expect(comparisonTestNeedsSequentialPath('deferred')).toBe(true)
  })

  it('keeps the early start for a bound test with mode disabled', () => {
    expect(comparisonTestNeedsSequentialPath('disabled')).toBe(false)
  })

  it('keeps the old path outside Demo and outside package_dynamic without reading a binding', () => {
    expect(earlyQuestionPackageNeedsBinding({ ...testTurn, runtimeEnvironment: 'production' })).toBe(false)
    expect(earlyQuestionPackageNeedsBinding({ ...testTurn, mode: 'package_top10' })).toBe(false)
    expect(earlyQuestionPackageNeedsBinding({ ...testTurn, mode: 'legacy' })).toBe(false)
    expect(earlyQuestionPackageNeedsBinding({ ...testTurn, sender: 'machine' })).toBe(false)
    expect(earlyQuestionPackageNeedsBinding({ ...testTurn, receiver: 'owner' })).toBe(false)
  })

  it('adopts an early read only for the identical request, so the package is read once', () => {
    const request = { tenantId: 't', userId: 'u', threadId: 'th', turnId: 'turn', receiver: 'test', question: 'q' }
    expect(chatQuestionPackageKey(request)).toBe(chatQuestionPackageKey({ ...request }))
    expect(chatQuestionPackageKey({ ...request, receiver: 'owner' })).not.toBe(chatQuestionPackageKey(request))
  })
})
