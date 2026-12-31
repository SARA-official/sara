import type { WelcomeState } from './model'
import { welcomeGuidance, welcomeText } from './guidance-messages'
import { welcomeMessages } from './messages'
import { welcomeSetupMessages } from './setup-messages'
import { welcomeFlow } from './welcome-flow'

export type WelcomeProblem = 'key' | 'incomplete-models' | 'unreachable' | 'budget' | 'registration-open' | 'other-address'

const problemByCode: Readonly<Record<string, WelcomeProblem>> = {
  FOSS_SETUP_KEY_INVALID: 'key',
  FOSS_SETUP_KEY_REQUIRED: 'key',
  PROVIDER_CREDENTIAL_INVALID: 'key',
  AI_BUDGET_EXCEEDED: 'budget',
  FOSS_SETUP_PUBLIC_SIGNUP_OPEN: 'registration-open',
  FOSS_SETUP_OWNER_CONFLICT: 'other-address',
}

/** Core answers with stable codes. A code without its own advice keeps the general sentence. */
export function welcomeProblem(error: unknown): WelcomeProblem | undefined {
  if (!(error instanceof Error)) return
  const { reason } = error as { reason?: unknown }
  if (reason === 'key_rejected') return 'key'
  if (reason === 'unreachable') return 'unreachable'
  return Object.hasOwn(problemByCode, error.message) ? problemByCode[error.message] : undefined
}

export function welcomeProblemText(
  problem: WelcomeProblem, { locale, flow, isAdmin }: Pick<WelcomeState, 'locale' | 'flow' | 'isAdmin'>,
): string {
  const guidance = welcomeGuidance(locale)
  switch (problem) {
    case 'key': return guidance.keyProblem
    case 'incomplete-models': return welcomeText(welcomeFlow(flow).texts.incompleteModels, locale)
    case 'unreachable': return guidance.unreachableProblem
    // Only an admin can raise the budget. In the hosted product others are told whom to ask.
    case 'budget': return isAdmin ? welcomeMessages(locale).budgetExhausted : guidance.budgetAskAdmin
    case 'registration-open': return guidance.fossRegistrationProblem
    case 'other-address': return welcomeSetupMessages(locale).otherAddress
  }
}
