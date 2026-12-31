'use client'

/**
 * Every non-content state on this screen renders through one component, so no route-local variant
 * can drift from the binding rules:
 *
 * - `loading` names what loads: a 12–13px loader circle at 900ms beside a sentence. No skeleton.
 * - `empty` is one factual 11.5–12px line. No illustration, no apology.
 * - `partial` names what is missing rather than reporting completeness.
 * - `forbidden` is not empty. A permission denial never reads as "nothing needs attention", and it
 *   never offers the action that was denied — an action passed for this kind is dropped.
 * - `error` renders `errors.<code>` from `normalizeApiError` and carries exactly one action. The
 *   trace id lives in support detail, never in the line.
 * - `offline` is one line in the composer event slot; the draft is kept and Send stays enabled, so
 *   there is nothing to press here and no red banner.
 * - `stalled` replaces the spinner once the run has reported nothing for the defined interval.
 *
 * Distinctness is structural, not tonal: kind drives the element role, the glyph, the class and the
 * `data-state-kind` attribute, so `forbidden` and `empty` can never render the same tree.
 */

import { useEffect } from 'react'
import { useTranslations } from 'next-intl'

import type { ApiErrorParam } from '@sara/contracts'

import { Button, SaraIcon, cn, type IconName } from '@/design-system'

import { toTranslationValues } from '../../model/translation-values'
import styles from './ChatStateNotice.module.css'

export type ChatStateKind =
  | 'loading'
  | 'empty'
  | 'partial'
  | 'forbidden'
  | 'error'
  | 'offline'
  | 'stalled'

/** Iteration order for tests and previews. The renderer itself dispatches on the map below. */
export const CHAT_STATE_KINDS: readonly ChatStateKind[] = [
  'loading',
  'empty',
  'partial',
  'forbidden',
  'error',
  'offline',
  'stalled',
]

export interface ChatStateAction {
  /** Fully-qualified, like `messageKey` — for example `chat.actions.retry`. */
  labelKey: string
  onAction: () => void
}

export interface ChatStateNoticeProps {
  kind: ChatStateKind
  /**
   * Fully-qualified catalogue key for the single line — `chat.states.empty`, `errors.CHAT_FORBIDDEN`,
   * `status.running`. Resolved through the root translator, because the key a failure arrives with
   * comes from `normalizeApiError` and lives in the `errors` namespace, not in `chat`; a namespaced
   * translator would render every one of them as its own fallback.
   */
  messageKey: string
  params?: Record<string, ApiErrorParam>
  /** At most one. Error states carry exactly one. */
  action?: ChatStateAction | null
  /** Support detail only. Never part of the visible line. */
  traceId?: string | null
  /** True once the 8s threshold passes, so the surface can say it is slower than it should be. */
  isSlow?: boolean
  className?: string
}

/**
 * One glyph per kind, or none. `empty` and `offline` are a bare line — the canon allows no mark
 * where the content would be, and an offline notice that grows a symbol reads as an alarm.
 */
const STATE_GLYPH: Record<ChatStateKind, IconName | null> = {
  loading: 'status.running',
  empty: null,
  partial: 'status.warning',
  forbidden: 'status.blocked',
  error: 'status.failed',
  offline: null,
  stalled: 'status.pending',
}

/**
 * Which kinds may carry the caller's action.
 *
 * `forbidden` never offers one: the whole point of the state is that the action is not available.
 * `loading` has nothing to press yet, and `offline` keeps the draft and leaves Send enabled in the
 * composer, so an action here would be a second, competing door.
 */
const STATE_OFFERS_ACTION: Record<ChatStateKind, boolean> = {
  loading: false,
  empty: true,
  partial: true,
  forbidden: false,
  error: true,
  offline: false,
  stalled: true,
}

/** Only an error interrupts. Everything else is announced politely when the reader gets there. */
function liveRegionProps(kind: ChatStateKind) {
  if (kind === 'error') return { role: 'alert', 'aria-live': 'assertive' } as const
  if (kind === 'loading') {
    return { role: 'status', 'aria-live': 'polite', 'aria-busy': true } as const
  }
  return { role: 'status', 'aria-live': 'polite' } as const
}

export function ChatStateNotice({
  kind,
  messageKey,
  params,
  action = null,
  traceId = null,
  isSlow = false,
  className,
}: ChatStateNoticeProps) {
  // Root translator, no namespace: the same seam `SemanticMessage` uses. One notice renders keys
  // from three catalogues — `chat.*` for its own states, `errors.*` for a normalized failure and
  // `status.*` for a runtime status — so binding it to `chat` would resolve only a third of them.
  const t = useTranslations()

  const offersAction = STATE_OFFERS_ACTION[kind]
  const visibleAction = offersAction ? action : null
  // The trace id belongs to a failure. Carrying it on any other kind would put a support code
  // under a sentence that is not a support case.
  const supportTraceId = kind === 'error' ? traceId : null
  // Slow only qualifies a wait that is still open. `stalled` already carries its own sentence, and
  // saying "still loading" beside it would be two claims about the same silence.
  const showSlowLine = isSlow && kind === 'loading'
  const glyph = STATE_GLYPH[kind]

  useEffect(() => {
    if (process.env.NODE_ENV === 'production') return
    if (action && !offersAction) {
      // A dropped affordance must not be silent: the caller learns why in development.
      console.warn(
        `[chat] ChatStateNotice dropped the "${action.labelKey}" action: the "${kind}" state never offers one.`
      )
    }
  }, [action, kind, offersAction])

  return (
    <div
      {...liveRegionProps(kind)}
      className={cn(styles.notice, styles[kind], className)}
      data-has-action={Boolean(visibleAction)}
      data-sara-chat-pane="state"
      data-slow={showSlowLine}
      data-state-kind={kind}
    >
      <p className={styles.line}>
        {glyph ? (
          <SaraIcon
            className={kind === 'loading' ? styles.loader : styles.glyph}
            decorative
            name={glyph}
            size="xs"
          />
        ) : null}
        <span className={styles.sentence}>{t(messageKey, toTranslationValues(params))}</span>
      </p>

      {showSlowLine ? <p className={styles.slow}>{t('chat.states.slow')}</p> : null}

      {visibleAction ? (
        <div className={styles.action}>
          <Button onClick={visibleAction.onAction} size="md" variant="secondary">
            {t(visibleAction.labelKey)}
          </Button>
        </div>
      ) : null}

      {supportTraceId ? (
        <details className={styles.support}>
          <summary className={styles.supportSummary}>{t('chat.states.supportDetail')}</summary>
          <code className={styles.traceId}>{supportTraceId}</code>
        </details>
      ) : null}
    </div>
  )
}
