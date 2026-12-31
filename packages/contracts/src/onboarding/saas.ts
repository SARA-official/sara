import type { OnboardingFlow } from './flow'

/** Hosted: an invited person joins a workspace. Models, keys and provider accounts are an admin's business. */
export const saasOnboardingFlow: OnboardingFlow = {
  id: 'saas',
  start: ['name', 'model'],
  followup: [
    { step: 'connections', prompt: 'connectionsPrompt', for: 'everyone' },
    { step: 'decision-model', prompt: 'decisionPrompt', for: 'admin' },
    { step: 'website', prompt: 'websitePrompt', for: 'everyone' },
    { step: 'profile-photo', prompt: 'photoPrompt', for: 'everyone' },
    { step: 'background-model', prompt: 'backgroundPrompt', for: 'admin' },
  ],
  texts: {
    modelPrompt: 'modelPrompt',
    modelPromptMember: 'saasModelPromptMember',
    finished: 'saasFinished',
    incompleteModels: 'saasModelsProblem',
  },
}
