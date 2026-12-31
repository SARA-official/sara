import type { WelcomeEntryCapability, WelcomeSnapshot } from './WelcomeEntry'
import { createSaasWelcomeCapability } from './welcome-saas-capability'
import type { WelcomeAction, WelcomeLocale, WelcomeState } from './model'

interface FossSetupResponse {
  eligible: boolean
  state: WelcomeState
  handoff?: 'sign-in'
}

function createFossWelcomeCapability(initialLocale: WelcomeLocale): WelcomeEntryCapability {
  let localLocale: WelcomeLocale | undefined

  async function request(signal: AbortSignal, action?: WelcomeAction): Promise<WelcomeSnapshot> {
    const response = await fetch('/api/onboarding/setup', {
      method: action ? 'POST' : 'GET',
      headers: action ? { 'content-type': 'application/json' } : undefined,
      body: action ? JSON.stringify(action) : undefined,
      cache: 'no-store',
      signal,
    })
    const payload = await response.json() as { data?: FossSetupResponse; error?: { code?: string } }
    if (!action && response.status === 404 && payload.error?.code === 'FOSS_SETUP_UNAVAILABLE') {
      const state: WelcomeState = { flow: 'foss', step: 'setup-waiting', locale: localLocale ?? initialLocale, turns: [], canLeave: false }
      return { access: { eligible: false, status: null, thread_id: null, onboarding_locale: state.locale }, state }
    }
    if (!response.ok || !payload.data) {
      throw new Error(payload.error?.code || 'WELCOME_STATE_UNAVAILABLE')
    }
    const { eligible, handoff } = payload.data
    const state: WelcomeState = { ...payload.data.state, flow: 'foss', isAdmin: true }
    return {
      access: { eligible, status: eligible ? 'in_progress' : null, thread_id: null, onboarding_locale: state.locale },
      // Before setup is opened from the installer, Core has no language of this person yet.
      state: localLocale || state.step === 'setup-waiting' ? { ...state, locale: localLocale ?? initialLocale } : state,
      handoff,
    }
  }

  return {
    load: signal => request(signal),
    async run(action, snapshot, signal) {
      if (action.type === 'set-locale' && snapshot.state.step === 'setup-waiting') {
        localLocale = action.locale
        return { ...snapshot, state: { ...snapshot.state, locale: action.locale } }
      }

      try {
        return await request(signal, action)
      } catch (error) {
        // An earlier try did create the account and only its answer was lost. Setup is closed since then.
        const isCreated = action.type === 'create-owner' && error instanceof Error && error.message === 'FOSS_SETUP_UNAVAILABLE'
        if (isCreated) return { ...snapshot, handoff: 'sign-in' }
        throw error
      }
    },
    async leave() {
      throw new Error('WELCOME_SETUP_HANDOFF_REQUIRED')
    },
  }
}

export function createWelcomeCapability(mode: 'saas' | 'foss', initialLocale: WelcomeLocale): WelcomeEntryCapability {
  return mode === 'foss' ? createFossWelcomeCapability(initialLocale) : createSaasWelcomeCapability()
}
