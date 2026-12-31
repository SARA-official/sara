import { openOnboardingSteps, type OnboardingFlow, type OnboardingFlowId } from '@sara/contracts/src/onboarding/flow'
import { fossOnboardingFlow } from '@sara/contracts/src/onboarding/foss'
import { saasOnboardingFlow } from '@sara/contracts/src/onboarding/saas'
import type { WelcomeAccess } from './entry-routing'

const flows: Record<OnboardingFlowId, OnboardingFlow> = { foss: fossOnboardingFlow, saas: saasOnboardingFlow }

export function welcomeFlow(id: OnboardingFlowId | undefined): OnboardingFlow {
  return flows[id ?? 'saas']
}

/** True when nothing was put off. A declined website counts as answered. */
export function welcomeSettled(access: Pick<WelcomeAccess, 'flow' | 'can_manage_models' | 'decisions'>): boolean {
  return !openOnboardingSteps(welcomeFlow(access.flow), access.decisions ?? {}, access.can_manage_models === true).length
}

/** The card on Today: nothing, the mailbox, or the rest of the setup. */
export function welcomeReminder(
  access: Pick<WelcomeAccess, 'eligible' | 'open_steps' | 'reminder_dismissed'>,
  connections: { mailbox: string; calendar: string } | undefined,
): 'mailbox' | 'setup' | null {
  if (!access.eligible || access.reminder_dismissed) return null
  const open = access.open_steps ?? []
  if (open.includes('connections') && connections?.mailbox === 'pending') return 'mailbox'
  const connected = connections?.mailbox === 'connected' && connections.calendar === 'connected'
  return open.some(step => step !== 'connections' || !connected) ? 'setup' : null
}
