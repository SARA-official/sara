import {sql} from 'kysely'

/** Pending human intent wins locally; otherwise derive the last provider observation honestly. */
export function emailIsReadSql(alias:string){
  const flags=sql.ref(`${alias}.flags`)
  return sql<boolean|null>`coalesce((
    SELECT command.desired_is_read FROM email_action_command command
    WHERE command.tenant_id=${sql.ref(`${alias}.tenant_id`)}
      AND command.user_id=${sql.ref(`${alias}.user_id`)}
      AND command.message_id=${sql.ref(`${alias}.id`)}
      AND command.action = 'set_read'
      AND command.status IN ('queued','processing')
    ORDER BY command.created_at DESC, command.id DESC LIMIT 1
  ), CASE ${sql.ref(`${alias}.source_provider`)}
    WHEN 'google' THEN CASE WHEN jsonb_typeof(${flags}->'labels')='array' THEN NOT (${flags}->'labels' @> '["UNREAD"]'::jsonb) END
    WHEN 'microsoft' THEN CASE WHEN ${flags}->>'isRead' IN ('true','false') THEN (${flags}->>'isRead')::boolean END
    WHEN 'imap' THEN CASE WHEN ${flags}->>'seen' IN ('true','false') THEN (${flags}->>'seen')::boolean END
    WHEN 'mail_import' THEN CASE WHEN ${flags}->>'seen' IN ('true','false') THEN (${flags}->>'seen')::boolean END
  END)`
}
export const emailUnreadSql=(alias:string)=>sql<boolean|null>`NOT (${emailIsReadSql(alias)})`

/**
 * Physical Inbox membership, not a legacy presentation classification. Archive imports (mail_import)
 * carry no provider labels and localized folder names ("Posteingang"); the import stores the mapped role.
 */
export function emailInboxSql(alias:string){
  const flags=sql.ref(`${alias}.flags`),raw=sql.ref(`${alias}.raw`)
  return sql<boolean>`coalesce(${pendingContainerFolderSql(alias)} = 'inbox', CASE ${sql.ref(`${alias}.source_provider`)}
    WHEN 'google' THEN coalesce(${flags}->'labels' @> '["INBOX"]'::jsonb,false)
    WHEN 'imap' THEN coalesce(upper(${raw}->>'folder')='INBOX',false)
    WHEN 'mail_import' THEN ${sql.ref(`${alias}.folder_role`)}='inbox'
    WHEN 'microsoft' THEN EXISTS (
      SELECT 1 FROM email_message inbox_identity
      WHERE inbox_identity.tenant_id=${sql.ref(`${alias}.tenant_id`)}
        AND inbox_identity.user_id=${sql.ref(`${alias}.user_id`)}
        AND inbox_identity.source_account_id=${sql.ref(`${alias}.source_account_id`)}
        AND inbox_identity.source_provider='microsoft' AND inbox_identity.folder_role='inbox'
        AND inbox_identity.deleted_at IS NULL
        AND inbox_identity.raw->>'parentFolderId'=${raw}->>'parentFolderId'
    ) ELSE false END)`
}

/** Latest pending container intent; flag/read commands never mask a container command. */
function pendingContainerFolderSql(alias: string) {
  return sql<string | null>`(
    SELECT CASE command.action WHEN 'archive' THEN 'archive' WHEN 'trash' THEN 'trash'
      WHEN 'restore' THEN coalesce(command.params->>'origin_folder_role','inbox') END
    FROM email_action_command command
    WHERE command.tenant_id=${sql.ref(`${alias}.tenant_id`)}
      AND command.user_id=${sql.ref(`${alias}.user_id`)}
      AND command.source_account_id=${sql.ref(`${alias}.source_account_id`)}
      AND command.message_id=${sql.ref(`${alias}.id`)}
      AND command.action IN ('archive','trash','restore') AND command.status IN ('queued','processing')
    ORDER BY command.created_at DESC, command.id DESC LIMIT 1
  )`
}

/** Container projection shared by workspace and mailbox readers, including queued intent. */
export function emailFolderRoleSql(alias: string) {
  const flags = sql.ref(`${alias}.flags`)
  return sql<string | null>`coalesce(${pendingContainerFolderSql(alias)}, CASE
    WHEN ${sql.ref(`${alias}.source_provider`)}='google' AND jsonb_typeof(${flags}->'labels')='array' THEN CASE
      WHEN ${flags}->'labels' @> '["TRASH"]'::jsonb THEN 'trash'
      WHEN ${flags}->'labels' @> '["INBOX"]'::jsonb THEN 'inbox'
      WHEN ${flags}->'labels' @> '["SPAM"]'::jsonb THEN 'spam'
      WHEN ${flags}->'labels' @> '["DRAFT"]'::jsonb THEN 'drafts'
      WHEN ${flags}->'labels' @> '["SENT"]'::jsonb THEN 'sent'
      ELSE 'archive' END
    ELSE ${sql.ref(`${alias}.folder_role`)} END)`
}

/** A pending restore makes retained correspondence visible before the provider catches up. */
export function emailHasPendingRestoreSql(alias: string) {
  return sql<boolean>`coalesce((SELECT command.action = 'restore' FROM email_action_command command
    WHERE command.tenant_id=${sql.ref(`${alias}.tenant_id`)} AND command.user_id=${sql.ref(`${alias}.user_id`)}
      AND command.message_id=${sql.ref(`${alias}.id`)} AND command.source_account_id=${sql.ref(`${alias}.source_account_id`)}
      AND command.action IN ('archive','trash','restore') AND command.status IN ('queued','processing')
    ORDER BY command.created_at DESC, command.id DESC LIMIT 1),false)`
}
