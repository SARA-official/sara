import { MAIL_SOURCE_PROVIDERS } from '../contacts/read/scope/AuthorizedContactScope'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { env } from '../../config/env'
import { OperationError } from '../../utils/errors'
import { getDatabase, type Database } from '../../config/database'
import { sql, type Kysely } from 'kysely'
import { mutateEmailGateSettings } from '../EmailGateSettingsMutationService'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { emailIndexSenderHidden, type EmailIndexScope } from './EmailIndexSource'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'

export const EMAIL_INDEX_RELEASE_KEY='email_index_release'
// Plain JSON-compatible schemas: no transform/preprocess in a provider-facing schema graph.
export const emailIndexReleaseSettingsSchema=z.object({
  enabled:z.boolean(),folders:z.array(z.string().uuid()).max(1000),max_per_day:z.number().int().min(0).max(10000),
  full_folders:z.array(z.string().uuid()).max(1000).optional(),
}).strict()
export type EmailIndexReleaseSettings=z.infer<typeof emailIndexReleaseSettingsSchema>
export const EMAIL_INDEX_RELEASE_DEFAULTS:EmailIndexReleaseSettings={enabled:false,folders:[],max_per_day:20}
export function normalizeEmailIndexReleaseSettings(value:unknown):EmailIndexReleaseSettings {
  const parsed=emailIndexReleaseSettingsSchema.safeParse(value)
  if(!parsed.success)return {...EMAIL_INDEX_RELEASE_DEFAULTS,folders:[]}
  const folders=[...new Set(parsed.data.folders.map(id=>id.toLowerCase()))].sort()
  const full=parsed.data.full_folders?.map(id=>id.toLowerCase())
  if(full?.some(id=>!folders.includes(id)))return {...EMAIL_INDEX_RELEASE_DEFAULTS,folders:[]}
  return {...parsed.data,folders,...(full?{full_folders:[...new Set(full)].sort()}: {})}
}
export function emailIndexReleaseRevision(value:EmailIndexReleaseSettings){return createHash('sha256').update(JSON.stringify(value)).digest('hex')}
export function assertEmailIndexReleaseOwner(scope:EmailIndexScope){
  const actor=getDatabaseTenantContext()
  if(actor?.tenantId!==scope.tenantId || actor.userId!==scope.userId || actor.isPlatformAdmin)
    throw new Error('EMAIL_INDEX_RELEASE_OWNER_REQUIRED')
}
type ClassificationCounts = {
  total: number; classified: number; excluded: number; open: number
  excluded_by_reason: { inactive_account: number; hidden_sender: number; no_ai_usage: number; private: number }
}
const emptyClassificationCounts = (): ClassificationCounts => ({
  total: 0, classified: 0, excluded: 0, open: 0,
  excluded_by_reason: { inactive_account: 0, hidden_sender: 0, no_ai_usage: 0, private: 0 },
})

export class EmailIndexReleaseSettingsService {
  constructor(private readonly db:Kysely<Database>=getDatabase()){}
  async read(scope:EmailIndexScope){
    assertEmailIndexReleaseOwner(scope)
    const row=await this.db.selectFrom('user_settings').select('value').where('tenant_id','=',scope.tenantId)
      .where('user_id','=',scope.userId).where('key','=',EMAIL_INDEX_RELEASE_KEY).executeTakeFirst()
    const value=normalizeEmailIndexReleaseSettings(row?.value)
    return this.view(scope,value,Boolean(row))
  }
  private async view(scope:EmailIndexScope,value:EmailIndexReleaseSettings,saved=true){
    const rows=await this.db.selectFrom('integration_account as account')
      .leftJoin('external_container as folder',join=>join.onRef('folder.tenant_id','=','account.tenant_id')
        .onRef('folder.source_account_id','=','account.id').on('folder.product','=','mail').on('folder.deleted_at','is',null))
      .select(['account.id as account_id','account.account_label','account.account_email','account.provider','account.status',
        'folder.id as folder_id','folder.name as folder_name'])
      .where('account.tenant_id','=',scope.tenantId).where('account.user_id','=',scope.userId)
      .where('account.deleted_at','is',null).where('account.provider','in',[...MAIL_SOURCE_PROVIDERS])
      .orderBy('account.id').orderBy('folder.name').orderBy('folder.id').execute()
    const counts = await this.classificationCounts(scope)
    const accounts=new Map<string,{id:string;label:string;provider:string;status:string;classification:ClassificationCounts;folders:Array<{id:string;name:string}>}>()
    for(const row of rows){
      let account=accounts.get(row.account_id)
      if(!account){account={id:row.account_id,label:row.account_label||row.account_email||({google:'Google',microsoft:'Microsoft',imap:'IMAP'} as Record<string,string>)[row.provider]||row.provider,
        provider:row.provider,status:row.status??'unknown',classification:counts.get(row.account_id)??emptyClassificationCounts(),folders:[]};accounts.set(row.account_id,account)}
      if(row.folder_id)account.folders.push({id:row.folder_id,name:row.folder_name||''})
    }
    const budget=(await sql<{admitted:number}>`SELECT admitted FROM public.email_index_release_day
      WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
        AND release_day=(clock_timestamp() AT TIME ZONE 'UTC')::date`.execute(this.db)).rows[0]
    return {...value,revision:emailIndexReleaseRevision(value),saved,configured:Array.isArray(value.full_folders),admitted_today:Number(budget?.admitted??0),
      cutoff:env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC??null,accounts:[...accounts.values()]}
  }
  private async classificationCounts(scope: EmailIndexScope) {
    const result = new Map<string, ClassificationCounts>()
    const cutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    if (!cutoff) return result
    // A disjoint census, not an eligibility query: retained judgments count first. For mail
    // without a judgment, inactive account precedes sender, AI-use and privacy exclusions.
    // Folder mode and retry state remain open; neither is a completed judgment or exclusion.
    const rows = await sql<{ account_id: string; outcome: string; count: string }>`
      WITH census AS (
        SELECT m.source_account_id AS account_id, CASE
          WHEN EXISTS (SELECT 1 FROM public.email_index_classification c
            WHERE c.tenant_id=m.tenant_id AND c.user_id=m.user_id AND c.email_message_id=m.id
              AND c.class IS NOT NULL) THEN 'classified'
          WHEN account.status IS DISTINCT FROM 'active' THEN 'inactive_account'
          WHEN ${emailIndexSenderHidden()} THEN 'hidden_sender'
          WHEN EXISTS (SELECT 1 FROM public.object_ref p WHERE p.tenant_id=m.tenant_id
            AND p.object_type='email_message' AND p.object_id=m.id AND p.no_ai_usage)
            OR COALESCE(m.flags,'{}'::jsonb) @> '{"no_ai_usage":true}'::jsonb
            OR COALESCE(m.provider_flags,'{}'::jsonb) @> '{"no_ai_usage":true}'::jsonb THEN 'no_ai_usage'
          WHEN EXISTS (SELECT 1 FROM public.object_ref p WHERE p.tenant_id=m.tenant_id
            AND p.object_type='email_message' AND p.object_id=m.id
            AND (p.deleted_at IS NOT NULL OR p.visibility_scope NOT IN ('tenant','scope')))
            OR COALESCE(m.flags->>'sensitivity',m.provider_flags->>'sensitivity',m.raw->>'sensitivity','normal') IN ('private','confidential')
            OR COALESCE(m.flags,'{}'::jsonb) @> '{"private":true}'::jsonb
            OR COALESCE(m.flags,'{}'::jsonb) @> '{"is_private":true}'::jsonb
            OR COALESCE(m.provider_flags,'{}'::jsonb) @> '{"private":true}'::jsonb
            OR COALESCE(m.provider_flags,'{}'::jsonb) @> '{"is_private":true}'::jsonb THEN 'private'
          ELSE 'open' END AS outcome
        FROM public.email_message m JOIN public.integration_account account
          ON account.tenant_id=m.tenant_id AND account.user_id=m.user_id AND account.id=m.source_account_id
        WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
          AND account.deleted_at IS NULL AND account.provider IN (${sql.join(MAIL_SOURCE_PROVIDERS.map(provider=>sql.lit(provider)))})
          AND COALESCE(m.received_at,m.sent_at)<${cutoff}::timestamptz
          AND ${emailMessageCorrespondencePredicate('m')}
      ) SELECT account_id,outcome,count(*)::text AS count FROM census GROUP BY account_id,outcome
    `.execute(this.db)
    for (const row of rows.rows) {
      const count = Number(row.count)
      const account = result.get(row.account_id) ?? emptyClassificationCounts()
      account.total += count
      if (row.outcome === 'classified' || row.outcome === 'open') account[row.outcome] += count
      else {
        account.excluded += count
        account.excluded_by_reason[row.outcome as keyof ClassificationCounts['excluded_by_reason']] += count
      }
      result.set(row.account_id, account)
    }
    return result
  }
  async update(scope:EmailIndexScope,value:EmailIndexReleaseSettings,expectedRevision:string){
    assertEmailIndexReleaseOwner(scope)
    const parsed=emailIndexReleaseSettingsSchema.parse(value)
    if(parsed.full_folders?.some(id=>!parsed.folders.some(folder=>folder.toLowerCase()===id.toLowerCase())))
      throw new OperationError('Full-processing folders must also be selected.','EMAIL_INDEX_RELEASE_INVALID_FOLDERS',400)
    const normalized=normalizeEmailIndexReleaseSettings(parsed)
    // This API replaces the complete setting. An omitted optional mode field must not survive
    // the shared mutation primitive's merge (including restoration of a legacy three-key value).
    const settings={...normalized,full_folders:parsed.full_folders===undefined?undefined:normalized.full_folders}
    if(settings.folders.length){
      const rows=await this.db.selectFrom('external_container as folder').innerJoin('integration_account as account',join=>join
        .onRef('account.tenant_id','=','folder.tenant_id').onRef('account.id','=','folder.source_account_id'))
        .select('folder.id').where('folder.tenant_id','=',scope.tenantId).where('account.user_id','=',scope.userId)
        .where('folder.product','=','mail').where('folder.deleted_at','is',null).where('account.deleted_at','is',null).where('folder.id','in',settings.folders).execute()
      if(new Set(rows.map(r=>r.id)).size!==new Set(settings.folders).size)throw new Error('EMAIL_INDEX_RELEASE_FOLDER_FORBIDDEN')
    }
    const next=await mutateEmailGateSettings({db:this.db,...scope,settingsKey:EMAIL_INDEX_RELEASE_KEY,settings,
      expectedRevision,normalizeSettings:normalizeEmailIndexReleaseSettings,getEffectiveSettings:value=>value,getConfigHash:emailIndexReleaseRevision})
    return this.view(scope,next)
  }
}
