import { fossOnboardingFlow } from '@sara/contracts/src/onboarding/foss'
import { saasOnboardingFlow } from '@sara/contracts/src/onboarding/saas'

/** The installation decides which setup its people get. */
export const onboardingFlow = () =>
  process.env.SARA_DEPLOYMENT_MODE === 'foss' ? fossOnboardingFlow : saasOnboardingFlow
