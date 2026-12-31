'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { PanelCard, StateNotice } from '@/design-system'
import { assetsAPI, type AssetListItem } from '@/lib/api/assets'
import { PanelLoading } from './PanelParts'
import styles from './detail-panels.module.css'

interface CompanyDocumentsPanelProps {
  entityId: string
  entityType?: 'company' | 'project'
  title: string
  emptyLabel: string
  loadingLabel: string
  errorLabel: string
  retryLabel: string
}

function formatFileSize(value: number | string | null): string {
  const bytes = typeof value === 'string' ? Number(value) : value
  if (bytes === null || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

async function loadAllDocuments(
  entityType: 'company' | 'project',
  entityId: string
): Promise<AssetListItem[]> {
  const items: AssetListItem[] = []
  const cursors = new Set<string>()
  let cursor: string | undefined

  do {
    const page = await assetsAPI.listAssets({
      entity_type: entityType,
      entity_id: entityId,
      cursor,
      limit: 100,
    })
    items.push(...page.items)

    if (!page.next_cursor) return items
    if (cursors.has(page.next_cursor)) {
      throw new Error('The document cursor repeated before the complete result was loaded.')
    }
    cursors.add(page.next_cursor)
    cursor = page.next_cursor
  } while (cursor)

  return items
}

export function CompanyDocumentsPanel({
  entityId,
  entityType = 'company',
  title,
  emptyLabel,
  loadingLabel,
  errorLabel,
  retryLabel,
}: CompanyDocumentsPanelProps) {
  const [documents, setDocuments] = useState<AssetListItem[] | null>(null)
  const [error, setError] = useState(false)
  const [request, setRequest] = useState(0)

  const retry = useCallback(() => setRequest((value) => value + 1), [])

  useEffect(() => {
    let active = true
    setDocuments(null)
    setError(false)

    void loadAllDocuments(entityType, entityId)
      .then((items) => {
        if (active) setDocuments(items)
      })
      .catch(() => {
        if (active) setError(true)
      })

    return () => {
      active = false
    }
  }, [entityId, entityType, request])

  return (
    <PanelCard title={title} icon="entity.file" aside={documents ? String(documents.length) : undefined}>
      {!documents && !error ? <PanelLoading label={loadingLabel} /> : null}
      {error ? (
        <StateNotice
          kind="error"
          message={errorLabel}
          action={{ label: retryLabel, onAction: retry }}
        />
      ) : null}
      {documents?.length === 0 ? <StateNotice kind="empty" message={emptyLabel} /> : null}

      {documents && documents.length > 0 ? (
        <div className={styles.rows}>
          {documents.map((document) => (
            <Link
              className={styles.linkRow}
              href={`/dam?asset=${encodeURIComponent(document.id)}`}
              key={document.id}
            >
              <span className={styles.copy}>
                <strong className={styles.rowTitle}>
                  {document.title || document.original_filename}
                </strong>
                <span className={styles.rowText}>
                  {document.original_filename} · {document.mime} ·{' '}
                  {formatFileSize(document.size_bytes)}
                </span>
              </span>
              <span className={styles.rowMeta}>
                {new Date(document.updated_at).toLocaleDateString()}
              </span>
            </Link>
          ))}
        </div>
      ) : null}
    </PanelCard>
  )
}
