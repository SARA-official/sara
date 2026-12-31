import {todayDecisionOptionsSchema,type TodayBriefPage} from '@sara/contracts'
import type {Kysely} from 'kysely'
import type {Database} from '../../config/database'
import type {LagebildScope} from '../lagebild/types'

export type TodayDecisionOrigin={notification_id:string;question_key:string;source_ref:string|null}
type State={id:string;dismissed_at:unknown;resolved_at:unknown;metadata:unknown}
const notificationId=(ref:unknown)=>typeof ref==='string'&&/^notification:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref)?ref.slice(13):null
/** Pure view over retained notices: deferred records stay in the saved page and return on time. */
export function notificationBriefVisible(row:State|undefined,now:Date):boolean {
  if(!row||row.dismissed_at||row.resolved_at)return false
  const metadata=row.metadata as {brief_state?:{action?:unknown;defer_until_ms?:unknown}}|null
  const state=metadata?.brief_state
  return !(state?.action==='defer'&&typeof state.defer_until_ms==='number'&&Number.isFinite(state.defer_until_ms)&&state.defer_until_ms>now.getTime())
}
/** Read the existing notification state only, for already-retained exact recipient references. */
export async function projectBriefNotificationStates(db:Kysely<Database>,scope:LagebildScope,page:TodayBriefPage,now:Date,
  origins?:Map<string,TodayDecisionOrigin>):Promise<TodayBriefPage>{
  const notices=origins?page.items.flatMap(item=>[item,...(item.source_entries??[])]):page.items
  const ids=[...new Set(notices.flatMap(item=>notificationId(item.ref??item.id)??[]))]
  if(!ids.length)return page
  const rows=await db.selectFrom('user_notification').select(['id','type','dismissed_at','resolved_at','metadata'])
    .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('id','in',ids).execute()
  const states=new Map(rows.map(row=>[row.id,row]))
  // Use the same scoped row that establishes visibility. Only a matching
  // open question can supply a server-side binding for System C.
  if(origins)for(const item of notices){
    if(item.entry_kind!=='sara_info'||!item.decision_options?.length)continue
    const ref=item.ref??item.id,id=notificationId(ref)
    const row=id?states.get(id):undefined
    if(!row||row.type!=='sara.info'||!notificationBriefVisible(row,now))continue
    const meta=row.metadata
    if(!meta?.needs_decision||meta.decision_reply||typeof meta.question_key!=='string'||
      !/^[a-f0-9]{64}$/.test(meta.question_key)||typeof meta.decision_question!=='string'||
      meta.decision_question.trim()!==item.decision_question)continue
    const options=todayDecisionOptionsSchema.safeParse(meta.options)
    if(!options.success||!options.data||options.data.length!==item.decision_options.length||
      !options.data.every((option,i)=>option.label===item.decision_options![i]?.label&&
        option.action_kind===item.decision_options![i]?.action_kind))continue
    const anchor=meta.source_ref
    if(anchor!=null&&(typeof anchor!=='string'||!item.source_refs?.includes(anchor)))continue
    origins.set(ref,{notification_id:row.id,question_key:meta.question_key,source_ref:anchor??null})
  }
  return {...page,items:page.items.filter(item=>{
    const id=notificationId(item.ref??item.id)
    return !id||notificationBriefVisible(states.get(id),now)
  })}
}
