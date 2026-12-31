import type { OnboardingFlowId, OnboardingFollowupStep } from '@sara/contracts/src/onboarding/flow'
import type { ConnectedParts } from '@/features/provider-connect/line'
import type { ConnectProvider } from '@/features/provider-connect/api'
import type { WelcomeProblem } from './welcome-problems'

export const welcomeLocales = {
  en: 'English',
  de: 'Deutsch',
  'zh-Hans': '简体中文',
  es: 'Español',
  'pt-BR': 'Português (Brasil)',
  fr: 'Français',
  ja: '日本語',
  ko: '한국어',
  'zh-Hant': '繁體中文',
  ru: 'Русский',
  id: 'Bahasa Indonesia',
  tr: 'Türkçe',
  it: 'Italiano',
  pl: 'Polski',
} as const

export type WelcomeLocale = keyof typeof welcomeLocales

export function resolveWelcomeLocale(value?: string | null): WelcomeLocale {
  return value && Object.hasOwn(welcomeLocales, value) ? value as WelcomeLocale : 'en'
}

export const DEFAULT_DAILY_BUDGET_USD = '25'

export type WelcomeStep =
  | 'setup-waiting'
  | 'name'
  | 'connect-model'
  | 'select-model'
  /** A member whose workspace has a model: SARA greets with it, nothing to choose. */
  | 'greeting'
  | 'create-owner'
  | 'background-model'
  | 'decision-model'
  | 'connections'
  | 'profile-photo'
  | 'website'
  | 'complete'

export interface WelcomeTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  language?: string
}

export interface WelcomeProvider {
  id: string
  label: string
  url: 'unsupported' | 'optional' | 'required'
  requiresKey: boolean
}

export type WelcomeEffort = 'auto' | 'low' | 'medium' | 'high' | 'max'

export interface WelcomeModel {
  id: string
  label: string
  providerLabel: string
  inputPricePerMillionUsd: number | null
  outputPricePerMillionUsd: number | null
  supportedEfforts: readonly WelcomeEffort[]
  missing?: { context: boolean; output: boolean; tools: boolean }
  recommendedEffort?: WelcomeEffort
}

export type WelcomeConnection = 'google' | 'microsoft' | 'imap' | 'icloud'

export interface WelcomeConnectionStatusFacts {
  account: 'pending' | 'connected' | 'unknown'
  mailbox: 'pending' | 'connected' | 'unknown'
  calendar: 'pending' | 'connected' | 'unknown'
  initialSync: 'pending' | 'syncing' | 'synced' | 'failed' | 'unknown'
}

export interface WelcomeConnections {
  available: readonly WelcomeConnection[]
  providerStatus?: Partial<Record<WelcomeConnection, WelcomeConnectionStatusFacts>>
  mailbox: 'pending' | 'connected' | 'syncing' | 'unknown'
  calendar: 'pending' | 'connected' | 'syncing' | 'unknown'
  calendarSync?: 'pending' | 'syncing' | 'synced' | 'failed'
  lastConnectedProvider?: WelcomeConnection
  /** What the provider form just connected, part by part. */
  connected?: { provider: 'imap' | 'icloud'; parts: ConnectedParts }
}

export interface WelcomeState {
  /** Self-hosted or hosted: each has its own order and texts. Signed-in state gets it from Core. */
  flow?: OnboardingFlowId
  /** May change the workspace's models, keys and budget. */
  isAdmin?: boolean
  step: WelcomeStep
  locale: WelcomeLocale
  turns: readonly WelcomeTurn[]
  canLeave: boolean
  name?: string
  /** The address of a first account that an earlier try began. */
  ownerEmail?: string
  avatarUrl?: string
  busy?: boolean
  /** The workspace's model and effort for that greeting, as a new chat resolves them. */
  greetingModel?: { id: string; effort: string | null }
  /** The model an admin just connected, confirmed in one line before SARA's first answer. */
  connectedModel?: { label: string; beforeTurnId: string }
  /** The card of this step is still being read: SARA's writing dots stand in for it. */
  cardLoading?: boolean
  /** Says under the first answer which model a member is talking to. */
  answersWith?: { afterTurnId: string; model: string; canChange: boolean }
  status?: 'ask-admin' | 'model-not-ready' | 'connection-failed' | 'budget-exhausted'
  /** What went wrong with the model connection, where Core can tell. */
  problem?: WelcomeProblem
  /** Optional ID of the latest canonical message preceding the current card. */
  cardAfterTurnId?: string
  /** The answered website question keeps its place in the conversation. */
  websiteAskedAfterTurnId?: string
  budgetUsd?: string
  canEditBudget?: boolean
  budgetUnavailable?: boolean
  canRetryModelDiscovery?: boolean
  previewWorkspaceModel?: boolean
  remainingBudgetUsd?: number | null
  previewGreetingError?: 'permission' | 'provider' | 'unconfirmed' | 'model'
  providers?: readonly WelcomeProvider[]
  selectedProviderId?: string
  models?: readonly WelcomeModel[]
  recommendedModelId?: string
  selectedModelId?: string
  costModels?: Partial<Record<'main' | 'background' | 'decision', WelcomeModel>>
  backgroundModels?: readonly WelcomeModel[]
  recommendedBackgroundModelId?: string
  backgroundModelSaved?: boolean
  decision?: { needsCredential: boolean; model?: WelcomeModel }
  connections?: WelcomeConnections
  sourceProfilePhoto?: { provider: 'Google' | 'Microsoft'; url: string; account_id: string; photo_etag: string }
  profilePhotoSaved?: boolean
}

export type WelcomeAction =
  | { type: 'set-name'; name: string }
  | { type: 'set-locale'; locale: WelcomeLocale }
  | { type: 'connect-main-model'; providerId: string; apiKey?: string; baseUrl?: string; budgetUsd: string }
  | { type: 'retry-model-discovery' }
  | { type: 'confirm-main-model'; modelId: string; contextWindow?: number; maxOutputTokens?: number; effort?: WelcomeEffort; budgetUsd: string }
  /** `again`: a second try reads the workspace's model and the conversation anew. */
  | { type: 'greet'; again?: boolean }
  | { type: 'confirm-workspace-model'; modelId: string; effort?: WelcomeEffort }
  | { type: 'create-owner'; name: string; email: string; password: string }
  | { type: 'back-to-model-connection' }
  | { type: 'select-background-model'; modelId: string }
  | { type: 'connect-decision-model'; apiKey?: string }
  | { type: 'connect-google' }
  | { type: 'connect-microsoft' }
  | { type: 'provider-connected'; provider: 'imap' | 'icloud'; parts: ConnectedParts }
  | { type: 'upload-profile-photo'; file: File }
  | { type: 'adopt-provider-photo' }
  | { type: 'send-message'; content: string }
  | { type: 'skip'; step: OnboardingFollowupStep }
  | { type: 'leave' }

export interface WelcomeActions {
  run(action: WelcomeAction): Promise<void>
  /** Only the previews replace the call to Core. */
  connectProvider?: ConnectProvider
}

export function readBudgetUsd(value: string, locale: WelcomeLocale): string | undefined {
  const decimal = new Intl.NumberFormat(locale).formatToParts(1.1).find(part => part.type === 'decimal')?.value ?? '.'
  const [whole, fraction, ...rest] = value.trim().split(decimal)
  if (rest.length || !/^\d+$/.test(whole) || (fraction !== undefined && !/^\d{1,2}$/.test(fraction))) return undefined
  const normalized = fraction === undefined ? whole : `${whole}.${fraction}`
  return Number.isFinite(Number(normalized)) && Number(normalized) > 0 ? normalized : undefined
}
