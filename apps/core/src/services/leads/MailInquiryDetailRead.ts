import { listMailInquiryDetailSourcesPage, agentSessionScope } from '../../db/repositories/agentSession'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { mailboxReadSourcePredicate } from '../MailboxReadAccess'

export interface MailInquiryDetailSource {
  readonly label: string
  readonly href: string
  /** The judgment bound to lead creation, never a later reclassification. */
  readonly jev_confidence: number | null
}

/** Owner-detail projection only, inside the record reader's authorized read-only snapshot.
 * A readable Board record does not itself authorize access to another person's mailbox. */
export async function readMailInquiryDetailSources(
  db: Kysely<Database> | Transaction<Database>,
  input: { tenantId: string; recordId: string; principalId?: string; requesterKind?: string }
): Promise<readonly MailInquiryDetailSource[]> {
  if (input.requesterKind !== 'human' || !input.principalId) return []
  const rows: { id: string; subject: string | null; confidence: unknown }[] = []
  let after: string | null = null
  do {
    const page = await listMailInquiryDetailSourcesPage(agentSessionScope(input.tenantId, db), input.recordId, input.principalId, { after })
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows.map(row => ({
    label: row.subject?.trim() || 'Mail',
    href: `/emails?message=${encodeURIComponent(row.id)}&timeframe=all`,
    jev_confidence: typeof row.confidence === 'number' && Number.isFinite(row.confidence)
      && row.confidence >= 0 && row.confidence <= 1 ? row.confidence : null,
  }))
}
