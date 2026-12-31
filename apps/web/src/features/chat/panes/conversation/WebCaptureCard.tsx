'use client'

/**
 * A screenshot or PDF that `web_browse` captured during the turn, shown under the reply.
 *
 * The card renders Core's own capture projection (`web_captures`) and nothing else: page title,
 * the URL the browser ended on, and the capture time. The picture is not embedded in the message —
 * it is read through the ordinary authorized asset download when the card scrolls into view, and
 * only bytes that really are the declared raster type become an object URL. A reader who may not
 * read the asset therefore sees the unavailable state, never the image.
 *
 * The title is third-party page content and stays in its own language; everything else is chrome.
 */

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'

import { Dialog, DialogContent, SaraIcon } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import { assetsAPI } from '@/lib/api/assets'

import type { ChatWebCaptureView } from '../../model/read-model'
import styles from './WebCaptureCard.module.css'

type PreviewState =
  | { status: 'idle' | 'loading' | 'unavailable' }
  | { status: 'ready'; url: string }

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]

function readHeader(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob.slice(0, PNG_SIGNATURE.length))
  })
}

/**
 * A `web_browse` screenshot is always a PNG. Only bytes that carry the PNG signature become an
 * object URL, re-typed as `image/png` — the same rule the Files preview applies to raster assets.
 */
async function pngPreviewBlob(blob: Blob): Promise<Blob | null> {
  const header = await readHeader(blob)
  const isPng =
    header.length >= PNG_SIGNATURE.length &&
    PNG_SIGNATURE.every((byte, index) => header[index] === byte)
  return isPng ? blob.slice(0, blob.size, 'image/png') : null
}

function sourceDomain(url: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname
  } catch {
    return null
  }
}

/** Loads the screenshot once the card is near the viewport; revokes the object URL on unmount. */
function useScreenshotPreview(capture: ChatWebCaptureView) {
  const holder = useRef<HTMLDivElement>(null)
  const isScreenshot = capture.kind === 'screenshot'
  const [visible, setVisible] = useState(false)
  const [preview, setPreview] = useState<PreviewState>({ status: 'idle' })

  useEffect(() => {
    if (!isScreenshot || visible) return
    const element = holder.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [isScreenshot, visible])

  useEffect(() => {
    if (!isScreenshot || !visible) return
    let cancelled = false
    let objectUrl: string | null = null
    setPreview({ status: 'loading' })
    void assetsAPI
      .fetchAssetFile(capture.assetId)
      .then((file) => pngPreviewBlob(file.blob))
      .then((blob) => {
        if (cancelled) return
        if (!blob) {
          setPreview({ status: 'unavailable' })
          return
        }
        objectUrl = URL.createObjectURL(blob)
        setPreview({ status: 'ready', url: objectUrl })
      })
      .catch(() => {
        if (!cancelled) setPreview({ status: 'unavailable' })
      })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [capture.assetId, isScreenshot, visible])

  return { holder, preview }
}

export interface WebCaptureCardProps {
  capture: ChatWebCaptureView
}

export function WebCaptureCard({ capture }: WebCaptureCardProps) {
  const t = useTranslations('chat')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const [enlarged, setEnlarged] = useState(false)
  const { holder, preview } = useScreenshotPreview(capture)

  const domain = sourceDomain(capture.finalUrl)
  const title = capture.title ?? domain ?? t('capture.untitled')
  const kindLabel = capture.kind === 'pdf' ? t('capture.kindPdf') : t('capture.kindScreenshot')
  const filesHref = `/dam?asset=${encodeURIComponent(capture.assetId)}`

  return (
    <figure
      className={styles.root}
      data-sara-chat-web-capture={capture.assetId}
      data-capture-kind={capture.kind}
    >
      <div ref={holder} className={styles.preview} data-preview-state={preview.status}>
        {capture.kind === 'pdf' ? (
          <Link
            className={styles.previewAction}
            href={filesHref}
            aria-label={t('capture.openInFiles')}
          >
            <SaraIcon name="entity.file" size="md" decorative />
            <span className={styles.previewNote}>{kindLabel}</span>
          </Link>
        ) : preview.status === 'ready' ? (
          <button
            type="button"
            className={styles.previewAction}
            onClick={() => setEnlarged(true)}
            aria-label={t('capture.enlarge', { title })}
          >
            {/* An object URL of bytes Core served through the authorized asset download. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className={styles.image} src={preview.url} alt="" />
          </button>
        ) : (
          <span
            className={styles.previewPlaceholder}
            role={preview.status === 'unavailable' ? 'note' : 'status'}
          >
            <SaraIcon name="entity.file" size="md" decorative />
            <span className={styles.previewNote}>
              {preview.status === 'unavailable' ? t('capture.unavailable') : t('capture.loading')}
            </span>
          </span>
        )}
      </div>

      <figcaption className={styles.caption}>
        <span className={styles.title}>
          <span className={styles.kind}>{kindLabel}</span>
          <span className={styles.titleText}>{title}</span>
        </span>
        <span className={styles.meta}>
          {capture.finalUrl && domain ? (
            <a
              className={styles.link}
              href={capture.finalUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t('capture.openSource', { domain })}
            >
              {domain}
              <SaraIcon name="navigation.external" size="xs" decorative />
            </a>
          ) : null}
          {capture.fetchedAt ? (
            <time className={styles.time} dateTime={capture.fetchedAt}>
              {t('capture.capturedAt', {
                date: formatDisplayDate(locale, capture.fetchedAt),
                time: formatDisplayTime(locale, capture.fetchedAt),
              })}
            </time>
          ) : null}
          <Link className={styles.link} href={filesHref}>
            {t('capture.openInFiles')}
          </Link>
        </span>
      </figcaption>

      {preview.status === 'ready' ? (
        <Dialog open={enlarged} onOpenChange={setEnlarged}>
          <DialogContent
            title={title}
            description={domain ?? undefined}
            closeLabel={t('capture.close')}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className={styles.fullImage} src={preview.url} alt={title} />
            <p className={styles.dialogLinks}>
              <Link className={styles.link} href={filesHref}>
                {t('capture.openInFiles')}
              </Link>
            </p>
          </DialogContent>
        </Dialog>
      ) : null}
    </figure>
  )
}
