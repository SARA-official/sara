'use client'

/** Normal child Tasks for the open Task. Checklist items remain owned by `TaskSteps`. */

import {
  useCallback,
  useId,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { Badge, Button, Field, Input, StatusBadge } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import { taskPriorityTranslationKey } from '../../model/priority'
import type { Task } from '@/lib/api/tasks'

import { useTaskChildren, useTaskParent } from '../../data/use-task-children'
import type { TaskAssigneeOption } from './contract'
import { SectionFailure, SectionLoading } from './SectionStates'
import styles from './TaskChildren.module.css'

const KEY_ESCAPE = 'Escape'

function taskHref(taskId: string): string {
  return `/tasks?task=${encodeURIComponent(taskId)}`
}

function navigateInPlace(
  event: MouseEvent<HTMLAnchorElement>,
  taskId: string,
  onNavigate: (taskId: string) => void
): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return
  }
  event.preventDefault()
  onNavigate(taskId)
}

function childAssigneeLabel(
  child: Task,
  options: readonly TaskAssigneeOption[],
  unassigned: string,
  unavailable: string
): string {
  const reference = child.assigned_agent_id
    ? { kind: 'agent' as const, id: child.assigned_agent_id }
    : child.assignee_user_profile_id
      ? { kind: 'user' as const, id: child.assignee_user_profile_id }
      : null

  if (!reference) return unassigned
  return (
    options.find((option) => option.kind === reference.kind && option.id === reference.id)?.label ??
    unavailable
  )
}

export interface TaskParentLinkProps {
  parentTaskId: string
  onNavigate: (taskId: string) => void
  mobile?: boolean
}

/** The child's named parent. Loading and refusal never fall back to a UUID. */
export function TaskParentLink({ parentTaskId, onNavigate, mobile = false }: TaskParentLinkProps) {
  const t = useTranslations('tasks')
  const { loadFailure, loading, parent, retry } = useTaskParent(parentTaskId)

  if (loading) {
    return <SectionLoading label={t('detail.children.parentLoading')} rows={1} />
  }

  if (loadFailure || !parent) {
    return (
      <span className={styles.parentFailure}>
        <span>{t('detail.children.parentUnavailable')}</span>
        <Button hitArea="always" onClick={retry} size="xs" type="button" variant="neutral">
          {t('actions.retry')}
        </Button>
      </span>
    )
  }

  return (
    <a
      className={styles.parentLink}
      href={taskHref(parent.id)}
      onClick={(event) => navigateInPlace(event, parent.id, onNavigate)}
    >
      {mobile ? <Badge data-task-badge="" icon={false} size="sm">{parent.title}</Badge> : parent.title}
    </a>
  )
}

export interface TaskChildrenProps {
  taskId: string
  parentTaskId: string | null
  assigneeOptions: readonly TaskAssigneeOption[]
  onNavigate: (taskId: string) => void
  busy?: boolean
}

export function TaskChildren({
  taskId,
  parentTaskId,
  assigneeOptions,
  onNavigate,
  busy = false,
}: TaskChildrenProps) {
  const t = useTranslations('tasks')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const headingId = useId()
  const fieldId = useId()
  const [composing, setComposing] = useState(false)
  const [draft, setDraft] = useState('')

  const canAddChildren = parentTaskId === null
  const {
    addChild,
    busy: creating,
    children,
    failure,
    loadFailure,
    loading,
    retry,
  } = useTaskChildren(taskId, { enabled: canAddChildren })
  const disabled = busy || creating

  const submit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (!draft.trim() || disabled) return
      const created = await addChild(draft)
      if (!created) return
      setDraft('')
      setComposing(false)
    },
    [addChild, disabled, draft]
  )

  const openComposer = () => setComposing(true)

  const handleFieldKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== KEY_ESCAPE) return
    event.preventDefault()
    event.stopPropagation()
    setDraft('')
    setComposing(false)
  }, [])

  return (
    <section
      aria-labelledby={headingId}
      className={styles.section}
      data-sara-tasks-section="children"
    >
      <div className={styles.header}>
        <h2 className={styles.title} id={headingId}>
          {loading || loadFailure || !canAddChildren
            ? t('detail.children.title')
            : t('detail.children.titleCount', { count: children.length })}
        </h2>
        <span className={styles.hintInline}>{t('detail.children.hint')}</span>
      </div>

      {!canAddChildren ? (
        <p className={styles.hint}>{t('detail.children.oneLevel')}</p>
      ) : loading ? (
        <SectionLoading label={t('detail.children.loading')} />
      ) : loadFailure ? (
        <SectionFailure failure={loadFailure} onRetry={retry} title={t('detail.children.error')} />
      ) : children.length > 0 ? (
        <ul className={styles.list}>
          {children.map((child) => {
            const assignee = childAssigneeLabel(
              child,
              assigneeOptions,
              root('tasks.relations.noAssignee'),
              t('detail.children.assigneeUnavailable')
            )
            return (
              <li className={styles.item} key={child.id}>
                <a
                  className={styles.childLink}
                  href={taskHref(child.id)}
                  onClick={(event) => navigateInPlace(event, child.id, onNavigate)}
                >
                  {child.title}
                </a>
                <StatusBadge size="xs" status={child.status} translate={(key) => root(key)} />
                <span className={styles.metadata}>
                  <span>{assignee}</span>
                  <span aria-hidden="true">·</span>
                  <span>{root(taskPriorityTranslationKey(child.priority))}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {child.due_date
                      ? t('detail.children.due', {
                          date: child.due_date.includes('T')
                            ? `${formatDisplayDate(locale, child.due_date)} ${formatDisplayTime(locale, child.due_date)}`
                            : formatDisplayDate(locale, child.due_date),
                        })
                      : t('detail.children.noDue')}
                  </span>
                </span>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className={styles.hint}>{t('detail.children.empty')}</p>
      )}

      {canAddChildren && !composing ? (
        <span className={styles.addRow}>
          <Button
            align="start"
            appearance="toolbar"
            aria-label={t('detail.children.add')}
            disabled={disabled}
            disabledLook="dimmed"
            hitArea="always"
            leadingIcon="action.create"
            onClick={openComposer}
            type="button"
            variant="ghost"
          >
            {t('detail.children.addBox')}
          </Button>
        </span>
      ) : null}

      {canAddChildren && composing ? (
        <form className={styles.composer} onSubmit={(event) => void submit(event)}>
          <Field label={t('detail.children.newTitle')}>
            <Input
              disabled={disabled}
              id={fieldId}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleFieldKeyDown}
              placeholder={t('detail.children.addPlaceholder')}
              type="text"
              value={draft}
            />
          </Field>
          <div className={styles.composerActions}>
            <Button
              disabled={disabled}
              hitArea="always"
              onClick={() => {
                setDraft('')
                setComposing(false)
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t('detail.children.cancel')}
            </Button>
            <Button
              disabled={disabled || !draft.trim()}
              hitArea="always"
              loading={creating}
              size="sm"
              type="submit"
            >
              {t('detail.children.create')}
            </Button>
          </div>
        </form>
      ) : null}

      {failure ? (
        <p className={styles.failureLine} role="alert">
          {root(failure.messageKey, failure.params)}
        </p>
      ) : null}
    </section>
  )
}
