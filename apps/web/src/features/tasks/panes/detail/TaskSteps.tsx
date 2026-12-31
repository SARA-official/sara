'use client'

/**
 * The drawer's Steps section — canon "SARA Tasks Calm", the `secSubs` block.
 *
 * The canon draws a header with a meta count, a list of rows that each tick as a whole — a ring, a
 * filled ring with a tick, a strike-through when done — and "No steps yet." when there are none. The
 * mark is the round `Checkbox` ("done"), the line is its label.
 *
 * **Two controls the canon does not draw.** The canon's empty state offers one affordance, an AI
 * "break it into steps" that has no endpoint behind it, and it draws no way to add or remove a step
 * by hand. The surface this replaces had both, they were deleted with the old drawer in #184, and
 * the owner asked for the capability back — so the section carries a plain inline composer and a
 * per-step remove. Recorded as a deviation in the commit that introduced it. Nothing here draws the
 * AI affordance: an endpoint-free button is a promise the product cannot keep.
 *
 * **The count is the backend's, the list is the backend's, and they are read separately.** The
 * meta beside the heading is `task.progress` — the same projection the card and the row print — and
 * it is never derived from the array underneath it (§25). The two can disagree for the length of
 * one round trip after a toggle, which is the honest rendering of two facts that arrive at
 * different times; every command invalidates the read model, so the disagreement resolves itself.
 *
 * **Removal is confirmed and says so.** A deleted step does not come back, so §18.4 wants a verb, a
 * target and a consequence, and `AlertDialog` is the primitive that takes those three separately —
 * the same one the selection bar uses for bulk delete. The target is the step's own sentence, so
 * the reader confirms the thing they are looking at rather than "1 item".
 *
 * **Always open.** The canon's header is a disclosure, and the design system has an `Accordion`,
 * but nothing in this feature uses it yet; introducing a feature's first disclosure primitive
 * inside a section that is four rows tall on a phone is a larger change than the section. The
 * header renders as the canon draws it, without the chevron it does not earn.
 */

import { useCallback, useId, useState, type KeyboardEvent } from 'react'
import { useTranslations } from 'next-intl'

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTrigger,
  Button,
  Checkbox,
  Field,
  Input,
} from '@/design-system'

import { useTaskSteps } from '../../data/use-task-subtasks'
import type { TaskStepView } from '../../model/subtasks'
import type { TaskProgressView } from '../../model/read-model'
import { SectionFailure, SectionLoading } from './SectionStates'
import styles from './TaskSteps.module.css'

/* Key names as constants, not inline literals: the feature-wide no-text-inference guard reads
   `=== '<uppercase>` as a comparison against content, and a keyboard key is not content. Same
   reasoning, same spelling as `panes/board/TaskBoardColumn.tsx`. */
const ADD_KEY = 'Enter'
const CLEAR_KEY = 'Escape'

export interface TaskStepsProps {
  taskId: string
  /** The backend's sentence and its numbers. Printed, never recomputed. */
  progress: TaskProgressView
  /** True while an edit elsewhere in the drawer is in flight. Disables this section too. */
  busy?: boolean
}

export function TaskSteps({ taskId, progress, busy = false }: TaskStepsProps) {
  const t = useTranslations('tasks')
  const root = useTranslations()
  const headingId = useId()
  const composerId = useId()
  const stepsId = useId()
  const [composing, setComposing] = useState(false)
  const [draft, setDraft] = useState('')

  const {
    addStep,
    busy: commandInFlight,
    failure,
    loadFailure,
    loading,
    removeStep,
    retry,
    steps,
    toggleStep,
  } = useTaskSteps(taskId)

  const disabled = busy || commandInFlight

  const commitDraft = useCallback(() => {
    const title = draft.trim()
    if (!title) return
    addStep(title)
    setDraft('')
  }, [addStep, draft])

  const toggleComposer = () => {
    setDraft('')
    setComposing((wasOpen) => !wasOpen)
  }

  const handleComposerKey = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === ADD_KEY) {
        event.preventDefault()
        commitDraft()
        return
      }

      if (event.key !== CLEAR_KEY) return

      /* The composer is the nearest open surface, even before anything has been typed. Close it
         first so Escape does not unexpectedly close the Task detail behind it. */
      event.preventDefault()
      event.stopPropagation()
      setDraft('')
      setComposing(false)
    },
    [commitDraft]
  )

  return (
    <section aria-labelledby={headingId} className={styles.section} data-sara-tasks-section="steps">
      <div className={styles.header}>
        <h2 className={styles.title} id={headingId}>
          {t('detail.steps.title')}
        </h2>
        {/* Tabular figures: the count sits next to the heading and changes one digit at a time;
            with no steps yet the line says what a step is. */}
        <span className={styles.meta}>
          {progress.total > 0 ? root(progress.labelKey, progress.labelParams) : t('detail.steps.hint')}
        </span>
      </div>

      {loading ? <SectionLoading label={t('detail.steps.loading')} /> : null}

      {/* A read that did not answer says so under its own heading, and says why: the section
          sentence names *which* section failed, the line under it is the backend's own reason
          carried through `toTaskDetailFailure`, and the control offers the only thing the reader
          can do about it. `status` rather than `alert` — this is the section reporting itself, not
          an edit of the reader's that was lost. */}
      {loadFailure ? (
        <SectionFailure failure={loadFailure} onRetry={retry} title={t('detail.steps.error')} />
      ) : null}

      {!loading && !loadFailure ? (
        <>
          {steps.length > 0 ? (
            <ul className={styles.list}>
              {steps.map((step) => (
                <li className={styles.item} key={step.id}>
                  {/* A label, so the whole line ticks the step while the mark keeps its own name and keys. */}
                  <label
                    className={styles.toggle}
                    data-disabled={disabled || undefined}
                    htmlFor={`${stepsId}-${step.id}`}
                  >
                    <Checkbox
                      aria-label={
                        step.done
                          ? t('detail.steps.toggleOpen', { title: step.title })
                          : t('detail.steps.toggleDone', { title: step.title })
                      }
                      checked={step.done}
                      disabled={disabled}
                      flush
                      id={`${stepsId}-${step.id}`}
                      onCheckedChange={() => toggleStep(step)}
                      shape="round"
                      size="sm"
                    />
                    <span className={styles.stepTitle} data-done={step.done}>
                      {step.title}
                    </span>
                  </label>

                  <RemoveStep disabled={disabled} onConfirm={() => removeStep(step)} step={step} />
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.hint}>{t('detail.steps.empty')}</p>
          )}

          <span className={styles.addRow}>
            {composing ? (
              <Button
                appearance="toolbar"
                aria-controls={composerId}
                aria-expanded
                aria-label={t('actions.close')}
                disabled={disabled}
                icon="action.close"
                iconOnly
                onClick={toggleComposer}
                type="button"
                variant="ghost"
              />
            ) : (
              <Button
                appearance="toolbar"
                aria-expanded={false}
                aria-label={t('detail.steps.add')}
                disabled={disabled}
                disabledLook="dimmed"
                leadingIcon="action.create"
                onClick={toggleComposer}
                type="button"
                variant="ghost"
              >
                {t('detail.steps.add')}
              </Button>
            )}
          </span>

          {composing ? (
            <Field id={composerId} label={t('detail.steps.add')}>
              <Input
                autoFocus
                disabled={disabled}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={handleComposerKey}
                placeholder={t('detail.steps.addPlaceholder')}
                type="text"
                value={draft}
              />
            </Field>
          ) : null}
        </>
      ) : null}

      {failure ? (
        <p className={styles.failureLine} role="alert">
          {root(failure.messageKey, failure.params)}
        </p>
      ) : null}
    </section>
  )
}

/**
 * One step's remove, behind the confirmation a hard delete owes the reader.
 *
 * A dialog per row rather than one dialog driven by a `pendingStep`: Radix returns focus to the
 * trigger that opened it, and a single shared dialog has no trigger to return focus to — the reader
 * would cancel and land at the top of the document.
 */
function RemoveStep({
  disabled,
  onConfirm,
  step,
}: {
  disabled: boolean
  onConfirm: () => void
  step: TaskStepView
}) {
  const t = useTranslations('tasks')
  const [open, setOpen] = useState(false)

  return (
    <AlertDialog onOpenChange={setOpen} open={open}>
      <AlertDialogTrigger asChild>
        <Button
          aria-label={t('detail.steps.remove', { title: step.title })}
          disabled={disabled}
          disabledLook="dimmed"
          icon="action.close"
          iconOnly
          size="xs"
          type="button"
          variant="ghost"
        />
      </AlertDialogTrigger>
      <AlertDialogContent
        cancelLabel={t('detail.steps.removeConfirmCancel')}
        confirmLabel={t('detail.steps.removeConfirmAction')}
        consequence={t('detail.steps.removeConfirmBody')}
        onConfirm={() => {
          setOpen(false)
          onConfirm()
        }}
        target={step.title}
        title={t('detail.steps.removeConfirmTitle')}
        verb={t('detail.steps.removeConfirmVerb')}
      />
    </AlertDialog>
  )
}
