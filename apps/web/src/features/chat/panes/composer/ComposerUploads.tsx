'use client'

/**
 * The upload row, above the field and inside the door.
 *
 * Decided 2026-12-09 (A1): attachments read as thumbnails. An image is its own picture, any other
 * file a small card with its name and type or size, and an X on the corner removes it. The layout
 * lives entirely in `ComposerUploads.module.css`; the markup only says which kind a chip is.
 *
 * Presentational only. The composer performs no transfer: the owner reports each chip's state and
 * the row renders it, so a chip can never disagree with the request behind it. Cancel, retry and
 * remove appear only when the owner supplied the matching callback.
 *
 * File names are user content. They are rendered verbatim, never translated and never inspected.
 */

import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { Progress, SaraIcon } from '@/design-system'

import type { ComposerUpload } from './contract'
import styles from './ComposerUploads.module.css'

export interface ComposerUploadsProps {
  uploads: ComposerUpload[]
  onCancelUpload?: (uploadId: string) => void
  onRetryUpload?: (uploadId: string) => void
  onRemoveUpload?: (uploadId: string) => void
  onUseExistingUpload?: (uploadId: string) => void
  onUploadDuplicateAnyway?: (uploadId: string) => void
  onKeepBothUploads?: (uploadId: string) => void
}

const STATUS_KEYS: Record<ComposerUpload['status'], string> = {
  checking: 'uploads.duplicate.checking',
  uploading: 'composer.uploads.status.uploading',
  'needs-choice': 'uploads.duplicate.status',
  ready: 'composer.uploads.status.ready',
  failed: 'composer.uploads.status.failed',
}

export function ComposerUploads({
  uploads,
  onCancelUpload,
  onRetryUpload,
  onRemoveUpload,
  onUseExistingUpload,
  onUploadDuplicateAnyway,
  onKeepBothUploads,
}: ComposerUploadsProps) {
  const t = useTranslations('chat')
  const tRoot = useTranslations()

  if (uploads.length === 0) return null

  return (
    <ul className={styles.row} aria-label={t('composer.uploads.label')} data-sara-chat-uploads="">
      {uploads.map((upload) => {
        const statusText = t(STATUS_KEYS[upload.status])
        const percent =
          upload.status === 'uploading' && typeof upload.progressPercent === 'number'
            ? upload.progressPercent
            : null
        const statusLine =
          upload.status === 'failed'
            ? upload.errorMessageKey
              ? tRoot(upload.errorMessageKey)
              : statusText
            : upload.status === 'uploading' || upload.status === 'checking'
              ? percent === null
                ? (upload.detail ?? statusText)
                : upload.detail
                  ? `${t('composer.uploads.percent', { percent })} · ${upload.detail}`
                  : t('composer.uploads.percent', { percent })
              : (upload.detail ?? statusText)

        return (
          <li
            key={upload.id}
            className={styles.chip}
            data-upload-status={upload.status}
            data-upload-kind={upload.previewUrl ? 'image' : 'file'}
            data-duplicate-question={upload.duplicateQuestion ? '' : undefined}
            data-upload-refused={upload.status === 'failed' && upload.errorText ? '' : undefined}
          >
            {/* One chip for every state: the name on the first line, what is happening on the
                second. Uploading only adds the bar on the chip's lower edge, so the chip is the
                same size before, during and after the transfer. */}
            {upload.previewUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- a local object URL of the picked file
              <img className={styles.thumb} src={upload.previewUrl} alt="" />
            ) : null}
            <span className={styles.chipBody} role="status" aria-live="polite">
              <span className={styles.chipName} title={upload.name}>
                {upload.name}
              </span>
              {upload.status === 'failed' && upload.errorText ? (
                /* A refusal names its limit, so it wraps instead of ending in an ellipsis. */
                <span className={styles.chipError}>
                  {upload.errorText}
                  {upload.errorLink ? (
                    <>
                      {' '}
                      <Link className={styles.chipLink} href={upload.errorLink.href}>
                        {upload.errorLink.label}
                      </Link>
                    </>
                  ) : null}
                </span>
              ) : (
                <span className={styles.chipStatus} title={statusLine}>
                  {statusLine}
                </span>
              )}
              {upload.duplicateQuestion ? (
                <span className={styles.duplicateQuestion}>
                  <span>{upload.duplicateQuestion.message}</span>
                  {upload.duplicateQuestion.detail ? (
                    <span className={styles.duplicateDetail}>
                      {upload.duplicateQuestion.detail}
                    </span>
                  ) : null}
                  <span className={styles.duplicateButtons}>
                    <button
                      type="button"
                      className={styles.duplicateButton}
                      onClick={() => onUseExistingUpload?.(upload.id)}
                    >
                      {upload.duplicateQuestion.useExistingLabel}
                    </button>
                    <button
                      type="button"
                      className={styles.duplicateButton}
                      onClick={() =>
                        upload.duplicateAfterUpload
                          ? onKeepBothUploads?.(upload.id)
                          : onUploadDuplicateAnyway?.(upload.id)
                      }
                    >
                      {upload.duplicateQuestion.uploadLabel}
                    </button>
                  </span>
                </span>
              ) : null}
            </span>

            {upload.status === 'uploading' ? (
              <Progress
                className={styles.progress}
                size="xs"
                tone="neutral"
                variant="ghost"
                label={upload.name}
                statusText={statusLine}
                value={percent ?? undefined}
              />
            ) : null}

            <span className={styles.chipActions}>
              {upload.status === 'failed' && onRetryUpload && upload.canRetry !== false ? (
                <button
                  type="button"
                  className={styles.chipAction}
                  aria-label={t('composer.uploads.retry', { name: upload.name })}
                  onClick={() => onRetryUpload(upload.id)}
                >
                  <SaraIcon name="action.retry" size="xs" decorative />
                </button>
              ) : null}

              {upload.status === 'uploading' && onCancelUpload ? (
                <button
                  type="button"
                  className={styles.chipAction}
                  aria-label={t('composer.uploads.cancel', { name: upload.name })}
                  onClick={() => onCancelUpload(upload.id)}
                >
                  <SaraIcon name="action.cancel" size="xs" decorative />
                </button>
              ) : null}

              {upload.status !== 'uploading' && onRemoveUpload ? (
                <button
                  type="button"
                  className={styles.chipAction}
                  aria-label={t('composer.uploads.remove', { name: upload.name })}
                  onClick={() => onRemoveUpload(upload.id)}
                >
                  <SaraIcon name="action.close" size="xs" decorative />
                </button>
              ) : null}
            </span>
          </li>
        )
      })}
    </ul>
  )
}
