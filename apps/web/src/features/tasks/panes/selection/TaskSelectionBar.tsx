'use client'

/**
 * The bulk selection bar.
 *
 * Three things are load-bearing here, and each one is a rule this milestone is judged on:
 *
 * - **The scope is said, not implied.** `scopeMessageKey` is required and the sentence renders
 *   beside the count without a condition, so "12 selected" is never on screen without what those
 *   twelve are drawn from. 6B.3 permits scoping selection to the loaded page only on that
 *   condition; an ambiguous "select all" beside a Delete control is a data-loss hazard.
 * - **A failed item is named with its own reason.** Per-item failures are listed with the
 *   backend's own `errors.<code>` line each, never summarised into "some items failed" (UI-003).
 *   The item is named by title — a UUID is never primary user-facing content (UI-004) — and an
 *   item whose title the caller does not have is rendered as its reason alone.
 * - **Every action is one command.** Each control calls one callback with the whole selection.
 *   There is no per-id loop behind any of them.
 *
 * ## The confirmation dialogue, and why this one exists
 *
 * The house pattern established on 6C is: a destructive action acts at once and offers an undo, and
 * there is no confirmation dialogue (`docs/design/redesign-execution/6C-parity.md`, rows 37 and 72).
 * Bulk delete deviates from it deliberately, and the deviation is the honest reading of three
 * measured facts rather than a preference:
 *
 * 1. **There is no undo to offer.** `POST /api/tasks/bulk/delete` runs `tasks.delete` through
 *    CoreEngine, which sets `deleted_at` and publishes no restore path — no endpoint, no route, no
 *    client function. An undo affordance here would be a claim the product cannot honour, which is
 *    a worse failure than a dialogue.
 * 2. **The backend already treats this click as the confirmation.** `destructiveBoundary.ts` waives
 *    the hat-autonomy block for a direct human UI `tasks.delete` on the stated grounds that "direct
 *    human actions from the workspace UI are already explicit user confirmations". If the surface
 *    does not obtain that confirmation, nothing else in the stack does.
 * 3. **WRK-004 requires the semantics to be explicit.** Delete semantics MUST be explicit
 *    (`docs/rules/workspace-records.md`), and Implementation-Spec §18.4 requires an explicit verb, a
 *    target identity and a consequence for a destructive action. The `AlertDialog` primitive is the
 *    one surface in the design system that takes exactly those three as separate props, and the
 *    target states the real count of the real selection.
 *
 * The deviation is scoped to bulk delete. Every other command on this bar acts at once and reports
 * its outcome, which is the house pattern unchanged.
 */

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import type { TaskPriorityKey, TaskWorkflowStatusKey } from '@sara/contracts'
import { STATUS_TRANSLATION_KEY, TASK_WORKFLOW_STATUS_KEYS } from '@sara/contracts'

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTrigger,
  Button,
  Combobox,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type ComboboxOption,
} from '@/design-system'

import {
  hasRetryableFailure,
  taskBulkOutcomeMessageKey,
  taskBulkOutcomeValues,
} from '../../data/bulk-commands'
import { TASK_PRIORITY_KEYS, taskPriorityTranslationKey } from '../../model/priority'
import type { TaskSelectionBarProps } from './contract'
import styles from './TaskSelectionBar.module.css'

/** "Off every board". Board ids are UUIDs, so a sentinel without a hyphen cannot collide with one. */
const NO_BOARD_VALUE = 'none'

/** The combobox value that means explicit unassignment. Every real option is `kind:id`. */
const UNASSIGNED_VALUE = 'unassigned'

function parseAssigneeValue(value: string): { kind: 'user' | 'agent'; id: string } | null {
  const separator = value.indexOf(':')
  if (separator <= 0) return null
  const kind = value.slice(0, separator)
  const id = value.slice(separator + 1)
  if (!id) return null
  return { kind: kind === 'agent' ? 'agent' : 'user', id }
}

export function TaskSelectionBar({
  selectedCount,
  scopeMessageKey,
  scopeMessageParams,
  maxSelectable,
  onClear,
  onSetStatus,
  onSetPriority,
  onAssign,
  onMoveToBoard,
  onDelete,
  boardOptions,
  assigneeOptions = [],
  failureTitles = {},
  busy,
  outcome,
  onDismissOutcome,
  requestFailure = null,
  onDismissRequestFailure,
  onRetryFailures,
}: TaskSelectionBarProps) {
  const t = useTranslations('tasks')
  /* Root translator: the bar renders `tasks.*` for its own copy, `status.*` for the status options
     and `errors.*` for every per-item reason, in one component. */
  const root = useTranslations()
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  const overLimit = selectedCount > maxSelectable
  const retryable = outcome ? hasRetryableFailure(outcome) : false

  useEffect(() => {
    if (process.env.NODE_ENV === 'production') return
    if (outcome?.countsDisagree) {
      // The bar renders `results`, because that is the part with names attached. The disagreement
      // with `summary` is a backend diagnostic and is never resolved silently.
      console.warn(
        `[tasks] TaskSelectionBar received a bulk outcome whose summary disagrees with its results: ${outcome.succeeded} + ${outcome.failed} reported against ${outcome.succeededIds.length} + ${outcome.failures.length} listed.`
      )
    }
  }, [outcome])

  if (selectedCount === 0 && !outcome && !requestFailure) return null

  const assigneeChoices: ComboboxOption[] = [
    { value: UNASSIGNED_VALUE, label: root('tasks.relations.noAssignee') },
    ...assigneeOptions.map((option) => ({
      value: `${option.kind}:${option.id}`,
      label: option.label,
      description: t(`selection.assigneeKind.${option.kind}`),
      searchText: option.label,
    })),
  ]

  const boardChoices: ComboboxOption[] = [
    { value: NO_BOARD_VALUE, label: root('tasks.relations.noBoard') },
    ...boardOptions.map((option) => ({ value: option.id, label: option.label })),
  ]

  /* The four fields never hold a value: their text names the action, so it reads the same in all of
     them, whichever component draws the field. */
  const pickLabel = (label: string) => <span className={styles.pickLabel}>{label}</span>

  return (
    <section
      aria-label={t('selection.regionLabel')}
      className={styles.bar}
      data-sara-tasks-pane="selection"
    >
      {selectedCount > 0 ? (
        <>
          <div className={styles.summary}>
            <p className={styles.count}>{t('selection.count', { count: selectedCount })}</p>
            {/* Unconditional beside the count: the scope is a condition of scoping, not a caption. */}
            <p className={styles.scope} data-sara-tasks-scope="selection">
              {root(scopeMessageKey, scopeMessageParams)}
            </p>
            {overLimit ? (
              <p className={styles.limit}>{t('selection.limit', { max: maxSelectable })}</p>
            ) : null}
          </div>

          <div className={styles.actions}>
            <span className={styles.pick} data-disabled={busy || undefined}>
            <Select
              disabled={busy}
              onValueChange={(value) => onSetStatus(value as TaskWorkflowStatusKey)}
              value=""
            >
              <SelectTrigger
                aria-label={t('selection.setStatus')}
                fill
                size="sm"
              >
                <SelectValue placeholder={pickLabel(t('selection.setStatus'))} />
              </SelectTrigger>
              <SelectContent>
                {TASK_WORKFLOW_STATUS_KEYS.map((status) => (
                  <SelectItem key={status} value={status}>
                    {root(STATUS_TRANSLATION_KEY[status])}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            </span>

            <span className={styles.pick} data-disabled={busy || undefined}>
            <Select
              disabled={busy}
              onValueChange={(value) => onSetPriority(value as TaskPriorityKey)}
              value=""
            >
              <SelectTrigger
                aria-label={t('selection.setPriority')}
                fill
                size="sm"
              >
                <SelectValue placeholder={pickLabel(t('selection.setPriority'))} />
              </SelectTrigger>
              <SelectContent>
                {TASK_PRIORITY_KEYS.map((priority) => (
                  <SelectItem key={priority} value={priority}>
                    {root(taskPriorityTranslationKey(priority))}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            </span>

            {/* Rendered only with something to choose from: an empty combobox is not a control. */}
            {assigneeOptions.length > 0 ? (
              <span className={styles.pick} data-pick="assignee" data-disabled={busy || undefined}>
              <Combobox
                disabled={busy}
                emptyMessage={t('selection.assignEmpty')}
                label={t('selection.assign')}
                onValueChange={(value) => onAssign(value ? parseAssigneeValue(value) : null)}
                options={assigneeChoices}
                placeholder={pickLabel(t('selection.assign'))}
                searchLabel={t('selection.assign')}
                searchPlaceholder={t('selection.assignSearchPlaceholder')}
                size="sm"
                value={null}
              />
              </span>
            ) : null}

            {boardOptions.length > 0 ? (
              <span className={styles.pick} data-pick="board" data-disabled={busy || undefined}>
              <Combobox
                disabled={busy}
                emptyMessage={t('selection.moveEmpty')}
                label={t('selection.moveToBoard')}
                onValueChange={(value) =>
                  onMoveToBoard(!value || value === NO_BOARD_VALUE ? null : value)
                }
                options={boardChoices}
                placeholder={pickLabel(t('selection.moveToBoard'))}
                searchLabel={t('selection.moveToBoard')}
                searchPlaceholder={t('selection.moveSearchPlaceholder')}
                size="sm"
                value={null}
              />
              </span>
            ) : null}

            <span className={styles.spacer} />

            <AlertDialog onOpenChange={setConfirmingDelete} open={confirmingDelete}>
              <AlertDialogTrigger asChild>
                <Button disabled={busy} size="sm" variant="danger">
                  {t('actions.delete')}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent
                cancelLabel={t('selection.delete.cancel')}
                confirmLabel={t('selection.delete.confirm')}
                consequence={t('selection.delete.consequence')}
                onConfirm={() => {
                  setConfirmingDelete(false)
                  onDelete()
                }}
                /* The real count of the real selection: the dialogue names what will be deleted. */
                target={t('selection.delete.target', { count: selectedCount })}
                title={t('selection.delete.title')}
                verb={t('selection.delete.verb')}
              />
            </AlertDialog>

            <Button disabled={busy} onClick={onClear} size="sm" variant="ghost">
              {t('actions.clearSelection')}
            </Button>
          </div>
        </>
      ) : null}

      {outcome ? (
        <div
          aria-live={outcome.kind === 'allFailed' ? 'assertive' : 'polite'}
          className={styles.outcome}
          data-counts-disagree={outcome.countsDisagree}
          data-outcome-kind={outcome.kind}
          role={outcome.kind === 'allFailed' ? 'alert' : 'status'}
        >
          <p className={styles.outcomeLine}>
            {root(taskBulkOutcomeMessageKey(outcome), taskBulkOutcomeValues(outcome))}
          </p>

          {/* One line per failure, each with the backend's own reason. Never a count. */}
          {outcome.failures.length > 0 ? (
            <ul className={styles.failures}>
              {outcome.failures.map((failure) => {
                const title = failureTitles[failure.taskId]
                return (
                  <li className={styles.failure} key={failure.taskId}>
                    {title ? <span className={styles.failureTitle}>{title}</span> : null}
                    <span className={styles.failureReason}>
                      {root(failure.messageKey, failure.params)}
                    </span>
                  </li>
                )
              })}
            </ul>
          ) : null}

          <div className={styles.outcomeActions}>
            {/* Offered because the backend called at least one failure retryable, never because of
                a code this surface recognised. */}
            {onRetryFailures && retryable ? (
              <Button disabled={busy} onClick={onRetryFailures} size="sm" variant="secondary">
                {t('actions.retryFailures')}
              </Button>
            ) : null}
            <Button onClick={onDismissOutcome} size="sm" variant="ghost">
              {t('actions.dismiss')}
            </Button>
          </div>
        </div>
      ) : null}

      {requestFailure ? (
        <div
          aria-live="assertive"
          className={styles.outcome}
          data-request-failure-code={requestFailure.code}
          role="alert"
        >
          <p className={styles.outcomeLine}>
            {root(requestFailure.messageKey, requestFailure.params)}
          </p>
          {onDismissRequestFailure ? (
            <div className={styles.outcomeActions}>
              <Button onClick={onDismissRequestFailure} size="sm" variant="ghost">
                {t('actions.dismiss')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
