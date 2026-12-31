'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import { Alert, Button, Field, SearchField, Skeleton } from '@/design-system'
import { outboundApi, type OutboundAttachment } from '@/lib/api/outbound'
import { outboundKeys, useOutboundAttachmentCandidates } from '@/lib/queries/outbound'
import { sameAttachment } from './composer-state'
import styles from './composer.module.css'

interface Props {
  attached: OutboundAttachment[]
  disabled: boolean
  onAttach: (attachment: OutboundAttachment) => void
}

/**
 * Adds files from the caller's own DAM, or uploads a new one into it. Core lists only files the
 * send check would accept as the caller's own and says which are still processing; a processing
 * file may be attached, and Core holds the send until it is ready.
 */
export function ComposerAttachmentPicker({ attached, disabled, onAttach }: Props) {
  const t = useTranslations('crm.contactsV2.compose.picker')
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState('')
  const [search, setSearch] = useState('')
  const [cursors, setCursors] = useState<Array<string | null>>([null])
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const cursor = cursors[cursors.length - 1] ?? null
  const candidates = useOutboundAttachmentCandidates(search, cursor, open)

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setSearch(input.trim())
      setCursors([null])
    }, 300)
    return () => window.clearTimeout(timeout)
  }, [input])

  const upload = async (file: File | undefined) => {
    if (!file) return
    setUploading(true)
    setUploadError(null)
    try {
      onAttach(await outboundApi.uploadAttachment(file))
      await queryClient.invalidateQueries({
        queryKey: outboundKeys.attachmentCandidates('', null).slice(0, 2),
      })
    } catch (cause) {
      setUploadError(cause instanceof Error ? cause.message : t('uploadFailed'))
    } finally {
      setUploading(false)
      if (fileInput.current) fileInput.current.value = ''
    }
  }

  const page = candidates.data
  const offset = cursor ? Number(cursor) : 0

  return (
    <div className={styles.picker}>
      <div className={styles.actions} data-align="start">
        <Button
          type="button"
          variant="neutral"
          size="sm"
          disabled={disabled}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {t('fromFiles')}
        </Button>
        <Button
          type="button"
          variant="neutral"
          size="sm"
          disabled={disabled}
          loading={uploading}
          onClick={() => fileInput.current?.click()}
        >
          {uploading ? t('uploading') : t('upload')}
        </Button>
        <input
          ref={fileInput}
          type="file"
          hidden
          aria-label={t('upload')}
          onChange={(event) => void upload(event.target.files?.[0])}
        />
      </div>
      {uploadError ? (
        <Alert tone="danger" density="compact" icon="status.danger" description={uploadError} />
      ) : null}
      {open ? (
        <div className={styles.pickerPanel}>
          <Field label={t('search')}>
            <SearchField
              placeholder={t('search')}
              value={input}
              onChange={setInput}
              clearLabel={t('clearSearch')}
              autoComplete="off"
            />
          </Field>
          {candidates.isLoading ? (
            <div role="status" aria-label={t('loading')} className={styles.pickerPanel}>
              <Skeleton size="md" />
              <Skeleton size="md" />
              <Skeleton size="md" />
            </div>
          ) : null}
          {candidates.isError ? (
            <Alert
              tone="danger"
              density="compact"
              icon="status.danger"
              description={t('loadFailed')}
            />
          ) : null}
          {page && page.total === 0 ? (
            <p className={styles.hint}>{search ? t('noMatches') : t('empty')}</p>
          ) : null}
          {page && page.items.length > 0 ? (
            <>
              <ul className={styles.candidateList}>
                {page.items.map((item) => {
                  const already = attached.some((value) =>
                    sameAttachment(value, { asset_id: item.asset_id, version: item.version })
                  )
                  return (
                    <li key={`${item.asset_id}:${item.version}`}>
                      <span>
                        {item.filename} · v{item.version}
                        {item.state !== 'ready' ? ` · ${t(`state.${item.state}`)}` : ''}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={disabled || already || item.state === 'unavailable'}
                        onClick={() =>
                          onAttach({
                            asset_id: item.asset_id,
                            version: item.version,
                            filename: item.filename,
                          })
                        }
                      >
                        {already ? t('attached') : t('attach')}
                      </Button>
                    </li>
                  )
                })}
              </ul>
              <p className={styles.hint}>
                {t('range', {
                  from: offset + 1,
                  to: offset + page.items.length,
                  total: page.total,
                })}
              </p>
              <div className={styles.actions} data-align="start">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={cursors.length <= 1}
                  onClick={() => setCursors((value) => value.slice(0, -1))}
                >
                  {t('previous')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!page.next_cursor}
                  onClick={() => setCursors((value) => [...value, page.next_cursor])}
                >
                  {t('next')}
                </Button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
