import { readMailArchiveKnowledgeCounts } from '../db/repositories/atomicUnitMailArchive'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../config/database'

type Executor = Kysely<Database> | Transaction<Database>
export interface MailAccountArchiveCounts {
  mails: number
  attachments: number
  threads: number
  knowledge_units: number
  archived_at: string | null
  purge_after: string | null
}
type CountsOnly = Pick<MailAccountArchiveCounts, 'mails' | 'attachments' | 'threads' | 'knowledge_units'>
type Archive = CountsOnly & { archive_id: string; archived_at: string; purge_after: string }
type Account = { status: string; archive: Archive | null }
function failure(code: string, statusCode: number): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(code), { code, statusCode })
}

/** F2 logical removal only. F3 physical cold storage and purge are a separate slice. */
export class MailAccountArchiveService {
  constructor(private readonly db: Kysely<Database>) {}

  private async account(db: Executor, tenantId: string, userId: string, accountId: string, lock = false): Promise<Account> {
    const result = await sql<Account>`SELECT status, capabilities->'mail_archive' AS archive
      FROM public.integration_account
      WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND id=${accountId}::uuid
        AND provider IN ('google','microsoft','imap') AND deleted_at IS NULL
      ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)
    if (!result.rows[0]) throw failure('MAIL_ACCOUNT_NOT_FOUND', 404)
    return result.rows[0]
  }

  /** References are selected by their exact tenant-owned source rows, never by a client ref. */
  private sourceReferences(tenantId: string, userId: string, accountId: string) {
    return sql`SELECT r.id FROM public.object_ref r WHERE r.tenant_id=${tenantId}::uuid AND (
      (r.object_type='email_message' AND EXISTS (SELECT 1 FROM public.email_message m
        WHERE m.tenant_id=r.tenant_id AND m.user_id=${userId}::uuid AND m.source_account_id=${accountId}::uuid AND m.id=r.object_id))
      OR (r.object_type='email_thread' AND EXISTS (SELECT 1 FROM public.email_thread t
        WHERE t.tenant_id=r.tenant_id AND t.user_id=${userId}::uuid AND t.source_account_id=${accountId}::uuid AND t.id=r.object_id))
      OR (r.object_type='email_attachment' AND EXISTS (SELECT 1 FROM public.email_attachment a
        WHERE a.tenant_id=r.tenant_id AND a.user_id=${userId}::uuid AND a.source_account_id=${accountId}::uuid AND a.id=r.object_id)))`
  }

  private async counts(db: Executor, tenantId: string, userId: string, accountId: string): Promise<CountsOnly> {
    const result = await readMailArchiveKnowledgeCounts(db, tenantId, userId, accountId, this.sourceReferences(tenantId, userId, accountId))
    const row = result.rows[0]
    return { mails: Number(row.mails), attachments: Number(row.attachments), threads: Number(row.threads), knowledge_units: Number(row.knowledge_units) }
  }

  private archivedCounts(archive: Archive): MailAccountArchiveCounts {
    return { mails: archive.mails, attachments: archive.attachments, threads: archive.threads,
      knowledge_units: archive.knowledge_units, archived_at: archive.archived_at, purge_after: archive.purge_after }
  }

  async count(tenantId: string, userId: string, accountId: string): Promise<MailAccountArchiveCounts> {
    return this.db.transaction().execute(async trx => {
      const account = await this.account(trx, tenantId, userId, accountId)
      return account.archive ? this.archivedCounts(account.archive)
        : { ...await this.counts(trx, tenantId, userId, accountId), archived_at: null, purge_after: null }
    })
  }

  async archive(tenantId: string, userId: string, accountId: string, expected: CountsOnly): Promise<MailAccountArchiveCounts> {
    return this.db.transaction().execute(async trx => {
      const account = await this.account(trx, tenantId, userId, accountId, true)
      if (account.archive) return this.archivedCounts(account.archive)
      if (account.status !== 'revoked') throw failure('MAIL_ACCOUNT_MUST_BE_DISCONNECTED', 409)
      const counts = await this.counts(trx, tenantId, userId, accountId)
      if ((['mails','attachments','threads','knowledge_units'] as const).some(key => counts[key] !== expected[key]))
        throw failure('MAIL_ACCOUNT_ARCHIVE_COUNTS_CHANGED', 409)
      const now = new Date()
      const archive: Archive = { ...counts, archive_id: randomUUID(), archived_at: now.toISOString(),
        purge_after: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString() }
      // Existing JSON state only: source bodies, AI permissions and lifecycle columns stay intact.
      await sql`UPDATE public.integration_account
        SET capabilities=COALESCE(capabilities,'{}'::jsonb)||jsonb_build_object('mail_archive',${JSON.stringify(archive)}::jsonb),updated_at=now()
        WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND id=${accountId}::uuid`.execute(trx)
      await sql`UPDATE public.object_ref SET privacy_flags=COALESCE(privacy_flags,'{}'::jsonb)||jsonb_build_object(
        'mail_account_archive',${JSON.stringify({ archive_id: archive.archive_id, source_account_id: accountId,
          archived_at: archive.archived_at, purge_after: archive.purge_after })}::jsonb)
        WHERE tenant_id=${tenantId}::uuid AND id IN (${this.sourceReferences(tenantId, userId, accountId)})`.execute(trx)
      return this.archivedCounts(archive)
    })
  }

  /** Reconnect uses the same transaction and exact existing account identity; it never resets AI permission. */
  async restoreInTransaction(trx: Transaction<Database>, tenantId: string, userId: string, accountId: string): Promise<boolean> {
    const account = await this.account(trx, tenantId, userId, accountId, true)
    if (!account.archive || new Date(account.archive.purge_after).getTime() <= Date.now()) return false
    await sql`UPDATE public.object_ref SET privacy_flags=privacy_flags-'mail_account_archive'
      WHERE tenant_id=${tenantId}::uuid AND id IN (${this.sourceReferences(tenantId, userId, accountId)})
        AND privacy_flags->'mail_account_archive'->>'archive_id'=${account.archive.archive_id}`.execute(trx)
    await sql`UPDATE public.integration_account SET capabilities=capabilities-'mail_archive',updated_at=now()
      WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND id=${accountId}::uuid
        AND capabilities->'mail_archive'->>'archive_id'=${account.archive.archive_id}`.execute(trx)
    return true
  }
}
