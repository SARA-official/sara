import { AsyncLocalStorage } from 'node:async_hooks'
import { sql, type RawBuilder } from 'kysely'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
type MailboxReadActor = string | RawBuilder<string>

/**
 * Stage 1 provisioning is SQL only, on the mailbox owner's explicit authorization. This key is
 * intentionally not registered with generic settings mutation APIs: tenant administrators must
 * not acquire a write API that can share another member's private mailbox.
 * Shape: { owners: { "<mailbox-owner-uuid>": ["<same-tenant-reader-uuid>"] } }. Missing means empty.
 */
export const MAILBOX_READ_GRANTS_SETTING_KEY = 'mailbox_read_grants'

const ownWork = new AsyncLocalStorage<true>()
export const isOwnWork = () => ownWork.getStore() === true

/** Everything read inside runs for a job SARA started herself: it is processing, whatever it calls. */
export const asOwnWork = <T>(run: () => T): T => ownWork.run(true, run)

/**
 * What a read inside SARA's own work adds: the mailbox has to be connected. A chat turn a person
 * wrote reads; an agent run without a turn, or one a system message woke, is SARA's own.
 */
export function ownWorkCondition(alias: string) {
  const connected = sql<boolean>`${sql.ref(`${alias}.status`)} = 'active'`
  if (isOwnWork()) return connected
  const run = getDatabaseTenantContext()?.canonicalAgentOperation
  if (!run) return null
  if (!run.turnId) return connected
  return sql<boolean>`(${connected} OR EXISTS (
    SELECT 1 FROM public.chat_turn asked
    JOIN public.chat_messages question ON question.id = asked.user_message_id AND question.thread_id = asked.thread_id
    WHERE asked.id = ${run.turnId}::uuid AND asked.tenant_id = ${run.tenantId}::uuid AND question.role <> 'system'
  ))`
}

/** Evaluated in the source statement, never from a cached settings or account list. */
function mailboxReadGrantPredicate(
  refs: { tenantId: string; ownerUserId: string },
  actorUserId: MailboxReadActor
) {
  const owner = sql.ref(refs.ownerUserId)
  const tenant = sql.ref(refs.tenantId)
  return sql<boolean>`EXISTS (
    SELECT 1 FROM public.tenant_settings mailbox_read_setting
    WHERE mailbox_read_setting.tenant_id = ${tenant}
      AND mailbox_read_setting.key = ${MAILBOX_READ_GRANTS_SETTING_KEY}
      AND jsonb_typeof(mailbox_read_setting.value -> 'owners' -> (${owner}::text)) = 'array'
      AND (mailbox_read_setting.value -> 'owners' -> (${owner}::text))
        @> jsonb_build_array(${actorUserId}::text)
      AND EXISTS (
        SELECT 1 FROM public.user_profiles mailbox_read_owner
        WHERE mailbox_read_owner.user_id = ${owner} AND mailbox_read_owner.tenant_id = ${tenant}
      )
      AND EXISTS (
        SELECT 1 FROM public.user_profiles mailbox_read_actor
        WHERE mailbox_read_actor.user_id = ${actorUserId}::uuid
          AND mailbox_read_actor.tenant_id = ${tenant}
      )
  )`
}

/** Reading and showing a person their own stored mail, or processing it on SARA's own. */
export type MailboxUse = 'reading' | 'processing'

/**
 * Who may READ stored mail, its attachments and what is derived from it (an ordinary
 * disconnect retains stored mail). The owner reads every mailbox of their own whatever its
 * connection status; only explicit removal (mail_archive) or a deleted account ends that. A granted
 * mailbox of someone else is readable only while it is active. Anything that acts through the
 * connection (send, sync, mark read, provider fetch) demands an active mailbox on its own, and so does
 * processing (`mailboxProcessing*Predicate`).
 */
export function mailboxReadAccountPredicate(
  alias: string,
  actorUserId: MailboxReadActor,
  allowReadGrants = true
) {
  const autonomous = ownWorkCondition(alias)
  const listed = mailboxListedAccountPredicate(alias, actorUserId, allowReadGrants)
  return autonomous ? sql<boolean>`(${autonomous} AND ${listed})` : listed
}

/** The mailboxes a read may NAME. Only for saying which ones exist and are not read, never for their mail. */
export function mailboxListedAccountPredicate(
  alias: string,
  actorUserId: MailboxReadActor,
  allowReadGrants = true
) {
  const own = sql<boolean>`${sql.ref(`${alias}.user_id`)} = ${actorUserId}::uuid`
  // A deleted account and removed mail close the mailbox for everyone, so both stand before the OR.
  const retained = sql<boolean>`${sql.ref(`${alias}.deleted_at`)} IS NULL
    AND NOT (COALESCE(${sql.ref(`${alias}.capabilities`)}, '{}'::jsonb) ? 'mail_archive')`
  if (!allowReadGrants) return sql<boolean>`(${retained} AND ${own})`
  return sql<boolean>`(${retained} AND (
    ${own}
    OR (${sql.ref(`${alias}.status`)} = 'active' AND ${mailboxReadGrantPredicate(
      { tenantId: `${alias}.tenant_id`, ownerUserId: `${alias}.user_id` },
      actorUserId
    )})
  ))`
}

/** A source must retain its mailbox's tenant AND owner; an account id alone is not authority. */
export function mailboxReadSourcePredicate(
  refs: { tenantId: string; ownerUserId: string; sourceAccountId: string },
  actorUserId: MailboxReadActor,
  allowReadGrants = true
) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM public.integration_account readable_mailbox
    WHERE readable_mailbox.tenant_id = ${sql.ref(refs.tenantId)}
      AND readable_mailbox.user_id = ${sql.ref(refs.ownerUserId)}
      AND readable_mailbox.id = ${sql.ref(refs.sourceAccountId)}
      AND ${mailboxReadAccountPredicate('readable_mailbox', actorUserId, allowReadGrants)}
  )`
}

/**
 * PROCESSING: whatever sends stored mail to a model on its own, builds an index from it or judges it.
 * The same authority as reading, and the mailbox has to be connected (`status = 'active'`). There is
 * no default: the caller says whether an explicit read grant counts.
 */
export function mailboxProcessingAccountPredicate(
  alias: string,
  actorUserId: MailboxReadActor,
  allowReadGrants: boolean
) {
  return sql<boolean>`(${sql.ref(`${alias}.status`)} = 'active' AND ${mailboxReadAccountPredicate(alias, actorUserId, allowReadGrants)})`
}

/** The processing authority for a source row. Never for showing a person their stored mail. */
export function mailboxProcessingSourcePredicate(
  refs: { tenantId: string; ownerUserId: string; sourceAccountId: string },
  actorUserId: MailboxReadActor,
  allowReadGrants: boolean
) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM public.integration_account processed_mailbox
    WHERE processed_mailbox.tenant_id = ${sql.ref(refs.tenantId)}
      AND processed_mailbox.user_id = ${sql.ref(refs.ownerUserId)}
      AND processed_mailbox.id = ${sql.ref(refs.sourceAccountId)}
      AND ${mailboxProcessingAccountPredicate('processed_mailbox', actorUserId, allowReadGrants)}
  )`
}

/** For a path that serves both, the caller names its use; there is no default. */
export function mailboxSourcePredicate(
  use: MailboxUse,
  refs: { tenantId: string; ownerUserId: string; sourceAccountId: string },
  actorUserId: MailboxReadActor,
  allowReadGrants: boolean
) {
  return use === 'processing'
    ? mailboxProcessingSourcePredicate(refs, actorUserId, allowReadGrants)
    : mailboxReadSourcePredicate(refs, actorUserId, allowReadGrants)
}

/** Explicit removal and a deleted account are separate from connection status: ordinary disconnect retains stored mail. */
export function mailAccountContentRetainedPredicate(refs: {
  tenantId: string
  sourceAccountId: string
  tenantValue?: string
}) {
  if (refs.tenantValue !== undefined) {
    // The caller already restricts source rows to this tenant.
    return sql<boolean>`(${sql.ref(refs.sourceAccountId)} = ANY(ARRAY(
      SELECT removed_mail_account.id FROM public.integration_account removed_mail_account
      WHERE removed_mail_account.tenant_id = ${refs.tenantValue}::uuid
        AND (removed_mail_account.deleted_at IS NOT NULL
          OR COALESCE(removed_mail_account.capabilities, '{}'::jsonb) ? 'mail_archive')
    ))) IS NOT TRUE`
  }
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM public.integration_account removed_mail_account
    WHERE removed_mail_account.tenant_id = ${sql.ref(refs.tenantId)}
      AND removed_mail_account.id = ${sql.ref(refs.sourceAccountId)}
      AND (removed_mail_account.deleted_at IS NOT NULL
        OR COALESCE(removed_mail_account.capabilities, '{}'::jsonb) ? 'mail_archive')
  )`
}
