import { describe, expect, it } from 'vitest'
import { isWebsiteQuestionOpen, nextOnboardingStep, onboardingSteps } from './flow'
import { fossOnboardingFlow as flow } from './foss'

describe('self-hosted setup', () => {
  it('asks for name, model and account before the first follow-up', () => {
    expect(flow.start).toEqual(['name', 'model', 'account'])
  })

  it('keeps its own order for the owner', () => {
    expect(onboardingSteps(flow, true)).toEqual([
      'connections', 'decision-model', 'background-model', 'website', 'profile-photo',
    ])
  })

  it('walks that order, passing skipped and accepted steps alike', () => {
    expect(nextOnboardingStep(flow, {}, true)).toBe('connections')
    expect(nextOnboardingStep(flow, { connections: 'skipped', decision_model: 'accepted' }, true)).toBe('background-model')
    expect(nextOnboardingStep(flow, {
      connections: 'skipped', decision_model: 'skipped', background_model: 'skipped', website: 'skipped', profile_photo: 'skipped',
    }, true)).toBe('complete')
  })

  it('opens the website question only after the background model', () => {
    expect(isWebsiteQuestionOpen(flow, { connections: 'accepted', decision_model: 'skipped' })).toBe(false)
    expect(isWebsiteQuestionOpen(flow, { connections: 'accepted', decision_model: 'skipped', background_model: 'skipped' })).toBe(true)
  })
})
