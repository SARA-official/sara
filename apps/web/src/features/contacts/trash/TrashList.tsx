'use client'

import { useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  EmptyState,
  Skeleton,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import {
  defaultContactsTrashCopy,
  formatServerDate,
  type ContactsTrashCopy,
  type ContactsTrashItem,
  type ContactsTrashRead,
  type ContactsTrashRestoreResult,
} from './types'
import styles from './trash.module.css'

interface Props {
  read: ContactsTrashRead | null
  locale?: string
  copy?: Partial<ContactsTrashCopy>
  selectedIds?: readonly string[]
  onSelectionChange?: (ids: readonly string[]) => void
  onRestore: (item: ContactsTrashItem) => Promise<ContactsTrashRestoreResult>
  onBulkRestore?: (
    items: readonly ContactsTrashItem[]
  ) => Promise<readonly ContactsTrashRestoreResult[]>
  onNextPage?: (cursor: string) => void
  onPreviousPage?: () => void
  onRetry?: () => void
}

function mergeCopy(copy: Partial<ContactsTrashCopy> | undefined): ContactsTrashCopy {
  return { ...defaultContactsTrashCopy, ...copy }
}

function resultMessage(result: ContactsTrashRestoreResult, copy: ContactsTrashCopy): string | null {
  if (result.status === 'conflict') return copy.conflict
  if (result.status === 'expired') return copy.expired
  return result.status === 'restored' ? null : (result.message ?? copy.restoreDisabled)
}

/** Renders only the server response; no deadline or capability is derived in the browser. */
export function TrashList({
  read,
  locale = 'en',
  copy: copyOverrides,
  selectedIds: controlledSelectedIds,
  onSelectionChange,
  onRestore,
  onBulkRestore,
  onNextPage,
  onPreviousPage,
  onRetry,
}: Props) {
  const copy = useMemo(() => mergeCopy(copyOverrides), [copyOverrides])
  const [localSelectedIds, setLocalSelectedIds] = useState<readonly string[]>([])
  const [pendingIds, setPendingIds] = useState<readonly string[]>([])
  const [messages, setMessages] = useState<readonly string[]>([])
  const selectedIds = controlledSelectedIds ?? localSelectedIds
  const data = read?.data

  if (!read)
    return (
      <div role="status" aria-label={copy.loading} className={styles.skeletons}>
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} size="lg" />
        ))}
      </div>
    )
  if (read.data === null) {
    return (
      <section aria-label={copy.title}>
        <StateNotice
          kind="error"
          message={read.availability.state === 'forbidden' ? copy.unavailable : copy.error}
          action={onRetry ? { label: copy.retry, onAction: onRetry } : null}
        />
      </section>
    )
  }
  if (!data) return null

  const setSelection = (ids: readonly string[]) => {
    if (controlledSelectedIds === undefined) setLocalSelectedIds(ids)
    onSelectionChange?.(ids)
  }
  const toggle = (id: string, checked: boolean) =>
    setSelection(checked ? [...selectedIds, id] : selectedIds.filter((selected) => selected !== id))
  const selectedItems = data.items.filter((item) => selectedIds.includes(item.id))

  async function restoreItem(item: ContactsTrashItem) {
    setPendingIds((ids) => [...ids, item.id])
    setMessages([])
    try {
      const result = await onRestore(item)
      const message = resultMessage(result, copy)
      if (message) setMessages([message])
      if (result.status === 'restored') setSelection(selectedIds.filter((id) => id !== item.id))
    } finally {
      setPendingIds((ids) => ids.filter((id) => id !== item.id))
    }
  }

  async function restoreSelected() {
    if (!selectedItems.length || !onBulkRestore) return
    setPendingIds(selectedItems.map((item) => item.id))
    setMessages([])
    try {
      const results = await onBulkRestore(selectedItems)
      const failures = results.flatMap((result) => {
        const message = resultMessage(result, copy)
        return message ? [message] : []
      })
      setMessages(failures)
      setSelection(
        selectedItems
          .filter(
            (item) =>
              !results.some((result) => result.id === item.id && result.status === 'restored')
          )
          .map((item) => item.id)
      )
    } finally {
      setPendingIds([])
    }
  }

  return (
    <section aria-label={copy.title} className={styles.trash}>
      <header className="sr-only">
        <h2>{copy.title}</h2>
        <p>
          {data.count.relation === 'unknown'
            ? copy.unavailable
            : `${data.count.value}${data.count.relation === 'lower_bound' ? '+' : ''}`}
        </p>
      </header>
      {messages.length ? (
        <Alert tone="warning" density="compact" role="alert">
          <ul className={styles.messages}>
            {messages.map((message, index) => (
              <li key={`${message}-${index}`}>{message}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
      {data.items.length === 0 ? (
        <EmptyState
          className={styles.empty}
          state="empty"
          presentation="first-use"
          icon="action.delete"
          title={copy.empty}
          description={copy.emptyHint}
        />
      ) : null}
      {data.items.length ? (
        <Table appearance="quiet" density="compact">
          <TableHeader>
            <TableRow>
              <TableHead>
                <span className="sr-only">{copy.selected(0)}</span>
              </TableHead>
              <TableHead>{copy.name}</TableHead>
              <TableHead>{copy.deletedAt}</TableHead>
              <TableHead>{copy.deletedBy}</TableHead>
              <TableHead>{copy.purgeAt}</TableHead>
              <TableHead>
                <span className="sr-only">{copy.restore}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody
            emptyColumnCount={6}
            emptyState={{ state: 'empty', title: copy.empty, description: copy.empty }}
          >
            {data.items.map((item) => {
              const pending = pendingIds.includes(item.id)
              const canRestore = item.can_restore && item.lifecycle.state === 'trash'
              const deletedAt = item.lifecycle.state === 'trash' ? item.lifecycle.deleted_at : null
              const deletedBy = item.lifecycle.state === 'trash' ? item.lifecycle.deleted_by : null
              const purgeAt = item.lifecycle.state === 'trash' ? item.lifecycle.purge_at : null
              return (
                <TableRow key={item.id}>
                  <TableCell>
                    <Checkbox
                      flush
                      aria-label={copy.selected(1)}
                      checked={selectedIds.includes(item.id)}
                      onCheckedChange={(checked) => toggle(item.id, checked === true)}
                      disabled={pending || !canRestore}
                    />
                  </TableCell>
                  <TableCell>{item.display_name}</TableCell>
                  <TableCell>
                    <span className={styles.oneLine}>
                      {deletedAt ? formatServerDate(deletedAt, locale) : '—'}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className={styles.by} title={deletedBy ?? undefined}>
                      {deletedBy ?? '—'}
                    </div>
                  </TableCell>
                  <TableCell>
                    <span className={styles.oneLine}>
                      {purgeAt ? formatServerDate(purgeAt, locale) : '—'}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className={styles.oneLine}>
                      <Button
                        type="button"
                        variant="neutral"
                        size="sm"
                        disabled={pending || !canRestore}
                        title={canRestore ? undefined : copy.restoreDisabled}
                        onClick={() => void restoreItem(item)}
                      >
                        {pending ? copy.loading : copy.restore}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      ) : null}
      {selectedItems.length && onBulkRestore ? (
        <Button
          type="button"
          size="sm"
          disabled={pendingIds.length > 0}
          onClick={() => void restoreSelected()}
        >
          {copy.restoreSelected} ({copy.selected(selectedItems.length)})
        </Button>
      ) : null}
      <nav aria-label={copy.pages} className={styles.pages}>
        <Button
          type="button"
          variant="neutral"
          size="sm"
          disabled={!onPreviousPage}
          onClick={onPreviousPage}
        >
          {copy.previous}
        </Button>
        <Button
          type="button"
          variant="neutral"
          size="sm"
          disabled={!data.page_info.has_more || !data.page_info.next_cursor || !onNextPage}
          onClick={() => data.page_info.next_cursor && onNextPage?.(data.page_info.next_cursor)}
        >
          {copy.next}
        </Button>
      </nav>
    </section>
  )
}
