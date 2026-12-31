'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { FilePickerItem } from '@/design-system'
import { outboundApi, type OutboundAttachment } from '@/lib/api/outbound'

const PAGE_SIZE = 30

/** Stable picker id of one DAM file version. */
export const attachmentId = (attachment: Pick<OutboundAttachment, 'asset_id' | 'version'>) =>
  `${attachment.asset_id}:${attachment.version}`

function extensionOf(filename: string, mime: string): string {
  const dot = filename.lastIndexOf('.')
  if (dot > 0 && dot < filename.length - 1) return filename.slice(dot + 1).toLowerCase()
  return (mime.split('/')[1] ?? '').slice(0, 4).toLowerCase()
}

export interface PickerCandidate {
  item: FilePickerItem
  attachment: OutboundAttachment
  /** Core says the file is still being processed; it may be attached, the send waits for it. */
  processing: boolean
}

/**
 * Adapts Core's attachment candidate list (server `search`, cursor paging, own files only) to the
 * FilePicker pattern: debounced search, accumulated pages for infinite scroll, upload into the DAM.
 * The type filter, "for this contact" and "recently used" sections need Core (see composerCapabilities).
 */
export function useAttachmentPickerData(enabled: boolean) {
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [rows, setRows] = useState<PickerCandidate[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const known = useRef(new Map<string, PickerCandidate>())
  const generation = useRef(0)
  const loadingRef = useRef(false)

  useEffect(() => {
    const timeout = window.setTimeout(() => setSearch(query.trim()), 300)
    return () => window.clearTimeout(timeout)
  }, [query])

  const fetchPage = useCallback(async (term: string, cursor: string | null, reset: boolean) => {
    const mine = reset ? ++generation.current : generation.current
    loadingRef.current = true
    setLoading(true)
    setFailed(false)
    try {
      const page = await outboundApi.attachmentCandidates({ search: term, cursor, limit: PAGE_SIZE })
      if (mine !== generation.current) return
      const mapped = page.items
        .filter((candidate) => candidate.state !== 'unavailable')
        .map<PickerCandidate>((candidate) => ({
          item: {
            id: attachmentId(candidate),
            title: candidate.filename,
            ext: extensionOf(candidate.filename, candidate.mime),
            sizeBytes: candidate.size_bytes ?? 0,
            createdAt: candidate.updated_at,
          },
          attachment: {
            asset_id: candidate.asset_id,
            version: candidate.version,
            filename: candidate.filename,
          },
          processing: candidate.state === 'processing',
        }))
      for (const row of mapped) known.current.set(row.item.id, row)
      setRows((current) => (reset ? mapped : [...current, ...mapped]))
      setTotal(page.total)
      setNextCursor(page.next_cursor)
    } catch {
      if (mine === generation.current) setFailed(true)
    } finally {
      if (mine === generation.current) {
        loadingRef.current = false
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    void fetchPage(search, null, true)
  }, [enabled, search, fetchPage])

  const loadMore = useCallback(() => {
    if (!nextCursor || loadingRef.current) return
    void fetchPage(search, nextCursor, false)
  }, [fetchPage, nextCursor, search])

  const retry = useCallback(() => void fetchPage(search, null, true), [fetchPage, search])

  /** Uploads into the DAM; the picker then selects the returned item through `onToggle`. */
  const upload = useCallback(async (files: File[]): Promise<FilePickerItem[]> => {
    const created: FilePickerItem[] = []
    for (const file of files) {
      const attachment = await outboundApi.uploadAttachment(file)
      const item: FilePickerItem = {
        id: attachmentId(attachment),
        title: attachment.filename ?? file.name,
        ext: extensionOf(attachment.filename ?? file.name, file.type),
        sizeBytes: file.size,
        createdAt: new Date(),
      }
      known.current.set(item.id, { item, attachment, processing: false })
      created.push(item)
    }
    return created
  }, [])

  const lookup = useCallback((id: string) => known.current.get(id) ?? null, [])

  return {
    query,
    setQuery,
    rows,
    total,
    hasMore: nextCursor !== null,
    loading,
    failed,
    loadMore,
    retry,
    upload,
    lookup,
  }
}
