import { describe, expect, it } from 'vitest'
import { fossOnboardingFlow } from '@sara/contracts/src/onboarding/foss'
import { saasOnboardingFlow } from '@sara/contracts/src/onboarding/saas'
import { welcomeGuidance, welcomeText } from './guidance-messages'
import { welcomeLocales, type WelcomeLocale } from './model'
import { welcomeReminder, welcomeSettled } from './welcome-flow'

const locales = Object.keys(welcomeLocales) as WelcomeLocale[]
const none = { mailbox: 'pending', calendar: 'pending' }
const both = { mailbox: 'connected', calendar: 'connected' }

describe('welcome texts', () => {
  it.each([fossOnboardingFlow, saasOnboardingFlow])('has every sentence of the $id flow in all languages', flow => {
    for (const locale of locales) {
      for (const key of [...flow.followup.map(entry => entry.prompt), ...Object.values(flow.texts)]) {
        expect(welcomeText(key, locale).length, `${locale} ${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('has every guidance sentence in all languages', () => {
    for (const locale of locales) {
      for (const [key, text] of Object.entries(welcomeGuidance(locale))) expect(text, `${locale} ${key}`).toBeTruthy()
      expect(welcomeGuidance(locale).createKey).toContain('{provider}')
    }
  })
})

describe('card on Today', () => {
  it('asks for the mailbox first, then for the rest', () => {
    const access = { eligible: true, open_steps: ['connections', 'website'] }
    expect(welcomeReminder(access, none)).toBe('mailbox')
    expect(welcomeReminder(access, { mailbox: 'connected', calendar: 'pending' })).toBe('setup')
    expect(welcomeReminder({ eligible: true, open_steps: ['model'] }, undefined)).toBe('setup')
  })

  it('stays away without a setup, after dismissal, and when nothing is open', () => {
    expect(welcomeReminder({ eligible: false }, none)).toBeNull()
    expect(welcomeReminder({ eligible: true, open_steps: ['connections'], reminder_dismissed: true }, none)).toBeNull()
    expect(welcomeReminder({ eligible: true, open_steps: [] }, none)).toBeNull()
    // Connected in the settings instead of here.
    expect(welcomeReminder({ eligible: true, open_steps: ['connections'] }, both)).toBeNull()
  })

  it('closes the setup only when nothing was put off', () => {
    const decisions = { connections: 'accepted', website: 'skipped', profile_photo: 'accepted' } as const
    expect(welcomeSettled({ flow: 'saas', can_manage_models: false, decisions })).toBe(true)
    expect(welcomeSettled({ flow: 'saas', can_manage_models: true, decisions })).toBe(false)
  })
})
