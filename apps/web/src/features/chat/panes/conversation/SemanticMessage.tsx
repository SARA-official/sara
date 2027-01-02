'use client'

/**
 * Semantic message rendering (6C.1).
 *
 * The renderer is chosen by `presentSemanticMessage`, which reads the registry in
 * `model/semantic-message.ts` and nothing else. This file contains no branch on message content and
 * no branch on a user-visible label. Proven Proactive system carriers are formatted from their
 * server-provided wake marker, including historical plain carriers; their raw source stays in Details.
 *
 * Bodies come in two forms and are treated differently on purpose:
 *
 * - **verbatim** — user and AI free-form text. Rendered exactly as stored, byte-identical across
 *   locales. An assistant body goes through the markdown pipeline; a user body does not, because a
 *   user typing an asterisk did not mean emphasis.
 * - **translated** — deterministic system copy addressed by a fully-qualified catalogue key the
 *   backend chose (for example `chat.runtime.capabilityHandoff`), rendered with its parameters.
 *
 * A historical `plain` row that reads like a system notice renders as prose. That is correct, and
 * adding a heuristic to "improve" it would reintroduce the coupling this milestone removes.
 */

import { createContext, useContext, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import Link from 'next/link'

import { Avatar, Button, SaraIcon, StateNotice, type IconName } from '@/design-system'
import { SARA_PORTRAIT_SRC } from '../../model/portrait'

import { ArtifactCard, artifactCardActionLinkClassName } from '../../../artifacts/ArtifactCard'
import { readArtifactRevisionParams } from '../../../artifacts/artifactSemanticRenderer'

import { isPlannerQuestionMessage, type SemanticMessagePresentation } from '../../model/semantic-message'
import { chatMessageAuthorKind, type ChatMessageView, type ChatSourceView } from '../../model/read-model'
import { toTranslationValues } from '../../model/translation-values'
import { formatDisplayStamp } from '@/i18n/formats'
import {
  AudioPresentationCardActions,
  AudioPresentationCardDetails,
  AudioPresentationCardFailure,
  useAudioPresentationCardFooter,
} from './AudioPresentationCardFooter'
import { MarkdownBody } from './MarkdownBody'
import { RunCard } from './RunCard'
import { RunDetails } from './WorkTimeline'
import { useRunDetails } from './useRunDetails'
import { WriteProposalCard, type WriteProposalAnswer } from './WriteProposalCard'
import { MailComposePreviewCard } from './MailComposePreviewCard'
import { toRunCardView, toWriteProposalView } from './view-models'
import styles from './SemanticMessage.module.css'

const PASTED_BLOCK = /<eingefuegt(?:\s[^>]*)?>([\s\S]*?)<\/eingefuegt>/g
const stripPastedBlocks = (text: string) => text.replace(PASTED_BLOCK, '$1')

function ProactiveWakeRunDetails({ runId, source }: { runId: string | null; source: string | null }) {
  const t = useTranslations('settings.proactive')
  const [open, setOpen] = useState(false)
  const query = useRunDetails(runId, Boolean(runId && open))
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary role="button">{t('toolDetails')}</summary>
    {open && query.data ? <RunDetails details={query.data} onRetry={() => void query.refetch()} /> : open && !query.isFetching ? <p>{t('unavailable')}</p> : null}
    {source ? <details>
      <summary>{t('wakeSource')}</summary>
      <pre className={styles.userText}>{source}</pre>
    </details> : null}
  </details>
}

/** Icon per notice-shaped renderer. Selected by renderer id, never by reading the text. */
const NOTICE_ICON: Readonly<Record<string, IconName>> = {
  handoffNotice: 'navigation.forward',
  runtimeStatus: 'status.running',
  confirmationRequest: 'status.warning',
  systemNotice: 'status.info',
  errorNotice: 'status.warning',
}

const PROVIDER_TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'PROVIDER_TIMEOUT',
  'PROVIDER_EGRESS_TIMEOUT',
])

/* Runtime bookkeeping is not tool work. Keeping this list aligned with the runtime-event model is
   what prevents a lifecycle heartbeat from licensing advice to narrow a research request. */
const CHAT_LIFECYCLE_TOOLS: ReadonlySet<string> = new Set([
  'chat_turn_admission',
  'chat_session_review',
  'chat_session_recovery',
  'chat_message_create',
  'chat_background_handoff',
  'chat_runtime_heartbeat',
  'chat_runtime_worker',
  'chat_upload_preparation',
  'chat_user_cancelled',
])

/**
 * Refines Core's broad terminal reason with the typed trace already attached to the message.
 *
 * No prose is inspected. If the trace is absent, the broad backend reason stays broad and the
 * catalogue gives no narrowing advice. That is intentionally less specific than misdiagnosing a
 * provider outage as over-broad research.
 */
function runFailureTranslationParams(
  message: ChatMessageView,
  params: ChatMessageView['messageParams']
): ChatMessageView['messageParams'] {
  const events = message.runtimeEvents ?? []
  if (events.some((event) => event.errorCode && PROVIDER_TIMEOUT_CODES.has(event.errorCode))) {
    return { ...params, reason: 'provider_timeout' }
  }

  const declaredReason = typeof params.reason === 'string' ? params.reason : ''
  if (
    declaredReason === 'cancelled' ||
    declaredReason === 'user_cancelled' ||
    events.some(
      (event) =>
        event.toolName === 'chat_user_cancelled' ||
        event.state === 'cancelled' ||
        event.state === 'cancel_requested'
    )
  ) {
    return { ...params, reason: 'cancelled' }
  }

  // Tool activity may sharpen a generic worker failure, but it must not erase a more specific
  // reason already assigned by Core (including provider_key_issue). The provider's own keyed notice
  // carries its provider/reason params and is rendered separately.
  if (declaredReason !== 'worker_failed' && declaredReason !== 'other') return params

  const toolFailed = events.some(
    (event) =>
      event.phase === 'errored' &&
      event.presentationScope === 'primary' &&
      event.toolName !== null &&
      !CHAT_LIFECYCLE_TOOLS.has(event.toolName)
  )
  return toolFailed ? { ...params, reason: 'tool_error' } : params
}

export interface SemanticMessageProps {
  message: ChatMessageView
  presentation: SemanticMessagePresentation
  /** Null when this build cannot answer a proposal or a confirmation from the conversation. */
  onAnswerProposal: ((messageId: string, answer: WriteProposalAnswer) => void) | null
  /** Null when this build offers no way to open a run. */
  onOpenRun: ((runId: string) => void) | null
  onOpenSource?: ((source: ChatSourceView) => void) | null
  onSubmitResponseChoice?: ((value: string) => void) | null
  /** A stop line: SARA's words about the stopped run follow it. */
  interimBelow?: boolean
}

/** Set by the turn where the line of an ended run has run details to open. */
export const RunEndDetailsToggle = createContext<{ toggle: () => void; expanded: boolean } | null>(null)

const STOPPED_LISTS = ['carriedOut', 'notCarriedOut', 'unclear'] as const
const STOPPED_NOTES = ['nothing_showable', 'rest_not_showable', 'access_unconfirmed', 'interrupted'] as const
/** Why a run ended, where Core says more than the line itself: a stop and "ended" are what the line already says. */
const ADDED_CAUSES = ['budget', 'provider_connection', 'provider_timeout', 'provider_rate_limit', 'source_changed',
  'start_changed', 'time_limit', 'stalled', 'queue_wait', 'context_capacity', 'delivery_failed',
  'closing_delivery_failed', 'step_limit'] as const

/** What Core knows about an ended run. It stands under its line, never in SARA's answer. */
function StoppedFacts({ params }: { params: ChatMessageView['messageParams'] }) {
  const t = useTranslations('chat.runtime.stoppedFacts')
  const note = STOPPED_NOTES.find((code) => code === params.note)
  return (
    <>
      {STOPPED_LISTS.map((list) => {
        const value = params[list]
        if (typeof value !== 'string' || !value) return null
        // Core joins the entries with " · " and writes repeats of one as "(3×)".
        const entries = value.split(' · ')
        const count = entries.reduce((sum, entry) => sum + Number(/\((\d+)×\)$/.exec(entry)?.[1] ?? 1), 0)
        return (
          <div key={list}>
            <strong>{t(list, { count })}</strong>
            {entries.map((entry) => <p key={entry}>{entry}</p>)}
          </div>
        )
      })}
      {note ? <p>{t(`note.${note}`)}</p> : null}
    </>
  )
}

/** The line of a run that ended: a stop, or a failure. It is the system speaking, not SARA. */
export function isRunEndLine(message: ChatMessageView): boolean {
  return message.semanticType === 'error_notice' ||
    (message.semanticType === 'system_notice' && message.messageKey === 'chat.runtime.stopped')
}

/** Failures that ended a run, as opposed to a notice about one part of it. */
const RUN_ENDED_KEYS: ReadonlySet<string> = new Set(['chat.notice.runFailed', 'chat.notice.runFailedWithLimit',
  'chat.notice.providerFailed', 'chat.notice.preparationFailed'])

/**
 * A run that ended, as one line of the system (decided 2027-01-01): what happened, when, and whether SARA's words for
 * it stand below. What the system knows about it stands under the line and is never part of an answer.
 */
function RunEndLine({ message, presentation, interimBelow = false }: {
  message: ChatMessageView
  presentation: SemanticMessagePresentation
  interimBelow?: boolean
}) {
  const runDetails = useContext(RunEndDetailsToggle)
  const t = useTranslations()
  const locale = useLocale()
  const time = message.createdAt ? formatDisplayStamp(locale, message.createdAt) : null
  const translated = presentation.body.kind === 'translated' ? presentation.body : null
  const stopped = translated?.messageKey === 'chat.runtime.stopped'
  // Completed work is an informational partial outcome, not a failure.
  const quiet = stopped || (translated !== null &&
    ['chat.notice.writeInterruptedTask', 'chat.notice.writeInterrupted'].includes(translated.messageKey))

  let words: Array<string | null>
  let details: ReactNode = null
  let budget: ReactNode = null
  let partialReply: string | null = null
  const interim = interimBelow ? t('chat.runtime.stoppedInterim') : null
  if (translated && stopped) {
    words = [t('chat.runtime.stopped'), time, interim]
  } else if (translated) {
    const params = translated.messageKey === 'chat.notice.runFailed'
      ? runFailureTranslationParams(message, translated.params)
      : translated.params
    const numericLimit = typeof params.limitValue === 'number' &&
      Number.isFinite(params.limitValue) && params.limitValue > 0 &&
      (params.reason === 'max_iterations'
        ? params.limitUnit === 'steps'
        : ['provider_timeout', 'runtime_timeout', 'stale_progress_timeout', 'queue_wait_timeout']
          .includes(String(params.reason)) && params.limitUnit === 'seconds')
    const messageKey = translated.messageKey === 'chat.notice.runFailed' && numericLimit
      ? 'chat.notice.runFailedWithLimit'
      : translated.messageKey
    if (messageKey === 'chat.notice.providerFailed' && typeof params.partialReply === 'string') {
      partialReply = params.partialReply
    }
    words = [RUN_ENDED_KEYS.has(messageKey) ? t('chat.notice.runEnded') : null, time, interim,
      t(messageKey, toTranslationValues(params))]
    if (['chat.notice.aiBudgetExceeded', 'chat.notice.aiBudgetExceededUnavailable',
      'chat.notice.aiTestBudgetExceeded', 'chat.notice.aiTestBudgetExceededUnavailable'].includes(messageKey)) {
      budget = (
        <>
          <p>
            <Link href={messageKey === 'chat.notice.aiTestBudgetExceeded' || messageKey === 'chat.notice.aiTestBudgetExceededUnavailable'
              ? '/settings/workspace#ai-test-budget-policy' : '/settings/workspace#ai-budget-policy'} className="underline underline-offset-2">
              {t('chat.notice.aiBudgetSettings')}
            </Link>
          </p>
          {['chat.notice.aiBudgetExceeded', 'chat.notice.aiTestBudgetExceeded'].includes(messageKey)
            ? <p>{t('chat.notice.aiBudgetCommitments')}</p> : null}
        </>
      )
    }
  } else {
    words = [time, presentation.body.kind === 'verbatim' ? presentation.body.content : '']
  }

  if (translated) {
    // The sentence of a provider failure is its cause already.
    const cause = translated.messageKey === 'chat.notice.providerFailed'
      ? undefined : ADDED_CAUSES.find((code) => code === translated.params.cause)
    const facts = STOPPED_LISTS.some((list) => translated.params[list]) || translated.params.note
    if (cause || facts || budget) {
      details = (
        <>
          {cause ? <p>{t(`chat.runtime.causes.${cause}`)}</p> : null}
          {facts ? <StoppedFacts params={translated.params} /> : null}
          {budget}
        </>
      )
    }
  }

  return (
    <>
      <StateNotice
        kind={quiet ? 'stopped' : 'failed'}
        message={words.filter(Boolean).join(' · ')}
        details={details}
        onSelect={runDetails?.toggle}
        expanded={runDetails?.expanded}
        data-tone={quiet ? 'quiet' : 'danger'}
        data-renderer={quiet ? 'systemNotice' : 'errorNotice'}
      />
      {partialReply ? (
        <div className={styles.assistantText}>
          <MarkdownBody content={partialReply} density="chat-reply" />
        </div>
      ) : null}
    </>
  )
}

/** The body of one message, in whichever of the two forms the model resolved. */
function SemanticBody({
  message,
  presentation,
  onOpenSource,
}: Omit<SemanticMessageProps, 'onAnswerProposal' | 'onOpenRun' | 'onSubmitResponseChoice'>) {
  const t = useTranslations()

  if (presentation.body.kind === 'translated') {
    return <p className={styles.sentence}>{t(presentation.body.messageKey, toTranslationValues(presentation.body.params))}</p>
  }

  if (isPlannerQuestionMessage(message)) {
    return <p className={`${styles.sentence} ${styles.plannerText}`}>{presentation.body.content}</p>
  }

  const authorKind =
    message.role !== 'system' && message.semanticType === 'artifact_revision'
      ? 'sara-assistant'
      : chatMessageAuthorKind(message.role)

  if (authorKind === 'human-user') {
    /* A turn that was sent as a file alone has no words; its files are shown under it.

       The ask stays verbatim: a user typing a pipe row or an asterisk did not mean markup, and
       "user turns are never parsed as markdown" is the documented intent the maintainer re-confirmed
       on 2026-10-10 when withdrawing the "user messages too" half of DECISIONS D6 — the §6 table
       rendering applies to assistant messages only. */
    return presentation.body.content ? (
      <p className={styles.userText}>{stripPastedBlocks(presentation.body.content)}</p>
    ) : null
  }

  return (
    <div className={authorKind === 'sara-assistant' ? styles.assistantText : styles.systemText}>
      <MarkdownBody
        content={presentation.body.content}
        density={authorKind === 'sara-assistant' ? 'chat-reply' : 'default'}
        sources={message.sources}
        onOpenSource={onOpenSource}
      />
    </div>
  )
}

interface NoticeProps {
  rendererId: string
  tone: 'quiet' | 'attention' | 'danger'
  icon?: IconName
  children: ReactNode
}

function Notice({ rendererId, tone, icon, children }: NoticeProps) {
  return (
    <div className={styles.notice} data-tone={tone} data-renderer={rendererId}>
      <span className={styles.noticeIcon}>
        <SaraIcon name={icon ?? NOTICE_ICON[rendererId] ?? 'status.info'} size="xs" decorative />
      </span>
      <div className={styles.noticeBody}>{children}</div>
    </div>
  )
}

/**
 * The artifact card, plus the quiet template and transcript line when the deck came from an
 * "Audio → Präsentation" job of this conversation. Every other artifact renders exactly as before.
 */
function AudioAwareArtifactCard({
  params,
  body,
  hasSaraAvatar,
  onSubmitResponseChoice,
}: {
  params: NonNullable<ReturnType<typeof readArtifactRevisionParams>>
  body: ReactNode
  hasSaraAvatar: boolean
  onSubmitResponseChoice?: ((value: string) => void) | null
}) {
  const job = useAudioPresentationCardFooter(params.revision_ref)
  const t = useTranslations('chat')
  return (
    <ArtifactCard
      params={params}
      body={body}
      headerAvatar={hasSaraAvatar ? (
        <Avatar
          size="xs"
          variant="primary"
          label={t('turn.agentLabel')}
          name={t('turn.agentLabel')}
          src={SARA_PORTRAIT_SRC ?? undefined}
        />
      ) : null}
      failureContent={
        job?.status === 'failed' ? (
          <AudioPresentationCardFailure revisionRef={params.revision_ref} />
        ) : undefined
      }
      details={
        job?.recording?.name ? (
          <>
            <span>{t('audioPresentation.card.sourceRecording', { name: job.recording.name })}</span>
            <AudioPresentationCardDetails revisionRef={params.revision_ref} />
          </>
        ) : undefined
      }
      actions={(read) =>
        read?.instance.artifact_type === 'presentation' && params.artifact_ref ? (
          <AudioPresentationCardActions
            revisionRef={params.revision_ref}
            artifactRef={params.artifact_ref}
            onSubmitResponseChoice={onSubmitResponseChoice ?? null}
            linkClassName={artifactCardActionLinkClassName}
          />
        ) : undefined
      }
    />
  )
}

export function SemanticMessage({
  message,
  presentation,
  onAnswerProposal,
  onOpenRun,
  onOpenSource,
  onSubmitResponseChoice,
  interimBelow,
}: SemanticMessageProps) {
  const t = useTranslations('chat')
  const body = <SemanticBody message={message} presentation={presentation} onOpenSource={onOpenSource} />
  const mailComposeCards = message.role === 'assistant' ? message.mailComposePreviews?.map(preview => (
    <MailComposePreviewCard key={preview.request_id} preview={preview} />
  )) : null
  const outputCutoff = message.role === 'assistant' && message.messageParams.incomplete === true && (
    message.messageParams.outputLimitReached === true ||
    message.messageParams.stopReason === 'length' ||
    message.messageParams.stopReason === 'max_tokens'
  )

  const rendered = (() => {
    // Proven system carriers use their typed wake marker, including older plain carriers.
    // Their source is evidence, never free-form prose in the conversation.
    if (message.role === 'system' && typeof message.messageParams.proactive_wake_id === 'string' && message.messageParams.proactive_wake_id.trim()) {
      return <Notice rendererId="systemNotice" tone="quiet">
        <p>{t('runtime.proactiveWake')}</p>
        <ProactiveWakeRunDetails runId={message.proactiveWakeRunId ?? null} source={message.content} />
      </Notice>
    }
    switch (presentation.rendererId) {
    case 'prose':
      return (
        <div className={styles.prose} data-renderer="prose">
          {body}
          {outputCutoff ? (
            <Notice rendererId="systemNotice" tone="quiet">
              <p className={styles.sentence} role="note">{t('runtime.outputCutoff')}</p>
            </Notice>
          ) : null}
        </div>
      )

    case 'writeProposal':
      return (
        <WriteProposalCard
          proposal={toWriteProposalView(message)}
          body={body}
          onAnswer={onAnswerProposal}
        />
      )

    case 'evidenceResearchHandoff': {
      const run = toRunCardView(message)
      /* No run id means the backend published no run projection yet. The handoff still reads as a
         handoff — it never turns into an invented card. */
      return run ? (
        <RunCard run={run} body={body} onOpenRun={onOpenRun} onOpenSource={onOpenSource} />
      ) : (
        <Notice rendererId="handoffNotice" tone="quiet">
          {body}
        </Notice>
      )
    }

    case 'confirmationRequest': {
      const proposal = toWriteProposalView(message)
      return (
        <Notice rendererId="confirmationRequest" tone="attention">
          {body}
          {onAnswerProposal && !proposal.isDecided ? (
            <div className={styles.noticeActions}>
              <Button variant="primary" size="sm" hitArea="always" onClick={() => onAnswerProposal(message.id, 'approve')}>
                {t('writeProposal.approve')}
              </Button>
              <Button variant="secondary" size="sm" hitArea="always" onClick={() => onAnswerProposal(message.id, 'decline')}>
                {t('writeProposal.decline')}
              </Button>
            </div>
          ) : null}
        </Notice>
      )
    }

    case 'artifactRevision': {
      const artifact = readArtifactRevisionParams(message)
      // Core's artifact row has a catalogue label rather than prose. The named card already
      // identifies it; keep genuine descriptions and malformed-reference notices visible.
      const isArtifactLabel =
        artifact?.state !== 'cancelled' &&
        presentation.body.kind === 'translated' &&
        presentation.body.messageKey === 'chat.artifact.card.label'
      /* No addressable persisted revision ref means no card — the sentence still renders as an
         ordinary notice, which is fail-visible, never silent. */
      return artifact ? (
        <AudioAwareArtifactCard
          params={artifact}
          body={isArtifactLabel ? null : body}
          hasSaraAvatar={message.role !== 'system'}
          onSubmitResponseChoice={onSubmitResponseChoice}
        />
      ) : (
        <Notice rendererId="artifactRevision" tone="attention">
          {body}
        </Notice>
      )
    }

    case 'errorNotice':
      return <RunEndLine message={message} presentation={presentation} interimBelow={interimBelow} />

    case 'runtimeStatus': {
      // Core's typed terminal key ends the run. Do not infer state from translated prose.
      const terminal =
        presentation.body.kind === 'translated' &&
        presentation.body.messageKey === 'chat.runtime.terminalStatus'
      return (
        <Notice
          rendererId="runtimeStatus"
          tone={terminal ? 'attention' : 'quiet'}
          icon={terminal ? 'status.warning' : undefined}
        >
          {body}
        </Notice>
      )
    }

    case 'systemNotice':
      if (isRunEndLine(message)) {
        return <RunEndLine message={message} presentation={presentation} interimBelow={interimBelow} />
      }
      return (
        <Notice rendererId="systemNotice" tone="quiet">
          {body}
        </Notice>
      )

    case 'handoffNotice':
    default:
      return (
        <Notice rendererId="handoffNotice" tone="quiet">
          {body}
        </Notice>
      )
    }
  })()

  return (
    <>
      {rendered}
      {mailComposeCards}
      {message.role === 'assistant' && message.mailComposePreviewMalformed ? (
        <Notice rendererId="errorNotice" tone="danger">
          <p className={styles.sentence} role="note">{t('mailComposePreview.unavailable')}</p>
        </Notice>
      ) : null}
    </>
  )
}
