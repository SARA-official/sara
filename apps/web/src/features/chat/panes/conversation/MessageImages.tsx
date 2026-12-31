'use client'

/**
 * The pictures a turn was sent with (owner's choice 3A, 2026-12-30): whole, in rows as wide as the text, without a
 * name or a size. A tap opens the full screen viewer over all pictures of the message; name, size, download and the
 * way into Files live there.
 */
import { useEffect, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'

import { ImageRows, ImageViewer } from '@/design-system'
import { assetsAPI } from '@/lib/api/assets'
import { formatFileSize } from '@/lib/file-size'
import { useToast } from '@/lib/toast'

import { imageRatio } from '../../model/image-ratios'
import type { ChatMessageFileView } from '../../model/read-model'
import type { MessagePicture, PictureSize } from './use-message-images'
import styles from './MessageFiles.module.css'

export function isMessageImage(file: ChatMessageFileView): boolean {
  return Boolean(file.mime?.toLowerCase().startsWith('image/')) && file.readiness !== 'deleted'
}

async function saveImage(file: ChatMessageFileView): Promise<void> {
  const { blob } = await assetsAPI.fetchAssetFile(file.assetId)
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = file.filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 5000)
}

export function MessageImages({
  files,
  pictures,
  load,
  renderRetry,
}: {
  files: readonly ChatMessageFileView[]
  pictures: ReadonlyMap<string, MessagePicture>
  load: (file: ChatMessageFileView, size: PictureSize) => void
  renderRetry: (file: ChatMessageFileView) => ReactNode
}) {
  const t = useTranslations('chat')
  const locale = useLocale()
  const { toast } = useToast()
  const shown = files.filter((file) => !pictures.get(file.assetId)?.failed)
  /* The list the reader opened stays the list while it is open, even when one of its pictures turns out unreadable. */
  const [open, setOpen] = useState<{ ids: readonly string[]; index: number } | null>(null)
  /* The pictures whose place in the row has come into view. */
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set())
  const byId = new Map(files.map((file) => [file.assetId, file]))
  const opened = open?.ids.flatMap((id) => byId.get(id) ?? []) ?? []

  useEffect(() => {
    for (const file of files) if (seen.has(file.assetId)) load(file, 'preview')
    if (open) for (const file of opened.slice(Math.max(0, open.index - 1), open.index + 2)) load(file, 'original')
  })

  const download = (file: ChatMessageFileView) =>
    saveImage(file).catch(() => toast({ title: t('files.downloadFailed'), variant: 'destructive' }))

  return (
    <>
      <ImageRows
        images={shown.map((file) => ({
          id: file.assetId,
          ratio: imageRatio(file),
          src: pictures.get(file.assetId)?.preview ?? null,
        }))}
        onNear={(id) => setSeen((now) => (now.has(id) ? now : new Set(now).add(id)))}
        label={t('files.images')}
        imageLabel={(index) =>
          t('files.imageOf', { current: index + 1, count: shown.length, name: shown[index]?.filename ?? '' })
        }
        moreLabel={(count) => t('files.moreImages', { count })}
        onOpen={(index) => setOpen({ ids: shown.map((file) => file.assetId), index })}
      />
      {open && opened.length > 0 ? (
        <ImageViewer
          images={opened.map((file) => {
            const picture = pictures.get(file.assetId)
            return {
              id: file.assetId,
              name: file.filename,
              // The preview the reader tapped stays until the original is there.
              src: picture?.original ?? picture?.preview ?? null,
              failed: picture?.failed,
              caption: (
                <Link className={styles.viewerName} href={`/dam?asset=${file.assetId}`} title={t('files.openInFiles')}>
                  {file.filename}
                </Link>
              ),
              meta: (
                <span className={styles.viewerMeta}>
                  {formatFileSize(locale, file.sizeBytes)}
                  {renderRetry(file)}
                </span>
              ),
            }
          })}
          index={Math.min(open.index, opened.length - 1)}
          onIndexChange={(index) => setOpen((now) => (now ? { ...now, index } : now))}
          onClose={() => setOpen(null)}
          onDownload={(index) => {
            const file = opened[index]
            if (file) void download(file)
          }}
          labels={{
            title: t('files.viewerTitle'),
            close: t('files.viewerClose'),
            download: t('files.download'),
            previous: t('files.previousImage'),
            next: t('files.nextImage'),
            loading: t('files.imageLoading'),
            failed: t('files.imageFailed'),
            position: (current, count) => t('files.imagePosition', { current, count }),
          }}
        />
      ) : null}
    </>
  )
}
