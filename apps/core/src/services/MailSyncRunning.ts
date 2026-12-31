import { sql } from 'kysely'

/** A mail sync run of this mailbox is open right now. */
export function mailSyncRunning(mailboxAlias: string) {
  return sql<boolean>`EXISTS (SELECT 1 FROM public.sync_run running
    WHERE running.tenant_id = ${sql.ref(`${mailboxAlias}.tenant_id`)} AND running.integration_account_id = ${sql.ref(`${mailboxAlias}.id`)}
      AND running.product = 'mail' AND running.finished_at IS NULL)`
}
