import type { OnboardingFlow } from './flow'

/** Self-hosted: whoever installs SARA owns and runs it. Technical steps belong here, one plain sentence each. */
export const fossOnboardingFlow: OnboardingFlow = {
  id: 'foss',
  start: ['name', 'model', 'account'],
  followup: [
    { step: 'connections', prompt: 'connectionsPrompt', for: 'everyone' },
    { step: 'decision-model', prompt: 'fossDecisionPrompt', for: 'admin' },
    { step: 'background-model', prompt: 'backgroundPrompt', for: 'admin' },
    { step: 'website', prompt: 'websitePrompt', for: 'everyone' },
    { step: 'profile-photo', prompt: 'photoPrompt', for: 'everyone' },
  ],
  texts: {
    modelPrompt: 'fossModelPrompt',
    modelPromptMember: 'fossModelPrompt',
    finished: 'fossFinished',
    incompleteModels: 'fossModelsProblem',
  },
}
