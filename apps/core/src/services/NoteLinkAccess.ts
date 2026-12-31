import { sql } from 'kysely'
import { chatFileAccessPredicate, workspaceAssetVisibility } from '../db/repositories/asset'
import { privateCalendarEvent } from '../db/repositories/privateCalendarEvents'
import { calendarEventActiveSql } from './CalendarOwnerSettings'
import { emailMessageAiUsablePredicate } from './MailIdentityService'
import { mailboxReadSourcePredicate } from './MailboxReadAccess'
import { mailAttachmentAssetAccessPredicate } from './prepared-metadata/PreparedObjectReadService'

export const PERSONAL_NOTE_TARGETS = new Set(['email_thread', 'email_message', 'calendar_event', 'asset'])

/** Links expose the target's identity even when no label is requested. Apply the same
 * source checks to a set of search candidates, stored links or submitted references. */
export function readableNoteLink(
  alias: 'candidate' | 'note_links' | 'nl',
  tenantId: string,
  userId: string | null | undefined,
  options: { ai?: boolean; sharedChat?: boolean } = {}
) {
  const id = sql.ref(alias + '.entity_id')
  const type = sql.ref(alias + '.entity_type')
  const owner = userId ?? null
  const mail = (source: 'em' | 'et') => owner && !options.sharedChat
    ? mailboxReadSourcePredicate({
        tenantId: source + '.tenant_id', ownerUserId: source + '.user_id',
        sourceAccountId: source + '.source_account_id',
      }, owner)
    : sql<boolean>`false`
  // Account state and grants are resolved in the attachment predicate itself.
  const attachment = mailAttachmentAssetAccessPredicate({ tenantId: 'a.tenant_id', assetId: 'a.id' }, {
    tenantId, mailboxOwnerUserId: owner, hasActiveMailbox: !!owner && !options.sharedChat,
    use: 'reading', humanAssetRead: !options.ai,
  })
  // The picker and submitted batches have a materialized set of matching keys.
  // Stored links are already narrowed by the note or backlink index.
  const key = (kind: string) => alias === 'candidate'
    ? sql`any(array(select hit.entity_id from candidate hit where hit.entity_type = ${sql.lit(kind)}))`
    : id
  return sql<boolean>`case ${type}
    when 'email_thread' then ${id} in (
      select et.id from email_thread et where et.id = ${key('email_thread')} and et.tenant_id = ${tenantId}::uuid
        and et.deleted_at is null and ${mail('et')}
        and not exists (select 1 from object_ref r where r.tenant_id = et.tenant_id
          and r.object_type = 'email_thread' and r.object_id = et.id and (r.deleted_at is not null or r.no_ai_usage))
        offset 0)
    when 'email_message' then ${id} in (
      select em.id from email_message em where em.id = ${key('email_message')} and em.tenant_id = ${tenantId}::uuid
        and ${mail('em')} and ${emailMessageAiUsablePredicate('em')} offset 0)
    when 'calendar_event' then ${id} in (
      select ce.id from calendar_event ce where ce.id = ${key('calendar_event')} and ce.tenant_id = ${tenantId}::uuid
        and ce.user_id = ${owner}::uuid and ce.deleted_at is null and ${calendarEventActiveSql('ce')}
        ${options.ai ? sql`and not ${privateCalendarEvent('ce')}` : sql``} offset 0)
    when 'asset' then ${id} in (
      select a.id from assets a where a.id = ${key('asset')} and a.tenant_id = ${tenantId}::uuid
        and a.deleted_at is null and a.status <> 'deleted'
        ${options.ai ? sql`and not a.no_ai_usage` : sql``}
        and ${workspaceAssetVisibility('a', owner, !options.ai && !!owner)}
        and ${chatFileAccessPredicate('a', tenantId, owner)} and ${attachment} offset 0)
    else true end`
}
