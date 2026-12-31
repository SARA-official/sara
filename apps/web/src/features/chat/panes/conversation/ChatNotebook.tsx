'use client'

import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'

import { toChatAppError } from '@/features/chat/data/api-errors'
import { Button } from '@/design-system/primitives/Button'
import { Skeleton } from '@/design-system/primitives/Skeleton'
import type { UiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import {
  fetchChatNotebook,
  deleteChatNotebookLine,
  type ChatNotebookLine,
} from '@/lib/api/chat-notebook'
import { resolveClientTimezone } from '@/lib/locale-cookie'
import { useToast } from '@/lib/toast'
import styles from './ChatNotebook.module.css'

/** SARA's scratchpad of one conversation, newest line first. The menu of the chat opens it. */
export function ChatNotebook({ threadId, onChanged }: {
  /** Null for a new chat: it has no scratchpad yet. */
  threadId: string | null
  /** A line was deleted, so the number the menu shows has changed. */
  onChanged?: () => void
}) {
  const t = useTranslations('chat.notebook')
  const locale = useLocale() as UiLocale
  const { toast } = useToast()
  const root = useRef<HTMLDivElement>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  // Older pages the reader asked for. Valid only while the first page keeps the same continuation
  // (a changed first page moves the page boundary, so loaded pages would leave a gap).
  const [more, setMore] = useState<{
    base: string | null
    notes: ChatNotebookLine[]
    next: string | null
    loading: boolean
    failed: boolean
  } | null>(null)
  useEffect(() => {
    setMore(null)
  }, [threadId])
  const query = useQuery({
    queryKey: ['chat-notebook', threadId],
    queryFn: () => fetchChatNotebook(threadId!),
    enabled: Boolean(threadId),
    // SARA may write a line while the reader looks at them.
    refetchInterval: (query) => (query.state.status !== 'error' ? 5000 : false),
  })
  const deleteLine = async (unitId: string) => {
    if (deleting || !threadId) return
    // The button goes with its line: the focus waits at the top of the scratchpad.
    root.current?.focus({ preventScroll: true })
    setDeleting(unitId)
    try {
      await deleteChatNotebookLine(threadId, unitId)
      await query.refetch()
      onChanged?.()
      toast({ variant: 'success', title: t('deleteSuccess') })
    } catch (error) {
      const denied = toChatAppError(error).code === 'CHAT_SCRATCHPAD_DELETE_FORBIDDEN'
      toast({ variant: 'destructive', title: t(denied ? 'deleteForbidden' : 'deleteError') })
    } finally {
      setDeleting(null)
    }
  }
  const firstCursor = query.data?.next_cursor ?? null
  const extra = more && more.base === firstCursor ? more : null
  const loadMore = async () => {
    const cursor = extra ? extra.next : firstCursor
    if (!cursor || extra?.loading || !threadId) return
    setMore({ base: firstCursor, notes: extra?.notes ?? [], next: cursor, loading: true, failed: false })
    try {
      const page = await fetchChatNotebook(threadId, cursor)
      setMore((current) => ({
        base: firstCursor,
        notes: [...(current?.base === firstCursor ? current.notes : []), ...page.notes],
        next: page.has_more ? (page.next_cursor ?? null) : null,
        loading: false,
        failed: false,
      }))
    } catch {
      setMore({ base: firstCursor, notes: extra?.notes ?? [], next: cursor, loading: false, failed: true })
    }
  }
  const firstNotes = query.isError ? [] : (query.data?.notes ?? [])
  const seenIds = new Set(firstNotes.map((note) => note.unit_id))
  const notes = [
    ...firstNotes,
    ...(extra?.notes ?? []).filter((note) => !seenIds.has(note.unit_id)),
  ].sort((a, b) => b.observed_at.localeCompare(a.observed_at))
  const hasMore = !query.isError && (extra ? extra.next !== null : Boolean(query.data?.has_more))
  const totalCount = query.data?.total_count ?? notes.length
  const loading = Boolean(threadId) && query.isPending
  const partial = !query.isError && query.data?.complete === false

  return (
    <div ref={root} className={styles.root} tabIndex={-1} data-testid="chat-notebook">
      <p>{t('about')}</p>
      {loading ? <div className={styles.loading} aria-busy="true"><Skeleton /><Skeleton /></div> : null}
      {query.isError ? <p role="status">{t('loadError')}</p> : null}
      {partial ? <p role="status">{t('partial')}</p> : null}
      {notes.length ? (
        <ol className={styles.lines}>
          {notes.map((note) => (
            <li key={note.unit_id} className={styles.line}>
              <div className={styles.note}>
                <time dateTime={note.observed_at}>
                  {formatDisplayDate(locale, note.observed_at, 'stamp', resolveClientTimezone())}
                </time>
                <p className={styles.text}>{note.text}</p>
              </div>
              <span className={styles.delete}>
                <Button
                  variant="ghost"
                  size="md"
                  iconOnly
                  icon="action.delete"
                  aria-label={t('delete')}
                  disabled={Boolean(deleting)}
                  onClick={() => {
                    void deleteLine(note.unit_id)
                  }}
                />
              </span>
            </li>
          ))}
        </ol>
      ) : loading || query.isError || partial ? null : (
        <p>
          <strong className={styles.empty}>{t('emptyTitle')}</strong>
          {t('emptyDescription')}
        </p>
      )}
      {hasMore ? (
        <div role="status" className={styles.more}>
          <p>{extra?.failed ? t('loadMoreError') : t('shownOfTotal', { shown: notes.length, total: totalCount })}</p>
          <Button
            variant="secondary"
            size="sm"
            loading={extra?.loading}
            onClick={() => {
              void loadMore()
            }}
          >
            {t('showMore')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
