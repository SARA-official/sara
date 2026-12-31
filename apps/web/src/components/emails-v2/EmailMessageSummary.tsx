import type { ReactNode } from 'react'
import { Badge } from '@/design-system'
import styles from './EmailDetailsPanel.module.css'
import type { EmailMessageKind, EmailWorkspaceDetail, EmailWorkspaceRow } from '@/lib/api/email-gate-emails'

type EmailKindSource = Pick<EmailWorkspaceRow, 'message_kind' | 'direction'>

/** Provider kind wins; only legacy DTOs may fall back to their explicit server direction. */
export function getEmailMessageKind(mail: EmailKindSource | null | undefined): EmailMessageKind | null {
  const kind = mail?.message_kind
  switch (kind) {
    case 'received': case 'sent': case 'draft': case 'sara_draft': return kind
  }
  if (kind != null) return null
  if (mail?.direction === 'inbound') return 'received'
  if (mail?.direction === 'outbound') return 'sent'
  return null
}

const EMAIL_KIND_LABEL: Record<EmailMessageKind, string> = {
  received: 'Empfangen', sent: 'Gesendet', draft: 'Ungesendeter Entwurf',
  sara_draft: 'Ungesendeter Entwurf (SARA)',
}

export function EmailMessageKindLabel({ mail }: { mail: EmailKindSource | null | undefined }) {
  const kind = getEmailMessageKind(mail)
  return (
    <Badge size="xs" icon={false} data-email-kind={kind ?? 'unknown'}>
      {kind ? EMAIL_KIND_LABEL[kind] : 'Art nicht verfügbar'}
    </Badge>
  )
}

/** Sent mail and drafts have no incoming screening or reclassification surface. */
export function EmailIncomingOnly({ mail, children, fallback = null }: {
  mail: EmailKindSource | null | undefined
  children: ReactNode
  fallback?: ReactNode
}) {
  return <>{getEmailMessageKind(mail) === 'received' ? children : fallback}</>
}

/** Sending time is not receipt/import time; draft save time requires real provider metadata. */
export function getEmailMessageDisplayDate(mail: EmailWorkspaceRow | null | undefined): string | null {
  const kind = getEmailMessageKind(mail)
  if (kind === 'sent') return mail?.sent_at || null
  if (kind === 'draft' || kind === 'sara_draft') return mail?.source_last_modified_at || null
  return mail?.received_at || mail?.ingested_at || null
}

/** One selection rule for the two reachable mail views: a summary is never the message body. */
export function getEmailMessageBodyText(
  detail: Pick<EmailWorkspaceDetail, 'body_clean_text' | 'body_text' | 'snippet'> | null,
  fallbackRow: EmailWorkspaceRow | null
): string {
  const candidates = [
    detail?.body_clean_text,
    detail?.body_text,
    detail?.snippet,
    fallbackRow?.body_text,
    fallbackRow?.text_plain,
    fallbackRow?.message_body,
    fallbackRow?.raw_body,
    fallbackRow?.snippet,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate
  }
  return 'Kein Mailtext vorhanden.'
}

export function formatEmailMessageTime(value: unknown): string {
  if (!value || typeof value !== 'string') return 'Kein Datum'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Kein Datum'
  return date.toLocaleString('de-AT', {
    timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

export function EmailMessageSummary({ summary }: { summary: string | null | undefined }) {
  if (!summary?.trim()) return null
  return (
    <section
      data-email-summary=""
      aria-label="SARAs Zusammenfassung"
      className={styles.section}
    >
      <h3 className={styles.sectionTitle}>SARAs Zusammenfassung</h3>
      <p className={`${styles.line} whitespace-pre-wrap`}>
        {summary}
      </p>
    </section>
  )
}
