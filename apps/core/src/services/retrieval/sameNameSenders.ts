// Other addresses that write under the full name of a contact. They are named beside a read of that contact and never
// merged into it: an equal name is no proof that it is the same person.
import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import * as emailMessageRepository from '../../db/repositories/emailMessage'

export type SameNameSender = { address: string; name: string; messages: number; newest_at: string
  /** Sent by a program, or the address also writes under the names of other people. It is nobody's own address. */
  shared: boolean }
type Words = (fields: string[]) => string[]

const inOrder = (words: string[], wanted: string[]) => { let at = 0; for (const word of words) if (word === wanted[at]) at++; return at === wanted.length }

/** Whether a sender name holds the full name: titles, middle names and a company may stand around it. Words in another
 * order are the same name only without any other word, or as "Muster, Ada". "Martin Thomas Berger" is no Thomas Martin. */
export function holdsFullName(sender: string, first: string[], last: string[], wordsOf: Words): boolean {
  const words = wordsOf([sender]), full = [...first, ...last]
  return inOrder(words, full) || (sender.includes(',') && inOrder(words, [...last, ...first])) ||
    words.length === new Set(full).size && full.every(word => words.includes(word))
}

/** The stored word index finds the mails, before anything else is asked: the planner cannot know how rare a name is. Only those are authorized, and only their addresses are looked at further. */
export async function readSameNameSenders(trx: Transaction<Database>, input: { tenantId: string; contactId: string; knownAddresses: string[]; owner: { userId: string; accountIds: string[] } },
  wordsOf: Words, wordSplit: string): Promise<SameNameSender[]> {
  const { tenantId, owner } = input
  const contact = (await sql<{ first_name: string | null; last_name: string | null }>`
    SELECT first_name, last_name FROM public.contact WHERE tenant_id = ${tenantId}::uuid AND id = ${input.contactId}::uuid
  `.execute(trx)).rows[0]
  // One name alone is shared by too many people to say anything about this contact.
  const first = wordsOf([contact?.first_name ?? '']), last = wordsOf([contact?.last_name ?? '']), full = [...new Set([...first, ...last])]
  if (!first.length || !last.length || full.length < 2) return []
  const found = await sql<{ id: string; from_name: string }>`/* email_same_name_sender */
    WITH named AS MATERIALIZED (
      SELECT em.id, em.tenant_id, em.user_id, em.source_account_id, em.from_name FROM public.email_message em
      WHERE em.tenant_id = ${tenantId}::uuid
        AND em.search_vector @@ plainto_tsquery('simple', public.unaccent(${full.join(' ')}))
        AND em.from_name IS NOT NULL AND em.from_email_norm IS NOT NULL
        AND em.from_email_norm <> ALL(${emailMessageRepository.textArray(input.knownAddresses)})
        AND em.from_email_norm <> ALL(ARRAY(SELECT lower(own.account_email) FROM public.integration_account own
          WHERE own.tenant_id = ${tenantId}::uuid AND own.user_id = ${owner.userId}::uuid AND own.account_email IS NOT NULL))
        AND regexp_split_to_array(lower(btrim(em.from_name)), ${wordSplit}) @> ${emailMessageRepository.textArray(full)}
    )
    SELECT em.id, em.from_name FROM named em WHERE ${emailMessageRepository.messageOwnerPredicate(owner)}
  `.execute(trx)
  const ids = found.rows.filter(row => holdsFullName(row.from_name, first, last, wordsOf)).map(row => row.id)
  if (!ids.length) return []
  const readable = emailMessageRepository.authorizedMessageRead<{ from_email_norm: string }>({ tenantId, owner, messageIds: ids },
    sql`em.from_email_norm, em.from_name, em.is_auto_generated, COALESCE(em.received_at, em.sent_at, em.ingested_at) AS at`)
  const { rows } = await sql<{ address: string; name: string; messages: number; newest_at: Date; automatic: boolean; names: string[] }>`
    WITH named AS MATERIALIZED (
      SELECT from_email_norm AS address, (array_agg(from_name ORDER BY at DESC))[1] AS name, count(*)::int AS messages, max(at) AS newest_at, bool_and(is_auto_generated) AS automatic
      FROM (${readable}) readable GROUP BY from_email_norm
    )
    SELECT named.*, ARRAY(SELECT DISTINCT other.from_name FROM public.email_message other WHERE other.tenant_id = ${tenantId}::uuid AND other.from_email_norm = named.address
      AND other.source_account_id = ANY(${emailMessageRepository.uuidArray(owner.accountIds)}) AND other.deleted_at IS NULL AND other.from_name IS NOT NULL) AS names
    FROM named ORDER BY named.newest_at DESC, named.address
  `.execute(trx)
  // An address is no name. A name without a word of this one belongs to somebody else.
  const foreign = (name: string) => !name.includes('@') && !wordsOf([name]).some(word => full.includes(word))
  return rows.map(row => ({ address: row.address, name: row.name, messages: row.messages, newest_at: new Date(row.newest_at).toISOString(), shared: row.automatic || row.names.some(foreign) }))
}

/** A mail that is newer than everything found may answer the question itself, so it is said before the page. */
export const NEWER_SAME_NAME = 'A newer mail may be from this person too. '
const mails = (count: number) => count + (count === 1 ? ' mail' : ' mails')

export function sameNameNotes(senders: readonly SameNameSender[], newestFound?: string | null): string[] {
  const own = senders.filter(sender => !sender.shared), shared = senders.filter(sender => sender.shared)
  return [...own.map(sender => (newestFound !== undefined && Date.parse(sender.newest_at) > Date.parse(newestFound ?? '1970-01-01T00:00:00Z') ? NEWER_SAME_NAME : '') +
      `Not included: ${mails(sender.messages)} from "${sender.address}" under the name "${sender.name.replace(/["\s]+/g, ' ').trim()}", the newest of ${sender.newest_at}. It can be another address of this contact, where it is not stored. An equal name is no proof: say that it is only possible. To read them, name this address instead of the contact.`),
    ...shared.length ? [`Also under this name but sent by a program or an address of several people, not included: ${shared.map(sender => mails(sender.messages) + ' from "' + sender.address + '"').join(', ')}.`] : []]
}

/** The same notes, those with a newer mail in front of everything else. */
export function withNewerSender(notes: readonly string[], senders: readonly SameNameSender[] | undefined, newestFound?: string | null): string[] {
  if (!senders?.length || newestFound === undefined) return [...notes]
  const plain = new Set(sameNameNotes(senders)), said = sameNameNotes(senders, newestFound)
  const newer = said.filter(note => note.startsWith(NEWER_SAME_NAME))
  return [...newer, ...notes.filter(note => !plain.has(note)), ...said.filter(note => !newer.includes(note))]
}
