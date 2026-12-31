import { captureLogolytics } from '../../observability/logolytics'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getCapturedRuntimeEnvironment } from '../../config/runtimeEnvironment'
import { LagebildService } from '../../services/lagebild/LagebildService'
import { isTodayPrepared, openTodayPreparationRound } from '../../services/lagebild/TodayPreparation'
import { sectionAged } from '../../services/lagebild/LagebildDemandRefresh'
import { BriefingPrepService } from '../../services/lagebild/BriefingPrepService'
import {BRIEFING_HINT_VIEW_VERSION, type LagebildBuildSection} from '../../services/lagebild/types'
import { readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime } from '../rollout'
import { heartbeatJobOptions } from '../jobOptions'
import type { HeartbeatDispatchJobData } from '../types'
import type { Queue } from 'bullmq'

function tenantScope() {
  return resolveHeartbeatTenantGateForRuntime(getCapturedRuntimeEnvironment(), readHeartbeatTenantRolloutGate())
}

/** Discovery runs on the existing durable dispatcher, never on the minute scheduler. */
export async function dispatchLagebild(db: Kysely<Database>, queue: Queue, data: HeartbeatDispatchJobData) {
  const gate = tenantScope()
  if (gate.defaultDenied) return 0
  // For whom anything is planned: one rule for every path below, read once per round. It affects
  // the work in the background only, never reads or membership.
  const tenants = [...gate.tenantAllowlist]
  const round = await openTodayPreparationRound(db, tenants.length ? gate.tenantAllowlist : null)
  await new LagebildService(db).rolloutAllUsers(gate, round)
  const prep = data.origin === 'acceptance' || data.origin === 'lane_test' ? [] : await round.keep(await new BriefingPrepService(db).due(tenants))
  for (const calendarPrep of prep) {
    await queue.add('lagebild.prep', {...data, task:'lagebild.prep', calendarPrep},
      heartbeatJobOptions({jobId:`lagebild-prep-${calendarPrep.eventId}-${Date.parse(calendarPrep.startAt)}`, attempts:2}))
  }
  const due = await sql<{id:string;tenant_id:string;user_id:string;section:LagebildBuildSection;requested:boolean}>`
    SELECT section.id,section.tenant_id,section.user_id,section.section,
      (jsonb_typeof(section.payload->'rebuild_request')='object'
        AND section.payload->'rebuild_request'->>'completed_at' IS NULL) IS TRUE AS requested FROM public.lagebild_section section
    LEFT JOIN public.user_preferences preference ON preference.user_id=section.user_id
    WHERE (${tenants.length === 0} OR section.tenant_id::text=ANY(${tenants}::text[]))
      AND section.section <> 'start_learnings'
      AND (section.lease_until IS NULL OR section.lease_until<now())
      AND (section.last_started_at IS NULL OR section.last_started_at<=now()-interval '1 minute')
      AND ((section.stale_since IS NOT NULL AND section.stale_since<=now()-interval '1 minute')
        OR (section.section='calendar' AND section.payload->>'meaning_context_version' IS DISTINCT FROM '1')
        OR (section.section='important_mail' AND section.payload->'saved_hints'->>'version' IS DISTINCT FROM ${String(BRIEFING_HINT_VIEW_VERSION)})
        OR section.payload->'build_info'->>'schema_version' IS DISTINCT FROM '1'
        OR coalesce(section.payload->'briefing_scope'->>'version','0') IS DISTINCT FROM
          coalesce(preference.additional_preferences->'briefing'->(section.tenant_id::text)->>'version','0')
        OR section.as_of IS NULL
        OR section.built_local_day IS DISTINCT FROM (now() AT TIME ZONE
          coalesce(preference.additional_preferences->'locale'->>'time_zone','Europe/Vienna'))::date)
    ORDER BY section.as_of NULLS FIRST,section.id`.execute(db)
  const planned = due.rows.map(row => ({...row, tenantId: row.tenant_id, userId: row.user_id}))
  const kept = new Set((await round.keep(planned)).map(row => row.id))
  const rows = planned.filter(row => row.requested || kept.has(row.id))
  const {SystemCService}=await import('../../services/today/SystemCService')
  let editorialDue:Array<{tenantId:string;userId:string}>=[]
  try{editorialDue=await new SystemCService(db).dueOwners(tenants,gate.allowAllTenants,scopes=>round.keep(scopes))}
  catch(error){console.error('[system-c] discovery deferred',{code:(error as {code?:string}).code??'SYSTEM_C_DISCOVERY_FAILED'})}
  // Not every change reports itself to a section. So an edition never starts from an old one: what is
  // past its age is built first, in the same job.
  const before=new Map<string,{before:LagebildBuildSection[]}>()
  if(editorialDue.length)for(const row of (await sql<{tenant_id:string;user_id:string;sections:LagebildBuildSection[]}>`
    SELECT section.tenant_id,section.user_id,array_agg(section.section ORDER BY section.section) AS sections FROM public.lagebild_section section
    JOIN unnest(${editorialDue.map(scope=>scope.tenantId)}::uuid[],${editorialDue.map(scope=>scope.userId)}::uuid[]) owner(tenant_id,user_id)
      ON owner.tenant_id=section.tenant_id AND owner.user_id=section.user_id
    LEFT JOIN public.user_preferences preference ON preference.user_id=section.user_id
    WHERE section.section NOT IN ('today','start_learnings') AND ${sectionAged('section',sql`section.tenant_id::text`)}
    GROUP BY 1,2`.execute(db)).rows)before.set(`${row.tenant_id}:${row.user_id}`,{before:row.sections})
  for (const row of rows) {
    await queue.add('lagebild.build', {...data, task:'lagebild.build', lagebild:{tenantId:row.tenantId,userId:row.userId,section:row.section,...(row.requested&&{requested:true}),...(row.section==='today'&&before.get(`${row.tenantId}:${row.userId}`))}},
      heartbeatJobOptions({jobId:`lagebild-${row.id}-${Math.floor(Date.now()/60000)}`, attempts:1}))
  }
  const already=new Set(rows.filter(row=>row.section==='today').map(row=>`${row.tenantId}:${row.userId}`))
  // Whoever is due without being planned for pressed the button himself.
  const plannedOwners=new Set((await round.keep(editorialDue)).map(scope=>`${scope.tenantId}:${scope.userId}`))
  let editorialQueued=0
  for(const scope of editorialDue){
    if(already.has(`${scope.tenantId}:${scope.userId}`))continue
    await queue.add('lagebild.build',{...data,task:'lagebild.build',lagebild:{...scope,section:'today',...before.get(`${scope.tenantId}:${scope.userId}`),...(!plannedOwners.has(`${scope.tenantId}:${scope.userId}`)&&{requested:true})}},
      heartbeatJobOptions({jobId:`lagebild-system-c-${scope.tenantId}-${scope.userId}-${Math.floor(Date.now()/60000)}`,attempts:1}))
    editorialQueued++
  }
  return rows.length + prep.length + editorialQueued
}

export async function prepareLagebildCalendar(db: Kysely<Database>, data: HeartbeatDispatchJobData) {
  const scope = data.calendarPrep
  if (!scope) throw new Error('BRIEFING_PREP_JOB_SCOPE_REQUIRED')
  const gate = tenantScope()
  if (gate.defaultDenied || (gate.tenantAllowlist.size && !gate.tenantAllowlist.has(scope.tenantId)))
    throw new Error('LAGEBILD_TENANT_ROLLOUT_DENIED')
  if (!await isTodayPrepared(db, scope)) return { sent: false }
  return new BriefingPrepService(db).prepare(scope, data.origin)
}

export async function buildLagebild(db: Kysely<Database>, data: HeartbeatDispatchJobData) {
  const scope = data.lagebild
  if (!scope) throw new Error('LAGEBILD_JOB_SCOPE_REQUIRED')
  const gate = tenantScope()
  if (gate.defaultDenied || (gate.tenantAllowlist.size && !gate.tenantAllowlist.has(scope.tenantId)))
    throw new Error('LAGEBILD_TENANT_ROLLOUT_DENIED')
  // Work queued before somebody was switched off ends here, without a build and without a retry.
  if (!scope.onDemand && !scope.requested && !await isTodayPrepared(db, scope)) return { built: false }
  // Old queued periodic jobs drain without rebuilding the now-lazy legacy snapshot.
  if (scope.section === 'start_learnings' && !scope.onDemand) return { built: false }
  // One opening of the page by somebody "Heute" is not prepared for, or an edition that is due: the
  // sources come first and the page last. A source that fails keeps its previous stand.
  for (const section of scope.before ?? []) {
    try { await new LagebildService(db).build(scope, section) }
    catch (error) { console.error('[lagebild] section of an opened page failed', { section, code: (error as { code?: string }).code ?? 'LAGEBILD_SECTION_FAILED' }) }
  }
  const build = () => new LagebildService(db).build(scope, scope.section)
  const result = scope.section === 'start_learnings'
    ? await captureLogolytics('knowledge', { tenantId: scope.tenantId }, 'sara.knowledge.rebuild', async end => {
        const value = await build()
        end({ 'sara.knowledge.built': value.built })
        return value
      })
    : await build()
  if(scope.section==='today'){
    // Editorial failure never turns an already-published raw Today build into a failed page.
    try{const {SystemCService}=await import('../../services/today/SystemCService');await new SystemCService(db).runForOwner(scope)}
    catch(error){const detail=error as {code?:string;name?:string;message?:string};console.error('[system-c] run deferred/failed',{tenant_id:scope.tenantId,user_id:scope.userId,code:detail.code??'SYSTEM_C_FAILED',name:detail.name,message:detail.message})}
  }
  return result
}
