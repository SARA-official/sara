/** Building blocks for the two setup flows. Order, texts and conditions live in `foss.ts` and `saas.ts`. */

export type OnboardingFlowId = 'foss' | 'saas'
export type OnboardingStartStep = 'name' | 'model' | 'account'
export type OnboardingFollowupStep = 'connections' | 'decision-model' | 'background-model' | 'website' | 'profile-photo'
export type OnboardingDecisionKey = 'connections' | 'decision_model' | 'background_model' | 'website' | 'profile_photo'
export type OnboardingDecisionMap = Partial<Record<OnboardingDecisionKey, 'accepted' | 'skipped'>>

export const onboardingStepDecision: Readonly<Record<OnboardingFollowupStep, OnboardingDecisionKey>> = {
  connections: 'connections',
  'decision-model': 'decision_model',
  'background-model': 'background_model',
  website: 'website',
  'profile-photo': 'profile_photo',
}

export interface OnboardingFlow {
  id: OnboardingFlowId
  /** Up to SARA's first real answer, and the account where it does not exist yet. */
  start: readonly OnboardingStartStep[]
  followup: ReadonlyArray<{
    step: OnboardingFollowupStep
    /** Key of SARA's sentence for this step in the welcome catalogue. */
    prompt: string
    /** `admin`: only for people who may change the workspace's models and keys. */
    for: 'everyone' | 'admin'
  }>
  texts: { modelPrompt: string; modelPromptMember: string; finished: string; incompleteModels: string }
}

export function onboardingSteps(flow: OnboardingFlow, isAdmin: boolean): OnboardingFollowupStep[] {
  return flow.followup.filter(entry => isAdmin || entry.for === 'everyone').map(entry => entry.step)
}

/** An accepted or skipped step is passed. */
export function nextOnboardingStep(
  flow: OnboardingFlow, decisions: OnboardingDecisionMap, isAdmin: boolean,
): OnboardingFollowupStep | 'complete' {
  return onboardingSteps(flow, isAdmin).find(step => !decisions[onboardingStepDecision[step]]) ?? 'complete'
}

export function onboardingStepAfter(
  flow: OnboardingFlow, step: OnboardingFollowupStep, isAdmin: boolean,
): OnboardingFollowupStep | 'complete' {
  const steps = onboardingSteps(flow, isAdmin)
  return steps[steps.indexOf(step) + 1] ?? 'complete'
}

/** "Later" keeps a step open; declining the website settles it. */
export function openOnboardingSteps(
  flow: OnboardingFlow, decisions: OnboardingDecisionMap, isAdmin: boolean,
): OnboardingFollowupStep[] {
  return onboardingSteps(flow, isAdmin).filter(step =>
    step === 'website' ? !decisions.website : decisions[onboardingStepDecision[step]] !== 'accepted')
}

/** Steps a person is never shown count as passed, so nothing waits for them. */
export function passHiddenOnboardingSteps(
  flow: OnboardingFlow, decisions: OnboardingDecisionMap, isAdmin: boolean,
): OnboardingDecisionMap {
  const visible = onboardingSteps(flow, isAdmin)
  const hidden = flow.followup.filter(entry => !visible.includes(entry.step))
    .map(entry => [onboardingStepDecision[entry.step], 'skipped'] as const)
  return { ...decisions, ...Object.fromEntries(hidden) }
}

/** Coming back on purpose offers every "Later" again. A declined website stays declined. */
export function reopenSkippedOnboardingSteps(decisions: OnboardingDecisionMap): OnboardingDecisionMap {
  return Object.fromEntries(Object.entries(decisions)
    .filter(([key, decision]) => key === 'website' || decision !== 'skipped'))
}

/** Only from here on does a bare "no" in the chat answer the website question. */
export function isWebsiteQuestionOpen(flow: OnboardingFlow, decisions: OnboardingDecisionMap): boolean {
  const before = flow.followup.slice(0, flow.followup.findIndex(entry => entry.step === 'website'))
  return !decisions.website && before.every(entry => decisions[onboardingStepDecision[entry.step]])
}
