import { describe, expect, it } from 'vitest'
import {
  isWebsiteQuestionOpen, nextOnboardingStep, onboardingStepAfter, onboardingSteps, openOnboardingSteps,
  passHiddenOnboardingSteps, reopenSkippedOnboardingSteps,
} from './flow'
import { saasOnboardingFlow as flow } from './saas'

describe('hosted setup', () => {
  it('has no account step: an invited person already signed in', () => {
    expect(flow.start).toEqual(['name', 'model'])
  })

  it('keeps its own order for an admin', () => {
    expect(onboardingSteps(flow, true)).toEqual([
      'connections', 'decision-model', 'website', 'profile-photo', 'background-model',
    ])
  })

  it('never shows an invited member a step about models or provider accounts', () => {
    expect(onboardingSteps(flow, false)).toEqual(['connections', 'website', 'profile-photo'])
    expect(nextOnboardingStep(flow, { connections: 'skipped' }, false)).toBe('website')
    expect(onboardingStepAfter(flow, 'profile-photo', false)).toBe('complete')
    expect(openOnboardingSteps(flow, {}, false)).not.toContain('decision-model')
  })

  it('opens the website question for a member once the hidden steps are passed', () => {
    const decisions = passHiddenOnboardingSteps(flow, { connections: 'skipped' }, false)
    expect(decisions).toEqual({ connections: 'skipped', decision_model: 'skipped', background_model: 'skipped' })
    expect(isWebsiteQuestionOpen(flow, decisions)).toBe(true)
    expect(isWebsiteQuestionOpen(flow, { connections: 'skipped' })).toBe(false)
    expect(passHiddenOnboardingSteps(flow, { connections: 'skipped' }, true)).toEqual({ connections: 'skipped' })
  })

  it('keeps "Later" open and offers it again on purpose, but not a declined website', () => {
    const decisions = { connections: 'skipped', decision_model: 'accepted', website: 'skipped' } as const
    expect(openOnboardingSteps(flow, decisions, true)).toEqual(['connections', 'profile-photo', 'background-model'])
    expect(reopenSkippedOnboardingSteps(decisions)).toEqual({ decision_model: 'accepted', website: 'skipped' })
  })
})
