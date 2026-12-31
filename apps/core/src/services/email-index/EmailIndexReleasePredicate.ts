import { sql, type RawBuilder } from 'kysely'
import { mailAdmitted } from './EmailVerdict'
import { emailIndexSources } from './EmailIndexSource'

/** Settings approvals require current settings/folders; explicit probes bypass only those.
 * Both require mail admission and the exact approved source hash.
 * Correlate through the uniquely named approval alias, never through the source reader's m alias.
 * CASE avoids hashing any body when no matching approval/current setting exists.
 */
export function releasedSignalMail(cutoff:Date,alias:string,expectedHash?:string|RawBuilder<string>){
  const ref=(column:string)=>sql.ref(`${alias}.${column}`)
  const source=emailIndexSources({tenantId:sql.ref<string>('index_approval.tenant_id'),userId:sql.ref<string>('index_approval.user_id')},
    cutoff,{ids:[sql.ref<string>('index_approval.email_message_id')],limit:1,pendingOnly:false})
  return sql<boolean>`EXISTS (SELECT 1 FROM public.email_index_release AS index_approval
    WHERE index_approval.tenant_id=${ref('tenant_id')} AND index_approval.user_id=${ref('user_id')}
      AND index_approval.email_message_id=${ref('id')}
      ${expectedHash===undefined?sql``:sql`AND index_approval.source_hash=${expectedHash}`}
      AND CASE WHEN index_approval.approval_origin='probe' OR EXISTS (SELECT 1 FROM public.user_settings release_setting
        WHERE release_setting.tenant_id=index_approval.tenant_id AND release_setting.user_id=index_approval.user_id
          AND release_setting.key='email_index_release' AND release_setting.value->'enabled'='true'::jsonb
          AND CASE WHEN jsonb_typeof(release_setting.value)='object' THEN
            NOT EXISTS (SELECT 1 FROM jsonb_object_keys(release_setting.value) config_key(key)
              WHERE config_key.key NOT IN ('enabled','folders','max_per_day','full_folders'))
            AND CASE WHEN jsonb_typeof(release_setting.value->'folders')='array' THEN
              jsonb_array_length(release_setting.value->'folders')<=1000
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(release_setting.value->'folders') folder_value(value)
                WHERE jsonb_typeof(folder_value.value)<>'string'
                  OR (folder_value.value#>>'{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
              ELSE false END
            ELSE false END
          AND (NOT (release_setting.value ? 'full_folders') OR CASE
            WHEN jsonb_typeof(release_setting.value->'full_folders')='array' THEN
              jsonb_array_length(release_setting.value->'full_folders')<=1000
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(release_setting.value->'full_folders') full_value(value)
                WHERE jsonb_typeof(full_value.value)<>'string'
                  OR (full_value.value#>>'{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  OR CASE WHEN jsonb_typeof(release_setting.value->'folders')='array' THEN NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements_text(release_setting.value->'folders') selected_id(id)
                      WHERE lower(selected_id.id)=lower(full_value.value#>>'{}')) ELSE true END)
            ELSE false END)
          AND CASE WHEN jsonb_typeof(release_setting.value->'max_per_day')='number'
              AND release_setting.value->>'max_per_day' ~ '^[0-9]{1,5}$'
            THEN (release_setting.value->>'max_per_day')::int BETWEEN 1 AND 10000 ELSE false END
          AND EXISTS (SELECT 1 FROM public.email_message_container release_link
            JOIN public.external_container release_folder ON release_folder.tenant_id=index_approval.tenant_id
              AND release_folder.id=release_link.external_container_id
            WHERE release_link.email_message_id=index_approval.email_message_id
              AND release_folder.source_account_id=${ref('source_account_id')}
              AND release_folder.product='mail' AND release_folder.deleted_at IS NULL
              AND CASE WHEN jsonb_typeof(release_setting.value->'folders')='array' THEN EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(release_setting.value->'folders') configured_folder(id)
                  WHERE lower(configured_folder.id)=release_folder.id::text) ELSE false END))
        THEN EXISTS (SELECT 1 FROM (${source}) index_current
          WHERE index_current.source_hash=index_approval.source_hash
            AND EXISTS (SELECT 1 FROM public.email_index_classification AS mail_verdict
              WHERE mail_verdict.tenant_id = index_approval.tenant_id
                AND mail_verdict.user_id = index_approval.user_id
                AND mail_verdict.email_message_id = index_current.id
                AND (index_current.direction = 'outbound'
                  OR mail_verdict.source_revision IS NOT DISTINCT FROM index_current.source_revision)
                AND ${mailAdmitted(sql.ref<string | null>('mail_verdict.admission'))}))
        ELSE false END)`
}
