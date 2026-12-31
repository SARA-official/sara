import { sql } from 'kysely'

/** Existing selected folder set remains the only historical processing scope. */
export function emailIndexFolderMembership(alias:string,folders:readonly string[]){
  const ref=(column:string)=>sql.ref(`${alias}.${column}`)
  if(!folders.length)return sql<boolean>`false`
  return sql<boolean>`EXISTS (SELECT 1 FROM public.email_message_container mode_link
    JOIN public.external_container mode_folder ON mode_folder.tenant_id=${ref('tenant_id')}
      AND mode_folder.id=mode_link.external_container_id
    WHERE mode_link.email_message_id=${ref('id')} AND mode_folder.source_account_id=${ref('source_account_id')}
      AND mode_folder.product='mail' AND mode_folder.deleted_at IS NULL
      AND mode_folder.id IN (${sql.join(folders.map(id=>sql`${id}::uuid`))}))`
}

/** Historical classification uses the existing selected folder scope, independent of the release switch. */
export function emailIndexClassificationAllowed(alias:string){
  const ref=(column:string)=>sql.ref(`${alias}.${column}`)
  return sql<boolean>`(NOT EXISTS (SELECT 1 FROM public.user_settings mode_setting
      WHERE mode_setting.tenant_id=${ref('tenant_id')} AND mode_setting.user_id=${ref('user_id')}
        AND mode_setting.key='email_index_release' AND mode_setting.value ? 'full_folders')
    OR EXISTS (SELECT 1 FROM public.user_settings mode_setting
      WHERE mode_setting.tenant_id=${ref('tenant_id')} AND mode_setting.user_id=${ref('user_id')}
        AND mode_setting.key='email_index_release'
        AND CASE WHEN jsonb_typeof(mode_setting.value->'folders')='array'
          AND jsonb_typeof(mode_setting.value->'full_folders')='array' THEN EXISTS (
            SELECT 1 FROM public.email_message_container mode_link JOIN public.external_container mode_folder
              ON mode_folder.tenant_id=${ref('tenant_id')} AND mode_folder.id=mode_link.external_container_id
            WHERE mode_link.email_message_id=${ref('id')} AND mode_folder.source_account_id=${ref('source_account_id')}
              AND mode_folder.product='mail' AND mode_folder.deleted_at IS NULL
              AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(mode_setting.value->'folders') selected_mode(id)
                WHERE lower(selected_mode.id)=mode_folder.id::text)) ELSE false END))`
}
