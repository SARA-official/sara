'use client'

import { DamDeletedMailSources } from './DamDeletedMailSources'
import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { authFetch } from '@/lib/auth-utils'
import { assetsAPI, type AssetDetail } from '@/lib/api/assets'
import { Button, Dialog, DialogContent, Skeleton, StateNotice } from '@/design-system'
import { cn } from '@/lib/utils'
import { safeRasterPreviewBlob, trustedCoreAssetFileUrl } from './safeRasterPreview'
import { DamLoading } from './DamLoading'
import styles from './DamQuickLook.module.css'

export interface DamQuickLookProps {
  open: boolean
  asset: AssetDetail | null
  isLoading: boolean
  current: number
  count: number
  canGoPrevious: boolean
  canGoNext: boolean
  onOpenChange: (open: boolean) => void
  onPrevious: () => void
  onNext: () => void
  onDownload: () => void
}

export function DamQuickLook({
  open,
  asset,
  isLoading,
  current,
  count,
  canGoPrevious,
  canGoNext,
  onOpenChange,
  onPrevious,
  onNext,
  onDownload,
}: DamQuickLookProps) {
  const t = useTranslations('dam')
  const extractedText = asset?.current_text?.text_plain?.trim() ?? ''
  const assetId = asset?.id
  const assetMime = asset?.mime
  const assetFilename = asset?.original_filename
  const assetVersion = asset?.current_version
  const isPdf = assetMime === 'application/pdf' || !!assetFilename?.toLowerCase().endsWith('.pdf')
  const isOriginalImage = /^(image\/png|image\/jpeg|image\/webp)$/i.test(assetMime || '')
  const generatedImageUrl =
    asset?.status === 'ready' &&
    /^image\//i.test(assetMime || '') &&
    !isOriginalImage &&
    asset.thumbnail_image_url
      ? asset.thumbnail_image_url
      : null
  const authenticatedGeneratedUrl = assetId
    ? trustedCoreAssetFileUrl(generatedImageUrl, assetId)
    : null
  const publicGeneratedUrl =
    generatedImageUrl && !authenticatedGeneratedUrl ? generatedImageUrl : null
  const isImage = isOriginalImage || !!generatedImageUrl
  const canDismissFromSurface = isImage || (!isPdf && !extractedText)
  const [filePreview, setFilePreview] = useState<{ assetId: string; url: string } | null>(null)
  const [fileUnavailable, setFileUnavailable] = useState(false)
  const [motion, setMotion] = useState({ x: 0, dragging: false })
  const [dismissMotion, setDismissMotion] = useState({ y: 0, dragging: false })
  const touch = useRef<{
    pointerId: number
    x: number
    y: number
    lastX: number
    lastTime: number
    velocityX: number
    lastY: number
    lastYTime: number
    velocityY: number
    canDismissY: boolean
    axis: 'x' | 'y' | null
  } | null>(null)
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    touch.current = null
    if (settleTimer.current) clearTimeout(settleTimer.current)
    settleTimer.current = null
    setMotion({ x: 0, dragging: false })
    setDismissMotion({ y: 0, dragging: false })
  }, [assetId, open])

  useEffect(
    () => () => {
      if (settleTimer.current) clearTimeout(settleTimer.current)
    },
    []
  )

  useEffect(() => {
    if (!open || !assetId) return

    let cancelled = false
    let url: string | null = null
    const controller = new AbortController()
    setFilePreview(null)
    setFileUnavailable(false)
    if (!isPdf && !isOriginalImage && !authenticatedGeneratedUrl) return
    const fileRequest = authenticatedGeneratedUrl
      ? (async () => {
          const response = await authFetch(authenticatedGeneratedUrl, {
            signal: controller.signal,
            cache: 'no-store',
            redirect: 'error',
          })
          if (!response.ok) throw new Error('Image unavailable')
          const blob = await response.blob()
          if (blob.size > 256 * 1024) throw new Error('Thumbnail exceeds limit')
          return {
            blob,
            mime: response.headers.get('Content-Type')?.split(';')[0] || '',
            filename: assetFilename || '',
          }
        })()
      : assetsAPI.fetchAssetFile(assetId, { signal: controller.signal })
    void fileRequest
      .then(async (file) => {
        if (cancelled) return
        if (isPdf && file.mime !== 'application/pdf') {
          setFileUnavailable(true)
          return
        }
        const previewBlob =
          isOriginalImage || authenticatedGeneratedUrl
            ? await safeRasterPreviewBlob(
                file,
                authenticatedGeneratedUrl ? file.mime : assetMime || ''
              )
            : file.blob
        if (cancelled) return
        if (!previewBlob) {
          setFileUnavailable(true)
          return
        }
        url = URL.createObjectURL(previewBlob)
        setFilePreview({ assetId, url })
      })
      .catch(() => {
        if (!cancelled) setFileUnavailable(true)
      })

    return () => {
      cancelled = true
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [
    open,
    assetId,
    assetVersion,
    assetMime,
    asset?.status,
    isPdf,
    isOriginalImage,
    generatedImageUrl,
    authenticatedGeneratedUrl,
  ])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        width="full"
        flush
        title={asset?.title || asset?.original_filename || t('preview.title')}
        description={
          <>
            {current > 0 ? t('preview.position', { current, count }) : t('preview.outsideLoaded')}
            <span className="sr-only"> {t('preview.keyHint')}</span>
            <DamDeletedMailSources sources={asset?.deleted_mail_sources} />
          </>
        }
        closeLabel={t('preview.close')}
      >
        <div
          className={styles.surface}
          style={canDismissFromSurface ? { touchAction: 'none' } : undefined}
          onPointerDown={(event) => {
            if (
              event.pointerType !== 'touch' ||
              !event.isPrimary ||
              !window.matchMedia('(max-width: 639px)').matches ||
              settleTimer.current
            )
              return
            touch.current = {
              pointerId: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              lastX: event.clientX,
              lastTime: event.timeStamp,
              velocityX: 0,
              lastY: event.clientY,
              lastYTime: event.timeStamp,
              velocityY: 0,
              canDismissY:
                canDismissFromSurface ||
                (isPdf &&
                  event.target instanceof Element &&
                  !!event.target.closest('[data-dam-pdf-edge]')),
              axis: null,
            }
          }}
          onPointerMove={(event) => {
            const gesture = touch.current
            if (!gesture || event.pointerId !== gesture.pointerId) return
            const dx = event.clientX - gesture.x
            const dy = event.clientY - gesture.y
            if (!gesture.axis && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
              gesture.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y'
              if (gesture.axis === 'x' || (gesture.axis === 'y' && gesture.canDismissY && dy > 0)) {
                event.currentTarget.setPointerCapture(event.pointerId)
              }
            }
            if (gesture.axis === 'y' && gesture.canDismissY) {
              const elapsed = event.timeStamp - gesture.lastYTime
              if (elapsed >= 8) {
                gesture.velocityY = (event.clientY - gesture.lastY) / elapsed
                gesture.lastY = event.clientY
                gesture.lastYTime = event.timeStamp
              }
              setDismissMotion({ y: Math.max(0, dy), dragging: true })
              return
            }
            if (gesture.axis !== 'x') return
            const elapsed = event.timeStamp - gesture.lastTime
            if (elapsed >= 8) {
              gesture.velocityX = (event.clientX - gesture.lastX) / elapsed
              gesture.lastX = event.clientX
              gesture.lastTime = event.timeStamp
            }
            const canStep = dx < 0 ? canGoNext : canGoPrevious
            setMotion({
              x: canStep ? dx : Math.sign(dx) * Math.min(72, Math.abs(dx) * 0.28),
              dragging: true,
            })
          }}
          onPointerUp={(event) => {
            const gesture = touch.current
            touch.current = null
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
            if (!gesture || event.pointerId !== gesture.pointerId) return
            if (gesture.axis === 'y' && gesture.canDismissY) {
              const dy = event.clientY - gesture.y
              const velocity = event.timeStamp - gesture.lastYTime <= 80 ? gesture.velocityY : 0
              const flick = dy >= 24 && velocity >= 0.65
              if (dy < 100 && !flick) {
                setDismissMotion({ y: 0, dragging: false })
                return
              }
              setDismissMotion({ y: window.innerHeight, dragging: false })
              settleTimer.current = setTimeout(() => {
                settleTimer.current = null
                onOpenChange(false)
              }, 240)
              return
            }
            if (gesture.axis !== 'x') return
            const dx = event.clientX - gesture.x
            const canStep = dx < 0 ? canGoNext : canGoPrevious
            const width = event.currentTarget.clientWidth
            const velocity = event.timeStamp - gesture.lastTime <= 80 ? gesture.velocityX : 0
            const distance = Math.min(90, Math.max(56, width * 0.2))
            const flick =
              Math.abs(dx) >= 24 &&
              Math.abs(velocity) >= 0.45 &&
              Math.sign(velocity) === Math.sign(dx)
            if (!canStep || (Math.abs(dx) < distance && !flick)) {
              setMotion({ x: 0, dragging: false })
              return
            }
            setMotion({ x: dx < 0 ? -width : width, dragging: false })
            settleTimer.current = setTimeout(() => {
              settleTimer.current = null
              setMotion({ x: 0, dragging: false })
              if (dx < 0) onNext()
              else onPrevious()
            }, 240)
          }}
          onPointerCancel={(event) => {
            touch.current = null
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
            setMotion({ x: 0, dragging: false })
            setDismissMotion({ y: 0, dragging: false })
          }}
        >
          <div
            className={cn(styles.slide, isPdf && styles.pdfSlide, isImage && styles.imageSlide)}
            style={{
              transform: `translate3d(${motion.x}px, ${dismissMotion.y}px, 0)`,
              transition:
                motion.dragging || dismissMotion.dragging
                  ? 'none'
                  : 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)',
            }}
          >
            {isLoading ||
            ((isPdf || isOriginalImage || authenticatedGeneratedUrl) &&
              !fileUnavailable &&
              filePreview?.assetId !== assetId) ? (
              <DamLoading label={t('preview.loading')} className={styles.loading}>
                <Skeleton className={styles.loadingShape} />
              </DamLoading>
            ) : isPdf && filePreview && filePreview.assetId === assetId ? (
              <iframe
                className={styles.pdf}
                src={filePreview.url}
                title={asset?.title || assetFilename || t('preview.title')}
              />
            ) : isImage &&
              !fileUnavailable &&
              (publicGeneratedUrl || filePreview?.assetId === assetId) ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                className={styles.image}
                src={publicGeneratedUrl || filePreview?.url}
                alt={assetFilename || asset?.title || t('preview.title')}
                onError={() => setFileUnavailable(true)}
              />
            ) : isPdf || isImage ? (
              <div className={styles.notice}>
                <StateNotice kind="error" message={t('preview.fileUnavailable')} />
              </div>
            ) : extractedText ? (
              <pre className={styles.text}>{extractedText}</pre>
            ) : (
              <div className={styles.notice}>
                <StateNotice
                  kind="empty"
                  message={
                    asset
                      ? `${t('preview.noText')} ${t('preview.unsupportedLabel', { fileType: asset.mime || t('types.other') })}`
                      : t('preview.noText')
                  }
                />
              </div>
            )}
          </div>
          {isPdf ? (
            <>
              <div
                className={cn(styles.pdfEdge, styles.pdfEdgeStart)}
                data-dam-pdf-edge
                style={{ touchAction: 'none' }}
              />
              <div
                className={cn(styles.pdfEdge, styles.pdfEdgeEnd)}
                data-dam-pdf-edge
                style={{ touchAction: 'none' }}
              />
            </>
          ) : null}
        </div>

        <div className={styles.footer}>
          <div className={styles.steps}>
            <Button
              size="sm"
              variant="neutral"
              iconOnly
              icon="navigation.chevronLeft"
              aria-label={t('preview.previous')}
              onClick={onPrevious}
              disabled={!canGoPrevious}
            />
            <Button
              size="sm"
              variant="neutral"
              iconOnly
              icon="navigation.chevronRight"
              aria-label={t('preview.next')}
              onClick={onNext}
              disabled={!canGoNext}
            />
          </div>
          <Button
            size="sm"
            variant="secondary"
            leadingIcon="action.download"
            onClick={onDownload}
            disabled={!asset}
          >
            {t('preview.download')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
