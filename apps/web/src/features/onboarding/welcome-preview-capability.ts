import { nextOnboardingStep, onboardingStepAfter, type OnboardingFlow } from '@sara/contracts/src/onboarding/flow'
import type { ConnectProvider } from '@/features/provider-connect/api'
import type { WelcomeEntryCapability, WelcomeSnapshot } from './WelcomeEntry'
import type { WelcomeConnection, WelcomeConnections, WelcomeLocale, WelcomeState, WelcomeTurn } from './model'
import { readScriptedWelcomePreviewData, readWorkspaceWelcomePreviewData } from './welcome-preview-data'
import { requestPreviewGreeting } from './welcome-preview-greeting'
import { isScriptedWebsiteDecline } from './welcome-preview-website-reply'
import { welcomeFlow } from './welcome-flow'
import { readWelcomeConnections } from './welcome-connections'

type PreviewMode = 'saas' | 'foss'
export type WelcomePreviewKind = 'workspace' | 'scripted'

const script: Record<WelcomeLocale, readonly [greeting: string, reply: string]> = {
  en: ['Nice to meet you, {name}.', 'Thanks. We can keep going whenever you’re ready.'],
  de: ['Schön, dich kennenzulernen, {name}.', 'Danke. Wir können weitermachen, sobald du bereit bist.'],
  'zh-Hans': ['很高兴认识你，{name}。', '谢谢。你准备好时，我们可以继续。'],
  es: ['Encantada de conocerte, {name}.', 'Gracias. Seguimos cuando quieras.'],
  'pt-BR': ['Prazer em conhecer você, {name}.', 'Obrigada. Podemos continuar quando você quiser.'],
  fr: ['Enchantée de faire ta connaissance, {name}.', 'Merci. On continue quand tu veux.'],
  ja: ['はじめまして、{name}さん。', 'ありがとうございます。準備ができたら続けましょう。'],
  ko: ['반가워요, {name}님.', '고마워요. 준비되면 계속할 수 있어요.'],
  'zh-Hant': ['很高興認識你，{name}。', '謝謝。你準備好時，我們可以繼續。'],
  ru: ['Рада познакомиться, {name}.', 'Спасибо. Продолжим, когда будешь готов.'],
  id: ['Senang berkenalan denganmu, {name}.', 'Terima kasih. Kita bisa lanjut kapan saja kamu siap.'],
  tr: ['Tanıştığımıza memnun oldum, {name}.', 'Teşekkürler. Hazır olduğunda devam edebiliriz.'],
  it: ['Piacere di conoscerti, {name}.', 'Grazie. Possiamo continuare quando vuoi.'],
  pl: ['Miło mi cię poznać, {name}.', 'Dziękuję. Możemy iść dalej, gdy będziesz gotowy.'],
}

function createSnapshot(state: WelcomeState, handoff?: WelcomeSnapshot['handoff']): WelcomeSnapshot {
  return {
    access: {
      eligible: true,
      status: state.step === 'complete' ? 'completed' : 'in_progress',
      thread_id: null,
      onboarding_locale: state.locale,
    },
    state,
    handoff,
  }
}

function appendTurn(state: WelcomeState, role: WelcomeTurn['role'], content: string): WelcomeState {
  return {
    ...state,
    turns: [...state.turns, { id: `replay-${state.turns.length}`, role, content, language: state.locale }],
  }
}

/** A preview connects nothing: every part answers as connected. */
export const previewConnectProvider: ConnectProvider = async request => ({
  mail: { status: request.calendar_only ? 'skipped' : 'connected' },
  calendar: { status: 'connected' }, contacts: { status: 'connected' },
  mail_account_id: null, apple: request.provider === 'icloud',
})

function simulatedConnection(state: WelcomeState, provider: WelcomeConnection, flow: OnboardingFlow): WelcomeState {
  const links = state.connections
  if (!links?.available.includes(provider)) throw new Error('WELCOME_ACTION_UNAVAILABLE')
  const connections: WelcomeConnections = {
    ...links,
    mailbox: 'connected',
    calendar: 'connected',
    calendarSync: provider === 'icloud' ? 'synced' : links.calendarSync,
    lastConnectedProvider: provider,
    providerStatus: {
      ...links.providerStatus,
      [provider]: {
        account: 'connected',
        mailbox: 'connected',
        calendar: 'connected',
        initialSync: 'synced',
      },
    },
  }
  return {
    ...state, connections,
    step: onboardingStepAfter(flow, 'connections', state.isAdmin === true),
  }
}

async function localAvatar(file: File, signal: AbortSignal): Promise<string> {
  const storedAvatarTypes = ['image/jpeg', 'image/png', 'image/webp']
  if (!storedAvatarTypes.includes(file.type)) throw new Error('WELCOME_ACTION_UNAVAILABLE')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const abort = () => reader.abort()
    const finish = () => signal.removeEventListener('abort', abort)
    reader.onload = () => { finish(); resolve(String(reader.result)) }
    reader.onerror = () => { finish(); reject(new Error('WELCOME_ACTION_UNAVAILABLE')) }
    reader.onabort = () => { finish(); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    reader.readAsDataURL(file)
  })
}

/** Preview state is in memory. Only the workspace preview's greeting uses the product model. */
export function createWelcomePreviewCapability(mode: PreviewMode, kind: WelcomePreviewKind, locale: WelcomeLocale): WelcomeEntryCapability {
  let scripted: Awaited<ReturnType<typeof readScriptedWelcomePreviewData>> | undefined
  let workspace: Awaited<ReturnType<typeof readWorkspaceWelcomePreviewData>> | undefined
  const flow = welcomeFlow(mode)
  let greetingAttempt: { selection: string; id: string } | undefined
  // Read behind the name question; each is awaited at the step that shows it.
  let lifetime: AbortSignal
  let models: Promise<void> | undefined
  let connections: WelcomeConnections | undefined
  let connectionsRead: Promise<WelcomeConnections> | undefined

  function readModels() {
    if (!models) {
      const read = kind === 'workspace'
        ? readWorkspaceWelcomePreviewData(lifetime).then(data => { workspace = data })
        : readScriptedWelcomePreviewData(mode, lifetime).then(data => { scripted = data })
      models = read
      // A failure shows where the models are needed, and the next try reads again.
      read.catch(() => { if (models === read) models = undefined })
    }
    return models
  }

  async function withModels(state: WelcomeState): Promise<WelcomeState> {
    await readModels()
    const data = workspace ?? scripted
    if (!data) throw new Error('WELCOME_STATE_UNAVAILABLE')
    return {
      ...state,
      name: state.name ?? data.profile?.full_name,
      avatarUrl: data.profile?.avatar_url,
      budgetUsd: data.budgetUsd,
      budgetUnavailable: scripted?.budgetUnavailable,
      providers: scripted?.providers,
      selectedProviderId: scripted?.selectedProviderId,
      previewWorkspaceModel: Boolean(workspace),
      remainingBudgetUsd: workspace?.remainingBudgetUsd,
      models: workspace?.models,
      recommendedModelId: workspace?.effectiveModelId,
      backgroundModels: workspace?.models ?? scripted?.backgroundModels,
      recommendedBackgroundModelId: workspace?.effectiveModelId ?? scripted?.backgroundModels[0]?.id,
    }
  }

  /** The connection card waits for its own status, and only once its step is reached. */
  function arrive(snapshot: WelcomeSnapshot): WelcomeSnapshot {
    const state = { ...snapshot.state, cardLoading: false }
    if (state.step !== 'connections' || state.connections || !connectionsRead) return { ...snapshot, state }
    if (connections) return { ...snapshot, state: { ...state, connections } }
    return { ...snapshot, state: { ...state, cardLoading: true }, rest: connectionsRead.then(
      read => ({ ...snapshot, state: { ...state, connections: read } }),
      () => ({ ...snapshot, state }),
    ) }
  }

  async function act(action: Parameters<WelcomeEntryCapability['run']>[0], snapshot: WelcomeSnapshot, signal: AbortSignal): Promise<WelcomeSnapshot> {
      signal.throwIfAborted()
      const state = snapshot.state
      const isAdmin = state.isAdmin === true
      const after = (step: Parameters<typeof onboardingStepAfter>[1]) => onboardingStepAfter(flow, step, isAdmin)
      const firstFollowup = nextOnboardingStep(flow, {}, isAdmin)
      const firstAfterGreeting = flow.start.includes('account') ? 'create-owner' : firstFollowup
      switch (action.type) {
        case 'set-locale':
          return createSnapshot({ ...state, locale: action.locale }, snapshot.handoff)
        case 'set-name': {
          const ready = await withModels({ ...state, name: action.name })
          signal.throwIfAborted()
          return createSnapshot({
            ...appendTurn(ready, 'user', action.name),
            step: kind === 'workspace' ? 'select-model' : 'connect-model',
          })
        }
        case 'connect-main-model': {
          const models = scripted?.modelsByProvider.get(action.providerId)
          if (!models) throw new Error('WELCOME_ACTION_UNAVAILABLE')
          return createSnapshot({
            ...state, models, budgetUsd: action.budgetUsd, selectedProviderId: action.providerId,
            recommendedModelId: models[0]?.id, selectedModelId: undefined, step: 'select-model',
            status: models.length ? undefined : 'model-not-ready',
            canRetryModelDiscovery: models.length === 0,
            budgetUnavailable: false,
          })
        }
        case 'retry-model-discovery': {
          if (!scripted || !state.selectedProviderId) throw new Error('WELCOME_ACTION_UNAVAILABLE')
          scripted = await readScriptedWelcomePreviewData(mode, signal)
          const models = scripted.modelsByProvider.get(state.selectedProviderId) ?? []
          return createSnapshot({
            ...state, models, recommendedModelId: models[0]?.id,
            status: models.length ? undefined : 'model-not-ready',
            canRetryModelDiscovery: models.length === 0,
          })
        }
        case 'back-to-model-connection':
          if (!scripted) throw new Error('WELCOME_ACTION_UNAVAILABLE')
          return createSnapshot({ ...state, status: undefined, canRetryModelDiscovery: false, step: 'connect-model' })
        case 'confirm-main-model': {
          const model = state.models?.find(candidate => candidate.id === action.modelId)
          if (!scripted || !model) throw new Error('WELCOME_ACTION_UNAVAILABLE')
          const greeting = script[state.locale][0].replace('{name}', () => state.name ?? '')
          const transcript = appendTurn(state, 'assistant', greeting)
          return createSnapshot({
            ...transcript, selectedModelId: action.modelId, budgetUsd: action.budgetUsd,
            costModels: { ...state.costModels, main: model },
            step: firstAfterGreeting,
            status: undefined, canLeave: mode === 'saas', cardAfterTurnId: transcript.turns.at(-1)?.id,
          })
        }
        case 'confirm-workspace-model': {
          const model = workspace?.models.find(candidate => candidate.id === action.modelId)
          if (!workspace || !model || !state.name || state.step !== 'select-model') {
            throw new Error('WELCOME_ACTION_UNAVAILABLE')
          }
          const selection = JSON.stringify([model.id, action.effort, state.locale, state.name])
          if (greetingAttempt?.selection !== selection) greetingAttempt = { selection, id: crypto.randomUUID() }
          const response = await requestPreviewGreeting(workspace.workspaceId, {
            mode, locale: state.locale, name: state.name, model: model.id, effort: action.effort, requestId: greetingAttempt.id,
          }, signal).catch(error => {
            signal.throwIfAborted()
            if (error instanceof TypeError) return { error: 'unconfirmed' } as const
            throw error
          })
          signal.throwIfAborted()
          if ('error' in response) {
            if (response.error !== 'unconfirmed') greetingAttempt = undefined
            return createSnapshot({
              ...state,
              status: response.error === 'budget' ? 'budget-exhausted' : undefined,
              previewGreetingError: response.error === 'budget' ? undefined : response.error,
            })
          }
          return createSnapshot({
            ...state, turns: [...state.turns, { id: response.turnId, content: response.content, role: 'assistant', language: state.locale }],
            selectedModelId: response.model, costModels: { ...state.costModels, main: model },
            step: firstAfterGreeting, canLeave: mode === 'saas',
            status: undefined, previewGreetingError: undefined, cardAfterTurnId: response.turnId,
          })
        }
        case 'create-owner':
          if (mode !== 'foss' || state.step !== 'create-owner') throw new Error('WELCOME_ACTION_UNAVAILABLE')
          return createSnapshot({ ...state, name: action.name, step: firstFollowup, canLeave: true })
        case 'select-background-model': {
          const model = state.backgroundModels?.find(candidate => candidate.id === action.modelId)
          if (!model) throw new Error('WELCOME_ACTION_UNAVAILABLE')
          return createSnapshot({ ...state, step: after('background-model'), backgroundModelSaved: true,
            costModels: { ...state.costModels, background: model } })
        }
        case 'connect-decision-model':
          return createSnapshot({ ...state, step: after('decision-model') })
        case 'connect-google':
          return createSnapshot(simulatedConnection(state, 'google', flow))
        case 'connect-microsoft':
          return createSnapshot(simulatedConnection(state, 'microsoft', flow))
        case 'provider-connected':
        {
          const next = simulatedConnection(state, action.provider, flow)
          return createSnapshot({ ...next, connections: { ...next.connections!,
            connected: { provider: action.provider, parts: action.parts } } })
        }
        case 'skip':
          return createSnapshot({ ...state, step: after(action.step) })
        case 'upload-profile-photo': {
          const avatarUrl = await localAvatar(action.file, signal)
          signal.throwIfAborted()
          return createSnapshot({ ...state, step: after('profile-photo'), avatarUrl, profilePhotoSaved: true })
        }
        case 'adopt-provider-photo':
          if (!state.sourceProfilePhoto) throw new Error('WELCOME_ACTION_UNAVAILABLE')
          return createSnapshot({ ...state, step: after('profile-photo'), avatarUrl: state.sourceProfilePhoto.url, profilePhotoSaved: true })
        case 'send-message': {
          const transcript = appendTurn(appendTurn(state, 'user', action.content), 'assistant', script[state.locale][1])
          const answeredWebsite = state.step === 'website' &&
            (/https?:\/\/\S+/u.test(action.content) || isScriptedWebsiteDecline(action.content))
          if (!answeredWebsite) return createSnapshot(transcript)
          return createSnapshot({
            ...transcript, step: after('website'),
            websiteAskedAfterTurnId: state.cardAfterTurnId, cardAfterTurnId: transcript.turns.at(-1)?.id,
          })
        }
      }
  }

  return {
    async load(signal) {
      lifetime = signal
      models = undefined
      connections = undefined
      void readModels()
      connectionsRead = readWelcomeConnections(signal)
      connectionsRead.then(read => { connections = read }, () => undefined)
      return createSnapshot({
        // The preview shows every step of the chosen flow.
        flow: mode, isAdmin: true, step: 'name', locale, turns: [], canLeave: false,
        canEditBudget: kind === 'scripted',
        decision: { needsCredential: true },
      })
    },
    async run(action, snapshot, signal) {
      return arrive(await act(action, snapshot, signal))
    },
    async leave(_snapshot, signal) {
      signal.throwIfAborted()
      workspace = undefined
      scripted = undefined
    },
  }
}
