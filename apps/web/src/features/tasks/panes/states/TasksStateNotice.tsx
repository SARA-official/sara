'use client'

/**
 * Every non-content state on this route renders through one component, so no view-local variant can
 * drift from the binding rules:
 *
 * - `loading` names what loads: a loader circle at 900ms beside a sentence. No skeleton **here** —
 *   the board's column skeletons and the table's row skeletons belong to those panes, where there
 *   is a shape to stand in for. A skeleton in this notice would be a second rendering of the same
 *   state.
 * - `empty` is one factual line. No illustration, no apology.
 * - **`filteredEmpty` is not `empty`.** "No tasks match this filter" and "there are no tasks" are
 *   different truths with different exits, and only the first one can be reset. 6B.2 names the
 *   distinction; here it is structural — a different key, a different glyph, a different class, and
 *   an action the other kind does not carry.
 * - `partial` reports a result the backend itself called incomplete.
 * - `error` renders `errors.<code>` from `normalizeApiError` and carries exactly one action. The
 *   trace id lives in support detail, never in the line.
 * - **`forbidden` is not `empty`.** A reader who may not see a board is told so rather than shown an
 *   empty one, and is never offered the action that was denied: an action passed for this kind is
 *   dropped, and the caller hears about it in development.
 *
 * Distinctness is structural, not tonal: kind drives the role, the glyph, the class and the
 * `data-state-kind` attribute, so no two kinds can render the same tree.
 */

import { useTranslations } from 'next-intl'

import { StateNotice } from '@/design-system'

import { toTranslationValues } from '../../model/translation-values'
import {
  TASKS_STATE_MESSAGE_KEY,
  type TasksStateNoticeProps,
} from './contract'

/**
 * Thin adapter over the canonical design-system `StateNotice` (the component moved there, markup
 * and CSS unchanged). Legacy prop mapping: `messageKey`/`params` -> `message` (translated here with
 * the root translator), `action.labelKey` -> `action.label`, `traceId` -> `traceId` plus
 * `supportLabel` (`tasks.states.supportDetail`). The `data-sara-tasks-pane="state"` marker stays.
 */
export function TasksStateNotice({
  kind,
  messageKey,
  params,
  action = null,
  traceId = null,
  className,
}: TasksStateNoticeProps) {
  /* Root translator, no namespace: one notice renders `tasks.*` for its own states and `errors.*`
     for a normalized failure. */
  const t = useTranslations()

  return (
    <StateNotice
      action={action ? { label: t(action.labelKey), onAction: action.onAction } : null}
      className={className}
      data-sara-tasks-pane="state"
      kind={kind}
      message={t(messageKey ?? TASKS_STATE_MESSAGE_KEY[kind], toTranslationValues(params))}
      supportLabel={t('tasks.states.supportDetail')}
      traceId={traceId}
      warnPrefix="tasks"
    />
  )
}
