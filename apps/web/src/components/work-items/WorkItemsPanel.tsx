'use client'

import { useId, useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
} from '@/design-system'

import styles from './WorkItemsPanel.module.css'

/**
 * The work items stored by the workspace's installed dev-control plugin (PLG-L07).
 *
 * Four outcomes are kept apart, because only one of them means the backlog is empty: not loaded
 * yet, the request failed, dev-control is not installed, and the list loaded. An unmapped status is
 * shown as unmapped with the source's own string rather than folded into a known one.
 */

export const WORK_ITEMS_NAMESPACE = 'settings.workItems' as const

export type WorkItemStatusValue = 'open' | 'in_progress' | 'blocked' | 'done' | 'unknown'
export type NewWorkItemStatus = Exclude<WorkItemStatusValue, 'unknown'>

export interface WorkItemView {
  readonly id: string
  readonly title: string
  readonly sources: readonly string[]
  readonly status: WorkItemStatusValue
  /** The source's own string, shown when this vocabulary does not map it. */
  readonly rawStatus: string
}

export interface CoverageView {
  readonly total: number
  readonly mapped: number
  readonly unknown: number
  readonly unmappedRawStatuses: readonly string[]
}

export type WorkItemsLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly reason: string }
  | {
      readonly status: 'not-installed'
      /** The state of a dev-control installation that exists but is not active, if any. */
      readonly installationState: string | null
    }
  | {
      readonly status: 'loaded'
      readonly items: readonly WorkItemView[]
      readonly coverage: CoverageView | null
      readonly truncated: boolean
    }

const STATUSES: readonly NewWorkItemStatus[] = ['open', 'in_progress', 'blocked', 'done']
const STATUS_KEYS: Record<WorkItemStatusValue, string> = {
  open: 'status.open',
  in_progress: 'status.inProgress',
  blocked: 'status.blocked',
  done: 'status.done',
  unknown: 'status.unknown',
}

function CreateWorkItemForm({
  onCreate,
}: {
  onCreate: (title: string, status: NewWorkItemStatus) => Promise<void>
}) {
  const t = useTranslations(WORK_ITEMS_NAMESPACE)
  const statusId = useId()
  const [title, setTitle] = useState('')
  const [status, setStatus] = useState<NewWorkItemStatus>('open')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = title.trim()
    if (trimmed.length === 0 || busy) return
    setBusy(true)
    setFailed(false)
    try {
      await onCreate(trimmed, status)
      setTitle('')
      setStatus('open')
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <form
        method="post"
        onSubmit={submit}
        className={styles.form}
        aria-label={t('create.ariaLabel')}
      >
        <Field className={styles.titleField} label={t('create.title')}>
          <Input
            value={title}
            maxLength={500}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={t('create.titlePlaceholder')}
          />
        </Field>
        <div className={styles.statusField}>
          <Label htmlFor={statusId}>{t('create.status')}</Label>
          <Select value={status} onValueChange={(value) => setStatus(value as NewWorkItemStatus)}>
            <SelectTrigger fill id={statusId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATUSES.map((value) => (
                <SelectItem key={value} value={value}>
                  {t(STATUS_KEYS[value])}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button type="submit" disabled={title.trim().length === 0} loading={busy}>
          {t('create.submit')}
        </Button>
        {/* Stays until the next attempt; the title is still in the field and the button tries again. */}
        {failed ? (
          <div className={styles.failure}>
            <Alert density="compact" icon="status.error" title={t('create.failed')} tone="danger" />
          </div>
        ) : null}
      </form>
    </Card>
  )
}

const STATUS_TONE: Record<WorkItemStatusValue, 'neutral' | 'info' | 'success' | 'warning'> = {
  open: 'neutral',
  in_progress: 'info',
  blocked: 'warning',
  done: 'success',
  unknown: 'neutral',
}

export function WorkItemsPanel({
  state,
  onCreate,
}: {
  state: WorkItemsLoadState
  onCreate?: (title: string, status: NewWorkItemStatus) => Promise<void>
}) {
  const t = useTranslations(WORK_ITEMS_NAMESPACE)
  if (state.status === 'loading') {
    return (
      <div aria-label={t('loading.title')} className={styles.list} role="status">
        {[0, 1, 2, 3].map((row) => (
          <Skeleton key={row} size="lg" />
        ))}
      </div>
    )
  }
  if (state.status === 'failed') {
    return (
      <Alert
        description={t('failed.detail', { reason: state.reason })}
        icon="status.error"
        title={t('failed.title')}
        tone="danger"
      />
    )
  }
  if (state.status === 'not-installed') {
    return (
      <EmptyState
        description={
          state.installationState === null
            ? t('notInstalled.detail')
            : t('notInstalled.inactive', { state: state.installationState })
        }
        icon="entity.integration"
        state="empty"
        title={t('notInstalled.title')}
      />
    )
  }

  return (
    <div className={styles.panel}>
      {onCreate ? <CreateWorkItemForm onCreate={onCreate} /> : null}

      {state.coverage === null || state.coverage.unknown === 0 ? null : (
        <Alert
          data-testid="coverage-gap"
          description={t('coverage.unmapped', {
            statuses: state.coverage.unmappedRawStatuses.join(', '),
          })}
          role="status"
          title={t('coverage.gap', {
            unknown: state.coverage.unknown,
            total: state.coverage.total,
          })}
          tone="neutral"
        />
      )}

      {state.items.length === 0 ? (
        <EmptyState
          description={t('empty.detail')}
          icon="entity.task"
          state="empty"
          title={t('empty.title')}
        />
      ) : (
        <ul className={styles.list} data-testid="work-item-list">
          {state.items.map((item) => (
            <li key={item.id}>
              <Card className={styles.item} size="sm">
                <span className={styles.itemTitle}>{item.title}</span>
                <span className={styles.itemMeta}>
                  <span>{item.sources.join(' + ')} · </span>
                  <Badge size="xs" tone={STATUS_TONE[item.status]}>
                    {item.status === 'unknown'
                      ? t('status.unmapped', { raw: item.rawStatus })
                      : t(STATUS_KEYS[item.status])}
                  </Badge>
                </span>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {state.truncated ? (
        <p className={styles.note} data-testid="truncated">
          {t('truncated')}
        </p>
      ) : null}
    </div>
  )
}
