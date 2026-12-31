import { describe, expect, it } from 'vitest'
import { welcomeProblem, welcomeProblemText } from './welcome-problems'

describe('error advice', () => {
  it('maps the codes Core sends', () => {
    expect(welcomeProblem(new Error('FOSS_SETUP_KEY_INVALID'))).toBe('key')
    expect(welcomeProblem(new Error('AI_BUDGET_EXCEEDED'))).toBe('budget')
    expect(welcomeProblem(new Error('FOSS_SETUP_PUBLIC_SIGNUP_OPEN'))).toBe('registration-open')
    expect(welcomeProblem(new Error('FOSS_SETUP_OWNER_CONFLICT'))).toBe('other-address')
    expect(welcomeProblem(Object.assign(new Error('MODEL_DISCOVERY_UNAVAILABLE'), { reason: 'key_rejected' }))).toBe('key')
    expect(welcomeProblem(Object.assign(new Error('MODEL_DISCOVERY_UNAVAILABLE'), { reason: 'unreachable' }))).toBe('unreachable')
    expect(welcomeProblem(new Error('SOMETHING_ELSE'))).toBeUndefined()
  })

  it('sends a member to the admin and an admin to the budget', () => {
    expect(welcomeProblemText('budget', { locale: 'de', flow: 'saas', isAdmin: false })).toContain('deinen Admin')
    expect(welcomeProblemText('budget', { locale: 'de', flow: 'saas', isAdmin: true })).toContain('Erhöhe')
  })

  it('mentions editing the model list only where the person runs the server', () => {
    expect(welcomeProblemText('incomplete-models', { locale: 'de', flow: 'foss', isAdmin: true })).toContain('ergänze')
    expect(welcomeProblemText('incomplete-models', { locale: 'de', flow: 'saas', isAdmin: true })).not.toContain('ergänze')
  })
})
