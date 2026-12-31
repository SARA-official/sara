import { sql } from 'kysely'
import { emailMessageAiUsablePredicate, mailboxOwnerPredicate, type MailboxOwnerScope } from '../services/MailIdentityService'
import type { EvidenceResearchCandidateInput, EvidenceResearchCandidateSnapshot } from './EvidenceResearchStore'

export interface MailCopyRow {
  own_id: string
  own_account: string | null
  own_direction: string | null
  own_has_attachments: boolean
  id: string
  thread_id: string | null
  source_account_id: string
  account: string | null
  subject: string | null
  from_email_norm: string | null
  from_name: string | null
  to_addrs: unknown
  cc_addrs: unknown
  direction: string | null
  sent_at: Date | null
  received_at: Date | null
  ingested_at: Date
  has_attachments: boolean
}

/** The same mail (one Message-ID) in another mailbox, only where the acting user may read it and AI may use it. An equal subject
 * and sender within minutes is no copy: of 121 such pairs on Demo not one had the same recipients and the same text. */
export function mailCopiesQuery(tenantId: string, messageIds: readonly string[], scope: MailboxOwnerScope) {
  return sql<MailCopyRow>`
    WITH own AS MATERIALIZED (SELECT id, source_account_id, direction, has_attachments, lower(btrim(message_id_header, ' <>')) AS message_key
      FROM public.email_message WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${messageIds}::uuid[]) AND btrim(message_id_header, ' <>') <> '')
    SELECT own.id AS own_id, own_box.account_email AS own_account, own.direction AS own_direction, own.has_attachments AS own_has_attachments,
      other.*, other_box.account_email AS account
    FROM own CROSS JOIN LATERAL (SELECT em.id, em.thread_id, em.source_account_id, em.subject, em.from_email_norm, em.from_name, em.to_addrs, em.cc_addrs,
        em.direction, em.sent_at, em.received_at, em.ingested_at, em.has_attachments
      FROM public.email_message em WHERE em.tenant_id = ${tenantId}::uuid AND lower(btrim(em.message_id_header, ' <>')) = own.message_key
        AND em.source_account_id <> own.source_account_id AND em.deleted_at IS NULL AND em.superseded_by_message_id IS NULL
        AND ${mailboxOwnerPredicate(scope, 'em')} AND ${emailMessageAiUsablePredicate('em')} OFFSET 0) other
    JOIN public.integration_account own_box ON own_box.id = own.source_account_id JOIN public.integration_account other_box ON other_box.id = other.source_account_id
    ORDER BY own.id, other.id`
}

const described = (id: string, account: string | null, direction: string | null, attachments: boolean) =>
  `email_message:${id} (${[account ?? 'another mailbox', direction === 'outbound' ? 'sent' : 'received', attachments ? 'with attachments' : 'without attachments'].join(', ')})`

/** A copy is read as a source of its own only where it holds files that the found mail lacks. */
const addsFiles = (row: MailCopyRow) => row.has_attachments && !row.own_has_attachments

/** Notes on each found mail which copies it has, and adds the copies that hold further files, with the note the other way round. */
export function linkMailCopies(found: readonly EvidenceResearchCandidateSnapshot[], rows: readonly MailCopyRow[],
  candidateOf: (row: MailCopyRow, partitionKey: string | null) => EvidenceResearchCandidateInput): { linked: EvidenceResearchCandidateInput[]; added: EvidenceResearchCandidateInput[] } {
  const known = new Map(found.map(candidate => [String(candidate.metadata.message_id), candidate])), notes = new Map<string, string[]>()
  const note = (id: string, text: string) => notes.set(id, [...notes.get(id) ?? [], text])
  const further = new Map<string, MailCopyRow>()
  for (const row of rows) {
    note(row.own_id, described(row.id, row.account, row.direction, row.has_attachments))
    if (!addsFiles(row) || known.has(row.id)) continue
    further.set(row.id, row)
    note(row.id, described(row.own_id, row.own_account, row.own_direction, row.own_has_attachments))
  }
  const noted = (id: string, candidate: EvidenceResearchCandidateInput) => ({ ...candidate, metadata: { ...candidate.metadata, same_message_copies: notes.get(id) ?? [] } })
  return {
    linked: [...known].filter(([id]) => notes.has(id)).map(([id, { source_kind, source_ref, partition_key, ordinal, metadata }]) =>
      noted(id, { candidate_key: `email:${id}`, source_kind, source_ref, partition_key, ordinal, metadata })),
    added: [...further.values()].map(row => noted(row.id, candidateOf(row, known.get(row.own_id)?.partition_key ?? null))),
  }
}

export function sameMessageLine(metadata: Readonly<Record<string, unknown>>): string | null {
  const copies = Array.isArray(metadata.same_message_copies) ? metadata.same_message_copies.filter(copy => typeof copy === 'string') : []
  return copies.length ? `One message, also stored in another mailbox as ${copies.join('; ')}. Count it once.` : null
}
