// May SARA use this file for this user now? The one gate for every file that hangs on a chat, asked before its name,
// its text, its picture or its sound goes anywhere. The document reader asks the same after each read: the file and
// every mail it came from have to be open. One blocked mail closes the file, also when another one still has it.
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { readOncePerSnapshot, snapshotReadKey } from '../../services/atomic-units/snapshotReadOnce'
import { isOwnWork } from '../../services/MailboxReadAccess'
import { authorizedMail } from '../../ai-employees/canonical/start/previousEvidence'
import { assetAccessFilter, resolveAssetAccess } from '../../ai-employees/canonical/tools/executor/sourceDetailTools'
import { documentParentMailColumn } from '../../services/read-adapters/documentReadSelectors'
import { recordsClosedToChat } from './chatSeenRecords'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export type ChatFileScope = { tenantId: string; threadId: string; userId: string }
type Row = { id: string; original_filename: string; version: string; mime: string; status: string; size_bytes: string | number | null; current: boolean
  parent_mails: { ref: string }[] }

/** Every version of the files that are left, so the caller picks the one it means. `refs` name the file and its mails:
 * they are the evidence for whatever is taken from it. */
export async function readableAssets(db: Kysely<Database>, { tenantId, threadId, userId }: ChatFileScope, candidates: readonly string[],
  page?: { messages: readonly string[]; threads?: readonly string[]; checked?: ReadonlySet<string> }) {
  const ids = [...new Set(candidates.filter(id => uuid.test(id)))]
  if (!ids.length) return []
  // The preceding result and an earlier answer can point to the very same
  // files. Share only identical inputs on the same registered read snapshot.
  // Their pages can name different additional mail, authorized below.
  const actor = { tenantId, actorId: userId }
  const scope = [tenantId, threadId, userId, isOwnWork()]
  const { files, mails, closed } = await readOncePerSnapshot(db, snapshotReadKey('chatFileParents', [scope, ids]), async () => {
    const access = await readOncePerSnapshot(db, snapshotReadKey('chatFileMailbox', scope),
      () => resolveAssetAccess({ db, input: { tenantId, userId, runtime: { chatThreadId: threadId } } }))
    const { rows } = await sql<Row>`
      /* named_plan:chat_file_rights_v1 */
      SELECT a.id, a.original_filename, v.id AS version, v.mime, v.status, v.size_bytes, v.version_number = a.current_version AS current
        ${documentParentMailColumn(access)}
      FROM public.assets a JOIN public.asset_versions v ON v.asset_id = a.id AND v.deleted_at IS NULL
      WHERE a.tenant_id = ${tenantId}::uuid AND a.id = ANY(${ids}::uuid[]) AND a.deleted_at IS NULL AND a.status <> 'deleted'
        AND a.no_ai_usage = false AND ${assetAccessFilter('a', access)}
    `.execute(db)
    const files = rows.map(({ parent_mails, ...file }) => ({ ...file, refs: ['asset:' + file.id, ...parent_mails.map(mail => mail.ref)] }))
    const refs = [...new Set(files.flatMap(file => file.refs))], mails = refs.filter(ref => ref.startsWith('email_message:'))
    const closed = await recordsClosedToChat(db, actor, refs)
    return { files, mails, closed }
  })
  // One check for every parent and the other messages on the page. A file still needs every parent.
  const messages = [...new Set([...mails, ...page?.messages ?? []])]
  const open = await authorizedMail(db as Transaction<Database>, actor, messages.map(ref => ({ ref })), page?.threads)
  if (page) page.checked = open
  return files.filter(file => file.refs.every(ref => !closed.has(ref) && (!ref.startsWith('email_message:') || open.has(ref))))
}
