import { nextOnboardingStep, onboardingSteps, onboardingStepDecision, type OnboardingDecisionMap } from '@sara/contracts/src/onboarding/flow'
import { getAIBudgetPolicy, changeAIBudgetPolicy, AIUsageAccountingRequestError } from '@/lib/api/ai-usage-accounting'
import { getAiRuntimeCapabilities, type TokenPlanCatalogModel } from '@/lib/api/ai-runtime'
import type { WelcomeEntryCapability, WelcomeSnapshot } from './WelcomeEntry'
import { WELCOME_RESUME_PARAM, type WelcomeAccess } from './entry-routing'
import { resolveWelcomeLocale, type WelcomeAction, type WelcomeConnection, type WelcomeEffort, type WelcomeModel, type WelcomeProvider, type WelcomeState, type WelcomeStep } from './model'
import { readWelcomeTurns, sendWelcomeTurn, streamWelcomeTurn, welcomeCore, welcomePayload } from './welcome-saas-chat'
import { applyWelcomeFollowup, readWelcomeDecisionModel, readWelcomeFollowup } from './welcome-saas-followup'
import { welcomeProblem } from './welcome-problems'
import { welcomeFlow, welcomeSettled } from './welcome-flow'

const statePath = '/api/onboarding/state'
const effortLevels = new Set<string>(['auto', 'low', 'medium', 'high', 'max'])

export interface SaasProgress extends WelcomeAccess {
  name_saved?: boolean
  credential_id?: string | null
  first_answer_ready?: boolean
  first_answer_message_id?: string | null
  failed_first_turn_id?: string | null
  main_model?: string | null
  background_model?: string | null
}

interface AvailableProvider {
  value: string
  label: string
}
interface DiscoveredModel {
  id: string
  name: string
  selection_model?: string
  chat_provider?: string
  provider?: string
  effort_levels?: readonly string[] | null
  effort_default?: string | null
}
type ConfirmedModel = { thread_id: string } & (
  { message_id: string } | { message: { idempotency_key: string; content: string; model: string; effort?: string } }
)

async function readSelectableWorkspaceModels(signal: AbortSignal) {
  const { models, chat_settings: settings } = await welcomePayload<{
    models: Array<{ model: string; label: string; provider: string; provider_label?: string }>
    chat_settings?: {
      effective_selection: { model: string; effort: string | null }
      controls: { effort: { options: Array<{ value: string }> } }
    }
  }>(await welcomeCore('/api/chat/engine-presets', signal))
  const effective = settings?.effective_selection
  const choices = models.map(({ model, label, provider, provider_label }) => {
    const supportedEfforts = model === effective?.model
      ? settings?.controls.effort.options.map(option => option.value).filter((value): value is WelcomeEffort => effortLevels.has(value)) ?? []
      : []
    return {
      id: model, label, providerLabel: provider_label || provider,
      inputPricePerMillionUsd: null, outputPricePerMillionUsd: null, supportedEfforts,
      recommendedEffort: supportedEfforts.find(effort => effort === effective?.effort),
    }
  })
  return { choices, recommendedModelId: choices.find(model => model.id === effective?.model)?.id, effective }
}

async function data<T>(path: string, signal: AbortSignal, method?: string, body?: unknown): Promise<T> {
  return (await welcomePayload<{ data: T }>(await welcomeCore(path, signal, method, body))).data
}

export function updateSaasWelcome(
  signal: AbortSignal,
  patch: {
    name_saved?: boolean
    onboarding_locale?: string
    credential_id?: string | null
    decisions?: OnboardingDecisionMap
    status?: 'completed' | 'deferred'
    reopen_skipped?: true
  },
) {
  return data<SaasProgress>(statePath, signal, 'PATCH', patch)
}

/** Saves the model key. Entering it again after a mistake replaces the key this setup saved, and no other. */
async function saveModelKey(
  { providerId, apiKey, baseUrl }: Extract<WelcomeAction, { type: 'connect-main-model' }>,
  savedCredentialId: string | null | undefined,
  signal: AbortSignal,
): Promise<{ id: string }> {
  const body = { provider: providerId, api_key: apiKey, base_url: baseUrl }
  const response = await welcomeCore('/api/user/api-keys', signal, 'POST', body)
  if (response.status === 400) throw new Error('PROVIDER_CREDENTIAL_INVALID')
  if (response.status === 409) {
    const conflict = await response.clone().json().catch(() => undefined) as { existing?: { id?: string } } | undefined
    if (savedCredentialId && conflict?.existing?.id === savedCredentialId) {
      return data('/api/user/api-keys', signal, 'POST', { ...body, replace_existing: true })
    }
  }
  return (await welcomePayload<{ data: { id: string } }>(response)).data
}

export function catalogPrice(model: TokenPlanCatalogModel | undefined, sku: 'input_tokens' | 'output_tokens') {
  const rates = model?.pricing?.state === 'known' ? model.pricing.rates : undefined
  const matching = rates?.filter(rate => rate.currency.toUpperCase() === 'USD' && rate.sku === sku)
  return matching?.length === 1 && matching[0].prompt_tokens_min === null && matching[0].prompt_tokens_max === null
    ? matching[0].per_million : null
}

async function discoverModels(credentialId: string | null | undefined, signal: AbortSignal, refresh = false): Promise<WelcomeModel[]> {
  const query = new URLSearchParams()
  if (credentialId) query.set('credential_id', credentialId)
  if (refresh) query.set('refresh', 'true')
  const discovered = await data<DiscoveredModel[]>(`/api/user/available-models${query.size ? `?${query}` : ''}`, signal)
  if (!discovered.length) return []
  const capabilities = await getAiRuntimeCapabilities(signal).catch(() => undefined)
  signal.throwIfAborted()
  const catalog = new Map(capabilities?.data.providers.flatMap(provider =>
    (provider.catalog_models ?? []).flatMap(model => model.selection_model ? [[model.selection_model, model] as const] : [])
  ))
  const models = new Map<string, WelcomeModel>()
  for (const model of discovered) {
    if (!model.selection_model || models.has(model.selection_model)) continue
    const catalogModel = catalog.get(model.selection_model)
    const supported = (catalogModel?.thinking_controls?.effort_levels ?? model.effort_levels ?? [])
      .filter((effort): effort is WelcomeEffort => effortLevels.has(effort))
    models.set(model.selection_model, {
      id: model.selection_model,
      label: catalogModel?.label || model.name || model.id,
      providerLabel: catalogModel?.provider_label ?? model.provider ?? model.chat_provider ?? '',
      inputPricePerMillionUsd: catalogPrice(catalogModel, 'input_tokens'),
      outputPricePerMillionUsd: catalogPrice(catalogModel, 'output_tokens'),
      supportedEfforts: supported,
      recommendedEffort: supported.includes('medium') ? 'medium' :
        supported.find(effort => effort === (catalogModel?.thinking_controls?.effort_default ?? model.effort_default)),
    })
  }
  return [...models.values()]
}

function nextStep(
  progress: SaasProgress, ready: boolean, models: WelcomeModel[], editingConnection: boolean, status: WelcomeState['status'],
): WelcomeStep {
  if (ready) return nextOnboardingStep(welcomeFlow(progress.flow), progress.decisions ?? {}, progress.can_manage_models === true)
  if (progress.status === 'completed') return 'complete'
  if (!progress.name_saved) return 'name'
  // A member never chooses. Only a workspace without any model keeps the card that names the admin.
  if (progress.can_manage_models !== true) return status === 'ask-admin' && !models.length ? 'connect-model' : 'greeting'
  return !editingConnection && (models.length || progress.credential_id) ? 'select-model' : 'connect-model'
}

/** "Continue setup" offers the skipped steps again, once. A reload then keeps what was skipped since. */
async function reopenOnRequest(signal: AbortSignal): Promise<Partial<SaasProgress>> {
  const url = new URL(window.location.href)
  if (url.searchParams.get(WELCOME_RESUME_PARAM) !== '1') return {}
  const reopened = await updateSaasWelcome(signal, { reopen_skipped: true })
  url.searchParams.delete(WELCOME_RESUME_PARAM)
  window.history.replaceState(window.history.state, '', url)
  return reopened
}

function unknownCostModel(id: string): WelcomeModel {
  return { id, label: '', providerLabel: '', inputPricePerMillionUsd: null, outputPricePerMillionUsd: null, supportedEfforts: [] }
}

async function sharedModelCosts(
  access: SaasProgress,
  backgroundModels: readonly WelcomeModel[] | undefined,
  decision: Awaited<ReturnType<typeof readWelcomeDecisionModel>> | undefined,
  signal: AbortSignal,
): Promise<WelcomeState['costModels']> {
  const configured = [access.main_model, access.background_model].filter(Boolean)
  const catalog = configured.some(id => !backgroundModels?.some(model => model.id === id))
    ? await getAiRuntimeCapabilities(signal).then(response => response.data).catch(() => undefined)
    : undefined
  signal.throwIfAborted()
  function modelCosts(id: string): WelcomeModel {
    const known = backgroundModels?.find(model => model.id === id)
    if (known) return known
    const entry = catalog?.providers.flatMap(provider => provider.catalog_models ?? []).find(model => model.selection_model === id)
    return {
      ...unknownCostModel(id), label: entry?.label ?? id, providerLabel: entry?.provider_label ?? '',
      inputPricePerMillionUsd: catalogPrice(entry, 'input_tokens'),
      outputPricePerMillionUsd: catalogPrice(entry, 'output_tokens'),
    }
  }
  return {
    main: access.main_model ? modelCosts(access.main_model) : unknownCostModel('main'),
    ...(access.background_model ? { background: modelCosts(access.background_model) }
      : access.decisions?.background_model === 'accepted' ? { background: unknownCostModel('background') } : {}),
    ...(decision?.effective_model ? { decision: decision.effective_model }
      : access.decisions?.decision_model === 'accepted' ? { decision: unknownCostModel('decision') } : {}),
  }
}

export function createSaasWelcomeCapability(): WelcomeEntryCapability {
  let editingConnection = false
  let preferredReceiptProvider: WelcomeConnection | undefined
  /** The line for what the provider form connected stays in the conversation for this visit. */
  let connected: NonNullable<WelcomeState['connections']>['connected']

  async function load(signal: AbortSignal, refreshModels = false): Promise<WelcomeSnapshot> {
    let access = await data<SaasProgress>(statePath, signal)
    signal.throwIfAborted()
    const locale = resolveWelcomeLocale(access.onboarding_locale)
    if (!access.eligible) return { access, state: { step: 'name', locale, turns: [], canLeave: false } }
    access = { ...access, ...await reopenOnRequest(signal) }
    // The name question needs nothing else. Everything further is read at the step that shows it.
    if (!access.name_saved && access.status !== 'completed') {
      return { access, state: {
        flow: welcomeFlow(access.flow).id, isAdmin: access.can_manage_models === true,
        step: 'name', locale, turns: [], canLeave: false,
      } }
    }
    const [profile, turns] = await Promise.all([
      data<{ full_name?: string; avatar_url?: string }>('/api/user/profile', signal),
      access.thread_id ? readWelcomeTurns(access.thread_id, signal) : Promise.resolve([]),
    ])
    const ready = access.first_answer_ready === true
    const flow = welcomeFlow(access.flow)
    const isAdmin = access.can_manage_models === true
    let models: WelcomeModel[] = []
    let recommendedModelId: string | undefined
    let providers: AvailableProvider[] = []
    let budget: Awaited<ReturnType<typeof getAIBudgetPolicy>> | undefined
    let status: WelcomeSnapshot['state']['status']
    let problem: WelcomeState['problem']
    let greetingModel: WelcomeState['greetingModel']
    if (access.name_saved && !ready && access.status !== 'completed') {
      const [modelResult, budgetResult, providerResult] = await Promise.allSettled([
        isAdmin && access.credential_id
          ? discoverModels(access.credential_id, signal, refreshModels)
            .then(choices => ({ choices, recommendedModelId: choices[0]?.id, effective: undefined }))
          : readSelectableWorkspaceModels(signal),
        // Budget and providers are on the admin's cards only.
        isAdmin ? getAIBudgetPolicy(signal) : Promise.resolve(undefined),
        isAdmin ? data<AvailableProvider[]>('/api/user/supported-providers', signal) : Promise.resolve([]),
      ])
      signal.throwIfAborted()
      if (modelResult.status === 'fulfilled') ({ choices: models, recommendedModelId } = modelResult.value)
      if (budgetResult.status === 'fulfilled') budget = budgetResult.value
      if (providerResult.status === 'fulfilled') providers = providerResult.value
      const effective = modelResult.status === 'fulfilled' ? modelResult.value.effective : undefined
      const unavailable = modelResult.status === 'rejected' && modelResult.reason?.message === 'CHAT_MODEL_UNAVAILABLE'
      if (!isAdmin && modelResult.status === 'fulfilled') {
        if (effective && models.some(model => model.id === effective.model)) {
          greetingModel = { id: effective.model, effort: effective.effort }
        } else status = 'ask-admin'
      } else if (!isAdmin && unavailable) status = 'ask-admin'
      else if (modelResult.status === 'rejected' || access.credential_id && !models.length) {
        status = 'model-not-ready'
        problem = modelResult.status === 'rejected' ? welcomeProblem(modelResult.reason) : 'incomplete-models'
      }
    }

    // The model lines are a courtesy around the greeting: without an answer from Core they are left out.
    let answersWith: WelcomeState['answersWith']
    let connectedModel: WelcomeState['connectedModel']
    const answerId = access.first_answer_message_id
    if (ready && answerId) {
      const workspace = await readSelectableWorkspaceModels(signal).catch(() => undefined)
      signal.throwIfAborted()
      const label = (id: string | null | undefined) => workspace?.choices.find(model => model.id === id)?.label
      if (isAdmin) {
        // The model the setup conversation ran on; a self-hosted handover can leave that to the workspace.
        const chosen = label(access.main_model ?? (flow.id === 'foss' ? workspace?.recommendedModelId : undefined))
        if (chosen) connectedModel = { label: chosen, beforeTurnId: answerId }
      } else {
        const current = label(workspace?.recommendedModelId)
        if (workspace && current) answersWith = { afterTurnId: answerId, model: current, canChange: workspace.choices.length > 1 }
      }
    }

    const next = () => nextStep(access, ready, models, editingConnection, status)
    const remember = async (decisions: OnboardingDecisionMap) => {
      access = { ...access, ...await updateSaasWelcome(signal, { decisions }) }
    }
    const first = next()
    // This question is optional: a silent provider must not close the whole setup.
    const readBackground = () => discoverModels(undefined, signal).catch(error => {
      signal.throwIfAborted()
      if (error instanceof Error) return []
      throw error
    })
    // `cards: false` leaves out the reads for the connection and photo cards: they are the slowest.
    const snapshot = async (cards: boolean): Promise<WelcomeSnapshot> => {
      let step = first
      // A receipt outlives the step that produced it, so the person sees what was connected.
      let receipt: WelcomeState['connections']
      if (cards && step === 'connections') {
        receipt = (await readWelcomeFollowup(step, access, signal, readBackground, preferredReceiptProvider)).connections
        if (receipt && [receipt.mailbox, receipt.calendar].every(state => state === 'connected' || state === 'syncing')) {
          await remember({ connections: 'accepted' })
          step = next()
        }
      }
      const decision = step === 'decision-model' || step === 'background-model'
        ? await readWelcomeDecisionModel(signal).catch(() => undefined) : undefined
      signal.throwIfAborted()
      if (step === 'decision-model' && decision?.configured) {
        await remember({ decision_model: 'accepted' })
        step = next()
      }
      const followup: Partial<WelcomeState> = {
        ...ready && cards && step !== 'connections'
          ? await readWelcomeFollowup(step, access, signal, readBackground, preferredReceiptProvider, decision) : {},
        // Known without a read, so that no earlier line appears after the card.
        ...cards ? {} : { backgroundModelSaved: access.decisions?.background_model === 'accepted' },
        ...connected && step !== 'connections'
          ? { connections: { available: [], mailbox: 'connected' as const, calendar: 'connected' as const, ...receipt, connected } }
          : receipt ? { connections: receipt } : {},
      }
      // Later steps follow the website exchange, so their card belongs below it.
      const steps: readonly WelcomeStep[] = [...onboardingSteps(flow, isAdmin), 'complete']
      const afterWebsite = ready && steps.indexOf(step) > steps.indexOf('website')
      const costModels = step === 'background-model' || step === 'decision-model'
        ? await sharedModelCosts(access, followup.backgroundModels, decision, signal) : undefined
      return {
        access,
        state: {
          flow: flow.id, isAdmin, step, locale, turns, status, problem, greetingModel, answersWith, connectedModel,
          cardLoading: !cards,
          canLeave: ready || status === 'ask-admin' || step === 'complete',
          name: profile.full_name ?? undefined,
          avatarUrl: profile.avatar_url ?? undefined,
          cardAfterTurnId: (afterWebsite ? turns.at(-1)?.id : access.first_answer_message_id) ?? undefined,
          websiteAskedAfterTurnId: afterWebsite && turns.at(-1)?.id !== access.first_answer_message_id ? access.first_answer_message_id ?? undefined : undefined,
          canRetryModelDiscovery: step === 'select-model' && models.length === 0,
          providers: status === 'ask-admin' ? [] : providers.map(provider => ({
            id: provider.value, label: provider.label, requiresKey: true,
            url: provider.value === 'openai' ? 'optional' : 'unsupported',
          } satisfies WelcomeProvider)).sort((a, b) => a.label.localeCompare(b.label, locale)),
          models, recommendedModelId,
          costModels,
          canEditBudget: Boolean(budget),
          budgetUsd: budget?.active.day ? String(Number(budget.active.day.limit_micros) / 1_000_000) : undefined,
          ...followup,
        },
      }
    }
    if (!ready || first !== 'connections' && first !== 'profile-photo') return snapshot(true)
    const quick = await snapshot(false)
    // A failed read shows at this step only; its card still offers "later".
    return { ...quick, rest: snapshot(true).catch(() => ({ ...quick, state: { ...quick.state, cardLoading: false } })) }
  }

  async function saveBudget(budgetUsd: string, signal: AbortSignal) {
    const policy = await getAIBudgetPolicy(signal).catch(error => {
      if (error instanceof AIUsageAccountingRequestError && error.status === 403) return undefined
      throw error
    })
    if (!policy) return
    const active = policy.active.day
    await changeAIBudgetPolicy({
      period: 'day', limitUsd: budgetUsd, mode: 'enforce',
      warningThresholdBps: active?.warning_threshold_bps ?? 8000,
    })
  }

  /** SARA's first real answer: the setup conversation, then an ordinary chat turn. */
  async function firstAnswer(access: SaasProgress, model: string, effort: string | undefined, signal: AbortSignal) {
    const prepared = await data<ConfirmedModel>(`${statePath}/confirm`, signal, 'POST', {
      model, effort, retry_of_turn_id: access.failed_first_turn_id || undefined,
    })
    if ('message_id' in prepared) await streamWelcomeTurn(prepared.thread_id, prepared.message_id, signal)
    else await sendWelcomeTurn(prepared.thread_id, prepared.message, signal)
    const confirmed = await load(signal)
    if (!(confirmed.access as SaasProgress).first_answer_ready) {
      return { ...confirmed, state: { ...confirmed.state, status: 'model-not-ready' as const } }
    }
    return confirmed
  }

  async function greet(snapshot: WelcomeSnapshot, signal: AbortSignal): Promise<WelcomeSnapshot> {
    const model = snapshot.state.greetingModel
    if (!model) return snapshot
    try {
      await data<SaasProgress>(`${statePath}/thread`, signal, 'POST', {})
      return await firstAnswer(snapshot.access as SaasProgress, model.id, model.effort ?? undefined, signal)
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      // Another tab was faster.
      if (code === 'ONBOARDING_FIRST_ANSWER_READY') return load(signal)
      if (code !== 'CHAT_MODEL_UNAVAILABLE' && code !== 'ONBOARDING_MODEL_UNAVAILABLE') throw error
      const current = await load(signal)
      return { ...current, state: { ...current.state, status: 'ask-admin' } }
    }
  }

  async function run(action: Exclude<WelcomeAction, { type: 'leave' }>, snapshot: WelcomeSnapshot, signal: AbortSignal): Promise<WelcomeSnapshot> {
    const access = snapshot.access as SaasProgress
    switch (action.type) {
      case 'set-name':
        await data('/api/user/profile', signal, 'PATCH', { full_name: action.name })
        await updateSaasWelcome(signal, { name_saved: true })
        break
      case 'set-locale':
        await updateSaasWelcome(signal, { onboarding_locale: action.locale })
        break
      case 'connect-main-model': {
        await saveBudget(action.budgetUsd, signal)
        const key = await saveModelKey(action, access.credential_id, signal)
        await updateSaasWelcome(signal, { credential_id: key.id })
        editingConnection = false
        break
      }
      case 'back-to-model-connection':
        editingConnection = true
        break
      case 'retry-model-discovery':
        return load(signal, true)
      case 'skip':
        await updateSaasWelcome(signal, { status: 'deferred', decisions: { [onboardingStepDecision[action.step]]: 'skipped' } })
        break
      case 'confirm-main-model': {
        await data<SaasProgress>(`${statePath}/thread`, signal, 'POST', {})
        if (snapshot.state.canEditBudget) await saveBudget(action.budgetUsd, signal)
        return firstAnswer(access, action.modelId, action.effort, signal)
      }
      case 'greet':
        return greet(action.again ? await load(signal) : snapshot, signal)
      default:
        if (!access.thread_id) throw new Error('WELCOME_STATE_UNAVAILABLE')
        await applyWelcomeFollowup(action, snapshot, access.thread_id, signal, async decisions => {
          await updateSaasWelcome(signal, { decisions })
        })
        if (action.type === 'provider-connected') {
          preferredReceiptProvider = action.provider
          connected = { provider: action.provider, parts: action.parts }
        }
    }
    return load(signal)
  }

  return {
    load,
    run,
    async leave(snapshot, signal) {
      const settled = snapshot.state.step === 'complete' && welcomeSettled(snapshot.access)
      await updateSaasWelcome(signal, { status: settled ? 'completed' : 'deferred' })
    },
  }
}
