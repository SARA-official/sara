'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/design-system'
import type { EmailWorkspaceAttachment } from '@/lib/api/email-gate-emails'
import styles from './AttachmentStrip.module.css'

function formatFileSize(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) return null
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Attachments of one mail as a horizontally scrollable strip between the sender row and the SARA card.
 * Renders nothing without attachments. A chip click runs the existing download action.
 */
export function AttachmentStrip({
  attachments,
  canOpen,
  loadingId,
  onOpen,
}: {
  attachments: EmailWorkspaceAttachment[]
  canOpen: (attachment: EmailWorkspaceAttachment) => boolean
  loadingId: string | null
  onOpen: (attachment: EmailWorkspaceAttachment) => void
}) {
  const t = useTranslations('email.readingV2')
  if (attachments.length === 0) return null
  return (
    <div
      className={styles.strip}
      role="region"
      aria-label={t('attachmentsLabel', { count: attachments.length })}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll region must be keyboard reachable
      tabIndex={0}
      data-email-attachments=""
    >
      <ul className={styles.list}>
        {attachments.map((attachment) => {
          const open = canOpen(attachment)
          const size = formatFileSize(attachment.size_bytes)
          const name = attachment.filename || t('attachmentNoName')
          const isImage = (attachment.mime_type ?? '').startsWith('image/')
          return (
            <li key={attachment.id} className={styles.item}>
              <Button
                variant="ghost"
                size="sm"
                leadingIcon={isImage ? 'editor.image' : 'entity.file'}
                onClick={() => onOpen(attachment)}
                disabled={!open || loadingId === attachment.id}
                title={open ? name : `${name}: ${t('attachmentUnavailable')}`}
              >
                <span className={styles.chip}>
                  <span className={styles.name}>{name}</span>
                  {size ? <span className={styles.size}>{size}</span> : null}
                </span>
              </Button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
