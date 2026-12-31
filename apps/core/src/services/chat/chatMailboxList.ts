import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { mailboxReadAccountPredicate } from '../MailboxReadAccess'
import { mailSyncRunning } from '../MailSyncRunning'

export type ChatMailbox = { name: string; provider: string; status: string; lastSyncVienna: string | null; settingUp?: boolean; lastMailVienna?: string | null }

/**
 * The mailboxes named under an answer: the user's own that are switched on or in error, disconnected
 * ones that still hold mail, those shared with him, and his import archives. A paused mailbox is not
 * named. A shared chat gets no names, mail access is closed there.
 */
export async function readChatMailboxes(db: Kysely<Database>, scope: { tenantId: string; userId: string; threadId: string }) {
  const rows = await sql<ChatMailbox>`
    SELECT coalesce(NULLIF(btrim(ia.account_label), ''), NULLIF(btrim(ia.account_email), ''), ia.provider) AS name,
      ia.provider, ia.status, (
        SELECT to_char(sr.finished_at AT TIME ZONE 'Europe/Vienna', 'DD.MM.YYYY HH24:MI')
        FROM public.sync_run sr
        WHERE sr.tenant_id = ia.tenant_id AND sr.user_id = ia.user_id AND sr.integration_account_id = ia.id
          AND sr.product = 'mail' AND sr.status = 'success' AND sr.error IS NULL AND sr.finished_at IS NOT NULL
        ORDER BY sr.finished_at DESC LIMIT 1
      ) AS "lastSyncVienna", ${mailSyncRunning('ia')} AS "settingUp", CASE WHEN ia.status = 'revoked' THEN stored.last_mail END AS "lastMailVienna"
    FROM public.integration_account ia
    LEFT JOIN LATERAL (
      -- max(coalesce(received_at, sent_at)) in two index steps.
      SELECT to_char(greatest(
        (SELECT m.received_at FROM public.email_message m WHERE ia.status = 'revoked' AND m.tenant_id = ia.tenant_id
          AND m.user_id = ia.user_id AND m.source_account_id = ia.id AND m.received_at IS NOT NULL AND m.deleted_at IS NULL
          ORDER BY m.received_at DESC LIMIT 1),
        (SELECT max(m.sent_at) FROM public.email_message m WHERE ia.status = 'revoked' AND m.tenant_id = ia.tenant_id
          AND m.user_id = ia.user_id AND m.source_account_id = ia.id AND m.received_at IS NULL AND m.deleted_at IS NULL)
      ) AT TIME ZONE 'Europe/Vienna', 'DD.MM.YYYY HH24:MI') AS last_mail
    ) stored ON TRUE
    WHERE ia.tenant_id = ${scope.tenantId}::uuid AND ia.deleted_at IS NULL
      AND ia.provider IN ('google', 'microsoft', 'imap', 'mail_import')
      AND (ia.user_id <> ${scope.userId}::uuid OR ia.status IN ('active', 'error') OR ia.status = 'revoked' AND stored.last_mail IS NOT NULL)
      AND ${mailboxReadAccountPredicate('ia', scope.userId)}
      AND EXISTS (SELECT 1 FROM public.chat_threads thread WHERE thread.id = ${scope.threadId}::uuid
        AND thread.tenant_id = ia.tenant_id AND thread.visibility = 'private')
    ORDER BY ia.provider = 'mail_import', name, ia.id
  `.execute(db)
  return rows.rows
}
