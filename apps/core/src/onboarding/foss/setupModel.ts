import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import { z } from 'zod'
import { getDatabase, type Database } from '../../config/database'
import { rebindResolvedProfileToModel } from '../../ai-runtime/gateway/adapterFeatureFlags'
import { ROUTE_BYPASSED_429_COOLDOWN } from '../../ai-runtime/gateway/providerRoute429Cooldown'
import { buildChatModelSelection, getCapabilityByModel, normalizeProviderKey } from '../../ai-runtime/capabilities'
import { resolveRuntimeProfile } from '../../ai-runtime/RuntimeProfileResolverFacade'
import { chatThinkingFields } from '../../ai-runtime/profiles/chatSettings'
import { AIBudgetPolicyEditError, AIBudgetPolicyEditService } from '../../ai-runtime/usage/budget/AIBudgetPolicyEditService'
import { findAIBudgetExceededError } from '../../ai-runtime/usage/budget/errors'
import { detectProviderName, discoverTenantKeyModels, getSupportedProviders, listTenantCatalogModels, modelDiscoveryFailure, type AIProvider, type TenantCatalogModel } from '../../services/ApiKeyService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { hydrateObservedModelCapability } from '../../services/ModelCapabilityService'
import { withProviderDiscoverySlot } from '../../services/ProviderDiscoveryLimiter'
import { assertProviderEgressEnvironmentAllowed, normalizeProviderUrl } from '../../services/providerEgress'
import { FOSS_LOCAL_PROVIDER_NAME, TenantApiKeyService } from '../../services/TenantApiKeyService'
import { hasLocalChatCapacity } from '../../routes/chat/chatSelectableModels'
import { FOSS_CUSTOM_PROVIDER_TYPE, resolveFossProviderPolicy } from '../../services/FossLocalProviderPolicy'
import { OperationError } from '../../utils/errors'
import { completeOnboardingGreeting, generateOnboardingGreeting, onboardingGreetingWorkload } from '../onboardingGreeting'
import type { FossSetupModelAction, FossSetupModelState } from './setupContracts'
import {
  beginFossSetupOperation,
  checkpointFossSetupOperation,
  finishFossSetupOperation,
  isFossWelcomeInstallation,
  setupUnavailable,
  type FossSetupGreetingRequest,
  type FossSetupModelState as StoredModel,
  type FossSetupProgress,
} from './setupSession'

type Db = Kysely<Database>
type Model = NonNullable<FossSetupModelState['models']>[number]
type ConnectModel = Extract<FossSetupModelAction, { type: 'connect-main-model' }>
type ConfirmModel = Extract<FossSetupModelAction, { type: 'confirm-main-model' }>

const effortSchema = z.enum(['auto', 'low', 'medium', 'high', 'max'])
const modelListSchema = z.array(z.object({
  id: z.string(),
  label: z.string(),
  providerLabel: z.string(),
  inputPricePerMillionUsd: z.number().nullable(),
  outputPricePerMillionUsd: z.number().nullable(),
  supportedEfforts: z.array(effortSchema),
  recommendedEffort: effortSchema.optional(),
  missing: z.object({ context: z.boolean(), output: z.boolean(), tools: z.boolean() }).optional(),
}))
const providers: NonNullable<FossSetupModelState['providers']> = [
  ...getSupportedProviders().filter(provider => provider.value !== 'typesafe').map(provider => ({
    id: provider.value, label: provider.label, url: 'optional' as const, requiresKey: true,
  })),
  { id: 'custom', label: 'Custom (OpenAI-compatible)', url: 'required' as const, requiresKey: true },
  { id: 'local', label: 'Local (OpenAI-compatible)', url: 'required' as const, requiresKey: false },
].sort((a, b) => a.label.localeCompare(b.label, 'en'))

function stateError(code: string, message: string, status = 400) {
  return new OperationError(message, code, status)
}

function budgetMicros(value: string) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) {
    throw stateError('FOSS_SETUP_BUDGET_INVALID', 'Enter a positive daily budget in USD.')
  }
  const [whole, fraction = ''] = value.split('.')
  const amount = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'))
  if (amount <= 0n || amount > 1_000_000_000_000_000n) {
    throw stateError('FOSS_SETUP_BUDGET_INVALID', 'Enter a daily budget within the supported USD range.')
  }
  return amount.toString()
}

async function setDailyBudget(db: Db, tenantId: string, amount: string) {
  const micros = budgetMicros(amount)
  const service = new AIBudgetPolicyEditService(() => db)
  const existing = (await service.read(tenantId)).active.day
  if (existing?.limit_micros === micros && existing.mode === 'enforce') return
  await service.supersede({ period: 'day', limitUsd: amount, warningThresholdBps: existing?.warning_threshold_bps ?? 8_000, mode: 'enforce' })
}

function price(record: TenantCatalogModel, sku: 'input_tokens' | 'output_tokens') {
  if (record.pricing.state !== 'known') return null
  const plainRate = record.pricing.rates.find(rate => rate.currency === 'USD' &&
    rate.sku === sku && rate.prompt_tokens_min === null && rate.prompt_tokens_max === null)
  return plainRate?.per_million ?? null
}

async function currentModels(db: Db, tenantId: string, credentialId: string) {
  return (await listTenantCatalogModels({ db, tenantId })).filter(row => row.credential_id === credentialId &&
    row.catalog_verified && row.chat_available && row.modality === 'text' && Boolean(row.selection_model) &&
    (!row.approved_endpoint_mode || hasLocalChatCapacity(row)))
}

function modelDTO(row: TenantCatalogModel): Model {
  const supportedEfforts = (row.thinking_controls.effort_levels ?? []).flatMap(effort => {
    const parsed = effortSchema.safeParse(effort)
    return parsed.success ? [parsed.data] : []
  })
  return {
    id: row.selection_model!, label: row.label, providerLabel: row.provider_label,
    inputPricePerMillionUsd: price(row, 'input_tokens'), outputPricePerMillionUsd: price(row, 'output_tokens'),
    supportedEfforts,
    recommendedEffort: supportedEfforts.find(effort => effort === row.thinking_controls.effort_default),
  }
}

/** Project only model picker data; credential IDs, installation identity and base URLs stay in Core. */
export async function readFossSetupModelState(_session: string, progress: FossSetupProgress): Promise<FossSetupModelState> {
  const state = progress.model
  const models = modelListSchema.safeParse(state?.models ?? [])
  if (!models.success) throw stateError('FOSS_SETUP_MODEL_NOT_READY', 'Saved model options are unavailable.', 409)
  return {
    phase: state?.credentialId && !state.editingConnection ? 'select-model' : 'connect-model',
    providers,
    models: state?.discoveryStatus === 'failed' ? [] : models.data,
    ...(state?.credentialId && !state.editingConnection && (state.discoveryStatus === 'failed' || !models.data.length)
      ? { status: 'model-not-ready', problem: state.discoveryProblem, canRetryModelDiscovery: true } : {}),
    ...(state?.greeting ? { greeting: { id: state.greeting.id, content: state.greeting.content } } : {}),
    budgetUsd: state?.budgetUsd,
    selectedProviderId: state?.providerId,
    selectedModelId: state?.modelId,
    recommendedModelId: models.data.find(m => !m.missing)?.id,
  }
}

function normalizeConnection(action: ConnectModel, previous: StoredModel | null) {
  const offered = providers.find(provider => provider.id === action.providerId)
  if (!offered) throw stateError('FOSS_SETUP_MODEL_UNAVAILABLE', 'This provider is unavailable for setup.')
  const keyless = offered.id === 'local'
  const custom = offered.id === 'custom'
  if (keyless && action.apiKey) throw stateError('FOSS_SETUP_KEY_NOT_APPLICABLE', 'This local endpoint does not use a key.')
  const providerType = (keyless ? 'openai' : offered.id) as AIProvider
  const baseUrl = action.baseUrl ?? (!action.apiKey && previous?.providerId === action.providerId ? previous.baseUrl : undefined)
  if (offered.url === 'required' && !baseUrl) throw stateError('FOSS_SETUP_BASE_URL_REQUIRED', 'Enter the endpoint URL.')
  const normalized = baseUrl ? normalizeProviderUrl(baseUrl) : null
  if (normalized && (!['https:', 'http:'].includes(normalized.protocol) || normalized.search)) {
    throw stateError('FOSS_SETUP_BASE_URL_INVALID', 'Enter a valid HTTP or HTTPS provider base URL.')
  }
  if (!keyless && !custom && providerType === 'openai' && normalized && !normalizeProviderKey(detectProviderName(normalized.href, providerType))) {
    throw stateError('FOSS_SETUP_CUSTOM_ENDPOINT_UNSUPPORTED', 'This endpoint has no supported chat binding.')
  }
  return { keyless, custom, providerType: custom ? FOSS_CUSTOM_PROVIDER_TYPE : providerType,
    baseUrl: normalized?.href.replace(/\/+$/, ''), apiKey: action.apiKey?.trim() }
}

type ModelOperation = {
  db: Db
  session: string
  generation: number
  progress: FossSetupProgress
}

async function connectMainModel(operation: ModelOperation, action: ConnectModel) {
  const { db, session, generation, progress } = operation
  const { model: previous, tenantId, technicalUserId } = progress
  const { keyless, custom, providerType, baseUrl, apiKey } = normalizeConnection(action, previous)
  const providerName = keyless ? FOSS_LOCAL_PROVIDER_NAME : `foss-setup-${action.providerId}`
  if (keyless || custom) {
    try { await resolveFossProviderPolicy(custom ? 'custom' : 'local', tenantId, baseUrl) }
    catch { throw stateError(keyless ? 'FOSS_SETUP_LOCAL_ENDPOINT_NOT_APPROVED' : 'FOSS_SETUP_CUSTOM_ENDPOINT_NOT_APPROVED',
      'This provider endpoint is outside the operator-approved workspace policy.', 403) }
  }
  const state = await db.transaction().execute(async transaction => {
    await checkpointFossSetupOperation(transaction, session, generation)
    const keyService = new TenantApiKeyService(transaction)
    const existing = await transaction.selectFrom('tenant_api_keys').select(['id', 'is_active', 'base_url', 'created_by', 'auth_mode', 'provider_type'])
      .where('tenant_id', '=', tenantId).where('provider_name', '=', providerName).executeTakeFirst()
    if (existing && existing.created_by !== technicalUserId) {
      throw stateError('FOSS_SETUP_CREDENTIAL_CONFLICT', 'The installation credential already belongs to another account.', 409)
    }
    if (!keyless && !apiKey && (!existing?.is_active || previous?.providerId !== action.providerId || (existing.base_url ?? undefined) !== baseUrl)) {
      throw stateError('FOSS_SETUP_KEY_REQUIRED', 'This provider requires an API key.')
    }
    if (apiKey && apiKey.length < 10) throw stateError('FOSS_SETUP_KEY_INVALID', 'Enter a valid API key.')
    await setDailyBudget(transaction, tenantId, action.budgetUsd)
    const unchanged = Boolean(existing?.is_active && existing.provider_type === providerType && existing.auth_mode === (keyless ? 'none' : 'api_key') &&
      (existing.base_url ?? undefined) === baseUrl &&
      (!apiKey || (await keyService.getTenantApiKey(tenantId, existing.id)).apiKey === apiKey))
    const credentialId = unchanged && existing ? existing.id : keyless
      ? (await keyService.saveFossLocalProvider({ tenantId, actorId: technicalUserId, baseUrl: baseUrl! })).id
      : (await keyService.createOrReplaceTenantApiKey({
          tenantId, actorId: technicalUserId, providerType, providerName, apiKey: apiKey!, baseUrl,
        })).id
    const next: StoredModel = {
      providerId: action.providerId, credentialId, budgetUsd: action.budgetUsd, baseUrl,
      models: unchanged && previous?.credentialId === credentialId ? previous.models : [],
      discoveryStatus: unchanged && previous?.credentialId === credentialId ? previous.discoveryStatus : 'pending',
      editingConnection: false,
      greetingRequests: previous?.greetingRequests,
    }
    await checkpointFossSetupOperation(transaction, session, generation, { model: next })
    return next
  })
  if (state.models?.length && state.discoveryStatus !== 'failed') return
  await discoverSavedModel(operation, state)
}

async function discoverSavedModel(operation: ModelOperation, state: StoredModel | null) {
  const { db, session, generation, progress: { tenantId, technicalUserId } } = operation
  const credentialId = state?.credentialId
  if (!state || !credentialId || state.editingConnection) {
    throw stateError('FOSS_SETUP_MODEL_NOT_READY', 'A saved model connection is required.', 409)
  }
  await checkpointFossSetupOperation(db, session, generation, { model: { ...state, discoveryStatus: 'pending', discoveryProblem: undefined } })
  let models: Model[]
  let listed = 0
  try {
    const discovered = await withProviderDiscoverySlot(tenantId, () => discoverTenantKeyModels({
      tenantId, credentialId, actorUserId: technicalUserId, db, probeCapabilities: false,
    }))
    listed = discovered.length
    models = (await currentModels(db, tenantId, credentialId)).map(modelDTO)
    if (state.providerId === 'local' || state.providerId === 'custom') {
      const ready = new Set(models.map(m => m.id))
      for (const row of discovered) {
        if (!['text', 'unknown'].includes(row.modality) || row.model_capabilities.tools.value === false) continue
        const id = buildChatModelSelection({ credentialId, provider: 'openai',
          protocol: 'openai_chat_completions', nativeModel: row.id }).selectionModel
        if (ready.has(id)) continue
        models.push({ id, label: row.name, providerLabel: providers.find(p => p.id === state.providerId)!.label,
          inputPricePerMillionUsd: null, outputPricePerMillionUsd: null, supportedEfforts: [],
          missing: { context: row.model_capabilities.context_window.value === 'unknown',
            output: !row.max_output_tokens, tools: row.model_capabilities.tools.value !== true } })
      }
    }
  } catch (error) {
    const failure = modelDiscoveryFailure(error)
    await checkpointFossSetupOperation(db, session, generation, { model: {
      ...state, discoveryStatus: 'failed', discoveryProblem: failure === 'key_rejected' ? 'key' : failure,
    } })
    return
  }
  await checkpointFossSetupOperation(db, session, generation, { model: {
    ...state, models, discoveryStatus: models.length ? 'ready' : 'failed',
    // The provider answered, but no model states what a chat needs (tools, context and output size).
    discoveryProblem: listed && !models.length ? 'incomplete-models' : undefined,
  } })
}

async function greetingRequestId(operation: ModelOperation, previous?: FossSetupGreetingRequest) {
  if (!previous || previous.invalidResponse) return randomUUID()
  const { db, progress } = operation
  const attempts = await db.selectFrom('ai_provider_attempt as attempt')
    .leftJoin('ai_provider_attempt_outcome as outcome', join => join
      .onRef('outcome.attempt_id', '=', 'attempt.id').onRef('outcome.tenant_id', '=', 'attempt.tenant_id'))
    .select(['outcome.terminal_status', 'outcome.http_status', 'outcome.error_code'])
    .where('attempt.tenant_id', '=', progress.tenantId)
    .where('attempt.actor_user_id', '=', progress.technicalUserId)
    .where('attempt.logical_request_id', '=', previous.id).execute()

  // The dispatcher journals before transport and refuses a repeat of the same key.
  // Reuse a reserved request if it never entered that ledger, including a restart
  // between the setup checkpoint and the dispatcher.
  if (!attempts.length) return previous.id
  const confirmedFailed = attempts.every(attempt =>
    attempt.error_code === 'PROVIDER_CANCELLED_BEFORE_TRANSPORT' ||
    (attempt.terminal_status === 'failed' && (
      attempt.error_code === 'PROVIDER_EMPTY_COMPLETION' ||
      attempt.error_code === 'PROVIDER_TRANSPORT_NOT_STARTED' ||
      attempt.error_code === ROUTE_BYPASSED_429_COOLDOWN ||
      (attempt.http_status !== null && attempt.http_status >= 400 && attempt.http_status !== 408)
    )))
  if (confirmedFailed) return randomUUID()
  throw stateError('FOSS_SETUP_GREETING_UNCONFIRMED', 'The previous model request may have been delivered. Its result has not been recovered.', 409)
}

async function confirmMainModel(operation: ModelOperation, action: ConfirmModel) {
  const { db, session, generation, progress } = operation
  const { tenantId, technicalUserId, locale, name, model } = progress
  if (model?.greeting) return
  if (!name || !model?.credentialId || model.editingConnection || model.discoveryStatus === 'failed') {
    throw stateError('FOSS_SETUP_MODEL_NOT_READY', 'Connect a model before confirming it.', 409)
  }
  const offered = modelListSchema.parse(model.models ?? []).find(m => m.id === action.modelId)
  if (offered?.missing) {
    const credentialId = model.credentialId
    await withProviderDiscoverySlot(tenantId, () => discoverTenantKeyModels({
      tenantId, credentialId, actorUserId: technicalUserId, db, probeCapabilities: false, setupSelection: action,
    }))
  }
  const selected = (await currentModels(db, tenantId, model.credentialId))
    .find(row => row.selection_model === action.modelId)
  const capability = selected?.selection_model ? getCapabilityByModel(selected.selection_model) : null
  if (!selected || !capability) throw stateError('FOSS_SETUP_MODEL_UNAVAILABLE', 'The selected model is not available for this connection.', 409)
  if (action.effort && !modelDTO(selected).supportedEfforts.includes(action.effort)) {
    throw stateError('FOSS_SETUP_EFFORT_UNAVAILABLE', 'This thinking level is unavailable for the selected model.')
  }
  // Keep the unresolved attempt for each verified selection, even if the
  // operator switches to another credential or model and later switches back.
  const previous = model.greetingRequests?.find(request => request.selection === action.modelId)
  const otherRequests = (model.greetingRequests ?? []).filter(request => request.selection !== action.modelId)
  const requestId = await greetingRequestId(operation, previous)
  const request = { id: requestId, selection: action.modelId }

  const [workspaceProfile, observed] = await Promise.all([
    resolveRuntimeProfile({ tenantId, userId: technicalUserId, runtimeKey: onboardingGreetingWorkload.runtime_key }),
    hydrateObservedModelCapability({ tenantId, provider: selected.catalog_provider, nativeModel: selected.id, capability }, db),
  ])
  const bound = rebindResolvedProfileToModel({ profile: workspaceProfile, model: action.modelId, capability: observed.capability })
  if (!bound) throw stateError('FOSS_SETUP_MODEL_UNAVAILABLE', 'The selected model could not be bound to the runtime.', 409)
  if (action.effort) bound.profile = { ...bound.profile, ...chatThinkingFields({
    fields: bound.profile, capability: bound.capability, thinking: 'on', effort: action.effort,
  }) }
  await setDailyBudget(db, tenantId, action.budgetUsd)
  const pending = { ...model, modelId: action.modelId, effort: action.effort, budgetUsd: action.budgetUsd,
    greetingRequests: [...otherRequests, request] }
  await checkpointFossSetupOperation(db, session, generation, { model: pending })
  await generateOnboardingGreeting({
    tenantId, userId: technicalUserId, requestId, locale, name, mode: 'foss',
    resolved_profile: bound,
    onSerializedRequest: async () => { await checkpointFossSetupOperation(db, session, generation) },
    on_response_ready: async response => {
      const content = completeOnboardingGreeting(response)
      if (!content) {
        await checkpointFossSetupOperation(db, session, generation, { model: {
          ...pending, greetingRequests: [...otherRequests, { ...request, invalidResponse: true }],
        } })
        throw stateError('FOSS_SETUP_GREETING_UNAVAILABLE', 'The model did not return a complete greeting.', 503)
      }
      await checkpointFossSetupOperation(db, session, generation, { model: {
        ...pending, greeting: { id: requestId, role: 'assistant', content, language: locale },
      } })
    },
  })
}

/** Every operation derives both tenant and technical actor from the authorized installation lease. */
export async function applyFossSetupModelAction(session: string, action: FossSetupModelAction): Promise<void> {
  if (!isFossWelcomeInstallation()) throw setupUnavailable()
  const db = getDatabase()
  const { generation, progress } = await beginFossSetupOperation(db, session, 'model')
  const operation = { db, session, generation, progress }
  let actionFailed = false
  try {
    if (progress.owner) throw stateError('FOSS_SETUP_OWNER_PENDING', 'Continue creating the account.', 409)
    if (!progress.name) throw stateError('FOSS_SETUP_NAME_REQUIRED', 'Enter your name before connecting a model.', 409)
    if (progress.model?.greeting) return
    if (action.type === 'back-to-model-connection') {
      if (progress.model) await checkpointFossSetupOperation(db, session, generation, {
        model: { ...progress.model, editingConnection: true },
      })
      return
    }
    assertProviderEgressEnvironmentAllowed()
    await runWithDatabaseTenantContext({
      tenantId: progress.tenantId, userId: progress.technicalUserId, tenantRole: 'admin', isPlatformAdmin: false,
    }, () => action.type === 'connect-main-model' ? connectMainModel(operation, action) :
      action.type === 'retry-model-discovery' ? discoverSavedModel(operation, progress.model) :
        confirmMainModel(operation, action))
  } catch (error) {
    actionFailed = true
    if (error instanceof OperationError) throw error
    if (error instanceof AIBudgetPolicyEditError) throw stateError(error.code, 'The daily budget could not be saved.', error.statusCode)
    const budget = findAIBudgetExceededError(error)
    if (budget) throw stateError(budget.code, 'The model could not run within the workspace budget.', budget.statusCode)
    throw stateError('FOSS_SETUP_MODEL_UNAVAILABLE', 'The model could not answer. Check the connection and try again.', 503)
  } finally {
    if (actionFailed) await finishFossSetupOperation(db, session, generation).catch(() => undefined)
    else await finishFossSetupOperation(db, session, generation)
  }
}
