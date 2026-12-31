import { privateCalendarEvent } from '../../db/repositories/privateCalendarEvents'
import { calendarOccurrenceRows } from '../calendarOccurrenceRows'
import {sql,type Kysely} from 'kysely'
import type {Database} from '../../config/database'
import type {TodayBriefItem,TodayBriefSource,TodayFactCheck} from '@sara/contracts'
import {connectorContactAiVisibilityPredicate} from '../../connectors/ConnectorSourceAuthorization'
import {MAIL_PROVIDERS,emailMessageCorrespondencePredicate} from '../MailIdentityService'
import {mailboxReadAccountPredicate} from '../MailboxReadAccess'

export interface TodaySourceLabelRow {ref:string;admission_ref?:string;kind:TodayBriefSource['kind'];name:string|null;meta:string|null;meta_at:string|null}
const identifier=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const native=/^(contact|person|company|task|email_message|calendar_event):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function todayEntrySourceRefs(items:TodayBriefItem[]):string[] {
  return [...new Set(items.flatMap(item=>[...(item.source_refs??[]),...todayEntrySourceRefs(item.source_entries??[])]))]
}

/** One compose-time statement through the existing identity bridge. Names never bypass source authority. */
export async function readTodaySourceLabels(db:Kysely<Database>,scope:{tenantId:string;userId:string},refs:string[]):Promise<TodaySourceLabelRow[]> {
  const selected=[...new Set(refs.filter(ref=>native.test(ref)))]
  if(!selected.length)return []
  return (await sql<TodaySourceLabelRow>`/* today_source_labels */
    WITH requested AS MATERIALIZED (
      SELECT requested_ref,split_part(requested_ref,':',1) AS requested_kind,split_part(requested_ref,':',2)::uuid AS object_id
      FROM unnest(${selected}::text[]) AS requested_ref
    )
    SELECT requested.requested_ref AS ref,ref.object_type||':'||ref.object_id::text AS admission_ref,
      CASE requested.requested_kind WHEN 'contact' THEN 'person' WHEN 'person' THEN 'person'
        WHEN 'email_message' THEN 'email' WHEN 'calendar_event' THEN 'event' ELSE requested.requested_kind END AS kind,
      CASE requested.requested_kind WHEN 'contact' THEN nullif(trim(concat_ws(' ',contact.first_name,contact.last_name)),'')
        WHEN 'person' THEN nullif(trim(concat_ws(' ',contact.first_name,contact.last_name)),'') WHEN 'company' THEN company.name
        WHEN 'task' THEN task.title WHEN 'email_message' THEN message.subject WHEN 'calendar_event' THEN event.title END AS name,
      CASE requested.requested_kind WHEN 'email_message' THEN COALESCE(NULLIF(message.from_name,''),message.from_email_norm)
        ELSE '' END AS meta,
      CASE requested.requested_kind WHEN 'email_message' THEN message.received_at::text
        WHEN 'calendar_event' THEN CASE WHEN event.is_all_day THEN event.start_date::text ELSE event.start_time::text END ELSE NULL END AS meta_at
    FROM requested
    JOIN object_ref ref ON ref.tenant_id=${scope.tenantId}::uuid AND ref.object_id=requested.object_id
      AND ref.object_type=CASE WHEN requested.requested_kind='person' THEN 'contact' ELSE requested.requested_kind END
      AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
      AND (ref.visibility_scope='tenant' OR ref.visibility_scope='scope' AND (ref.owner_user_id=${scope.userId}::uuid OR ref.creator_user_id=${scope.userId}::uuid))
    LEFT JOIN contact ON requested.requested_kind IN('contact','person') AND contact.tenant_id=ref.tenant_id AND contact.id=ref.object_id
      AND contact.deleted_at IS NULL AND ${connectorContactAiVisibilityPredicate({tenantIdColumn:'contact.tenant_id',contactIdColumn:'contact.id'})}
      AND NOT EXISTS(SELECT 1 FROM object_ref denied WHERE denied.tenant_id=contact.tenant_id AND denied.object_type IN('contact','person')
        AND denied.object_id=contact.id AND (denied.no_ai_usage OR denied.deleted_at IS NOT NULL))
    LEFT JOIN company ON requested.requested_kind='company' AND company.tenant_id=ref.tenant_id AND company.id=ref.object_id AND company.deleted_at IS NULL
    LEFT JOIN task ON requested.requested_kind='task' AND task.tenant_id=ref.tenant_id AND task.id=ref.object_id AND task.deleted_at IS NULL
    LEFT JOIN email_message message ON requested.requested_kind='email_message' AND message.tenant_id=ref.tenant_id AND message.id=ref.object_id
      AND ${emailMessageCorrespondencePredicate('message')}
      AND EXISTS(SELECT 1 FROM integration_account account WHERE account.tenant_id=message.tenant_id AND account.id=message.source_account_id
        AND account.user_id=message.user_id AND account.deleted_at IS NULL
        AND account.provider IN(${sql.join(MAIL_PROVIDERS.map(provider=>sql`${provider}`))})
        AND ${mailboxReadAccountPredicate('account',scope.userId)})
    LEFT JOIN ${calendarOccurrenceRows(scope,{ids:selected.filter(ref=>ref.startsWith('calendar_event:')).map(ref=>ref.slice('calendar_event:'.length))})} event ON requested.requested_kind='calendar_event' AND event.tenant_id=ref.tenant_id AND event.id=ref.object_id
      AND event.user_id=${scope.userId}::uuid AND event.deleted_at IS NULL AND NOT ${privateCalendarEvent('event')}
    ORDER BY requested.requested_ref
  `.execute(db)).rows
}

/** Only dates are formatted; source names remain verbatim. Identifiers never become display fallbacks. */
export function todaySourceMeta(source:{meta_text?:string;meta_at?:string},locale:string,timeZone:string):string {
  const at=source.meta_at
  const date=at&&Number.isFinite(Date.parse(at))?new Intl.DateTimeFormat(locale,{dateStyle:'medium',...(/^\d{4}-\d{2}-\d{2}$/.test(at)?{timeZone:'UTC'}:{timeStyle:'short',timeZone})}).format(new Date(at)):''
  return [source.meta_text,date].filter(Boolean).join(' · ')
}
export function projectTodayEntrySources(items:TodayBriefItem[],rows:TodaySourceLabelRow[],locale:string,timeZone:string):TodayBriefItem[] {
  const labels=new Map(rows.filter(row=>typeof row.name==='string'&&row.name.trim()&&!identifier.test(row.name)&&!identifier.test(row.meta??'')).map(row=>[row.ref,row]))
  return items.map(item=>{
    const refs=[...new Set(item.source_refs??[])],sources:TodayBriefSource[]=[]
    let unsupported=0
    for(const ref of refs){
      if(!native.test(ref)){if(!/^b_result:[0-9a-f-]{36}$/i.test(ref))unsupported++;continue}
      const row=labels.get(ref);if(!row)continue
      const meta_text=row.meta??'',meta_at=row.meta_at??undefined
      sources.push({ref,kind:row.kind,name:row.name!,meta:todaySourceMeta({meta_text,meta_at},locale,timeZone),meta_text,...(meta_at?{meta_at}:{})})
    }
    return {...item,sources,source_resolution:{requested_count:refs.length,resolved_count:sources.length,unresolved_count:refs.length-sources.length,unsupported_count:unsupported},
      ...(item.source_entries?{source_entries:projectTodayEntrySources(item.source_entries,rows,locale,timeZone)}:{})}
  })
}

/** Latest append-only judgment per statement, scoped to the authenticated owner. */
export async function readTodayFactChecks(db:Kysely<Database>,scope:{tenantId:string;userId:string},bResultIds:string[]):Promise<Map<string,TodayFactCheck>> {
  const ids=[...new Set(bResultIds.filter(id=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))]
  const result=new Map<string,TodayFactCheck>();if(!ids.length)return result
  type Row={result_id:string;status:TodayFactCheck['status'];source_certainty:string|null;claim_certainty:string|null;quote:string|null;source_ref:string|null;checked_at:Date|string|null;l2:string|null}
  const rows=(await sql<Row>`SELECT statement.result_id,coalesce(check_row.status,'nicht_geprueft') AS status,check_row.source_certainty,check_row.claim_certainty,check_row.quote,check_row.source_ref,check_row.checked_at,check_row.l2
    FROM public.b_result_statement statement
    LEFT JOIN LATERAL (SELECT DISTINCT ON (statement_id) status,source_certainty,claim_certainty,quote,source_ref,checked_at,l2
      FROM public.b_result_statement_check WHERE tenant_id=statement.tenant_id AND user_id=statement.user_id
        AND result_id=statement.result_id AND statement_id=statement.id ORDER BY statement_id,checked_at DESC,id DESC) check_row ON true
    WHERE statement.tenant_id=${scope.tenantId}::uuid AND statement.user_id=${scope.userId}::uuid
      AND statement.result_id=ANY(${ids}::uuid[])`.execute(db)).rows
  const checkedIds=new Set(rows.filter(row=>row.checked_at!==null).map(row=>row.result_id))
  const labels=await readTodaySourceLabels(db,scope,rows.flatMap(row=>row.source_ref?[row.source_ref]:[]))
  const names=new Map(labels.filter(row=>row.name).map(row=>[row.ref,row.name]))
  const rank:Record<TodayFactCheck['status'],number>={belegt:0,schwaecher_belegt:1,unbelegt:2,nicht_geprueft:3}
  for(const row of rows){
    if(!checkedIds.has(row.result_id))continue
    const checked_at=row.checked_at?new Date(row.checked_at).toISOString():null, old=result.get(row.result_id)
    const statement={status:row.status,source_certainty:row.source_certainty,claim_certainty:row.claim_certainty,checked_at,server_assignment_not_evidenced:row.l2==='anderes_objekt'}
    // Only expose a quote when its source remains readable by the owner.
    const quotes=row.quote&&row.source_ref&&names.has(row.source_ref)?[{quote:row.quote,source_name:names.get(row.source_ref)??null}]:[]
    if(!old){result.set(row.result_id,{...statement,quotes,statements:[statement]});continue}
    const weakest=rank[row.status]>rank[old.status]?statement:old
    result.set(row.result_id,{...old,status:weakest.status,source_certainty:weakest.source_certainty,claim_certainty:weakest.claim_certainty,
      checked_at:checked_at&&(!old.checked_at||checked_at>old.checked_at)?checked_at:old.checked_at,server_assignment_not_evidenced:old.server_assignment_not_evidenced||statement.server_assignment_not_evidenced,quotes:[...old.quotes,...quotes],statements:[...(old.statements??[]),statement]})
  }
  return result
}

export function todayFactCheckIds(items:TodayBriefItem[]):string[] {
  return items.flatMap(item=>[...(item.source_refs??[]).flatMap(ref=>ref.startsWith('b_result:')?[ref.slice(9)]:[]),...todayFactCheckIds(item.source_entries??[])])
}
export function projectTodayFactChecks(items:TodayBriefItem[],checks:Map<string,TodayFactCheck>):TodayBriefItem[] {
  return items.map(item=>{
    const found=(item.source_refs??[]).flatMap(ref=>ref.startsWith('b_result:')?[checks.get(ref.slice(9))].filter((x):x is TodayFactCheck=>!!x):[])
    const rank:Record<TodayFactCheck['status'],number>={belegt:0,schwaecher_belegt:1,unbelegt:2,nicht_geprueft:3}
    const weakest=found.reduce<TodayFactCheck|undefined>((a,b)=>!a||rank[b.status]>rank[a.status]?b:a,undefined)
    const fact_check=weakest?{...weakest,quotes:found.flatMap(x=>x.quotes),statements:found.flatMap(x=>x.statements??[]),server_assignment_not_evidenced:found.some(x=>x.server_assignment_not_evidenced)}:item.fact_check
    return {...item,...(fact_check?{fact_check}:{}),...(item.source_entries?{source_entries:projectTodayFactChecks(item.source_entries,checks)}:{})}
  })
}
