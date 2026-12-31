'use client'

import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayTime } from '@/i18n/formats'
import type { ChatAnsweredBy } from '@sara/contracts'

/**
 * The work timeline (6C.2).
 *
 * Everything here is driven by `status_key`, `phase` and `state` off the runtime-event view model.
 * Nothing reads a sentence to decide whether a run is alive, whether a step finished, or whether a
 * retry may be offered:
 *
 * - the step's word comes from `statusTranslationKey`, the frozen status vocabulary;
 * - the icon comes from `phase`;
 * - the detail rows come from `params`, filtered through the canon's closed label vocabulary;
 * - the backend's `presentation_scope` is the sole authority for whether an event belongs in the
 *   main timeline; missing or legacy scope stays in debug;
 * - raw runtime/provider detail is available only in the collapsed debug disclosure;
 * - liveness comes from `ChatRuntimeActivity`, so a run that has said nothing for the defined
 *   interval reports a stalled state instead of spinning for ever;
 * - the retry button exists only when the caller passed a callback, and the caller only has one
 *   when the backend marked the failed event retryable.
 *
 * Steps are ordered by each event's own sequence, never by arrival, and one detail panel is open at
 * a time.
 */

import { useId, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { Button, SaraIcon, type IconName } from '@/design-system'
import type { ChatRunDetails } from '@/lib/api/chat-run-details'
import { RunSourceReferences } from './RunSourceReferences'
import { ContextUsageDetails, CompactionDetails } from './ContextUsage'
import { KnowledgeReceiptDetails, knowledgeReceiptEntries } from './KnowledgeReceipt'

import {
  collapseRuntimeEvents,
  orderRuntimeEvents,
  type ChatRuntimeActivity,
  type ChatRuntimeEventView,
} from '../../model/runtime-event'
import {
  chatToolDisplayKey,
  workStepDetailRows,
  workStepHeadline,
  type WorkStepDetailRow,
  type WorkStepHeadline,
} from './view-models'
import styles from './WorkTimeline.module.css'

const PHASE_ICON: Readonly<Record<string, IconName>> = {
  started: 'status.pending',
  running: 'status.running',
  completed: 'action.approve',
  errored: 'status.warning',
}

/* -------------------------------------------------------------------------------------------- */
/* Headline rendering                                                                             */
/* -------------------------------------------------------------------------------------------- */

export interface RenderedHeadline {
  /** What the step is. Translated when the runtime named a catalogue key, verbatim otherwise. */
  name: string
  /** Whether `name` is an untranslated runtime identifier, so the row can mark it as one. */
  isIdentifier: boolean
  /** The frozen status word. */
  status: string | null
  /** The translated failure reason, or null. */
  reason: string | null
  /** Whether trying again can help. Only meaningful beside a reason. */
  retryable: boolean
}

/**
 * Turns a headline into the two or three strings a row prints.
 *
 * Every branch resolves a key through a catalogue or passes an identifier through untouched. The
 * one thing this never does is build a sentence out of fragments: the row's own template lives in
 * `timeline.stepLine`, and the reason line is one catalogue message.
 */
export function useRenderWorkHeadline(): (
  headline: WorkStepHeadline,
  sequence: number
) => RenderedHeadline {
  const t = useTranslations()
  const tChat = useTranslations('chat')

  return (headline, sequence) => {
    if (headline.materialToolFailure) {
      const failure = headline.materialToolFailure
      const duration =
        failure.durationMs === null
          ? tChat('timeline.toolFailure.unknownDuration')
          : failure.durationMs < 1_000
            ? tChat('timeline.toolFailure.durationMs', { duration: failure.durationMs })
            : tChat('timeline.toolFailure.durationSeconds', {
                duration: failure.durationMs / 1_000,
              })
      const errorClass = /^\d{5}$/u.test(failure.errorClass)
        ? `SQLSTATE ${failure.errorClass}`
        : failure.errorClass
      const lineKey =
        failure.recoveryAction === 'fallback_succeeded'
          ? 'timeline.toolFailure.usedFallback'
          : failure.recoveryAction === 'fallback_attempted'
            ? 'timeline.toolFailure.triedFallback'
            : 'timeline.toolFailure.noFallback'
      return {
        name: tChat(lineKey, {
          capability: failure.capabilityId,
          duration,
          errorClass,
          fallback: failure.fallbackCapabilityId ?? '',
        }),
        isIdentifier: false,
        status: null,
        reason: null,
        retryable: headline.retryable,
      }
    }
    const identifier = headline.identifier
    const translated = headline.displayKey && t.has(headline.displayKey) ? t(headline.displayKey) : null
    const activity = translated && translated !== headline.displayKey
      ? translated : (identifier ?? tChat('timeline.working'))
    return {
      name: headline.sourceName ? tChat('timeline.sourceStep', { activity, source: headline.sourceName }) : activity,
      isIdentifier: !headline.displayKey && identifier !== null,
      status: headline.statusTranslationKey ? t(headline.statusTranslationKey) : null,
      reason: headline.reasonKey ? t(headline.reasonKey) : null,
      retryable: headline.retryable,
    }
  }
}

/* -------------------------------------------------------------------------------------------- */
/* Debug detail                                                                                   */
/* -------------------------------------------------------------------------------------------- */

/**
 * Sanitized runtime text, visibly marked as backend English. This component is used only inside the
 * collapsed debug disclosure.
 */
function DebugRuntimeText({ text }: { text: string }) {
  return (
    <code className={styles.debugRuntimeText} lang="en">
      {text}
    </code>
  )
}

export interface RunDetailsProps {
  details: ChatRunDetails | null
  loading?: boolean
  error?: string | null
  onRetry?: () => void
}

function RunDetailValue({
  value,
  unknown,
}: {
  value: string | number | boolean | null | undefined
  unknown: string
}) {
  return <dd className={styles.detailValue}>{value === null || value === undefined ? unknown : String(value)}</dd>
}

/**
 * Sanitized historical run disclosure shared by chat turns and task details.
 * It renders typed route fields only; provider arguments, results and reasoning text never enter
 * this component.
 */
export function RunDetails({ details, loading = false, error = null, onRetry }: RunDetailsProps) {
  const t = useTranslations('chat')
  const { providerLabel, failureReason } = useCallLabels()
  const tAll = useTranslations()
  const locale = useLocale()
  if (loading) return <p>{t('runDetails.loading')}</p>
  if (error) {
    return (
      <div role="alert">
        <p>{t('runDetails.error')}</p>
        {onRetry ? <Button variant="secondary" size="sm" onClick={onRetry}>{t('runDetails.retry')}</Button> : null}
      </div>
    )
  }
  if (!details) return <p>{t('runDetails.unavailable')}</p>

  const displayedCalls = details.provider_calls?.length ? details.provider_calls : details.calls
  const unknown = t('runDetails.unknown')
  const thinking = (enabled: boolean | null) =>
    enabled === true ? t('runDetails.thinkingOn') : enabled === false ? t('runDetails.thinkingOff') : t('answeredBy.thinkingUnknown')
  const modelLabel = (item: string | null | undefined) => item && !item.startsWith('chat-model:') ? item : unknown
  const toolLabel = (name: string | null) => {
    const key = chatToolDisplayKey(name)
    return key ? tAll(key) : t('runDetails.toolNameNotRecorded')
  }
  const states = {
    available: 'available', enabled: 'available', withheld: 'unavailable', unavailable: 'unavailable', disabled: 'unavailable',
    pending: 'pending', queued: 'pending', not_started: 'pending', started: 'running', running: 'running',
    complete: 'complete', completed: 'complete', success: 'complete', succeeded: 'complete',
    partial: 'partial', completed_with_warnings: 'partial', success_with_gaps: 'partial', failed: 'failed', error: 'failed', errored: 'failed', cancelled: 'cancelled', canceled: 'cancelled',
    blocked: 'blocked', rejected: 'blocked', refused: 'blocked', not_found: 'notFound', missing: 'notFound',
  } as const
  const statusLabel = (state: string | null) => state && Object.prototype.hasOwnProperty.call(states, state)
    ? t(`runDetails.states.${states[state as keyof typeof states]}`) : unknown
  const callFailed = (status: string | null) =>
    status !== null && ['error', 'failed', 'errored', 'timed_out'].includes(status)
  type Call = ChatRunDetails['calls'][number]
  const callRoute = (call: Call) => call.route_fallback ? 'fallback'
    : call.route === 'token_plan' || (!call.route && call.provider === 'tokenplan') ? 'token_plan'
      : call.route || call.provider ? 'direct' : undefined
  const routeLabel = (call: Call) => {
    const failed = call.route_fallback
    if (failed) {
      const reason = failureReason(failed.error_code, failed.http_status, failed.from_provider)
        ?? failed.error_code ?? t('runDetails.reasonNotRecorded')
      return call.route === 'token_plan'
        ? t('runDetails.route.fallbackTokenPlan', { reason })
        : t('runDetails.route.fallback', { reason })
    }
    if (callRoute(call) === 'token_plan') return t('runDetails.route.tokenPlan')
    return call.provider ? t('runDetails.route.direct', { provider: providerLabel(call.provider) })
      : t('runDetails.route.notRecorded')
  }
  const prompt = details.settings.prompt_id?.split(':sha256:')[0]
  const promptName = prompt && t.has(`runDetails.promptNames.${prompt}`)
    ? t(`runDetails.promptNames.${prompt}`) : prompt
  const callStatus = (call: Call) => {
    const model = modelLabel(call.model_label ?? call.model)
    if (call.status === 'cancelled' || call.status === 'canceled') {
      return t('runDetails.callCancelled', { model })
    }
    if (callFailed(call.status)) {
      const reason = call.stop_reason === 'timed_out' || call.stop_reason === 'PROVIDER_TIMEOUT'
        ? t('runDetails.callTimeout') : t('runDetails.reasonNotRecorded')
      return t('runDetails.callFailed', { model, reason })
    }
    return call.status !== null && ['success', 'succeeded', 'complete', 'completed'].includes(call.status)
      ? t('runDetails.callAnswered', { model }) : `${model} · ${statusLabel(call.status)}`
  }
  const callLabel = (call: Call) => {
    const purpose = call.purpose_key || call.workload || call.runtime_key
    const label = purpose && t.has(`runDetails.purposes.${purpose}`)
      ? t(`runDetails.purposes.${purpose}`) : purpose || t('runDetails.purposeNotRecorded')
    return [call.role && t(`runDetails.${call.role}`), callStatus(call), routeLabel(call), label].filter(Boolean).join(' · ')
  }
  const reasons = {
    tool_broker_controlled_writes_unavailable: 'controlledWritesUnavailable',
    requires_human_approval: 'approvalRequired', capability_unavailable: 'unavailable',
    not_authorized: 'notAuthorized', missing_permission: 'notAuthorized', disabled: 'disabled',
  } as const
  const reasonLabel = (reason: string | null | undefined) => reason && Object.prototype.hasOwnProperty.call(reasons, reason)
    ? t(`runDetails.reasons.${reasons[reason as keyof typeof reasons]}`) : t('runDetails.reasonNotRecorded')
  const sourceNames = {
    'workspace.read': 'workspaceRead', 'knowledge.read': 'knowledgeRead',
    'moco.invoice.semantic': 'invoiceRead', 'crm.deal.search': 'dealSearch', 'email.read': 'mailRead',
  } as const
  const sourceLabel = (name: string | null) => name && Object.prototype.hasOwnProperty.call(sourceNames, name)
    ? t(`runDetails.sourceNames.${sourceNames[name as keyof typeof sourceNames]}`) : t('runDetails.sourceNameNotRecorded')

  const history = (state: string) => state === 'access_withheld'
    ? t('runDetails.accessWithheld') : state === 'recorded'
      ? t('runDetails.recorded') : unknown
  const languageName = (language: string) => {
    try { return new Intl.DisplayNames([locale], { type: 'language' }).of(language) ?? language }
    catch { return language }
  }
  const webSearchSteps = details.tools.executed.filter(step => step.country && step.language)

  return (
    <section className={styles.debugDetails} data-sara-run-details="true" aria-label={t('runDetails.label')}>
      <AnsweredByLine value={details.answered_by ?? null} />
      {details.source_omissions?.count != null ? <p>
        {t('answerFooter.sources', { count: details.source_omissions.count })}
      </p> : null}
      {details.source_omissions?.names?.length ? <ul className={styles.debugEvents} data-unlinked-sources="">
        {details.source_omissions.names.map((name, index) => <li key={index}>{name}</li>)}
      </ul> : null}
      {details.read_coverage_warning === true ? <p role="note">{t('runDetails.unprovenAbsence')}</p> : null}
      {details.web_read_history ? (
        <section aria-label={t('runDetails.webReadHistory')}>
          <h4>{t('runDetails.webReadHistory')}</h4>
          <p>{t('runDetails.webReadMeasuredOnly')}</p>
          <ol className={styles.debugEvents}>
            {details.web_read_history.reads.map((read, index) => (
              <li key={index}>
                {read.history === 'access_withheld' ? history(read.history) : read.mode === 'search'
                  ? t('runDetails.webSearchSnippets', { count: read.returned_count ?? unknown })
                  : <>
                    <span>{read.title ?? t(read.mode === 'page_read' ? 'runDetails.webPageRead' : 'runDetails.webCall')}{read.url ? ` · ${read.url}` : ''}</span>
                    {read.ranges.length ? <ul>{read.ranges.map((range, rangeIndex) => (
                      <li key={rangeIndex}>{t('runDetails.webReadRange', {
                        start: range.start.toLocaleString(locale), end: range.end.toLocaleString(locale), total: range.total.toLocaleString(locale),
                      })}</li>
                    ))}</ul> : <p>{t(read.status === 'failed' || read.status === 'error' ? 'runDetails.webReadFailed' : 'runDetails.webReadRangeUnknown')}</p>}
                  </>}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      {details.run.source_entity_type === 'chat_thread' ? <section aria-label={t('runDetails.understanding')}>
        <h4>{t('runDetails.understanding')}</h4>
        {details.understanding?.text ? <p>{details.understanding.text}</p> : null}
        <p>{t(details.understanding?.delivery === 'next_call' ? 'runDetails.understandingNextCall'
          : details.understanding?.delivery === 'not_applicable' ? 'runDetails.understandingNotApplicable'
            : 'runDetails.understandingNotRecorded')}</p>
      </section> : null}
      <ContextUsageDetails tokens={details.tokens} />
      <CompactionDetails entries={details.compactions ?? []} />
      <dl className={styles.debugFields}>
        <div><dt>{t('runDetails.model')}</dt><RunDetailValue value={(details.model.actual_model_labels ?? details.model.actual_models).length ? [...new Set((details.model.actual_model_labels ?? details.model.actual_models).map(modelLabel))].join(', ') : null} unknown={unknown} /></div>
        <div><dt>{t('runDetails.configuredModel')}</dt><RunDetailValue value={modelLabel(details.model.configured_model_label ?? details.model.configured_model_id)} unknown={unknown} /></div>
        <div><dt>{t('runDetails.promptTokens')}</dt><RunDetailValue value={details.tokens.prompt} unknown={unknown} /></div>
        <div><dt>{t('runDetails.completionTokens')}</dt><RunDetailValue value={details.tokens.completion} unknown={unknown} /></div>
        <div><dt>{t('runDetails.reasoningTokens')}</dt><RunDetailValue value={details.tokens.reasoning} unknown={unknown} /></div>
        <div><dt>{t('runDetails.prompt')}</dt><RunDetailValue value={promptName ?? null} unknown={unknown} /></div>
      </dl>

      {typeof details.tokens.total_calls === 'number' && details.tokens.total_calls > 0 ? <p>
        {t('runDetails.missingUsage', { missing: details.tokens.missing_usage_calls ?? unknown, total: details.tokens.total_calls })}
      </p> : null}
      <h4>{t('runDetails.calls')}</h4>
      <ol className={styles.debugEvents}>
        {displayedCalls.length === 0 ? <li>{t('runDetails.notRecorded')}</li> : displayedCalls.map((call) => (
          <li key={call.id} data-sara-call-route={callRoute(call)} className={styles.debugEvent} data-failed={callFailed(call.status) || undefined}>
            <strong>{callLabel(call)} · {thinking(call.thinking.enabled)}</strong>
            {call.created_at && Number.isFinite(Date.parse(call.created_at)) ? <time dateTime={call.created_at}>
              {formatDisplayTime(isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE, call.created_at)}
            </time> : null}
            <dl className={styles.debugFields}>
              <div><dt>{t('runDetails.provider')}</dt><RunDetailValue value={call.provider} unknown={unknown} /></div>
              <div><dt>{t('runDetails.inputTokens')}</dt><RunDetailValue value={call.input_tokens} unknown={unknown} /></div>
              <div><dt>{t('runDetails.outputTokens')}</dt><RunDetailValue value={call.output_tokens} unknown={unknown} /></div>
              <div><dt>{t('runDetails.reasoningTokens')}</dt><RunDetailValue value={call.reasoning_tokens} unknown={unknown} /></div>
            </dl>
          </li>
        ))}
      </ol>

      <h4>{t('runDetails.tools')}</h4>
      <h5>{t('runDetails.offeredTools', { count: details.tools.offered?.length ?? unknown })}</h5>
      <ul className={styles.debugEvents}>
        {details.tools.offered === null ? <li>{t('runDetails.notRecorded')}</li> : details.tools.offered.length === 0 ? <li>{t('runDetails.noneRecorded')}</li> : details.tools.offered.map((tool, index) => <li key={`offered-${tool.name ?? index}`}>{t('runDetails.offeredTool', { name: toolLabel(tool.name), status: statusLabel(tool.status) })}</li>)}
      </ul>
      <h5>{t('runDetails.withheldTools', { count: details.tools.withheld?.length ?? unknown })}</h5>
      <ul className={styles.debugEvents}>
        {details.tools.withheld === null ? <li>{t('runDetails.notRecorded')}</li> : details.tools.withheld.length === 0 ? <li>{t('runDetails.noneRecorded')}</li> : details.tools.withheld.map((tool, index) => <li key={`withheld-${tool.name ?? index}`}>{t('runDetails.withheldToolReadable', { name: toolLabel(tool.name), reason: reasonLabel(tool.reason) })}</li>)}
      </ul>

      {webSearchSteps.length ? (
        <ol className={styles.debugEvents} data-sara-web-search-details="true">
          {webSearchSteps.map((step, index) => (
            <li key={String(step.id ?? index)} className={styles.debugEvent}>
              {t('runDetails.webSearchLocale', { step: String(step.step_index ?? index + 1),
                country: step.country!, language: languageName(step.language!) })}
              {(step.search_passes ?? []).filter(pass => pass.scope === 'global').map((pass, passIndex) => (
                <p key={passIndex}>{t('runDetails.webSearchLocale', {
                  step: String(step.step_index ?? index + 1), country: t('runDetails.withoutCountry'),
                  language: languageName(pass.language),
                })}</p>
              ))}
            </li>
          ))}
        </ol>
      ) : null}

      <h4>{t('runDetails.executedSteps', { count: details.tools.executed.length })}</h4>
      <ol className={styles.debugEvents} data-sara-executed-steps>
        {details.tools.executed.map((step, index) => <li key={String(step.id ?? index)} className={styles.debugEvent}>
          {t(step.write_outcome === 'executed_no_effect' ? 'runDetails.executedStepNoEffect' : 'runDetails.executedStep', {
            step: typeof step.step_index === 'number' ? step.step_index : index + 1,
            name: toolLabel(typeof step.tool_key === 'string' ? step.tool_key : null),
            status: statusLabel(typeof step.result_status === 'string' ? step.result_status : null),
          })}
        </li>)}
      </ol>

      <h4>{t('runDetails.sources')}</h4>
      <ul className={styles.debugEvents}>
        {details.sources.history === 'unknown' ? <li>{t('runDetails.notRecorded')}</li> : null}
        {details.sources.reads.length === 0 && details.sources.history !== 'unknown' ? <li>{t('runDetails.noneRecorded')}</li> : null}
        {details.sources.reads.map((source) => (
          <li key={source.broker_run_id}>
            <span>{t('runDetails.sourceRead', { capability: sourceLabel(source.capability_id), status: statusLabel(source.status), history: history(source.history) })}</span>
            {source.chat_search ? <p>{t(source.chat_search.method === 'meaning_and_words'
              ? 'runDetails.chatSearchMeaningAndWords' : source.chat_search.method === 'words'
                ? source.chat_search.semantic_timed_out ? 'runDetails.chatSearchWordsTimeout' : 'runDetails.chatSearchWords'
                : 'runDetails.chatSearchUnknown')}</p> : null}
            <RunSourceReferences source={source} />
          </li>
        ))}
      </ul>

      <KnowledgeReceiptDetails entries={knowledgeReceiptEntries(details)} saving={details.memory_pass?.saving} failure={details.memory_pass?.status === 'failed'
        ? details.memory_pass.failed_reason ?? 'INTERNAL' : null} />
      <h4>{t('runDetails.knowledge')}</h4>
      <ul className={styles.debugEvents}>
        {details.knowledge.history === 'unknown' ? <li>{t('runDetails.notRecorded')}</li> : null}
        {details.knowledge.reads.length === 0 && details.knowledge.history !== 'unknown' ? <li>{t('runDetails.noneRecorded')}</li> : null}
        {details.knowledge.reads.map((read) => <li key={read.broker_run_id}>{t('runDetails.knowledgeRead', { status: statusLabel(read.status), includedUnits: read.included_unit_count === null ? unknown : String(read.included_unit_count), omittedUnits: read.omitted_unit_count === null ? unknown : String(read.omitted_unit_count), omittedItems: read.omitted_item_count === null ? unknown : String(read.omitted_item_count), reason: reasonLabel(read.fallback_reason) })}</li>)}
      </ul>
      <p>{t('runDetails.completeness')}</p>
    </section>
  )
}

function useCallLabels() {
  const t = useTranslations('chat')
  const providers: Record<string, string> = {
    deepseek: t('answeredBy.providers.deepseek'), tokenplan: t('answeredBy.providers.tokenplan'),
    qwen: t('answeredBy.providers.qwen'), openai: t('answeredBy.providers.openai'),
    anthropic: t('answeredBy.providers.anthropic'), google: t('answeredBy.providers.google'),
    zai: t('answeredBy.providers.zai'), openrouter: t('answeredBy.providers.openrouter'), typesafe: t('answeredBy.providers.typesafe'),
  }
  const providerLabel = (key: string | null) => key && Object.prototype.hasOwnProperty.call(providers, key)
    ? providers[key] : key || t('answeredBy.providerUnknown')
  const failureReason = (reason?: string | null, status?: number | null, provider?: string | null) => {
    const family = reason === 'PROVIDER_CONTENT_INSPECTION' ? 'contentInspection'
      : reason === 'PROVIDER_STREAM_INTERRUPTED' ? 'streamInterrupted'
      : reason === 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' ? 'noKey'
      : reason === 'PROVIDER_TIMEOUT' || reason === 'PROVIDER_EGRESS_TIMEOUT' ? 'timeout'
      : reason === 'route_bypassed_429_cooldown' ? 'rateLimitCooldown'
      : reason === 'PROVIDER_TRANSPORT_NOT_STARTED' ? 'unreachable'
      : status === 402 ? 'payment' : status === 401 || status === 403 ? 'accessDenied'
      : status === 429 ? 'rateLimited' : status != null && status >= 500 && status <= 599 ? 'providerError'
      : status != null && status >= 400 && status < 500 ? 'requestRejected'
      : null
    return family ? t(`answerFooter.reasons.${family}`, {
      named: provider ? 'yes' : 'no', provider: provider ? providerLabel(provider) : '', status: status ?? '',
    }) : null
  }
  return { providerLabel, failureReason }
}

/** One saved attribution presentation shared by the answer footer and Details. */
export function AnsweredByLine({ value, className, replacement = false }: {
  value: ChatAnsweredBy | null; className?: string; replacement?: boolean
}) {
  const t = useTranslations('chat')
  const { providerLabel, failureReason } = useCallLabels()
  if (!value) return <p className={className} data-sara-answered-by="unknown">{t('answeredBy.notRecorded')}</p>
  const route = value.provider === 'tokenplan' ? providerLabel('tokenplan')
    : t('answeredBy.direct', { provider: providerLabel(value.provider) })
  const efforts: Record<string, string> = {
    low: t('answeredBy.effort.low'), medium: t('answeredBy.effort.medium'), high: t('answeredBy.effort.high'),
    max: t('answeredBy.effort.max'), xhigh: t('answeredBy.effort.max'), none: t('answeredBy.effort.none'), minimal: t('answeredBy.effort.minimal'),
  }
  const thinking = value.thinking_enabled === false ? t('runDetails.thinkingOff')
    : value.thinking_enabled === true
      ? value.thinking_effort ? t('answeredBy.thinkingEffort', { effort: efforts[value.thinking_effort] ?? t('runDetails.unknown') })
        : t('runDetails.thinkingOn')
      : t('answeredBy.thinkingUnknown')
  const presets = { auto: t('answeredBy.presets.auto'), fast: t('answeredBy.presets.fast'), deep: t('answeredBy.presets.deep') }
  const selected = value.preset ? presets[value.preset] + ' · ' : ''
  const line = t('answeredBy.normal', { model: value.model_label, route, thinking })
  const failed = value.failed_over_from
  const explanation = failed && replacement ? failureReason(failed.reason, failed.http_status, failed.provider) : null
  return <p className={className} data-sara-answered-by="recorded">
    {failed && replacement ? <>
      {t('answerFooter.replacement', { replacement: value.model_label, chosen: failed.model })}
      {explanation ? ' ' + explanation : null}
    </> : selected + line}
  </p>
}

export interface RuntimeDebugDetailsProps {
  events: readonly ChatRuntimeEventView[]
  id?: string
  /** Controlled open state when another surface owns the trigger. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Keeps the native disclosure semantics while an external row supplies the visible trigger. */
  hideSummary?: boolean
}

export function RuntimeDebugDetails({
  events,
  id,
  open,
  onOpenChange,
  hideSummary = false,
}: RuntimeDebugDetailsProps) {
  const t = useTranslations('chat')
  const [internalOpen, setInternalOpen] = useState(false)
  const isControlled = open !== undefined
  const isOpen = isControlled ? open : internalOpen

  /* Temporary until equivalent operational trace tooling exists. This disclosure is never state
     authority: liveness, presentation and retry behavior continue to come only from typed fields. */
  return (
    <details
      id={id}
      className={styles.debugDetails}
      data-sara-chat-debug="true"
      data-summary-hidden={hideSummary || undefined}
      open={isOpen}
      onToggle={(event) => {
        const nextOpen = event.currentTarget.open
        if (!isControlled) setInternalOpen(nextOpen)
        onOpenChange?.(nextOpen)
      }}
    >
      <summary className={styles.debugSummary}>{t('timeline.debug.label')}</summary>
      <ol className={styles.debugEvents} aria-label={t('timeline.debug.eventsLabel')}>
        {orderRuntimeEvents(events).map((event, index) => (
          <li
            className={styles.debugEvent}
            key={`${event.sequence}-${event.occurredAt}-${index}`}
            data-presentation-scope={event.presentationScope}
          >
            <span className={styles.debugEventLabel}>
              {t('timeline.debug.event', { sequence: event.sequence })}
            </span>
            <dl className={styles.debugFields}>
              {event.toolName ? (
                <div>
                  <dt>{t('timeline.debug.tool')}</dt>
                  <dd>{event.toolName}</dd>
                </div>
              ) : null}
              {event.progressKey ? (
                <div>
                  <dt>{t('timeline.debug.progress')}</dt>
                  <dd>{event.progressKey}</dd>
                </div>
              ) : null}
              <div>
                <dt>{t('timeline.debug.status')}</dt>
                <dd>{event.statusKey}</dd>
              </div>
              <div>
                <dt>{t('timeline.debug.phase')}</dt>
                <dd>{event.phase}</dd>
              </div>
              <div>
                <dt>{t('timeline.debug.state')}</dt>
                <dd>{event.state}</dd>
              </div>
              <div>
                <dt>{t('timeline.debug.occurredAt')}</dt>
                <dd>{event.occurredAt}</dd>
              </div>
              {event.errorCode ? (
                <div>
                  <dt>{t('timeline.debug.errorCode')}</dt>
                  <dd>{event.errorCode}</dd>
                </div>
              ) : null}
              {event.detail ? (
                <div>
                  <dt>{t('timeline.debug.runtimeText')}</dt>
                  <dd>
                    <DebugRuntimeText text={event.detail} />
                  </dd>
                </div>
              ) : null}
            </dl>
          </li>
        ))}
      </ol>
    </details>
  )
}

/* -------------------------------------------------------------------------------------------- */
/* WorkStep                                                                                       */
/* -------------------------------------------------------------------------------------------- */

export interface WorkStepProps {
  /** What the step is, and how it is going. Never a bare status word. */
  headline: RenderedHeadline
  /** Two or three rows of substance. Empty means there is nothing to open. */
  detail: WorkStepDetailRow[]
  icon: IconName
  /** True while this step is the one in flight, so its icon turns. */
  isRunning: boolean
  phase: string
  state: string
  isOpen: boolean
  onToggle: () => void
  /** Accessible name for the disclosure, e.g. "Show what this step covered". */
  toggleLabel: string
  /**
   * How many consecutive, identical, detail-free occurrences this row stands for. Undefined or 1
   * means the row is not a group. Never hides an occurrence that carried its own detail — see
   * `groupRepeatedSteps`.
   */
  repeatCount?: number
  /** Read by assistive technology in place of the visible "×{n}"; unused when ungrouped. */
  repeatLabel?: string
}

/**
 * The name and the status, on one line, separated the way the composer's hint line separates two
 * hints: the dot is punctuation and is hidden from assistive technology, so a reader hears the
 * step and its status rather than a bullet between them.
 *
 * A grouped row adds one more segment, `×{n}`, styled the same way `#{ordinal}` renders a citation:
 * a number is language-neutral, so it prints verbatim rather than through a catalogue key. The
 * count itself is still read by assistive technology, through `repeatLabel`.
 */
function StepHeadline({
  headline,
  repeatCount,
  repeatLabel,
}: {
  headline: RenderedHeadline
  repeatCount?: number
  repeatLabel?: string
}) {
  return (
    <span className={styles.stepHeadline}>
      <span className={styles.stepName} data-identifier={headline.isIdentifier}>
        {headline.name}
      </span>
      {headline.status ? (
        <>
          <span aria-hidden="true" className={styles.stepSeparator}>
            ·
          </span>
          <span className={styles.stepStatus}>{headline.status}</span>
        </>
      ) : null}
      {repeatCount && repeatCount > 1 ? (
        <span className={styles.stepRepeat} aria-hidden="true">
          ×{repeatCount}
        </span>
      ) : null}
      {repeatCount && repeatCount > 1 && repeatLabel ? (
        <span className={styles.visuallyHidden}>{repeatLabel}</span>
      ) : null}
    </span>
  )
}

export function WorkStep({
  headline,
  detail,
  icon,
  isRunning,
  phase,
  state,
  isOpen,
  onToggle,
  toggleLabel,
  repeatCount,
  repeatLabel,
}: WorkStepProps) {
  const t = useTranslations('chat')
  const detailId = useId()
  const hasDetail = detail.length > 0

  return (
    <li
      className={styles.step}
      data-phase={phase}
      data-state={state}
      data-repeat-count={repeatCount && repeatCount > 1 ? repeatCount : undefined}
    >
      <button
        type="button"
        className={styles.stepTrigger}
        onClick={hasDetail ? onToggle : undefined}
        aria-expanded={hasDetail ? isOpen : undefined}
        aria-controls={hasDetail ? detailId : undefined}
        aria-label={hasDetail ? toggleLabel : undefined}
        disabled={!hasDetail}
        data-has-detail={hasDetail}
      >
        <span className={styles.stepIcon} data-running={isRunning}>
          <SaraIcon name={icon} size="xs" decorative />
        </span>
        <span className={styles.stepLabel}>
          <StepHeadline headline={headline} repeatCount={repeatCount} repeatLabel={repeatLabel} />
          {/* A failure says why, in the reader's language, and whether trying again can help. The
              backend's own diagnostic stays out of this line; it belongs to support detail. */}
          {headline.reason ? (
            <span className={styles.stepReason}>
              {headline.reason}{' '}
              <span className={styles.stepRetry}>
                {headline.retryable ? t('timeline.retryable') : t('timeline.notRetryable')}
              </span>
            </span>
          ) : null}
        </span>
        {hasDetail ? (
          <span className={styles.stepChevron} data-open={isOpen}>
            <SaraIcon name={isOpen ? 'action.expand' : 'action.collapse'} size="xs" decorative />
          </span>
        ) : null}
      </button>

      {hasDetail && isOpen ? (
        <dl className={styles.detail} id={detailId}>
          {detail.map((row) => (
            <div key={row.label} className={styles.detailRow}>
              <dt className={styles.detailLabel}>{t(row.labelKey)}</dt>
              <dd className={styles.detailValue}>{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </li>
  )
}

/* -------------------------------------------------------------------------------------------- */
/* WorkStatus                                                                                     */
/* -------------------------------------------------------------------------------------------- */

export interface WorkStatusProps {
  /**
   * The live line. While the run progresses it names the step in flight as well as its status; a
   * stalled run replaces both with the sentence the caller passed, because there is no step to
   * name once nothing has reported for the stall interval.
   */
  headline: RenderedHeadline | null
  /** Used only when there is no headline — the stalled sentence. */
  stalledLabel: string
  /** `live` turns the spinner; `stalled` replaces it with a static glyph. */
  activity: ChatRuntimeActivity
}

export function WorkStatus({ headline, stalledLabel, activity }: WorkStatusProps) {
  const isStalled = activity === 'stalled'

  return (
    <p className={styles.status} data-activity={activity} role="status">
      {isStalled ? (
        <SaraIcon name="status.pending" size="xs" decorative />
      ) : (
        <span className={styles.spinner}>
          <SaraIcon name="status.running" size="xs" decorative />
        </span>
      )}
      {isStalled || !headline ? (
        <span className={styles.stepHeadline}>{stalledLabel}</span>
      ) : (
        <span className={styles.stepLabel}>
          <StepHeadline headline={headline} />
        </span>
      )}
    </p>
  )
}

/* -------------------------------------------------------------------------------------------- */
/* Repeated steps                                                                                 */
/* -------------------------------------------------------------------------------------------- */

export interface PreparedWorkStep {
  event: ChatRuntimeEventView
  headline: RenderedHeadline
  detail: WorkStepDetailRow[]
  icon: IconName
}

export interface GroupedWorkStep extends PreparedWorkStep {
  /** 1 for an ungrouped row. Above 1, the row stands in for that many identical occurrences. */
  repeatCount: number
}

/**
 * Collapses a run of consecutive, identical, detail-free rows into one, carrying a count.
 *
 * Measured on dev.getsara.pro 2026-08-19: a broker-level progress key such as `toolBrokerExpand`
 * ("Expanding workspace search") can legitimately fire many times in one turn, and five identical
 * rows in a row reads as a stuck loop, not as progress — the opposite of what the trace is for.
 *
 * This groups only rows that already carry nothing to distinguish them: `workStepDetailRows`
 * exposes no per-occurrence parameter for a broker progress key, so a reader loses no information
 * that was ever visible in the ungrouped rows. Two rows never merge here on that basis alone —
 * `collapseRuntimeEvents` still decides identity, and a genuinely distinct occurrence that reports
 * its own detail, or its own failure, always stays on its own row:
 *
 *   - a row that opens a detail panel (`detail.length > 0`) never merges, in either direction —
 *     collapsing it would hide substance a reader could otherwise open;
 *   - a row carrying a failure reason never merges — grouping "Failed ×3" would flatten three
 *     distinct errors into a number, and a failure is exactly the row a reader must not have to
 *     guess at;
 *   - the match is on the row's own *rendered* headline (name, whether that name is an untranslated
 *     identifier, and its status), not on the underlying event, so it
 *     groups exactly what looks identical on screen and nothing that only happens to share a tool
 *     name.
 */
function matchesPreviousStep(previous: GroupedWorkStep, step: PreparedWorkStep): boolean {
  return (
    step.detail.length === 0 &&
    previous.detail.length === 0 &&
    previous.headline.reason === null &&
    step.headline.reason === null &&
    previous.headline.name === step.headline.name &&
    previous.headline.isIdentifier === step.headline.isIdentifier &&
    previous.headline.status === step.headline.status
  )
}

export function groupRepeatedSteps(steps: readonly PreparedWorkStep[]): GroupedWorkStep[] {
  const grouped: GroupedWorkStep[] = []

  for (const step of steps) {
    const previous = grouped.at(-1)

    if (previous && matchesPreviousStep(previous, step)) {
      previous.repeatCount += 1
      continue
    }

    grouped.push({ ...step, repeatCount: 1 })
  }

  return grouped
}

/* -------------------------------------------------------------------------------------------- */
/* WorkTimeline                                                                                   */
/* -------------------------------------------------------------------------------------------- */

export interface WorkTimelineProps {
  events: readonly ChatRuntimeEventView[]
  activity: ChatRuntimeActivity
  /** Non-null only when the backend marked the failure retryable. */
  onRetry: (() => void) | null
  /** A sibling state notice owns the live terminal failure; keep its raw event in debug only. */
  terminalErrorPresented?: boolean
  /** The timeline follows its initiating user turn rather than standing alone at the pane tail. */
  isAnchored?: boolean
  /**
   * Stable typed identity of the initiating turn/run. A new identity remounts the controlled
   * support disclosure closed; ordinary event appends within the same run preserve its state.
   */
  disclosureResetKey?: string
}

export function WorkTimeline({
  events,
  activity,
  onRetry,
  terminalErrorPresented = false,
  isAnchored = false,
  disclosureResetKey = 'standalone',
}: WorkTimelineProps) {
  const t = useTranslations('chat')
  const renderHeadline = useRenderWorkHeadline()
  const [openSequence, setOpenSequence] = useState<number | null>(null)

  if (events.length === 0) return null

  const primaryEvents = events.filter(
    (event) =>
      event.presentationScope === 'primary' &&
      !(terminalErrorPresented && event.phase === 'errored')
  )
  const ordered = collapseRuntimeEvents(primaryEvents)

  const headlineFor = (event: ChatRuntimeEventView) =>
    renderHeadline(workStepHeadline(event), event.sequence)

  const latest = ordered.at(-1) ?? null
  const isOpenRun = Boolean(latest) && (activity === 'live' || activity === 'stalled')
  /* The run's last event doubles as its live line while the run is open; it is not also a step. */
  const steps = isOpenRun ? ordered.slice(0, -1) : ordered

  const preparedSteps: PreparedWorkStep[] = steps.map((event) => ({
    event,
    headline: headlineFor(event),
    detail: workStepDetailRows(event.params),
    icon: PHASE_ICON[event.phase] ?? 'status.pending',
  }))
  const groupedSteps = groupRepeatedSteps(preparedSteps)

  return (
    <section
      className={styles.root}
      aria-label={t('timeline.label')}
      data-activity={activity}
      data-sara-chat-timeline="true"
      data-anchored={isAnchored}
    >
      {groupedSteps.length > 0 ? (
        <ol className={styles.spine} data-sara-chat-primary="true">
          {groupedSteps.map((step) => {
            const { event, headline, detail, icon, repeatCount } = step
            return (
              <WorkStep
                key={`${event.toolName ?? event.progressKey}-${event.sequence}`}
                headline={headline}
                detail={detail}
                icon={icon}
                isRunning={false}
                phase={event.phase}
                state={event.state}
                isOpen={openSequence === event.sequence}
                onToggle={() =>
                  setOpenSequence((current) => (current === event.sequence ? null : event.sequence))
                }
                toggleLabel={t('timeline.toggleDetail')}
                repeatCount={repeatCount}
                repeatLabel={
                  repeatCount > 1 ? t('timeline.repeatCount', { count: repeatCount }) : undefined
                }
              />
            )
          })}
        </ol>
      ) : null}

      {isOpenRun && latest ? (
        <WorkStatus
          headline={headlineFor(latest)}
          stalledLabel={t('states.stalled')}
          activity={activity}
        />
      ) : null}

      <RuntimeDebugDetails key={disclosureResetKey} events={events} />

      {onRetry ? (
        <div className={styles.retry}>
          <Button variant="secondary" size="sm" onClick={onRetry}>
            {t('actions.retry')}
          </Button>
        </div>
      ) : null}
    </section>
  )
}
