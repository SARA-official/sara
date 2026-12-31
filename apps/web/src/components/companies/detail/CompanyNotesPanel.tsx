'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { PanelCard, SaraIcon, StateNotice } from '@/design-system'
import { notesApi, type Note } from '@/lib/api/notes'
import { PanelLoading } from './PanelParts'
import styles from './detail-panels.module.css'

interface CompanyNotesPanelProps {
  entityId: string
  entityType?: 'company' | 'project'
  title: string
  emptyLabel: string
  loadingLabel: string
  errorLabel: string
  retryLabel: string
}

export async function loadAllNotes(
  entityType: 'company' | 'project',
  entityId: string
): Promise<Note[]> {
  const notes: Note[] = []
  const noteIds = new Set<string>()
  let page = 1
  let expectedTotal: number | null = null

  while (true) {
    const result = await notesApi.listNotesPage({
      linked_entity_type: entityType,
      linked_entity_id: entityId,
      page,
      page_size: 100,
      sort_by: 'updated_at',
      sort_order: 'desc',
    })

    expectedTotal ??= result.page_info.total
    if (result.page_info.total !== expectedTotal) {
      throw new Error('The note total changed while the complete company result was loading.')
    }
    for (const note of result.items) {
      if (noteIds.has(note.id)) {
        throw new Error('A note was repeated before the complete company result was loaded.')
      }
      noteIds.add(note.id)
      notes.push(note)
    }

    if (!result.page_info.has_next_page) {
      if (notes.length !== expectedTotal) {
        throw new Error('The note read ended before the complete company result was loaded.')
      }
      return notes
    }
    if (result.page_info.page !== page || page >= result.page_info.total_pages) {
      throw new Error('The note page metadata did not provide a complete forward path.')
    }
    page += 1
  }
}

export function CompanyNotesPanel({
  entityId,
  entityType = 'company',
  title,
  emptyLabel,
  loadingLabel,
  errorLabel,
  retryLabel,
}: CompanyNotesPanelProps) {
  const t = useTranslations('crm.companiesWorkspace')
  const [notes, setNotes] = useState<Note[] | null>(null)
  const [error, setError] = useState(false)
  const [request, setRequest] = useState(0)
  const retry = useCallback(() => setRequest((value) => value + 1), [])

  useEffect(() => {
    let active = true
    setNotes(null)
    setError(false)
    void loadAllNotes(entityType, entityId)
      .then((items) => {
        if (active) setNotes(items)
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
    }
  }, [entityId, entityType, request])

  return (
    <PanelCard title={title} icon="entity.note" aside={notes ? String(notes.length) : undefined}>
      {!notes && !error ? <PanelLoading label={loadingLabel} /> : null}
      {error ? (
        <StateNotice
          kind="error"
          message={errorLabel}
          action={{ label: retryLabel, onAction: retry }}
        />
      ) : null}
      {notes?.length === 0 ? <StateNotice kind="empty" message={emptyLabel} /> : null}

      {notes && notes.length > 0 ? (
        <div className={styles.rows}>
          {notes.map((note) => (
            <Link
              className={styles.linkRow}
              href={`/notes?note=${encodeURIComponent(note.id)}`}
              key={note.id}
            >
              <span className={styles.copy}>
                <strong className={styles.rowTitle} title={note.title} aria-label={note.title}>
                  {note.title}
                </strong>
                {note.preview_text ? (
                  <span className={styles.rowText}>{note.preview_text}</span>
                ) : null}
              </span>
              <span className={styles.rowMeta}>
                {note.pinned ? <SaraIcon name="action.pin" size="xs" label={t('notes.pinned')} /> : null}
                <time dateTime={note.updated_at}>
                  {new Date(note.updated_at).toLocaleDateString()}
                </time>
              </span>
            </Link>
          ))}
        </div>
      ) : null}
    </PanelCard>
  )
}
