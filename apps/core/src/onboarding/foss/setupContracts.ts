import type { FossSetupProblem, FossSetupProgress } from './setupSession'

export type FossSetupEffort = 'auto' | 'low' | 'medium' | 'high' | 'max'

export type FossSetupModelAction =
  | { type: 'connect-main-model'; providerId: string; apiKey?: string; baseUrl?: string; budgetUsd: string }
  | { type: 'confirm-main-model'; modelId: string; contextWindow?: number; maxOutputTokens?: number; effort?: FossSetupEffort; budgetUsd: string }
  | { type: 'back-to-model-connection' }
  | { type: 'retry-model-discovery' }

export type FossSetupAction = FossSetupModelAction |
  { type: 'create-owner'; name: string; email: string; password: string }

export interface FossSetupGreeting {
  id: string
  content: string
}

export interface FossSetupModelState {
  phase?: 'connect-model' | 'select-model'
  greeting?: FossSetupGreeting
  budgetUsd?: string
  selectedProviderId?: string
  selectedModelId?: string
  recommendedModelId?: string
  status?: 'model-not-ready' | 'connection-failed' | 'budget-exhausted'
  problem?: FossSetupProblem
  canRetryModelDiscovery?: true
  providers?: Array<{ id: string; label: string; url: 'unsupported' | 'optional' | 'required'; requiresKey: boolean }>
  models?: Array<{
    id: string
    label: string
    providerLabel: string
    inputPricePerMillionUsd: number | null
    outputPricePerMillionUsd: number | null
    supportedEfforts: FossSetupEffort[]
    missing?: { context: boolean; output: boolean; tools: boolean }
    recommendedEffort?: FossSetupEffort
  }>
}

export type FossSetupHandoff = 'sign-in'

export interface FossSetupSnapshot {
  eligible: true
  state: Omit<FossSetupModelState, 'phase' | 'greeting'> & {
    step: 'setup-waiting' | 'name' | 'connect-model' | 'select-model' | 'create-owner'
    locale: FossSetupProgress['locale']
    name?: string
    /** The address of an account that an earlier try began. */
    ownerEmail?: string
    cardAfterTurnId?: string
    canLeave: false
    turns: Array<{ id: string; role: 'user' | 'assistant'; content: string; language?: string }>
  }
  handoff?: FossSetupHandoff
}

export interface FossWelcomeSetupCapability {
  load(session: string, progress: FossSetupProgress): Promise<FossSetupSnapshot>
  run(session: string, action: FossSetupAction): Promise<FossSetupSnapshot>
}
