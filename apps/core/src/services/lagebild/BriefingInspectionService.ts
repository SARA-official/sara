import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { OperationError } from '../../utils/errors'
import { LagebildService } from './LagebildService'
import { readLazyStartLearnings } from './LazyStartLearnings'
import { BriefingSettingsService } from './BriefingSettingsService'
import { visibleStarterSources } from './BriefingStarterSources'
import { BRIEFING_BUILD_SECTIONS as LAGEBILD_BUILD_SECTIONS, type BriefingBuildSection as LagebildBuildSection, type LagebildScope } from './types'

export interface BriefingBuildInfo {
  started_at: string
  completed_at: string | null
  duration_ms: number | null
  trigger: 'manual' | 'settings' | 'scheduled'
  settings_version: number | null
  request_id: string | null
  dirty_version: string | number
  content_hash?: string
  unchanged?: boolean
}
export interface BriefingRebuildRequest {
  request_id: string
  requested_at: string
  sections: LagebildBuildSection[]
  trigger: 'manual' | 'settings'
  settings_version: number | null
  target_dirty_version: string | number
  completed_at?: string
  completed_dirty_version?: string
  completion_state?: 'ready' | 'failed'
}
type StoredRow = {
  id: string; section: LagebildBuildSection; payload: Record<string, unknown> | null
  source_refs: string[]; as_of: Date | null; stale_since: Date | null
  state: string; error_code: string | null; dirty_version: string
  last_started_at: Date | null; lease_until: Date | null
}
type ProgressState = 'queued' | 'building' | 'ready' | 'failed'
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const iso = (value: Date | string | null) => value ? new Date(value).toISOString() : null
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const versionAtLeast = (current: unknown, target: unknown) =>
  /^\d+$/.test(String(current)) && /^\d+$/.test(String(target)) && BigInt(String(current)) >= BigInt(String(target))

/** Debug disclosure and rebuild requests share the existing actor-scoped section store. */
export class BriefingInspectionService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private assertScope(scope: LagebildScope) {
    const actor = getDatabaseTenantContext()
    if (!scope.userId || actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId)
      throw new OperationError('Authenticated Briefing actor required', 'BRIEFING_USER_CONTEXT_REQUIRED', 403)
  }

  private async rows(scope: LagebildScope) {
    this.assertScope(scope)
    return (await sql<StoredRow>`SELECT id,section,payload,source_refs,as_of,stale_since,state,error_code,
      dirty_version,last_started_at,lease_until FROM public.lagebild_section
      WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section<>'today'`.execute(this.db)).rows
  }

  async read(scope: LagebildScope) {
    this.assertScope(scope)
    const learning = await readLazyStartLearnings(this.db, scope)
    const snapshot = await new LagebildService(this.db).read(scope)
    const savedRows = await this.rows(scope)
    const rows = learning
      ? [...savedRows.filter(row => row.section !== 'start_learnings'), {
          ...learning, dirty_version: String(learning.dirty_version),
          payload: learning.payload as Record<string, unknown> | null,
        }]
      : savedRows
    const settings = await new BriefingSettingsService(this.db).load(scope)
    // Question text is duplicated in debug payloads. Recheck its current source authority too.
    const refs = new Set<string>()
    const collect = (value: unknown): void => {
      if (typeof value === 'string' && value.startsWith('chat_message:')) refs.add(value)
      else if (Array.isArray(value)) value.forEach(collect)
      else if (value && typeof value === 'object') Object.values(value).forEach(collect)
    }
    rows.forEach(row => { collect(row.payload); collect(row.source_refs) })
    const visible = await visibleStarterSources(this.db, scope, [...refs].map(ref =>
      ({ id: ref, text: '', reason_kind: 'frequent_question', source_ref: ref })))
    const allowed = new Set(visible.map(item => item.source_ref))
    const clean = (value: unknown): unknown => {
      if (typeof value === 'string' && refs.has(value) && !allowed.has(value)) return undefined
      if (Array.isArray(value)) return value.map(clean).filter(item => item !== undefined)
      if (value && typeof value === 'object') {
        const row = object(value)
        if (typeof row.source_ref === 'string' && refs.has(row.source_ref) && !allowed.has(row.source_ref)) return undefined
        return Object.fromEntries(Object.entries(row)
          .filter(([key]) => !['raw_model_trace', 'model_trace', 'api_key', 'provider_credentials'].includes(key))
          .map(([key, item]) => [key, clean(item)]).filter(([, item]) => item !== undefined))
      }
      return value
    }
    return {
      snapshot,
      sections: LAGEBILD_BUILD_SECTIONS.map(section => {
        const row = rows.find(item => item.section === section)
        const payload = clean(row?.payload ?? null)
        const build = object(object(payload).build_info)
        return { section, id: row?.id ?? null, payload, source_refs: clean(row?.source_refs ?? []),
          as_of: iso(row?.as_of ?? null), stale_since: iso(row?.stale_since ?? null),
          state: row?.state ?? 'pending', error_code: row?.error_code ?? null,
          last_started_at: iso(row?.last_started_at ?? null), lease_until: iso(row?.lease_until ?? null),
          build_info: Object.keys(build).length ? build : null,
          metadata_status: Object.keys(build).length ? 'recorded' : 'not_recorded' }
      }).filter(section => section.section !== 'background' || object(object(section.payload).background).total_count !== 0),
      progress: this.summarize(rows), settings_version: settings.version,
    }
  }

  async judgments(scope: LagebildScope, input: { cursor?: string; limit?: number } = {}) {
    this.assertScope(scope)
    const limit = input.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new OperationError('Invalid judgment limit', 'VALIDATION_ERROR', 400)
    let after: string | null = null
    if (input.cursor) {
      try { after = Buffer.from(input.cursor, 'base64url').toString('utf8') } catch { /* rejected below */ }
      if (!after || !uuid.test(after)) throw new OperationError('Invalid judgment cursor', 'VALIDATION_ERROR', 400)
    }
    const result = await sql<{id:string; input_hash:string; workload:string; status:string; verdict:unknown;
      error_code:string|null; created_at:Date; updated_at:Date}>`
      SELECT id,input_hash,workload,status,verdict,error_code,created_at,updated_at
      FROM public.lagebild_hint_judgment WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
        ${after ? sql`AND id<${after}::uuid` : sql``}
      ORDER BY id DESC LIMIT ${limit + 1}`.execute(this.db)
    const page = result.rows.slice(0, limit)
    return { items: page.map(row => {
      const verdict = storedVerdict(row.verdict)
      const evidence = object(verdict?.evidence)
      const trace = Array.isArray(verdict?.decision_trace) ? verdict.decision_trace : []
      const recorded = Object.keys(evidence).length ? evidence : object(trace[0])
      return {id:row.id,input_hash:row.input_hash,workload:row.workload,status:row.status,verdict,
        reason:recorded.reason ?? null,reason_status:recorded.reason ? 'recorded' : 'not_recorded',
        stage:recorded.stage ?? null,scores:recorded.scores ?? null,
        error_code:row.error_code,created_at:iso(row.created_at),updated_at:iso(row.updated_at)}
    }),
      has_more:result.rows.length > limit,
      next_cursor:result.rows.length > limit && page.length ? Buffer.from(page[page.length-1].id).toString('base64url') : null }
  }

  async rebuild(scope: LagebildScope, input: { sections?: readonly LagebildBuildSection[]; request_id?: string;
    trigger?: 'manual'|'settings'; settings_version?: number | null } = {}) {
    this.assertScope(scope)
    const sections = [...new Set(input.sections ?? LAGEBILD_BUILD_SECTIONS)]
    if (!sections.length || sections.some(section => !LAGEBILD_BUILD_SECTIONS.includes(section)))
      throw new OperationError('Invalid Briefing sections', 'VALIDATION_ERROR', 400)
    const request_id = input.request_id ?? randomUUID()
    const settingsVersion = input.settings_version === undefined
      ? (await new BriefingSettingsService(this.db).load(scope)).version : input.settings_version
    const request = { request_id, requested_at:new Date().toISOString(),sections,
      trigger:input.trigger ?? 'manual',settings_version:settingsVersion }
    // One statement covers missing rows and concurrent requests. No request-time build or new queue.
    const queued = await sql<StoredRow>`INSERT INTO public.lagebild_section(tenant_id,user_id,section,payload)
      SELECT ${scope.tenantId}::uuid,${scope.userId}::uuid,section,
        jsonb_build_object('items','[]'::jsonb,'test_items','[]'::jsonb,'source_refs','[]'::jsonb,
          'limitations','[]'::jsonb,'collapsed_test_count',0,'rebuild_request',
          ${JSON.stringify(request)}::jsonb || jsonb_build_object('target_dirty_version','1'))
      FROM unnest(${sections}::text[]) section
      ON CONFLICT(tenant_id,user_id,section) DO UPDATE SET
        dirty_version=lagebild_section.dirty_version+1,stale_since=coalesce(lagebild_section.stale_since,now()),
        payload=jsonb_set(coalesce(lagebild_section.payload,
          '{"items":[],"test_items":[],"source_refs":[],"limitations":[],"collapsed_test_count":0}'::jsonb),'{rebuild_request}',
          ${JSON.stringify(request)}::jsonb || jsonb_build_object('target_dirty_version',(lagebild_section.dirty_version+1)::text))
      RETURNING id,section,payload,source_refs,as_of,stale_since,state,error_code,
        dirty_version,last_started_at,lease_until`.execute(this.db)
    return {request_id,progress:this.summarize(queued.rows,{requestId:request_id,sections})}
  }

  async progress(scope: LagebildScope, requestId: string) {
    const rows = await this.rows(scope)
    const matching = rows.filter(row => object(row.payload?.rebuild_request).request_id === requestId)
    if (!matching.length) throw new OperationError('Briefing request is no longer recorded', 'NOT_FOUND', 404)
    const requested = object(matching[0].payload?.rebuild_request).sections
    const sections = Array.isArray(requested) ? LAGEBILD_BUILD_SECTIONS.filter(section => requested.includes(section))
      : matching.map(row => row.section)
    if (sections.some(section => !matching.some(row => row.section === section)))
      throw new OperationError('Briefing request has been superseded', 'NOT_FOUND', 404)
    return this.summarize(rows, {requestId,sections})
  }

  private summarize(rows: StoredRow[], request?: {requestId:string; sections:readonly LagebildBuildSection[]}) {
    const sections = (request?.sections ?? LAGEBILD_BUILD_SECTIONS).map(section => {
      const row = rows.find(item => item.section === section)
      const pending = object(row?.payload?.rebuild_request), build = object(row?.payload?.build_info)
      let state: ProgressState = 'queued'
      let error_code: string | null = null
      if (request) {
        const matches = pending.request_id === request.requestId
        const completed = matches && pending.completed_at &&
          versionAtLeast(pending.completed_dirty_version, pending.target_dirty_version)
        const built = matches && build.request_id === request.requestId &&
          versionAtLeast(build.dirty_version, pending.target_dirty_version)
        if (!matches) { state = 'failed'; error_code = 'BRIEFING_REQUEST_SUPERSEDED' }
        else if (completed && pending.completion_state === 'failed') {
          state = 'failed'; error_code = row?.state === 'unavailable' ? row.error_code : null
        }
        else if (completed && pending.completion_state === 'ready') state = 'ready'
        else if (built && build.completed_at && row?.state === 'unavailable') { state = 'failed'; error_code = row.error_code }
        else if (built && build.completed_at && row?.state === 'ready') state = 'ready'
        else if (built && row?.lease_until && new Date(row.lease_until).getTime() > Date.now()) state = 'building'
      } else {
        if (row?.lease_until && new Date(row.lease_until).getTime() > Date.now()) state = 'building'
        else if (row?.state === 'unavailable') { state = 'failed'; error_code = row.error_code }
        else if (row?.state === 'ready' && !row.stale_since) state = 'ready'
      }
      return {section,state,error_code}
    })
    const completed = sections.filter(row => row.state === 'ready').length
    const running = sections.filter(row => row.state === 'building').length
    const failed = sections.filter(row => row.state === 'failed').length
    const queued = sections.filter(row => row.state === 'queued').length
    const state: ProgressState = running ? 'building' : queued ? 'queued' : failed ? 'failed' : 'ready'
    return {state,total:sections.length,completed,running,failed,queued,sections}
  }
}

/** Stored, typed decisions only; never return provider responses, prompts, or model traces. */
function storedEvidence(value: unknown): Record<string, unknown> | null {
  const evidence = object(value)
  if (!['rule','jev','llm'].includes(String(evidence.stage)) || typeof evidence.reason !== 'string') return null
  const scores = Object.fromEntries(Object.entries(object(evidence.scores))
    .filter(([, value]) => typeof value === 'number' && Number.isFinite(value)))
  return {stage:evidence.stage,reason:evidence.reason,
    ...(typeof evidence.method === 'string' ? {method:evidence.method} : {}),
    ...(['kept','dropped','unknown'].includes(String(evidence.outcome)) ? {outcome:evidence.outcome} : {}),
    ...(typeof evidence.input_hash === 'string' && /^[a-f0-9]{64}$/i.test(evidence.input_hash) ? {input_hash:evidence.input_hash} : {}),
    ...(Object.keys(scores).length ? {scores} : {})}
}

export function storedVerdict(value: unknown): Record<string, unknown> | null {
  const verdict = object(value)
  let decision: Record<string, unknown> | null = null
  if (verdict.kind === 'calendar' && ['appointment','holiday','information','unknown'].includes(String(verdict.meaning)))
    decision = {kind:'calendar',meaning:verdict.meaning}
  for (const [kind,key] of [['mail','related'],['wording','faithful'],['same_event','same']] as const)
    if (verdict.kind === kind && (verdict[key] === null || typeof verdict[key] === 'boolean')) decision = {kind,[key]:verdict[key]}
  if (Array.isArray(verdict.groups)) decision = {groups:verdict.groups.map(group => {
    const row = object(group)
    return {facts:Array.isArray(row.facts) ? row.facts.filter(item => typeof item === 'string') : [],
      template:typeof row.template === 'string' ? row.template : null}
  })}
  if (!decision) return null
  const evidence = storedEvidence(verdict.evidence)
  if (evidence) decision.evidence = evidence
  if (Array.isArray(verdict.decision_trace)) decision.decision_trace = verdict.decision_trace.map(storedEvidence).filter(Boolean)
  return decision
}
