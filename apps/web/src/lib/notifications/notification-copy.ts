import {
  FORMAT_LOCALE_BY_UI_LOCALE,
  isUiLocale,
  isValidTimeZone,
  type UiLocale,
} from '@/i18n/config'
import type { UserNotification } from '@/lib/api/notifications'

/**
 * Reader-facing copy for a stored notification.
 *
 * Core writes `title` and `body` once, in English, when the row is created, and translates them
 * nowhere. A localised surface therefore composes its own sentence from the row's stable facts —
 * its `type`, its `severity`, its `metadata` — and falls back to the stored text for every type it
 * does not know, so a new producer shows its English wording rather than nothing. Stored rows are
 * never rewritten.
 *
 * What stays as stored on purpose: bodies that are the reader's own data (a task title, a comment)
 * and the outcome counts of a Contacts job, which Core assembles as prose and exposes no facts for.
 */

/** The `notifications` namespace translator, reduced to the one call shape this file needs. */
export type NotificationTranslator = (
  key: string,
  values?: Record<string, string | number>
) => string

export interface LocalizedNotificationCopy {
  title: string
  body: string | null
  label?: string
  urgencyLabel?: string
  decisionLabel?: string
  provenance?: string
}

/** Brand names — identical in every locale, mirrored from Core's own provider labels. */
function providerLabel(provider: unknown): string | null {
  if (typeof provider !== 'string' || !provider) return null
  if (provider === 'google') return 'Google'
  if (provider === 'microsoft') return 'Microsoft 365'
  return provider.toUpperCase()
}

/** The two closing sentences Core appends to an integration issue body, keyed by their copy key. */
const INTEGRATION_REASONS: Array<{ stored: string; key: string }> = [
  { stored: 'Reconnect the account to resume syncing.', key: 'types.integrationIssue.reconnect' },
  { stored: 'Review the integration settings.', key: 'types.integrationIssue.reviewSettings' },
]

function integrationIssueBody(body: string | null, t: NotificationTranslator): string | null {
  if (!body) return body
  for (const reason of INTEGRATION_REASONS) {
    if (!body.endsWith(reason.stored)) continue
    // Keep whatever Core put in front (the account address or label) and swap only the sentence.
    return `${body.slice(0, body.length - reason.stored.length)}${t(reason.key)}`
  }
  return body
}

const CONTACTS_JOB_KEYS: Record<string, string> = {
  import: 'types.contactsImport',
  bulk: 'types.contactsBulk',
  merge: 'types.contactsMerge',
}

function contactsJobTitle(
  notification: UserNotification,
  t: NotificationTranslator
): string | null {
  const match = /^contacts\.(import|bulk|merge)\.(running|finished)$/u.exec(notification.type)
  if (!match) return null
  const base = CONTACTS_JOB_KEYS[match[1] as string]
  if (!base) return null
  if (match[2] === 'running') return t(`${base}.running`)
  // Core marks a finished job that left problems behind with `warning`; a clean one is `success`.
  return notification.severity === 'warning' || notification.severity === 'error'
    ? t(`${base}.finishedWithProblems`)
    : t(`${base}.finished`)
}

/** Safe save-failure facts shared by the immediate fallback and durable Bell/toast surfaces. */
export function localizeProactiveSaveFailure(
  facts: Record<string, unknown> | undefined,
  t: NotificationTranslator
): LocalizedNotificationCopy {
  const allowed = ['overLimit', 'conflict', 'unauthorized', 'forbidden', 'invalid', 'failed']
  const reason =
    typeof facts?.reason === 'string' && allowed.includes(facts.reason) ? facts.reason : 'failed'
  const validLimit =
    reason === 'overLimit' &&
    ['system_prompt', 'wake_prompt'].includes(String(facts?.field)) &&
    Number.isSafeInteger(facts?.max_bytes) &&
    Number.isSafeInteger(facts?.actual_bytes)
  return {
    title: t(`types.proactiveSaveFailed.${reason === 'failed' ? 'unconfirmedTitle' : 'title'}`),
    body: validLimit
      ? t('types.proactiveSaveFailed.overLimit', {
          field: t(`types.proactiveSaveFailed.fields.${facts!.field}`),
          max: facts!.max_bytes as number,
          actual: facts!.actual_bytes as number,
        })
      : t(`types.proactiveSaveFailed.${reason === 'overLimit' ? 'invalid' : reason}`),
  }
}

export function localizeNotification(
  notification: UserNotification,
  t: NotificationTranslator
): LocalizedNotificationCopy {
  switch (notification.type) {
    case 'mail.import': {
      const { phase, fetched, expected_total: total, imported, skipped } = notification.metadata ?? {}
      if (phase !== 'queued' && phase !== 'running' && phase !== 'partial' && phase !== 'finished' && phase !== 'failed') {
        return { title: notification.title, body: notification.body }
      }
      // Core keeps the account label only in the title, after the first colon.
      const separator = notification.title.indexOf(': ')
      const account = separator < 0 ? '' : notification.title.slice(separator)
      const title = t(`types.mailImport.${phase}`) + account
      if (phase === 'queued' || phase === 'failed') {
        return { title, body: t(`types.mailImport.${phase}Body`) }
      }
      if (typeof fetched !== 'number' || typeof imported !== 'number' || typeof skipped !== 'number') {
        return { title, body: notification.body }
      }
      const progress = typeof total === 'number'
        ? t('types.mailImport.progressTotal', { fetched, total })
        : t('types.mailImport.progress', { fetched })
      const result = t('types.mailImport.result', { progress, imported, skipped })
      return { title, body: phase === 'partial' ? t('types.mailImport.continue', { result }) : result }
    }
    case 'sara.info': {
      const mailboxIssue = notification.entity_type === 'integration_sync_episode' &&
        (notification.severity === 'warning' || notification.severity === 'error')
      return {
        title: notification.title,
        body: notification.body,
        label: t(mailboxIssue ? 'saraInfo.mailboxWarningTask' : 'saraInfo.label'),
        ...(notification.metadata?.urgency === 'time_critical' ? { urgencyLabel: t('saraInfo.timeCritical') } : {}),
        ...(notification.metadata?.needs_decision === true ? { decisionLabel: t('saraInfo.needsDecision') } : {}),
        provenance: t('saraInfo.provenance', { source: typeof notification.metadata?.source_label === 'string' ? notification.metadata.source_label : '' }),
      }
    }

    case 'proactive.read_failed':
      return { title: t('types.proactiveReadFailed.title'), body: t('types.proactiveReadFailed.body') }
    case 'proactive.settings_save_failed':
      return localizeProactiveSaveFailure(notification.metadata, t)
    case 'routine.delete_requested': {
      const name = notification.metadata?.routine_name
      return {
        title: typeof name === 'string' && name
          ? t('types.routineDeleteRequested.title', { name })
          : t('types.routineDeleteRequested.titleGeneric'),
        body: notification.body,
      }
    }
    case 'routine.failed': {
      const name = notification.metadata?.routine_name
      const reason = notification.metadata?.reason
      const reasons = new Set([
        'missed',
        'overlapping',
        'toolMissing',
        'toolFailed',
        'stepUnsupported',
        'stepMissing',
        'needsInput',
        'principalMissing',
        'limitReached',
        'decisionFailed',
        'executionFailed',
        'agentFailed',
        'agentStalled',
      ])
      const detail = notification.metadata?.detail
      return {
        title:
          typeof name === 'string' && name.length > 0
            ? t('types.routineFailed.title', { name })
            : t('types.routineFailed.titleGeneric'),
        body:
          reason === 'cannotYet' && typeof detail === 'string' && detail.length > 0
            ? t('types.routineFailed.reasons.cannotYet', { detail })
            : t(
                `types.routineFailed.reasons.${typeof reason === 'string' && reasons.has(reason) ? reason : 'executionFailed'}`
              ),
      }
    }
    case 'result.ready':
      return { title: t('types.resultReady.title'), body: notification.body }
    case 'task.review_ready':
      return { title: t('types.taskReviewReady.title'), body: notification.body }
    case 'task.needs_you': {
      const name = notification.metadata?.agent_name
      return {
        title:
          typeof name === 'string' && name.trim()
            ? t('types.taskNeedsYou.title', { name })
            : t('types.taskNeedsYou.titleGeneric'),
        body: notification.body,
      }
    }
    case 'work.needs_you': {
      const { kind, count = 0, number, accept = 0, release = 0 } = notification.metadata ?? {}
      if (!['question', 'decision', 'session'].includes(kind)) return { title: notification.title, body: notification.body }
      const parts = [accept ? t('types.workNeedsYou.accept', { count: accept }) : null, release ? t('types.workNeedsYou.release', { count: release }) : null]
      return number
        ? { title: t(`types.workNeedsYou.${kind}One`, { number }), body: notification.body }
        : { title: t(`types.workNeedsYou.${kind}`, { count }), body: kind === 'decision' ? parts.filter(Boolean).join(', ') : notification.body }
    }
    case 'task.comment_mention':
      return { title: t('types.taskCommentMention.title'), body: notification.body }
    case 'integration.issue': {
      const provider = providerLabel(notification.metadata?.provider)
      if (notification.metadata?.error_class === 'calendar_sync') {
        return {
          title: t('types.integrationIssue.calendarTitle'),
          body: t('types.integrationIssue.calendarReason'),
        }
      }
      if (notification.metadata?.error_class === 'sync_stopped') {
        const account =
          notification.metadata?.account_email || notification.metadata?.account_label || provider
        return {
          title:
            typeof account === 'string' && account
              ? t('types.integrationIssue.stoppedTitle', { account })
              : t('types.integrationIssue.stoppedTitleGeneric'),
          body: t('types.integrationIssue.stoppedReason'),
        }
      }
      return {
        title: provider
          ? t('types.integrationIssue.title', { provider })
          : t('types.integrationIssue.titleGeneric'),
        body: integrationIssueBody(notification.body, t),
      }
    }
    default: {
      const contactsTitle = contactsJobTitle(notification, t)
      return { title: contactsTitle ?? notification.title, body: notification.body }
    }
  }
}

function uiLocale(locale: string): UiLocale {
  return isUiLocale(locale) ? locale : 'en'
}

function zoneOption(timeZone: string | null | undefined): { timeZone?: string } {
  return isValidTimeZone(timeZone) ? { timeZone } : {}
}

function dayKey(value: Date, timeZone: string | null | undefined): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...zoneOption(timeZone),
  }).format(value)
}

/** The list page's timestamp: day, short month and time in the app's locale. */
export function formatNotificationDateTime(
  locale: string,
  value: string,
  timeZone?: string | null
): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(FORMAT_LOCALE_BY_UI_LOCALE[uiLocale(locale)], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...zoneOption(timeZone),
  }).format(date)
}

/** The bell's compact timestamp: the time for today, the day and short month for anything older. */
export function formatNotificationCompactTime(
  locale: string,
  value: string,
  timeZone?: string | null,
  now: Date = new Date()
): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  if (dayKey(date, timeZone) === dayKey(now, timeZone)) {
    return new Intl.DateTimeFormat(FORMAT_LOCALE_BY_UI_LOCALE[uiLocale(locale)], {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      ...zoneOption(timeZone),
    }).format(date)
  }
  return new Intl.DateTimeFormat(FORMAT_LOCALE_BY_UI_LOCALE[uiLocale(locale)], {
    month: 'short',
    day: 'numeric',
    ...zoneOption(timeZone),
  }).format(date)
}
