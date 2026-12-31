'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { authFetch } from '@/lib/auth-utils'
import { assetsAPI } from '@/lib/api/assets'
import { safeRasterPreviewBlob, trustedCoreAssetFileUrl } from './safeRasterPreview'

type ImageAsset = {
  id: string
  mime: string
  status: string
  size_bytes: number | string | null
  original_image_url?: string | null
  thumbnail_image_url?: string | null
  current_version: number
  original_filename: string
}

const THUMBNAIL_BYTE_LIMIT = 256 * 1024

export function DamAssetImage({
  asset,
  thumbnail = false,
  className,
  children,
  loadingFallback,
}: {
  asset: ImageAsset
  thumbnail?: boolean
  className?: string
  children: ReactNode
  loadingFallback?: ReactNode
}) {
  const t = useTranslations('dam')
  const holder = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(!thumbnail)
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const size = Number(asset.size_bytes)
  const eligible =
    /^(image\/png|image\/jpeg|image\/webp)$/i.test(asset.mime) &&
    (!thumbnail ||
      (asset.status === 'ready' &&
        Number.isFinite(size) &&
        size > 0 &&
        size <= THUMBNAIL_BYTE_LIMIT))
  const directUrl = thumbnail ? asset.thumbnail_image_url || asset.original_image_url || null : null

  const authenticatedDirectUrl = trustedCoreAssetFileUrl(directUrl, asset.id)

  useEffect(() => {
    if (!thumbnail || (!eligible && !directUrl) || visible) return
    const element = holder.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [directUrl, eligible, thumbnail, visible])

  useEffect(() => {
    if ((!eligible && !directUrl) || !visible || (directUrl && !authenticatedDirectUrl)) return
    let cancelled = false
    let objectUrl: string | null = null
    const controller = new AbortController()
    setUrl(null)
    setFailed(false)
    const fileRequest = authenticatedDirectUrl
      ? (async () => {
          const response = await authFetch(authenticatedDirectUrl, {
            signal: controller.signal,
            cache: 'no-store',
            redirect: 'error',
          })
          if (!response.ok) throw new Error('Image unavailable')
          return {
            blob: await response.blob(),
            mime: response.headers.get('Content-Type')?.split(';')[0] || '',
            filename: asset.original_filename,
          }
        })()
      : assetsAPI.fetchAssetFile(asset.id, { signal: controller.signal })
    void fileRequest
      .then(async (file) => {
        if (cancelled) return
        if (thumbnail && file.blob.size > THUMBNAIL_BYTE_LIMIT) {
          setFailed(true)
          return
        }
        const safeBlob = await safeRasterPreviewBlob(file, directUrl ? file.mime : asset.mime)
        if (cancelled) return
        if (!safeBlob) {
          setFailed(true)
          return
        }
        objectUrl = URL.createObjectURL(safeBlob)
        setUrl(objectUrl)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [
    asset.id,
    asset.current_version,
    asset.mime,
    asset.status,
    directUrl,
    authenticatedDirectUrl,
    eligible,
    thumbnail,
    visible,
  ])

  const imageUrl = visible ? (directUrl && !authenticatedDirectUrl ? directUrl : url) : null

  return (
    <span
      ref={holder}
      className={className}
      title={
        thumbnail && !directUrl && asset.status === 'ready' && size > THUMBNAIL_BYTE_LIMIT
          ? t('preview.thumbnailLimit')
          : undefined
      }
    >
      {imageUrl && !failed ? (
        // Core signs the selected image bytes; the client never reads derivative storage paths.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={imageUrl}
          alt={thumbnail ? '' : asset.original_filename}
          onError={() => setFailed(true)}
        />
      ) : !failed && (eligible || directUrl) && loadingFallback ? (
        loadingFallback
      ) : (
        children
      )}
    </span>
  )
}
