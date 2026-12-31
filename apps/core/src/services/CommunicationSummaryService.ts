import { emailMessageCorrespondencePredicate, emailMessageDirectionSql } from './MailIdentityService'
import { getDatabase } from '../config/database'

function toJson(value: unknown): any {
  return JSON.stringify(value)
}

type ThreadMessageRow = {
  id: string
  from_email_norm: string | null
  to_emails_norm: any
  cc_emails_norm: any
  direction: 'inbound' | 'outbound' | null
  subject_normalized: string | null
  body_clean_text: string | null
  sent_at: Date | null
  received_at: Date | null
}

function normalizeEmail(value: string | null | undefined): string | null {
  if (!value) return null
  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

function collectEmails(values: any): string[] {
  if (!Array.isArray(values)) return []
  return values
    .map((value) => normalizeEmail(typeof value === 'string' ? value : String(value ?? '')))
    .filter((value): value is string => Boolean(value))
}

function extractBodyPreview(body: string | null): string | null {
  if (!body) return null
  const collapsed = body.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  return collapsed.slice(0, 240)
}

function extractTopic(subject: string | null, body: string | null): string | null {
  const subjectValue = (subject || '').trim()
  if (subjectValue.length >= 4) return subjectValue

  const bodyValue = (body || '').trim()
  if (!bodyValue) return null

  const firstSentence = bodyValue
    .replace(/\s+/g, ' ')
    .split(/[.!?]/)
    .map((part) => part.trim())
    .find((part) => part.length >= 12)

  return firstSentence ? firstSentence.slice(0, 120) : null
}

export class CommunicationSummaryService {
  private db = getDatabase()

  async refreshThreadSummary(input: { tenantId: string; threadId: string }): Promise<void> {
    const rows = await this.db
      .selectFrom('email_message')
      .where(emailMessageCorrespondencePredicate('email_message'))
      .select([
        'id',
        'from_email_norm',
        'to_emails_norm',
        'cc_emails_norm',
        emailMessageDirectionSql('email_message').as('direction'),
        'subject_normalized',
        'body_clean_text',
        'sent_at',
        'received_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('thread_id', '=', input.threadId)
      .where('deleted_at', 'is', null)
      .orderBy('sent_at', 'asc')
      .orderBy('received_at', 'asc')
      .execute()

    if (rows.length === 0) {
      await this.db.updateTable('email_thread').set({ ai_summary: null, ai_action_items: toJson([]) })
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.threadId).execute()
      return
    }

    const summary = this.buildSummary(rows)

    await this.db
      .updateTable('email_thread')
      .set({
        ai_summary: summary.summary,
        ai_action_items: toJson(summary.actionItems),
        ai_processing_state: 'completed',
        ai_last_processed_at: new Date(),
        ai_error: null,
        updated_at: new Date(),
      })
      .where('id', '=', input.threadId)
      .execute()
  }

  private buildSummary(rows: ThreadMessageRow[]): { summary: string; actionItems: any[] } {
    const first = rows[0]
    const last = rows[rows.length - 1]
    const participants = new Set<string>()
    let inboundCount = 0
    let outboundCount = 0

    for (const row of rows) {
      if (row.direction === 'inbound') inboundCount += 1
      if (row.direction === 'outbound') outboundCount += 1

      if (row.from_email_norm) participants.add(row.from_email_norm)
      for (const email of collectEmails(row.to_emails_norm)) participants.add(email)
      for (const email of collectEmails(row.cc_emails_norm)) participants.add(email)
    }

    const topic =
      extractTopic(last.subject_normalized || first.subject_normalized, last.body_clean_text) ||
      'Email conversation'
    const lastPreview = extractBodyPreview(last.body_clean_text)
    const participantPreview = [...participants].slice(0, 4).join(', ')
    const extraParticipantCount = Math.max(0, participants.size - 4)
    const participantLine =
      participantPreview.length > 0
        ? extraParticipantCount > 0
          ? `${participantPreview} +${extraParticipantCount} more`
          : participantPreview
        : 'participants unavailable'

    const summaryParts = [
      `${rows.length} messages`,
      `${outboundCount} outbound`,
      `${inboundCount} inbound`,
      `participants: ${participantLine}`,
      `topic: ${topic}`,
    ]

    if (lastPreview) {
      summaryParts.push(`latest: ${lastPreview}`)
    }

    const actionItems: any[] = []
    if (last.direction === 'inbound') {
      actionItems.push({
        type: 'follow_up',
        status: 'suggested',
        rationale: 'Last meaningful message in thread is inbound.',
      })
    }

    return {
      summary: summaryParts.join(' | '),
      actionItems,
    }
  }
}

export const communicationSummaryService = new CommunicationSummaryService()
