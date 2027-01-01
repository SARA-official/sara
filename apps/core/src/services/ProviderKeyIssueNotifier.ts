import {
  classifyProviderKeyIssue,
  classifyProviderFailure,
  describeProviderFailure,
  providerOutageDedupeKey,
  describeProviderKeyIssue,
  PROVIDER_KEY_ISSUE_NOTIFY_REASONS,
  readProviderFailure,
  registerProviderFailureObserver,
  type ProviderFailureObservation,
} from '../ai-runtime/usage/providerKeyIssue'
import { describeLocalModelIncident, localModelNotice, localModelProblem, type LocalModelIncident } from '../ai-runtime/usage/localModelProblem'
import { notificationService, type NotificationOrigin } from './NotificationService'
import { getProviderBudgetSourceMessageId } from '../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { readTenantDailyAIBudget, type TenantDailyAIBudget } from '../ai-runtime/usage/budget/AIBudgetNotice'
import { getDatabase } from '../config/database'
import { buildChatModelSelection, parseChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'
import { FOSS_CUSTOM_MODEL_CATALOG, FOSS_CUSTOM_PROVIDER_TYPE, resolveFossProviderPolicy } from './FossLocalProviderPolicy'
import { ProviderEgressError } from './providerEgress'
import { findAIBudgetExceededError } from '../ai-runtime/usage/budget/errors'
import type { AICostBudgetKey } from '../ai-runtime/usage/budget/types'

/** Use the same sealed chat source as accounting, never caller text or display names. */
async function notificationSource(tenantId: string): Promise<{
  origin?: NotificationOrigin; source_message_id?: string
}> {
  const messageId = getProviderBudgetSourceMessageId(tenantId)
  if (!messageId) return {}
  const message = await getDatabase().selectFrom('chat_messages as message')
    .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
    .select('message.message_params')
    .where('thread.tenant_id', '=', tenantId).where('message.id', '=', messageId)
    .executeTakeFirst()
  if (!message) throw new Error('NOTIFICATION_SOURCE_MESSAGE_UNAVAILABLE')
  const origin = message.message_params?.origin
  return { source_message_id: messageId,
    ...(origin === 'acceptance' || origin === 'lane_test' ? { origin } : {}) }
}

/** A test outage must never take over a real owner's provider warning in the same window. */
function sourceDedupeKey(key: string, source: { origin?: NotificationOrigin }): string {
  return source.origin ? `${source.origin}:${key}` : key
}

function isTenantBudgetFailure(reason: string): reason is 'budget_unavailable' | 'price_unavailable' | 'budget_exhausted' {
  return reason === 'budget_unavailable' || reason === 'price_unavailable' || reason === 'budget_exhausted'
}

/** Exhaustion is daily; unavailable budget/pricing retains the existing short outage window. */
export function providerBudgetIssueDedupeKey(
  reason: 'budget_unavailable' | 'price_unavailable' | 'budget_exhausted',
  at: Date,
  budgetKey: AICostBudgetKey = 'ai-cost-total'
): string {
  return `${budgetKey === 'ai-cost-test' ? 'ai.test_budget_issue' : 'ai.budget_issue'}:${reason}:${reason === 'budget_exhausted'
    ? at.toISOString().slice(0, 10) : Math.floor(at.getTime() / 900_000)}`
}

export async function notifyTenantAIBudgetExceeded(input: {
  tenantId: string
  actorUserId: string | null
  budget: TenantDailyAIBudget | null
  budgetKey?: AICostBudgetKey
  at?: Date
}): Promise<void> {
  const source = await notificationSource(input.tenantId)
  const at = input.at ?? new Date()
  const budgetKey = input.budgetKey ?? input.budget?.budgetKey ?? 'ai-cost-total'
  const test = budgetKey === 'ai-cost-test'
  await notificationService.notifyProviderKeyIssue({
    tenantId: input.tenantId, actorUserId: input.actorUserId, credentialId: null,
    dedupeKey: providerBudgetIssueDedupeKey('budget_exhausted', at, budgetKey),
    oncePerTenantUtcDay: true, severity: 'error', presentation: 'tenant_budget_issue',
    metadata: { reason: 'budget_exhausted', code: 'AI_BUDGET_EXCEEDED', budget_key: budgetKey,
      ...(test ? { origin: 'acceptance' } : {}), ...source,
      utc_day: at.toISOString().slice(0, 10), ...(input.budget ?? {}) },
    text: ({ language }) => {
      const de = language === 'de'
      const number = new Intl.NumberFormat(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      const amounts = input.budget
        ? ` (${number.format(input.budget.used)} ${de ? 'von' : 'of'} ${number.format(input.budget.limit)} USD)` : ''
      return {
        title: de ? test ? 'Test-Tagesbudget für KI erreicht' : 'Tagesbudget für KI erreicht'
          : test ? 'Daily AI test budget reached' : 'Daily AI budget reached',
        body: de
          ? `${test ? 'Test-Tagesbudget' : 'Tagesbudget'} für KI erreicht${amounts}${input.budget ? '' : ' (Budgetstand gerade nicht verfügbar)'} — Einstellung unter Einstellungen › Arbeitsbereich. Die Beträge enthalten bereits angefallene und vorgemerkte Kosten; weitere Kosten können noch offen sein.`
          : `Daily AI ${test ? 'test ' : ''}budget reached${amounts}${input.budget ? '' : ' (budget figures currently unavailable)'} — settings at Settings › Workspace. Amounts include incurred and reserved costs; further costs may still be pending.`,
      }
    },
  })
}

const PROVIDER_LABEL: Readonly<Record<string, string>> = {
  google: 'Google',
  gemini: 'Google',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  zhipu: 'Zhipu',
  cohere: 'Cohere',
  jina: 'Jina',
  brave: 'Brave',
  serper: 'Serper',
}

/** Search credentials have their own settings owner; AI credentials keep the shared copy. */
function searchSettingsCopy(provider: string, language: 'de' | 'en', text: { title: string; body: string }) {
  const normalizedProvider = provider.trim().toLowerCase()
  if (normalizedProvider !== 'brave' && normalizedProvider !== 'serper') return text
  return { ...text, body: language === 'de'
    ? text.body.replace('Einstellungen › KI', 'Einstellungen › Suche').replace('Einstellungen → KI', 'Einstellungen → Suche')
    : text.body.replace('Settings › AI', 'Settings › Search').replace('Settings → AI', 'Settings → Search') }
}

/**
 * Decided 2026-10-08: a provider key that hits its quota, needs billing or is rejected raises
 * a notification, for every provider, model and workload. Runs after accounting has persisted the
 * failed attempt. Deduplicated per (tenant, recipient, provider, 15-minute UTC window).
 */
export async function notifyProviderKeyIssueFromFailure(
  observation: ProviderFailureObservation,
  now: () => Date = () => new Date()
): Promise<void> {
  const { httpStatus, detail } = await readProviderFailure(observation.error)
  if (observation.localModel) return notifyLocalModelIncident(observation, {
    problem: localModelProblem(observation.error, httpStatus, detail?.message), model: observation.model,
    workload: observation.workload, httpStatus, mode: observation.localModel.mode, fallback: observation.localModel.fallback }, now())
  const issue = classifyProviderKeyIssue({ httpStatus, detail })
  if (!issue || !PROVIDER_KEY_ISSUE_NOTIFY_REASONS.has(issue.reason)) {
    const failure = classifyProviderFailure(observation.error, observation.provider)
    if (!failure) return
    // A refused request is explained in that turn; it is not a provider outage in the bell.
    if (['data_inspection_failed', 'request_rejected'].includes(failure.reason)) return
    // Jev's optional chat judgment falls back locally on transient provider failures. Accounting and
    // caller diagnostics already retain the failed attempt; it is not an Owner-facing outage.
    if (observation.provider.trim().toLowerCase() === 'typesafe' &&
        ['chat.tool_intent_normalizer', 'chat.memory_write_judgment'].includes(observation.workload) &&
        ['connection', 'timeout', 'unavailable', 'rate_limit'].includes(failure.reason)) return
    const at = now()
    const tenantBudget = isTenantBudgetFailure(failure.reason)
    if (failure.reason === 'budget_exhausted') {
      const budgetKey = findAIBudgetExceededError(observation.error)?.budgetKey ?? 'ai-cost-total'
      const budget = await readTenantDailyAIBudget(getDatabase(), observation.tenantId, budgetKey)
        .catch(() => null)
      await notifyTenantAIBudgetExceeded({ tenantId: observation.tenantId,
        actorUserId: observation.actorUserId, budget, budgetKey, at })
      return
    }
    const source = await notificationSource(observation.tenantId)
    await notificationService.notifyProviderKeyIssue({
      tenantId: observation.tenantId, actorUserId: observation.actorUserId,
      credentialId: tenantBudget ? null : observation.credentialId,
      dedupeKey: sourceDedupeKey(tenantBudget
        ? providerBudgetIssueDedupeKey(failure.reason, at)
        : providerOutageDedupeKey(observation.provider, at), source),
      severity: 'error',
      presentation: tenantBudget ? 'tenant_budget_issue' : 'provider_key_issue',
      metadata: { provider: observation.provider.trim().toLowerCase(), model: observation.model,
        workload: observation.workload, reason: failure.reason, provider_status: httpStatus,
        observed_at: at.toISOString(), ...source },
      text: ({ language }) => searchSettingsCopy(observation.provider, language, describeProviderFailure(failure, language)),
    })
    return
  }

  const at = now()
  const availableAgainAt =
    issue.retryAfterMs !== null ? new Date(at.getTime() + issue.retryAfterMs) : null
  const provider = observation.provider.trim().toLowerCase()
  const providerLabel = PROVIDER_LABEL[provider] ?? observation.provider
  const source = await notificationSource(observation.tenantId)
  const created = await notificationService.notifyProviderKeyIssue({
    tenantId: observation.tenantId,
    actorUserId: observation.actorUserId,
    credentialId: observation.credentialId,
    dedupeKey: sourceDedupeKey(providerOutageDedupeKey(provider, at), source),
    severity: issue.reason === 'PROVIDER_QUOTA_EXHAUSTED' ? 'warning' : 'error',
    metadata: {
      provider,
      model: observation.model,
      workload: observation.workload,
      reason: issue.reason,
      provider_status: httpStatus,
      quota_metric: issue.quotaMetric,
      quota_limit: issue.quotaLimit,
      quota_free_tier: issue.freeTier,
      available_again_at: availableAgainAt?.toISOString() ?? null,
      observed_at: at.toISOString(),
      ...source,
    },
    text: ({ language, timeZone }) =>
      searchSettingsCopy(observation.provider, language, describeProviderKeyIssue({
        locale: language,
        provider: providerLabel,
        model: observation.model,
        issue,
        availableAgainAt,
        timeZone,
      })),
  })
  console.warn('[provider-key-issue] provider key cannot be served', {
    tenant_id: observation.tenantId,
    provider,
    model: observation.model,
    workload: observation.workload,
    reason: issue.reason,
    provider_status: httpStatus,
    quota_limit: issue.quotaLimit,
    notifications_created: created,
  })
}

/** Every failure of a model on the operator's own server ends here. No provider text ever speaks for it. */
async function notifyLocalModelIncident(observation: ProviderFailureObservation, incident: LocalModelIncident, at: Date): Promise<void> {
  const notice = localModelNotice(incident)
  if (!notice) return
  const source = await notificationSource(observation.tenantId)
  const { problem, httpStatus, fallback } = incident
  // A later success on that server ends an outage. It says nothing about what the model cannot do or where a
  // text went, so those notices carry no provider that a success could match. They stay until somebody reads them.
  const provider = incident.mode === 'custom' ? FOSS_CUSTOM_MODEL_CATALOG : observation.provider.trim().toLowerCase()
  const closes = !fallback && !['context', 'tools', 'images', 'format', 'refused'].includes(problem)
  await notificationService.notifyProviderKeyIssue({
    tenantId: observation.tenantId, actorUserId: observation.actorUserId, credentialId: observation.credentialId,
    dedupeKey: sourceDedupeKey(providerOutageDedupeKey(incident.mode === 'custom' ? 'custom model' : 'local model', at), source), severity: 'error',
    metadata: { provider: closes ? provider : 'local model', model: incident.model,
      workload: incident.workload, reason: notice.key ?? 'unavailable', local_model: true, local_problem: problem,
      ...(fallback ? { fallback_model: fallback.model, fallback_provider: fallback.endpoint === 'custom' ? FOSS_CUSTOM_MODEL_CATALOG : fallback.provider,
        fallback_answered: fallback.answered, fallback_delivered: fallback.delivered } : {}),
      provider_status: httpStatus ?? null, observed_at: at.toISOString(), ...source },
    text: ({ language }) => describeLocalModelIncident({ ...incident, locale: language }),
  })
}

/** A selection is gone. Tell the workspace when the reason is the release of its local model. */
export async function notifyEndedLocalModelRelease(input: {
  tenantId: string; actorUserId: string | null; selectionModel: string; workload: string
}): Promise<void> {
  const selected = parseChatModelSelection(input.selectionModel)
  if (!selected || process.env.SARA_DEPLOYMENT_MODE !== 'foss') return
  const rows = await getDatabase().selectFrom('tenant_api_keys').select(['id', 'base_url', 'auth_mode'])
    .where('tenant_id', '=', input.tenantId).where('is_active', '=', true)
    .where(eb => eb.or([eb('auth_mode', '=', 'none'), eb('provider_type', '=', FOSS_CUSTOM_PROVIDER_TYPE)])).execute()
  const row = rows.find(key => buildChatModelSelection({ ...selected, credentialId: key.id }).selectionModel === input.selectionModel)
  if (!row) return
  const mode = row.auth_mode === 'none' ? 'local' : 'custom'
  if (await resolveFossProviderPolicy(mode, input.tenantId, row.base_url).then(() => true, error => {
    if (error instanceof ProviderEgressError) return false
    throw error
  })) return
  await notifyLocalModelIncident({ tenantId: input.tenantId, actorUserId: input.actorUserId, credentialId: row.id,
    provider: selected.provider, model: selected.nativeModel, workload: input.workload, error: null },
  { problem: 'release_ended', mode, model: selected.nativeModel, workload: input.workload }, new Date())
}

/** Missing credentials fail before a provider attempt, but use the same tenant notification owner. */
export async function notifyMissingProviderCredential(input: {
  tenantId: string
  actorUserId: string | null
  provider: string
  model: string
  workload: string
}): Promise<void> {
  const source = await notificationSource(input.tenantId)
  const provider = input.provider.trim().toLowerCase()
  const providerLabel = PROVIDER_LABEL[provider] ?? input.provider
  const at = new Date()
  await notificationService.notifyProviderKeyIssue({
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    credentialId: null,
    dedupeKey: sourceDedupeKey(`provider.key_issue:${provider}:${input.model}:AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING:${at.toISOString().slice(0, 10)}`, source),
    severity: 'error',
    metadata: {
      provider, model: input.model, workload: input.workload,
      reason: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING', observed_at: at.toISOString(), ...source,
    },
    text: ({ language }) => language === 'en'
      ? {
          title: `${providerLabel}: provider credential missing`,
          body: `No active matching ${providerLabel} credential is configured for model "${input.model}". Add the provider credential in Settings.`,
        }
      : {
          title: `${providerLabel}: Anbieter-Zugang fehlt`,
          body: `Für das Modell "${input.model}" ist kein aktiver passender ${providerLabel}-Zugang eingerichtet. Ergänze den Anbieter-Zugang in den Einstellungen.`,
        },
  })
}

const missingModelNoticed = new Set<string>()

/**
 * A judgment had no model to ask, so the work it guards was left undone. Says so once: one open notice
 * per workspace, and one attempt per process and day, because a single chat turn can ask many of them.
 */
export async function notifyMissingJudgmentModel(input: {
  tenantId: string
  actorUserId: string | null
  workload: string
  /** The setting that has no model. The notice stays until an answer comes through it. */
  runtimeKey: string
  entryId: string
}): Promise<void> {
  const at = new Date()
  const key = `${input.tenantId}:${input.runtimeKey}:${at.toISOString().slice(0, 10)}`
  if (missingModelNoticed.has(key)) return
  missingModelNoticed.add(key)
  const path = `/automations?process=${input.entryId}`
  await notificationService.notifyProviderKeyIssue({
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    credentialId: null,
    dedupeKey: 'ai.model_missing', // The state key of this reason replaces it: one open notice.
    severity: 'warning',
    href: path,
    metadata: { provider: 'typesafe', workload: input.workload, runtime_key: input.runtimeKey, reason: 'AI_RUNTIME_MODEL_NOT_CONFIGURED',
      observed_at: at.toISOString(), ...(await notificationSource(input.tenantId)) },
    text: ({ language }) => language === 'en'
      ? {
          title: 'A model for judgments is missing',
          body: `SARA had to leave checks undone, for example which remembered statement is meant. A workspace admin can choose the model under Automations.`,
        }
      : {
          title: 'Für Urteile fehlt ein Modell',
          body: `SARA musste Prüfungen auslassen, zum Beispiel welche gemerkte Aussage gemeint ist. Ein Admin kann das Modell unter Automationen wählen.`,
        },
  })
}

/**
 * A background step on a model of the operator's own server that nothing repeats. The bell's wait for a
 * passing outage (confirm-before-bell) never ends for it: no further call of this step comes, and an answer
 * in the chat from the same server clears the held record. So it is said at once. Hosted providers keep the wait.
 */
export async function notifyGivenUpOwnServerStep(input: {
  tenantId: string; actorUserId: string; runId: string; workload: 'chat.memory_pass'
}): Promise<void> {
  if (process.env.SARA_DEPLOYMENT_MODE !== 'foss') return
  const last = await getDatabase().selectFrom('ai_provider_attempt as attempt')
    .innerJoin('ai_provider_attempt_outcome as outcome', join => join
      .onRef('outcome.tenant_id', '=', 'attempt.tenant_id').onRef('outcome.attempt_id', '=', 'attempt.id'))
    .innerJoin('tenant_api_keys as key', join => join
      .onRef('key.tenant_id', '=', 'attempt.tenant_id').onRef('key.id', '=', 'attempt.credential_id'))
    .select(['attempt.resolved_model', 'attempt.credential_id', 'outcome.terminal_status', 'key.auth_mode', 'key.provider_type'])
    .where('attempt.tenant_id', '=', input.tenantId).where('attempt.run_id', '=', input.runId)
    .where('attempt.workload', '=', input.workload)
    .orderBy('attempt.started_at', 'desc').limit(1).executeTakeFirst()
  // A model that answered did not fail here; the cause then lies elsewhere.
  if (!last || last.terminal_status === 'succeeded' || last.terminal_status === 'cancelled') return
  if (last.auth_mode !== 'none' && last.provider_type !== FOSS_CUSTOM_PROVIDER_TYPE) return
  const model = last.resolved_model
  const reason = `local_model:gave_up:${model}:${input.workload}`.toLowerCase()
  const source = await notificationSource(input.tenantId)
  await notificationService.notifyProviderKeyIssue({
    tenantId: input.tenantId, actorUserId: input.actorUserId, credentialId: last.credential_id,
    dedupeKey: sourceDedupeKey(reason, source), severity: 'error',
    // Not a provider key: a later answer to other work must not close this notice.
    metadata: { provider: 'local model', model, workload: input.workload, reason, local_model: true,
      observed_at: new Date().toISOString(), ...source },
    text: ({ language }) => language === 'en'
      ? { title: 'Notes from the chat: saving failed',
          body: `SARA could not finish saving notes from a chat with ${model} on your own model server, also on the last attempt, and does not try this step again. Please check that the model server is running and answers in time.` }
      : { title: 'Notizen aus dem Chat: Merken gescheitert',
          body: `SARA konnte das Merken aus einem Chat mit ${model} auf deinem Modellserver auch beim letzten Versuch nicht abschließen und versucht diesen Schritt nicht erneut. Bitte prüfe, ob der Modellserver läuft und rechtzeitig antwortet.` },
  })
}

/** Called once at Core startup. */
export function registerProviderKeyIssueNotifier(): void {
  registerProviderFailureObserver((observation) => notifyProviderKeyIssueFromFailure(observation))
}
