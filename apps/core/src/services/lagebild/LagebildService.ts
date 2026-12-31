import { isPrivateCalendarEvent, PRIVATE_EVENT_TITLE } from '../../db/repositories/privateCalendarEvents'
import { readCompactCalendarInventory } from './CalendarSeriesInventory'
import { calendarOccurrenceRows, calendarOccurrenceVisibleSql } from '../calendarOccurrenceRows'
import { localDayStart } from '../today/TodayCalendarProjection'
import { calendarItemVisibleSql, calendarActiveSql, calendarEventActiveSql, effectiveCalendarSettings, calendarDescriptionContext, calendarWeightSql, calendarPriorityContext } from '../CalendarOwnerSettings'
import { isTestLeadSender } from './testLeadSender'
import { requestLagebildReadRefresh } from './LagebildDemandRefresh'
import {savedSectionIsComplete} from './SavedSectionPublication'
import { openTodayPreparationRound, type TodayPreparationRound } from './TodayPreparation'
import { markSavedTestObjectTree } from '../today/TestObjectRegistryProjection'
import { applyTestObjectMarkers } from '../TestObjectMarkerService'
import { TodayBriefComposer, TODAY_SOURCE_SECTIONS } from '../today/TodayBriefComposer'
import { buildBackgroundBriefing } from './BackgroundBriefing'
import {CalendarIdentityService} from './CalendarIdentityService'
import { HintContextService,type HintContext } from './HintContextService'
import { HintCompositionService } from './HintCompositionService'
import { createHash } from 'node:crypto'
import { stableStringifyPortable } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TenantAccessService, TenantAccessError } from '../TenantAccessService'
import { CanonicalTaskReadGateway } from '../read-adapters/CanonicalTaskReadGateway'
import { KnowledgePreferenceService } from '../atomic-units/KnowledgePreferenceService'
import { EmailGateEmailsService } from '../EmailGateEmailsService'
import { readCurrentMailAssessments } from '../EmailMessageAssessmentRead'
import { type EmailSenderRecencyMessage, ProcessingEmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { ContactReadGatewayService } from '../retrieval/ContactReadGatewayService'
import { HintJudgmentService, structuralMeaning, type JudgmentInput, type BriefingPromptOptions, type BriefingDecisionTrace } from './HintJudgmentService'
import { loadMailSourceIdentities, mailSourceAccountEmails } from '../MailIdentityService'
import { withInheritedAllDay } from '../calendarAllDayInheritance'
import { addDay, collapseTests, deduplicateCalendar, isTestMarker, localDay } from './semantics'
import { allItems, buildHints, calendarChanges, hintPreferences, LAGEBILD_HINT_TYPES } from './hints'
import { calendarResponseMarker, projectSavedBriefingHints, projectBriefingSection, projectBriefingTestData, waitingExclusions } from './BriefingProjection'
import {visibleStarterSources} from './BriefingStarterSources'
import {localizeBriefingLimitations} from './BriefingScopeLabels'
import { BRIEFING_HINT_VIEW_VERSION, LAGEBILD_SECTIONS, LAGEBILD_BUILD_SECTIONS, START_SNAPSHOT_SECTIONS, type LagebildBuildSection, type StartSnapshotSection, type LagebildPayload, type LagebildRead, type LagebildScope, type LagebildSection, type LagebildSectionView } from './types'

import type { BriefingBuildInfo, BriefingRebuildRequest } from './BriefingInspectionService'
import { briefingBuildScope, defaultBriefingBuildScope, storedBriefingScope, emptyBriefingPayload,
  selectedBriefingSource, selectedBriefingTasks, briefingCalendarDays, scopedBriefingCalendar,
  type BriefingBuildScope } from './BriefingBuildScope'

/** What a section contains, without when it was built: these fields move with every build. */
export function sectionContentHash(content: Record<string, unknown>): string {
  const value = JSON.parse(JSON.stringify(content)) as Record<string, any>
  delete value.background?.through_at
  delete value.background?.reader?.date_range?.to
  delete value.saved_hints?.source_as_of
  delete value.hint_candidates?.source_as_of
  return createHash('sha256').update(stableStringifyPortable(value)).digest('hex')
}

export class LagebildService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private assertScope(scope: LagebildScope) {
    const context = getDatabaseTenantContext()
    if (context?.tenantId !== scope.tenantId || context.userId !== scope.userId || !scope.userId)
      throw new Error('LAGEBILD_USER_CONTEXT_REQUIRED')
  }

  /** Return stored values and request due worker refreshes for the authenticated actor. */
  async read(scope: LagebildScope): Promise<LagebildRead> {
    this.assertScope(scope)
    await requestLagebildReadRefresh(this.db, scope).then(request => request.queued).catch(error => console.warn('Lagebild demand refresh deferred', {code: (error as {code?:string})?.code ?? 'LAGEBILD_DEMAND_REFRESH_FAILED'}))
    const storedRows = await this.db.selectFrom('lagebild_section').selectAll()
      .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId).execute()
    const rows=await markSavedTestObjectTree(this.db,scope.tenantId,storedRows)
    const preferences = await this.db.selectFrom('user_preferences').select('additional_preferences').where('user_id','=',scope.userId).executeTakeFirst()
    const legacyPrefs = hintPreferences(preferences?.additional_preferences?.lagebild)
    const applied = storedBriefingScope(rows.find(row=>row.section==='calendar')?.payload as LagebildPayload|null)
      ?? [...rows].sort((a,b)=>(b.as_of?.getTime()??0)-(a.as_of?.getTime()??0)).map(row=>storedBriefingScope(row.payload as LagebildPayload|null)).find(Boolean)
      ?? defaultBriefingBuildScope()
    const mailScope = storedBriefingScope(rows.find(row=>row.section==='important_mail')?.payload as LagebildPayload|null)
    const prefs = {...legacyPrefs,hint_types:mailScope?.hint_types??legacyPrefs.hint_types}
    const hintsEnabled=mailScope?.sections.hints!==false
    const startersEnabled=mailScope?.sections.starters!==false
    const calendar = rows.find(row=>row.section==='calendar')
    const mail = rows.find(row=>row.section==='important_mail')
    const saved = (mail?.payload as LagebildPayload|null)?.saved_hints as LagebildPayload|null
    const hints = !hintsEnabled ? emptyBriefingPayload() : saved ? projectSavedBriefingHints(saved,prefs.hint_types)
      : collapseTests([],['Hinweise werden im Hintergrund zusammengestellt; ein fertiger gespeicherter Stand liegt noch nicht vor.'])
    hints.enabled=hintsEnabled
    hints.test_data=mailScope?.test_data??'collapsed'
    hints.as_of = saved ? mail?.as_of?.toISOString()??null : null
    hints.state = !hintsEnabled ? 'ready' : !saved ? 'pending' : mail?.state==='ready' && !mail.stale_since ? 'ready' : 'stale'
    if(hintsEnabled && saved && (saved.composition as {state?:string}|undefined)?.state==='unavailable') hints.state='stale'
    if(hintsEnabled && saved && saved.version!==BRIEFING_HINT_VIEW_VERSION) {
      hints.state='stale';hints.limitations.push('Die gespeicherten Hinweise werden an die aktuelle Terminliste angepasst.')
    }
    if(hintsEnabled && mailScope?.sections.calendar!==false && saved && saved.calendar_signature!==(calendar?.payload as LagebildPayload|null)?.hint_source_signature) {
      hints.state='stale';hints.limitations.push('Der Kalenderstand hat sich geändert; die gespeicherten Hinweise werden aktualisiert.')
    }
    for (const row of [calendar,mail]) if (hintsEnabled && row && (row.section!=='calendar' || mailScope?.sections.calendar!==false) && (row.state!=='ready' || row.stale_since || !row.as_of || Date.now()-row.as_of.getTime()>(storedBriefingScope(row.payload as LagebildPayload|null)?.refresh_minutes??15)*60000)) {if(saved)hints.state='stale';hints.limitations.push(`${row.section}: Quelle nicht aktuell; Hinweise können unvollständig sein.`)}
    hints.limitations=localizeBriefingLimitations(hints.limitations)
    const mailPayload=mail?.payload as LagebildPayload|null
    const storedStarters=startersEnabled && Array.isArray(mailPayload?.starters) ? mailPayload.starters.filter((item:any)=>item &&
      typeof item.id==='string' && typeof item.text==='string' && typeof item.reason_kind==='string' &&
      (item.source_ref===null || typeof item.source_ref==='string')) as import('./types').BriefingStarter[] : []
    const starters=await visibleStarterSources(this.db,scope,storedStarters)
    const starterState=!startersEnabled ? 'ready' : !mailPayload?.starters ? 'pending' : mailPayload.starter_state==='unavailable' ? 'unavailable'
      : starters.length!==storedStarters.length || mail?.state!=='ready' || mail.stale_since ||
        !mail.as_of || Date.now()-mail.as_of.getTime()>(mailScope?.refresh_minutes??15)*60000 ? 'stale' : 'ready'
    return { hints:projectBriefingTestData(hints,mailScope?.test_data??'collapsed'),starters,starter_status:{state:starterState,as_of:mail?.as_of?.toISOString()??null,enabled:startersEnabled}, hint_types: Object.fromEntries(LAGEBILD_HINT_TYPES.map(({id})=>[id,prefs.hint_types?.[id] !== false])), horizon_days: applied.horizon_days, fringe_day: applied.horizon_days+1, configuration:applied, sections: LAGEBILD_SECTIONS.map((section): LagebildSectionView => {
      const row = rows.find(row => row.section === section)
      const scope=storedBriefingScope(row?.payload as LagebildPayload|null)
      const refreshMs=(scope?.refresh_minutes??15)*60000
      const stale = row?.stale_since ?? (row?.as_of && Date.now() - row.as_of.getTime() > refreshMs ? new Date(row.as_of.getTime()+refreshMs) : null)
      return { section, enabled:scope?.sections[section]!==false, as_of: row?.as_of?.toISOString() ?? null,
        stale_since: stale?.toISOString() ?? null,
        state: !row || row.state === 'pending' ? 'pending' : row.state === 'unavailable' ? 'unavailable'
          : stale ? 'stale' : row.state,
        error: row?.error_code ?? null, source_refs: row?.source_refs ?? [],
        data: (()=>{
          const data=projectBriefingSection(section, row?.payload as LagebildPayload | null ?? null)
          return data && section==='important_mail' ? {...data,starters,starter_state:starterState} : data
        })() }
    }).filter(section => section.section !== 'background' || section.data?.background?.total_count !== 0) }
  }

  /** Chat entry reads saved starters only; no rebuild or model invocation. */
  async readStarters(scope: LagebildScope) {
    this.assertScope(scope)
    const row = await this.db.selectFrom('lagebild_section').select(['as_of','state','stale_since',
      sql<unknown>`payload->'starters'`.as('starters'),
      sql<string | null>`payload->>'starter_state'`.as('starter_state'),
      sql<string | null>`payload->>'time_zone'`.as('time_zone'),
      sql<Record<string, any> | null>`payload->'briefing_scope'`.as('scope'),
    ]).where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId)
      .where('section','=','important_mail').executeTakeFirst()
    const enabled = row?.scope?.sections?.starters !== false
    const stored = enabled && Array.isArray(row?.starters) ? row.starters.filter((item: any) => item &&
      typeof item.id === 'string' && typeof item.text === 'string' && typeof item.reason_kind === 'string' &&
      (item.source_ref === null || typeof item.source_ref === 'string')) as import('./types').BriefingStarter[] : []
    const visible = await visibleStarterSources(this.db,scope,stored)
    const state = !enabled ? 'ready' : !Array.isArray(row?.starters) ? 'pending'
      : row.starter_state === 'unavailable' ? 'unavailable'
      : visible.length !== stored.length || row.state !== 'ready' || row.stale_since || !row.as_of ||
        Date.now()-row.as_of.getTime() > (row.scope?.refresh_minutes ?? 15)*60000 ? 'stale' : 'ready'
    let starters = visible
    const {daytimeStarters,daytimeTextKey} = await import('./BriefingStarterService')
    if (!visible.length && state !== 'ready') {
      starters = daytimeStarters(new Date(),row?.time_zone ?? 'Europe/Vienna')
    }
    return {starters:starters.slice(0,5).map(({id,text,reason_kind}) => {
      const text_key = daytimeTextKey({text,reason_kind})
      return {id,text,reason_kind,...(text_key ? {text_key} : {})}
    }),
      starter_status:{state,as_of:row?.as_of?.toISOString() ?? null}}
  }

  /** Also usable by source writers which do not have a database trigger. */
  async markDirty(scope: LagebildScope, sections: readonly LagebildBuildSection[]) {
    this.assertScope(scope)
    const changed = await this.db.updateTable('lagebild_section').set({ stale_since: sql`coalesce(stale_since, now())`, dirty_version: sql`dirty_version + 1` })
      .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
      .where('section', 'in', [...new Set([...sections, 'today'])] as LagebildBuildSection[]).returning('id').execute()
    if (changed.length) console.info(JSON.stringify({event:'today_mark_dirty',tenant_id:scope.tenantId,user_id:scope.userId,reason:'source_change'}))
  }

  /** Product initializer, called by the gated durable lagebild.refresh dispatcher. */
  async rolloutAllUsers(gate: {tenantAllowlist: ReadonlySet<string>; allowAllTenants: boolean}, round?: TodayPreparationRound) {
    const tenants = [...gate.tenantAllowlist]
    if (!tenants.length && !gate.allowAllTenants)
      return { initialized: 0, insertedSections: 0, skippedMemberships: 0 }
    const users = await sql<{tenant_id: string; user_id: string}>`
      WITH candidates AS (
        SELECT tenant_id,user_id FROM public.user_profiles WHERE is_active IS NOT FALSE
        UNION SELECT tenant_id,user_id FROM public.user_roles
      )
      SELECT candidate.tenant_id,candidate.user_id FROM candidates candidate
      WHERE (${tenants.length === 0} OR candidate.tenant_id::text=ANY(${tenants}::text[]))
        AND EXISTS (
          SELECT 1 FROM unnest(${[...LAGEBILD_BUILD_SECTIONS]}::text[]) needed(section)
          WHERE NOT EXISTS (SELECT 1 FROM public.lagebild_section saved
            WHERE saved.tenant_id=candidate.tenant_id AND saved.user_id=candidate.user_id
              AND saved.section=needed.section)
        )
      ORDER BY candidate.tenant_id,candidate.user_id`.execute(this.db)
    const access = new TenantAccessService({db: this.db})
    let initialized = 0, insertedSections = 0, skippedMemberships = 0
    const prepared = await (round ?? await openTodayPreparationRound(this.db, tenants.length ? gate.tenantAllowlist : null))
      .keep(users.rows.map(user => ({ tenantId: user.tenant_id, userId: user.user_id })))
    for (const scope of prepared) {
      if (tenants.length && !gate.tenantAllowlist.has(scope.tenantId)) continue
      let context
      try { context = await access.resolveTenantContextFresh({ requestedTenantId: scope.tenantId, userId: scope.userId }) }
      catch (error) {
        if (error instanceof TenantAccessError && error.statusCode === 403) { skippedMemberships++; continue }
        throw error
      }
      const membership = context.memberships.find(member => member.tenant_id === scope.tenantId)
      // A global-admin override without an actual membership is never an initialization grant.
      if (!membership) { skippedMemberships++; continue }
      const inserted = await runWithDatabaseTenantContext({ ...scope, tenantRole: membership.role, isPlatformAdmin: false }, () =>
        this.db.insertInto('lagebild_section').values(LAGEBILD_BUILD_SECTIONS.map(section => ({
          tenant_id: scope.tenantId, user_id: scope.userId, section,
        }))).onConflict(oc => oc.columns(['tenant_id', 'user_id', 'section']).doNothing())
          .returning('id').execute()
      )
      initialized++
      insertedSections += inserted.length
    }
    return { initialized, insertedSections, skippedMemberships }
  }

  /** Queue metadata never grants membership. Reauthorize before entering the user context. */
  async build(scope: LagebildScope, section: LagebildBuildSection) {
    if (!LAGEBILD_BUILD_SECTIONS.includes(section)) throw new Error('LAGEBILD_UNKNOWN_SECTION')
    const context = await new TenantAccessService({db: this.db}).resolveTenantContextFresh({requestedTenantId: scope.tenantId, userId: scope.userId})
    if (!context.memberships.some(member => member.tenant_id === scope.tenantId)) throw new Error('LAGEBILD_MEMBERSHIP_REVOKED')
    return runWithDatabaseTenantContext({ ...scope, tenantRole: context.tenantRole, isPlatformAdmin: false }, async () => {
      const started = new Date()
      const claimed = await this.db.updateTable('lagebild_section').set({last_started_at: started, lease_until: new Date(started.getTime() + 300000)})
        .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId).where('section', '=', section)
        .where(sql<boolean>`(last_started_at IS NULL OR last_started_at <= ${new Date(started.getTime()-60000)}) AND (lease_until IS NULL OR lease_until < now())`)
        .returning(['id', 'dirty_version', 'payload']).executeTakeFirst()
      if (!claimed) return { built: false }
      const previousPayload = claimed.payload as LagebildPayload | null
      const previousBuildInfo = previousPayload?.build_info as BriefingBuildInfo | undefined
      const pending=previousPayload?.rebuild_request as (BriefingRebuildRequest & {completed_at?:string;completed_dirty_version?:string;completion_state?:'ready'|'failed'})|undefined
      const request=pending && !pending.completed_at && /^\d+$/.test(String(pending.target_dirty_version)) &&
        BigInt(claimed.dirty_version)>=BigInt(pending.target_dirty_version) ? pending : null
      let buildInfo: BriefingBuildInfo & {schema_version:1} = {schema_version:1,started_at:started.toISOString(),completed_at:null,duration_ms:null,
        trigger:request?.trigger??'scheduled',settings_version:null,request_id:request?.request_id??null,dirty_version:String(claimed.dirty_version)}
      // Progress and failure metadata can replace build_info while the previous content stays saved.
      if (previousBuildInfo?.content_hash) {
        buildInfo.content_hash = previousBuildInfo.content_hash
        buildInfo.unchanged = previousBuildInfo.unchanged
      }
      const metadataPayload=(info:typeof buildInfo,failedRequest?:Record<string,unknown>)=>{
        const value=sql<LagebildPayload>`jsonb_set(coalesce(payload,
          '{"items":[],"test_items":[],"source_refs":[],"limitations":[],"collapsed_test_count":0}'::jsonb),'{build_info}',${JSON.stringify(info)}::jsonb)`
        return failedRequest ? sql<LagebildPayload>`jsonb_set(${value},'{rebuild_request}',${JSON.stringify(failedRequest)}::jsonb)` : value
      }
      try {
        const {BriefingSettingsService}=await import('./BriefingSettingsService')
        const settings=await new BriefingSettingsService(this.db).load(scope)
        const appliedScope=briefingBuildScope(settings)
        const options:BriefingPromptOptions={prompts:Object.fromEntries(Object.entries(settings.prompts).map(([key,prompt])=>[key,prompt.text]))}
        buildInfo={...buildInfo,settings_version:settings.version}
        const active=await this.db.updateTable('lagebild_section').set({payload:metadataPayload(buildInfo)})
          .where('id','=',claimed.id).where('last_started_at','=',started).where('dirty_version','=',claimed.dirty_version).returning('id').executeTakeFirst()
        if(!active) {
          await this.db.updateTable('lagebild_section').set({lease_until:null}).where('id','=',claimed.id).where('last_started_at','=',started).execute()
          return {built:false}
        }
        const zoneRow = await this.db.selectFrom('user_preferences').select('additional_preferences').where('user_id', '=', scope.userId).executeTakeFirst()
        const configured = zoneRow?.additional_preferences?.locale?.time_zone
        let timeZone = 'Europe/Vienna'
        if (typeof configured === 'string') { new Intl.DateTimeFormat('en', {timeZone: configured}); timeZone = configured }
        const day = localDay(started, timeZone)
        const payload = await markSavedTestObjectTree(this.db,scope.tenantId,
          await this.buildSection(scope, section, started, day, timeZone,appliedScope,options))
        const completed=new Date()
        buildInfo={...buildInfo,completed_at:completed.toISOString(),duration_ms:completed.getTime()-started.getTime()}
        const data: LagebildPayload = { ...payload, briefing_scope: appliedScope,
          ...(pending ? { rebuild_request: request ? { ...request, completed_at: completed.toISOString(),
            completed_dirty_version: String(claimed.dirty_version), completion_state: 'ready' } : pending } : {}) }
        if(!savedSectionIsComplete(data)){
          // Retain this section only. Other complete sections continue publishing independently.
          const retainedInfo={...buildInfo,retained_reason:'SECTION_REBUILD_INCOMPLETE'}
          await this.db.updateTable('lagebild_section').set({
            payload:metadataPayload(retainedInfo),
            stale_since:sql`coalesce(stale_since,now())`,
          }).where('id','=',claimed.id).where('last_started_at','=',started)
            .where('dirty_version','=',claimed.dirty_version).execute()
          // A newer dirty version may reject retained metadata, but this attempt is over.
          // Release only its own lease so the pending newer request need not await expiry.
          await this.db.updateTable('lagebild_section').set({lease_until:null})
            .where('id','=',claimed.id).where('last_started_at','=',started).execute()
          return {built:false,reason:'SECTION_REBUILD_INCOMPLETE'}
        }
        // Use the JSON representation stored by the database, with a stable object key order.
        const { build_info: _buildInfo, ...content } = data
        const contentHash = sectionContentHash(content)
        const unchanged = contentHash === previousBuildInfo?.content_hash
        data.build_info = { ...buildInfo, content_hash: contentHash, unchanged }
        const published = await this.db.updateTable('lagebild_section').set({payload: section==='today'?sql<LagebildPayload>`${JSON.stringify(data)}::jsonb ||
            (SELECT coalesce(jsonb_object_agg(meta.key,meta.value),'{}'::jsonb) FROM jsonb_each(coalesce(payload,'{}'::jsonb)) meta
              WHERE meta.key IN ('system_c','system_c_run','system_c_request','system_c_pending','system_c_source_refs'))`:data, source_refs: data.source_refs, as_of: started,
          built_local_day: day, state: 'ready', error_code: null, lease_until: null,
          stale_since: null})
          .where('id', '=', claimed.id).where('last_started_at', '=', started)
          .where('dirty_version', '=', claimed.dirty_version)
          .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=${scope.tenantId}::uuid
            AND (r.object_type||':'||r.object_id::text)=ANY(${data.source_refs}::text[]) AND (r.no_ai_usage OR r.deleted_at IS NOT NULL))`).returning('id').executeTakeFirst()
        // Source changes and privacy revocations fence publication. Never restore cleared data.
        if (!published) await this.db.updateTable('lagebild_section').set({lease_until:null})
          .where('id','=',claimed.id).where('last_started_at','=',started).execute()
        // Only consumed snapshots invalidate Today. Its Gelernt source is read directly,
        // so the slow legacy start_learnings publication needs no second Today build. A section with
        // the content Today already shows is no news; Today reads its newer stand from the section.
        if (published && !unchanged && TODAY_SOURCE_SECTIONS.some(source => source === section))
          await this.markDirty(scope, ['today'])
        if (published && section==='calendar' && data.hint_source_signature!==(claimed.payload as LagebildPayload|null)?.hint_source_signature)
          await this.markDirty(scope,['important_mail'])
        return { built: !!published }
      } catch (error) {
        const completed=new Date()
        buildInfo={...buildInfo,completed_at:completed.toISOString(),duration_ms:completed.getTime()-started.getTime()}
        await this.db.updateTable('lagebild_section').set({payload:metadataPayload(buildInfo,request?{...request,completed_at:completed.toISOString(),completed_dirty_version:String(claimed.dirty_version),completion_state:'failed'}:undefined),state:'unavailable',error_code:'LAGEBILD_SOURCE_READ_FAILED',lease_until:null})
          .where('id','=',claimed.id).where('last_started_at','=',started).where('dirty_version','=',claimed.dirty_version).execute()
        // Release our lease even when a newer dirty version fenced the failure metadata.
        await this.db.updateTable('lagebild_section').set({lease_until:null})
          .where('id','=',claimed.id).where('last_started_at','=',started).execute()
        throw error
      }
    })
  }

  private async buildSection(scope: LagebildScope, section: LagebildBuildSection, now: Date, day: string, timeZone: string, config:BriefingBuildScope=defaultBriefingBuildScope(),options:BriefingPromptOptions={}): Promise<LagebildPayload> {
    if (section === 'today') return new TodayBriefComposer(this.db).compose(scope, now, timeZone, config)
    if ((START_SNAPSHOT_SECTIONS as readonly string[]).includes(section)) {
      const { StartService } = await import('../StartService')
      return new StartService(this.db).buildSavedSection(scope, section as StartSnapshotSection)
    }
    if (section === 'background') return buildBackgroundBriefing(this.db, scope, now, timeZone)
    if(section!=='important_mail' && !config.sections[section as Exclude<LagebildSection, 'background'>]) return emptyBriefingPayload()
    if (section === 'calendar') return this.calendar(scope, day, timeZone, now,config,options)
    if (section === 'important_mail') return this.mail(scope, now,config,options,timeZone)
    if (section === 'weekly_priorities') {
      const result = await new KnowledgePreferenceService(this.db).readCurrent(scope, {includeExpiredWeeklyPriority: true})
      if (!result.complete) throw new Error('LAGEBILD_WEEKLY_PRIORITIES_INCOMPLETE')
      const payload = collapseTests(result.weekly_priorities.map(item => ({...item, ref: `atomic_unit:${item.unit_id}`, is_test: isTestMarker(item.sentence)})), [...result.limitations])
      payload.time_zone = timeZone
      payload.inventory_scope='no_age_limit_v1'
      payload.expired_weekly_priorities=(result.expired_weekly_priorities??[]).map(item=>({ref:`atomic_unit:${item.unit_id}`,title:item.sentence,at:item.observed_at,valid_until:item.valid_until,is_test:isTestMarker(item.sentence)}))
      const last = result.weekly_priorities.length === 0 ? result.last_expired_weekly_priority : null
      payload.weekly_priorities = {
        current_count: result.weekly_priorities.length,
        last_expired: last?.sentence && last.valid_until ? {
          title: last.sentence, valid_until: last.valid_until, ref: `atomic_unit:${last.unit_id}`,
        } : null,
        href: `/settings/memory/user?object=${scope.userId}`,
      }
      if (payload.weekly_priorities.last_expired) payload.source_refs.push(payload.weekly_priorities.last_expired.ref)
      payload.source_refs.push(`user:${scope.userId}`)
      return payload
    }
    if(config.sources.boards?.length===0) return emptyBriefingPayload(true)
    const gateway = new CanonicalTaskReadGateway(this.db)
    let cursor: string | undefined
    const records: Array<Record<string, unknown>> = []
    const limitations = new Set<string>()
    do {
      const input = { ...scope, domain: 'task' as const, readMode: 'open_enumeration' as const, answerContract: 'list' as const, count: 100,
        assignee: {me: true}, ...(section === 'completed' ? {filters: {status: ['done' as const]}} : {}), cursor }
      const page = await gateway.openEnumeration(input)
      if (page.resolution && page.resolution.outcome !== 'unambiguous') throw new Error('LAGEBILD_TASK_ASSIGNEE_UNRESOLVED')
      records.push(...selectedBriefingTasks(page.records,config.sources.boards))
      // The final page's continuation limitations no longer apply to the fully drained set.
      if (!page.has_more) page.limitations.forEach(value => limitations.add(value))
      cursor = page.continuation.token ?? undefined
      if (page.has_more && !cursor) throw new Error('LAGEBILD_TASK_CONTINUATION_MISSING')
    } while (cursor)
    const ids = records.map(row => String(row.ref).slice(5))
    const sources = ids.length ? await this.db.selectFrom('task').select(['id', 'title', 'created_at', 'updated_at', 'completed_at'])
      .where('tenant_id', '=', scope.tenantId).where('id', 'in', ids).where('deleted_at', 'is', null)
      .where(sql<boolean>`NOT EXISTS(SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id=task.tenant_id AND ref.object_type='task' AND ref.object_id=task.id AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`).execute() : []
    const byId = new Map(sources.map(row => [row.id, row]))
    const weekAgo = now.getTime() - 7 * 86400000
    const items = records.flatMap(row => {
      const source = byId.get(String(row.ref).slice(5))
      if (!source) return []
      if (section === 'completed' && !source.completed_at) return []
      const due = row.due_date ? localDay(String(row.due_date), timeZone) : null
      return [{ ...row, created_at: source.created_at, updated_at:source.updated_at,completed_at: source.completed_at, due_day: due, time_zone: timeZone,
        overdue: due !== null && due < day, due_in_horizon: due !== null && due >= day && due <= addDay(day, config.horizon_days),
        newly_created: source.created_at !== null && source.created_at.getTime() >= weekAgo,
        is_test: isTestMarker(source.title) }]
    })
    return {...collapseTests(await applyTestObjectMarkers(this.db,scope.tenantId,items), [...limitations]),inventory_scope:'no_age_limit_v1', time_zone:timeZone}
  }

  private async calendar(scope: LagebildScope, day: string, timeZone: string, now: Date,config:BriefingBuildScope=defaultBriefingBuildScope(),options:BriefingPromptOptions={}) {
    if(config.sources.calendars?.length===0)return {...emptyBriefingPayload(true),time_zone:timeZone,from_day:day,through_day:addDay(day,config.horizon_days),fringe_day:addDay(day,config.horizon_days+1),hint_source_signature:createHash('sha256').update('[]').digest('hex')}
    const previousRow = await this.db.selectFrom('lagebild_section').select('payload').where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','=','calendar').executeTakeFirst()
    const previous = scopedBriefingCalendar(previousRow?.payload as LagebildPayload|null,config,day,timeZone)
    const result = await sql<Record<string, any> & {is_all_day:boolean}>`/* briefing_calendar_inventory_v2 */
      SELECT ce.*, ${calendarItemVisibleSql('ce','container')} AS item_visible, container.name AS calendar_name, container.owner_settings AS calendar_owner_settings, container.attributes AS calendar_attributes, container.source_container_id AS provider_calendar_id,
        master.is_all_day AS series_master_is_all_day
      FROM public.calendar_event ce
      LEFT JOIN public.external_container container ON container.id=ce.calendar_container_id
        AND container.tenant_id=ce.tenant_id AND container.user_id=ce.user_id
      LEFT JOIN public.calendar_event master ON master.tenant_id=ce.tenant_id AND master.user_id=ce.user_id
        AND master.source_provider=ce.source_provider AND master.source_account_id=ce.source_account_id
        AND master.source_object_id=ce.series_master_source_object_id AND master.deleted_at IS NULL
      WHERE ce.tenant_id=${scope.tenantId}::uuid AND ce.user_id=${scope.userId}::uuid
        AND ${calendarActiveSql('container')}
        AND (${config.sources.calendars===null} OR ce.calendar_container_id=ANY(${config.sources.calendars??[]}::uuid[]))
        AND ${calendarOccurrenceVisibleSql('ce')}
        AND ce.deleted_at IS NULL AND ce.sync_state <> 'tombstoned'
        AND ce.status <> 'cancelled' AND NOT ce.is_cancelled_instance
        AND NOT EXISTS (SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id=ce.tenant_id
          AND ref.object_type='calendar_event' AND ref.object_id=ce.id AND (ref.deleted_at IS NOT NULL OR ref.no_ai_usage))
      ORDER BY COALESCE(ce.start_time, ce.start_date::timestamp AT TIME ZONE ${timeZone}), ${calendarWeightSql('container')} DESC, ce.id`.execute(this.db)
    // Split runs at both edges of every civil day, including the fringe. Outside
    // this window the inventory retains all slots as exact intervals.
    const boundaries = Array.from({ length: config.horizon_days + 3 }, (_, index) =>
      localDayStart(addDay(day, index), timeZone))
    const compact = await readCompactCalendarInventory(this.db, scope, boundaries, config.sources.calendars)
    result.rows.push(...compact)
    const markedCalendarRows=await applyTestObjectMarkers(this.db,scope.tenantId,result.rows,row=>{
      const anchor = row.occurrences?.anchor ?? row.raw?.ics_import?.anchor
      return anchor ? ['calendar_event:' + row.id, 'calendar_event:' + anchor] : 'calendar_event:' + row.id
    })
    // Keep only the identity for personal display exclusions. The existing
    // visibility projection can show a busy warning without disclosing content.
    const hidden_refs = markedCalendarRows.filter(row => row.item_visible === false && !row.is_test)
      .map(row => 'calendar_event:' + row.id)
    const inventoryItems = markedCalendarRows.filter(row => row.item_visible !== false).map(row => {
      const stored = withInheritedAllDay(row)
      // Imported series share the existing private-event rule. The owner can
      // still inspect the unredacted event through the calendar's own reader.
      const event: typeof stored = (stored.occurrences || stored.raw?.ics_import) && isPrivateCalendarEvent({visibility:stored.visibility})
        ? { ...stored, title: PRIVATE_EVENT_TITLE, description: null, location: null, ai_action_items: [],
          raw: {}, lagebild_hint_semantics: null } : stored
      const calendarSettings = effectiveCalendarSettings({ name: event.calendar_name ?? '', owner_settings: event.calendar_owner_settings ?? {} })
      const {startDate,endDate,firstDay,days} = briefingCalendarDays(event,day,timeZone,config.horizon_days)
      const raw = event.raw ?? {}
      const free = raw.showAs === 'free' || raw.transparency === 'transparent'
      return { ref: `calendar_event:${event.id}`, source_refs: [`calendar_event:${event.id}`], title: event.title,
        ...(event.occurrences ? { occurrences: event.occurrences, href: '/calendar?series_event_id=' + event.occurrences.anchor } : {}),
        start_at: event.start_time, end_at: event.end_time, start_date: startDate, end_date: endDate,
        is_all_day: event.is_all_day, days, fringe: firstDay === addDay(day, config.horizon_days+1), calendar_container_id:event.calendar_container_id,
        ical_uid: event.ical_uid, provider: event.source_provider, source_account_id: event.source_account_id,
        provider_event_id: event.source_object_id, provider_calendar_id: event.provider_calendar_id,
        calendar_attributes: event.calendar_attributes, status: event.status, show_as: raw.showAs ?? raw.transparency ?? null,
        organizer:raw.organizer?.emailAddress?.address??raw.organizer?.email??null,participants: raw.attendees ?? [],
        open_points: (Array.isArray(event.ai_action_items) ? event.ai_action_items : []).flatMap((value: any) => {
          if (typeof value === 'string') return value.trim() ? [value.slice(0,160)] : []
          if (!value || typeof value !== 'object' || value.completed || value.status === 'done' || value.status === 'completed') return []
          const text = value.text ?? value.title
          return typeof text === 'string' && text.trim() ? [text.slice(0,160)] : []
        }).slice(0,5), event_type: raw.eventType ?? null, stored_semantics: event.lagebild_hint_semantics, original_start_at: event.original_start_time, recurrence_id: event.recurrence_id, series_master_id: event.series_master_source_object_id,
        source_updated_at: event.source_last_modified_at ?? event.updated_at, availability: free ? 'free' : 'busy', blocks_time: !free,
        meaning_context:{is_all_day:event.is_all_day,scheduled:!!(event.start_time||startDate),
          start_local:event.start_time?new Intl.DateTimeFormat('de-AT',{timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(event.start_time)):null,
          duration_minutes:event.start_time&&event.end_time?Math.max(0,(new Date(event.end_time).getTime()-new Date(event.start_time).getTime())/60000):null,
          availability:free?'free':'busy',status:event.status,description:typeof event.description==='string'?event.description.slice(0,2000):null,
          location:event.location??null,participants:raw.attendees??[],organizer:raw.organizer??null,calendar_name:calendarSettings.display_name,
          calendar_description:calendarSettings.description,calendar_context:calendarDescriptionContext(calendarSettings.description),
          series:event.series_master_source_object_id??null},
        is_test: row.is_test, ...(row.test_marker_reason?{test_marker_reason:row.test_marker_reason}:{}),calendar_name: calendarSettings.display_name, calendar_description: calendarSettings.description,
        calendar_weight: calendarSettings.weight, calendar_priority_context: calendarPriorityContext(calendarSettings.weight),
        has_owner_calendar_context: !!(event.calendar_owner_settings?.display_name || calendarSettings.description) }
    })
    if (compact.length) inventoryItems.sort((a,b) =>
      +new Date(a.start_at ?? a.start_date) - +new Date(b.start_at ?? b.start_date) ||
      b.calendar_weight - a.calendar_weight || a.ref.localeCompare(b.ref))
    const inventory=collapseTests(inventoryItems,[])
    const projectedCount = inventoryItems.reduce((sum, item) => sum + (item.occurrences?.count ?? 1), 0)
    const items=inventoryItems.filter(item=>item.days.length>0)
    const tracked = [...new Set([...allItems(previous),...((previous?.change_history ?? []) as any[]).map(change=>change.baseline)].flatMap(item=>item.source_refs ?? [item.ref]))].filter(ref=>ref.startsWith('calendar_event:')).map(ref=>ref.slice('calendar_event:'.length))
    const sources = tracked.length ? await sql<Record<string,any>>`SELECT ce.*, change_container.owner_settings AS calendar_owner_settings,
      (SELECT master.is_all_day FROM public.calendar_event master WHERE master.tenant_id=ce.tenant_id AND master.user_id=ce.user_id
       AND master.source_account_id=ce.source_account_id AND master.source_provider=ce.source_provider
       AND master.source_object_id=ce.series_master_source_object_id AND master.deleted_at IS NULL LIMIT 1) AS series_master_is_all_day,
      (ce.deleted_at IS NOT NULL OR ce.sync_state='tombstoned' OR ce.status='cancelled' OR ce.is_cancelled_instance) AS deleted
      FROM ${calendarOccurrenceRows(scope, { ids: tracked })} ce
      LEFT JOIN public.external_container change_container ON change_container.id=ce.calendar_container_id
        AND change_container.tenant_id=ce.tenant_id AND change_container.user_id=ce.user_id
      WHERE ce.tenant_id=${scope.tenantId}::uuid AND ce.user_id=${scope.userId}::uuid
        AND ce.id=ANY(${tracked}::uuid[])
        AND ${calendarEventActiveSql('ce')}
        AND (${config.sources.calendars===null} OR ce.calendar_container_id=ANY(${config.sources.calendars??[]}::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id=ce.tenant_id AND ref.object_type='calendar_event'
          AND ref.object_id=ce.id AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`.execute(this.db) : {rows:[]}
    const judgments = new HintJudgmentService(this.db)
    const judge=(input:JudgmentInput)=>options.prompts ? judgments.judge(scope,input,options) : judgments.judge(scope,input)
    const until = Date.now()+180_000
    const annotated: Array<Record<string, any>> = []
    // Bounded sequential cold work; following refreshes reuse persisted title judgments.
    for (const item of items) {
      const input: JudgmentInput = {kind:'calendar',title:String(item.title ?? '').normalize('NFC').trim(),
        ...(item.has_owner_calendar_context ? {context:item.meaning_context} : {})}
      const structural = structuralMeaning(item)
      const stored = item.stored_semantics
      const decision_trace:BriefingDecisionTrace[]=[]
      let verdict = !structural && Date.now()<until ? await judge(input) : null
      if(verdict?.evidence)decision_trace.push(verdict.evidence)
      if(!structural && (!verdict || verdict.kind==='calendar'&&verdict.meaning==='unknown') && Date.now()<until)
        {verdict=await judge({kind:'calendar_context',title:input.title,context:item.meaning_context})
          if(verdict?.evidence)decision_trace.push(verdict.evidence)}
      const meaning = structural ?? (verdict?.kind==='calendar' ? verdict.meaning : 'unknown')
      if (!item.occurrences && !structural && verdict && stored?.input_hash!==verdict.fingerprint) {
        await sql`UPDATE public.calendar_event ce SET lagebild_hint_semantics=${JSON.stringify({input_hash:verdict.fingerprint,verdict})}::jsonb
          WHERE ce.tenant_id=${scope.tenantId}::uuid AND ce.user_id=${scope.userId}::uuid
            AND ce.id=${item.ref.slice('calendar_event:'.length)}::uuid
            AND ce.deleted_at IS NULL AND ce.title IS NOT DISTINCT FROM ${item.title}
            AND NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=ce.tenant_id
              AND r.object_type='calendar_event' AND r.object_id=ce.id AND (r.no_ai_usage OR r.deleted_at IS NOT NULL))`.execute(this.db)
      }
      const {stored_semantics,meaning_context,has_owner_calendar_context, ...visible} = item
      if(structural)decision_trace.push({stage:'rule',method:'provider_calendar_semantics',outcome:'kept',
        reason:structural==='holiday' ? 'Der Google-Provider weist den Kalender als Feiertagskalender aus.'
          : item.event_type==='birthday' ? 'Der Provider kennzeichnet den Eintrag als Geburtstag.'
          : ['outOfOffice','workingLocation'].includes(String(item.event_type)) ? 'Der Provider kennzeichnet Abwesenheit oder Arbeitsort.'
          : 'Die gespeicherte Verfügbarkeit kennzeichnet den Eintrag als frei oder transparent.'})
      annotated.push({...visible,hint_meaning:meaning,decision_trace,
        ...(verdict?.fingerprint?{judgment_input_hash:verdict.fingerprint}:{})})
    }
    const deduplicated = await new CalendarIdentityService({judge:async(_actor,input)=>{
      const verdict=await judge(input)
      if(input.kind==='same_event' && verdict?.evidence)for(const event of annotated)
        if([input.a.ref,input.b.ref].includes(event.ref))event.decision_trace.push(verdict.evidence)
      return verdict
    }}).confirm(scope,annotated,until)
    const changes = calendarChanges(previous,sources.rows.map(row=>{
      const event = withInheritedAllDay(row)
      return {ref:`calendar_event:${row.id}`,start_at:event.start_time,end_at:event.end_time,
        start_date:event.is_all_day ? event.start_date : null,end_date:event.is_all_day ? event.end_date : null,
        is_all_day:event.is_all_day,deleted:row.deleted,
        calendar_weight:effectiveCalendarSettings({name:'',owner_settings:row.calendar_owner_settings??{}}).weight}
    }),now,deduplicated)
    const payload = collapseTests(deduplicated,[...changes.limitations,...(deduplicated.some(item=>item.hint_meaning==='unknown') ? [`Terminbedeutung noch zu beurteilen: ${deduplicated.filter(item=>item.hint_meaning==='unknown').map(item=>item.title).join(', ')}. Überschneidungen dieser Einträge sind unvollständig geprüft.`] : []),...(deduplicated.some(item=>item.identity_uncertain)?['Identität möglicher Kalenderkopien noch nicht geklärt; Terminanzahlen und Überschneidungen sind unvollständig.']:[])])
    payload.source_refs = [...new Set([...payload.source_refs,...changes.change_history.flatMap(change=>change.baseline.source_refs ?? [change.baseline.ref])])]
    return {...payload,...(hidden_refs.length?{hidden_refs}:{}),inventory_scope:'no_age_limit_v1',inventory:{...inventory,complete:true,...(compact.length ? { occurrence_count: projectedCount } : {})},source_refs:[...new Set([...payload.source_refs,...inventory.source_refs])], meaning_context_version:1, hint_source_signature:createHash('sha256').update(JSON.stringify(deduplicated.map(item=>[item.source_refs,item.title,item.start_at,item.start_date,item.end_at,item.end_date,item.hint_meaning,item.same_event_group,item.identity_uncertain,item.participants,item.calendar_name,item.calendar_description,item.calendar_weight,item.ical_uids??item.ical_uid,...(item.occurrences ? [item.occurrences] : [])]))).digest('hex'), change_history:changes.change_history, time_zone: timeZone, from_day: day, through_day: addDay(day,config.horizon_days), fringe_day: addDay(day,config.horizon_days+1)}
  }

  private async mail(scope: LagebildScope, now: Date,config:BriefingBuildScope=defaultBriefingBuildScope(),options:BriefingPromptOptions={},timeZone='Europe/Vienna') {
    if(!config.sections.important_mail && !config.sections.hints && !config.sections.starters)
      return {...emptyBriefingPayload(),saved_hints:emptyBriefingPayload(),starters:[],starter_state:'ready'}
    const mailEnabled=config.sections.important_mail && config.sources.mailboxes?.length!==0
    const service = mailEnabled ? new EmailGateEmailsService(this.db) : null
    const rows: Array<Record<string, any>> = []
    // Reuse the canonical current mail reader (all active owned/granted accounts, including
    // Microsoft Sent), not a parallel SQL interpretation of replies or mailbox authority.
    const reader = mailEnabled ? new ProcessingEmailRetrievalGatewayService(this.db) : null
    const contacts = mailEnabled ? new ContactReadGatewayService(this.db) : null
    const admitted = new Map<string, EmailSenderRecencyMessage>()
    let cursor = null
    if(mailEnabled) do {
      const page = await reader!.senderRecency({...scope,participants:[],direction:'inbound',count:100,
        dateRange:{from:new Date(now.getTime()-7*86400000).toISOString(),to:now.toISOString()},cursor})
      for (const message of page.messages) admitted.set(message.message_id,message)
      cursor = page.coverage.continuation.cursor
      if (page.coverage.has_more && !cursor) throw new Error('LAGEBILD_MAIL_CONTINUATION_MISSING')
      if (!page.coverage.has_more) break
    } while (cursor)
    let offset = 0
    if(service && admitted.size > 0) do {
      const page = await service.list({...scope, timeframe:'all', direction:'inbound', limit:500, offset, message_ids:[...admitted.keys()]})
      rows.push(...page.rows)
      offset += page.rows.length
      if (offset >= page.meta.total) break
      if (!page.rows.length) throw new Error('LAGEBILD_MAIL_CONTINUATION_MISSING')
    } while (true)
    // Decoration of canonical-reader-admitted IDs only; this is not a second mail reader.
    // Never load body/raw provider payloads to classify a page read.
    const admittedIds = [...admitted.keys()]
    const metadata = admittedIds.length ? await this.db.selectFrom('email_message as message')
      .select(['message.id', 'message.source_account_id', 'message.internet_message_id', 'message.message_id_header', 'message.raw_headers', 'message.in_reply_to',
        sql<string | null>`message.raw->>'@odata.type'`.as('odata_type'),
        sql<string | null>`message.raw->>'meetingMessageType'`.as('meeting_message_type'),
        sql<string | null>`(SELECT qualification.dedup_fingerprint FROM public.email_qualification qualification
          WHERE qualification.tenant_id=message.tenant_id AND qualification.email_id=message.id
          ORDER BY qualification.processed_at DESC LIMIT 1)`.as('dedup_fingerprint')])
      .where('message.tenant_id', '=', scope.tenantId).where('message.id', 'in', admittedIds)
      .where(sql<boolean>`(${config.sources.mailboxes===null} OR message.source_account_id=ANY(${config.sources.mailboxes??[]}::uuid[]))`)
      .where('message.deleted_at', 'is', null)
      .where(sql<boolean>`NOT EXISTS(SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id=message.tenant_id
        AND ref.object_type='email_message' AND ref.object_id=message.id AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`).execute() : []
    const metadataById = new Map(metadata.filter(row=>selectedBriefingSource(row.source_account_id,config.sources.mailboxes)).map(row => [row.id, row]))
    const own = new Set(mailEnabled ? mailSourceAccountEmails(await loadMailSourceIdentities(scope.tenantId,scope.userId,this.db)) : [])
    const names = new Map<string,{name:string;ref:string|null;source_refs:string[]}>()
    const calendar = await this.db.selectFrom('lagebild_section').select(['payload','as_of'])
      .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','=','calendar').executeTakeFirst()
    const calendarPayload=scopedBriefingCalendar(calendar?.payload as LagebildPayload|null,config,localDay(now,timeZone),timeZone)
    const events = allItems(calendarPayload).filter(event=>event.hint_meaning==='appointment' && !event.identity_uncertain && !event.fringe)
    const judgments = new HintJudgmentService(this.db)
    const judge=(input:JudgmentInput)=>options.prompts ? judgments.judge(scope,input,options) : judgments.judge(scope,input)
    const contextService=mailEnabled ? new HintContextService(this.db,reader!,contacts!) : null
    const contexts:HintContext[]=[]
    const until = Date.now()+120_000
    let unclassified_count = 0
    const items: Array<Record<string, unknown>> = []
    for (const row of rows) {
      const source = admitted.get(String(row.id))
      if (!source) continue
      const band = row.effective_importance?.band
      const is_test = isTestMarker(row.subject) || isTestLeadSender(String(row.from_email_norm)) || own.has(String(row.from_email_norm).toLowerCase())
      const meta = metadataById.get(String(row.id))
      if (!meta) continue
      const waiting_exclusion_reasons = waitingExclusions(row.lane_a, calendarResponseMarker(meta),row.lane_b,meta.in_reply_to)
      const messageId = String(meta.internet_message_id || meta.message_id_header || '').trim().replace(/^<|>$/g, '').toLowerCase()
      const mail_identity_keys = [
        ...(meta.dedup_fingerprint ? [`fingerprint:${meta.dedup_fingerprint}`] : []),
        ...(messageId ? [`message:${createHash('sha256').update(messageId).digest('hex')}`] : []),
      ]
      if (!band && !is_test) unclassified_count++
      // Positive sent-reply evidence always wins. A missing stored reply does NOT prove
      // absence of replies outside this thread or mail not acquired from the real mailbox.
      if (source.correspondence?.reply_state==='replied_after_confirmed' || source.correspondence?.latest_owner_reply_at) waiting_exclusion_reasons.push('reply_confirmed')
      // A self-hosted mailbox can have verified reply judgments without an importance score.
      const savedReply=source.correspondence?.reply_evidence
      const required=process.env.SARA_DEPLOYMENT_MODE==='foss' && savedReply?.judgment_state==='required'
        && savedReply.judgment_ref?.startsWith('email_reply_judgment:')
      if (band!=='high' && !(is_test&&!band) && !required) continue
      const address = String(source.from_email_norm ?? '').toLowerCase()
      // Preserve the canonical reader's existing content/provenance in this stored stand.
      // No second read, summarizer or preview interpretation belongs to the briefing builder.
      const mailContent = {
        mail_labels: source.mail_labels,
        ...(savedReply?.judgment_ref ? {reply_judgment:{state:savedReply.judgment_state,ref:savedReply.judgment_ref,reason:savedReply.judgment_reason}} : {}),
        preview: source.preview ?? null, preview_of: source.preview_of ?? null,
        preview_chars: source.preview_chars ?? null, preview_src: source.preview_src ?? 'none',
        preview_reason: source.preview_reason ?? null,
        preview_input_coverage: source.preview_input_coverage ?? null,
        source_detail: source.source_detail ?? null,
      }
      if (waiting_exclusion_reasons.length) {
        items.push({...mailContent,ref:source.ref,thread_ref:source.thread_ref,source_refs:[source.ref],subject:source.subject,from:address,
          received_at:source.effective_at,mail_identity_keys,waiting_exclusion_reasons,
          qualification:row.lane_a,urgency:row.effective_urgency,reply_state:source.correspondence?.reply_state,is_test})
        continue
      }
      if (!names.has(address)) {
        const match = address ? await contacts!.byEmail({...scope,email:address,count:100}) : null
        const people = match?.resolution.outcome==='unambiguous' && !match.coverage.has_more ? match.contacts : []
        const displayNames = [...new Map(people.map(person => [(person.display_name ?? '').trim().toLocaleLowerCase(), (person.display_name ?? '').trim()])).values()].filter(Boolean)
        // Multiple exact-address records may agree on a name without resolving their identities.
        names.set(address,{name:displayNames.length===1 ? displayNames[0] : address || 'unbekanntem Absender',
          ref:people.length===1 ? people[0].ref : null,
          source_refs:people.flatMap(person => [person.ref,...(person.ref.startsWith('person:')?[`contact:${person.ref.slice(7)}`]:[])])})
      }
      const person = {...names.get(address)!}
      const headerName=typeof row.from_addr?.name==='string' ? row.from_addr.name.trim() : ''
      if(!person.ref && (person.name===address || !address) && headerName)person.name=headerName
      const related_event_refs:string[]=[]
      const decision_trace:BriefingDecisionTrace[]=[]
      let context:HintContext|null=null
      for (const event of events) {
        const participants = (event.participants??[]).map((p:any)=>String(p.emailAddress?.address??p.email??'').toLowerCase()).filter(Boolean).sort()
        const uidMatch = !!source.meeting_ical_uid && (event.ical_uids??[event.ical_uid]).includes(source.meeting_ical_uid)
        const explicit = uidMatch && events.filter(candidate=>(candidate.ical_uids??[candidate.ical_uid]).includes(source.meeting_ical_uid)).length===1
        // Identity/title equality only narrows candidates; it never establishes relevance.
        const candidate = uidMatch || participants.includes(address) || String(source.subject??'').toLocaleLowerCase().includes(String(event.title??'').toLocaleLowerCase())
        if (!explicit && (!candidate || Date.now()>=until)) continue
        context??=await contextService!.load(scope,{ref:source.ref,thread_ref:source.thread_ref},person)
        if(context.response_needed.verdict==='not_needed') continue
        const verdict = explicit ? null : await judge({kind:'mail',
          event:{title:event.title,start:String(event.start_date??event.start_at),participants},
          mail:{subject:source.subject,from:address,thread_ref:source.thread_ref,message_ref:source.ref,effective_at:source.effective_at,
            mail_labels:mailContent.mail_labels},context})
        if(verdict?.evidence)decision_trace.push(verdict.evidence)
        if(explicit)decision_trace.push({stage:'rule',method:'unique_occurrence_uid',outcome:'kept',reason:'Die gespeicherte Ereigniskennung verweist eindeutig auf diesen Termin.'})
        if (explicit || (verdict?.kind==='mail' && verdict.related===true)) related_event_refs.push(...(event.source_refs??[event.ref]))
      }
      if(!person.ref && person.name===address && address && related_event_refs.length) {
        const candidates=events.filter(event=>(event.source_refs??[event.ref]).some((ref:string)=>related_event_refs.includes(ref)))
          .flatMap(event=>(event.participants??[]).filter((p:any)=>String(p.emailAddress?.address??p.email??'').toLowerCase()===address)
            .map((p:any)=>p.emailAddress?.name??p.displayName??p.name).filter((name:unknown)=>typeof name==='string'&&name.trim()&&name.toLowerCase()!==address))
        const unique=[...new Map(candidates.map((name:string)=>[name.normalize('NFC').trim().toLowerCase(),name.trim()])).values()]
        if(unique.length===1)person.name=String(unique[0])
      }
      if(context && related_event_refs.length)contexts.push(context)
      items.push({...mailContent,ref:source.ref,thread_ref:source.thread_ref,source_refs:[source.ref,...(context?.source_refs??[]),...person.source_refs,...related_event_refs],subject:source.subject,from:address,from_display_name:person.name,person_ref:person.ref,
        received_at:source.effective_at,label:'Antwortstatus noch nicht geprüft',reply_evidence:'not_checkable',
        mail_identity_keys,waiting_exclusion_reasons,decision_trace,qualification:row.lane_a,
        reply_state:source.correspondence?.reply_state??'unknown_insufficient_coverage',
        related_event_refs:[...new Set(related_event_refs)],meeting_ical_uid:source.meeting_ical_uid,
        classification:row.effective_importance,urgency:row.effective_urgency,classification_state:band?'classified':'unclassified',is_test})
    }
    const assessments = await readCurrentMailAssessments(this.db, scope.tenantId, scope.userId, items.map(item => String(item.ref)))
    for (const item of items) {
      const {status, important, urgent, reason, needs_decision, due_at} = assessments.get(String(item.ref)) ?? {
        status:'pending', important:null, urgent:null, reason:null, needs_decision:null, due_at:null,
      }
      item.assessment = {status, important, urgent, reason, needs_decision, due_at}
    }
    const rawData={inventory_scope:'no_age_limit_v1',...collapseTests(items,mailEnabled?['Antwortstatus noch nicht geprüft. Auswahl nach gespeicherter Inbound-Qualifizierung; ein positiver Antwortbedarf ist nicht festgestellt.']:[]),enabled:config.sections.important_mail}
    const data={...projectBriefingSection('important_mail',rawData)!,unclassified_count,since:null}
    const preference=await this.db.selectFrom('user_preferences').select('additional_preferences').where('user_id','=',scope.userId).executeTakeFirst()
    const preferences=hintPreferences(preference?.additional_preferences?.lagebild)
    // Capture all visibility choices in this build; reads keep this applied configuration.
    // Thread display groups must not hide older messages' event associations from hints.
    const candidates=config.sections.hints ? buildHints(calendarPayload,rawData,{...preferences,hint_types:config.hint_types},now) : emptyBriefingPayload()
    const sourceItems=[...allItems(calendarPayload),...allItems(rawData)]
    for(const hint of allItems(candidates)) {
      const refs=new Set(hint.source_refs??[])
      hint.decision_trace=[{stage:'rule',method:`hint_${String(hint.type)}`,outcome:'kept',reason:'Die gespeicherten Quellfakten erfüllen die feste Hinweisregel.'},
        ...sourceItems.filter(item=>(item.source_refs??[item.ref]).some((ref:string)=>refs.has(ref))).flatMap(item=>item.decision_trace??[])]
    }
    const calendarContext=allItems(calendarPayload).map(event=>({ref:event.ref,source_refs:event.source_refs??[event.ref],title:event.title,calendar_priority_context:calendarPriorityContext(event.calendar_weight??2),
      days:event.days,start_at:event.start_at,start_date:event.start_date,end_at:event.end_at,end_date:event.end_date,
      meaning:event.hint_meaning,identity_uncertain:event.identity_uncertain,participants:event.participants,organizer:event.organizer}))
    const saved_hints=config.sections.hints ? await new HintCompositionService(this.db).compose(scope,candidates,contexts,calendarContext,options) : emptyBriefingPayload()
    saved_hints.enabled=config.sections.hints
    saved_hints.test_data=config.test_data
    saved_hints.version=BRIEFING_HINT_VIEW_VERSION
    saved_hints.source_as_of={calendar:calendar?.as_of?.toISOString()??null,important_mail:now.toISOString()}
    saved_hints.calendar_signature=(calendar?.payload as LagebildPayload|null)?.hint_source_signature??null
    const {BriefingStarterService,daytimeStarters,starterCandidates}=await import('./BriefingStarterService')
    const starterZone=String((calendar?.payload as LagebildPayload|null)?.time_zone??preference?.additional_preferences?.locale?.time_zone??'Europe/Vienna')
    let starterData:Record<string,any>={starters:daytimeStarters(now,starterZone),starter_state:'unavailable',starter_error_code:'BRIEFING_STARTER_SOURCE_UNAVAILABLE',starter_source_refs:[]}
    if(config.sections.starters) try {
      const savedSections=await this.db.selectFrom('lagebild_section').select(['section','payload'])
        .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','in',['tasks','important_mail']).execute()
      const service=new BriefingStarterService(this.db)
      const candidates=[...starterCandidates({calendar:projectBriefingSection('calendar',calendarPayload),
        tasks:config.sections.tasks ? projectBriefingSection('tasks',(()=>{const payload=savedSections.find(row=>row.section==='tasks')?.payload as LagebildPayload|null;return payload?collapseTests(selectedBriefingTasks(allItems(payload),config.sources.boards),payload.limitations):null})()) : emptyBriefingPayload(),mail:data,hints:saved_hints},now,starterZone),
        ...await service.frequentQuestions(scope,now)]
      starterData=await service.compose(scope,candidates,now,starterZone,savedSections.find(row=>row.section==='important_mail')?.payload as LagebildPayload|null,options)
    } catch { /* Other Briefing sections stay usable; saved daytime questions require no model. */ }
    if(!config.sections.starters)starterData={starters:[],starter_state:'ready',starter_error_code:null,starter_source_refs:[]}
    // Today consumes the complete deterministic candidates; C owns its personal relevance verdict.
    const hint_candidates={...candidates,enabled:config.sections.hints,test_data:config.test_data,version:BRIEFING_HINT_VIEW_VERSION,source_as_of:saved_hints.source_as_of,calendar_signature:saved_hints.calendar_signature}
    return {...data,saved_hints,hint_candidates,...starterData,source_refs:[...new Set([...data.source_refs,...saved_hints.source_refs,...starterData.starter_source_refs])]}
  }
}
