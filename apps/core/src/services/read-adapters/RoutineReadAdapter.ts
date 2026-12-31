import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { ActiveWorkProjectionService } from '../ActiveWorkProjectionService'
import type { AutomationService } from '../AutomationService'
import {
  buildReadAdapterResult,
  decodeReadOffsetCursor,
  encodeReadOffsetCursor,
  pageExactReadRecord,
  readCursorBinding,
  ReadAdapterRequestError,
  type ReadAdapter,
  type ReadCursorBindingClaims,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export interface RoutineWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: 'routine'
  readMode: 'list' | 'detail'
  recordRef?: string
  cursor?: string
}

export async function listOwnedScheduledRoutines(
  service: Pick<AutomationService, 'list'>, tenantId: string, userId: string, automationId?: string,
) {
  return (await service.list(tenantId, automationId, userId, true)).filter(row => row.tenant_id === tenantId &&
    row.created_by === userId && !row.is_deleted && row.trigger?.trigger_type === 'schedule' &&
    row.trigger.cadence != null)
}

function routineRecord(row: Awaited<ReturnType<typeof listOwnedScheduledRoutines>>[number]) {
  return {
    ref: `routine:${row.id}`,
    name: row.name,
    text: row.description,
    cadence: row.trigger!.cadence,
    next_run_at: row.trigger!.next_run_at,
    schedule_timezone: row.trigger!.schedule_timezone,
    holder_agent_id: row.holder_agent_id,
    holder_name: row.holder_name,
    signoff_user_id: row.signoff_user_id,
    is_enabled: row.is_enabled,
    routine_class: row.routine_class,
    routine_daily_limit: row.routine_daily_limit ?? null,
    last_run: row.last_run ? { status: row.last_run.status, finished_at: row.last_run.finished_at } : null,
  }
}

const routineSourceRef = /^(routine|automation_run):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

type RoutineSource = {
  routine_id: string; name: string; text: string | null; run_status: string | null; run_kind: string | null
  run_id: string | null; href: string
}

/** Shared current access for a routine source label and its exact workspace read. */
export async function readRoutineSource(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, ref: string,
) {
  return (await readRoutineSources(db, scope, [ref])).get(ref) ?? null
}

/** The same access for any number of refs: one statement for routines, one for runs. */
export async function readRoutineSources(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, refs: readonly string[],
): Promise<Map<string, RoutineSource>> {
  const wanted = refs.flatMap(ref => {
    const match = routineSourceRef.exec(ref)
    return match ? [{ ref, run: match[1]!.toLowerCase() === 'automation_run', id: match[2]!.toLowerCase() }] : []
  })
  const sources = new Map<string, RoutineSource>()
  for (const run of [false, true]) {
    const kind = wanted.filter(item => item.run === run)
    if (!kind.length) continue
    const ids = [...new Set(kind.map(item => item.id))]
    const { rows } = await sql<Omit<RoutineSource, 'run_id' | 'href'> & { id: string }>`
    SELECT ${run ? sql`r.id` : sql`a.id`} AS id, a.id AS routine_id, a.name, a.description AS text,
      ${run ? sql`r.status::text` : sql`NULL::text`} AS run_status,
      ${run ? sql`r.run_kind::text` : sql`NULL::text`} AS run_kind
    FROM automation a
    ${run ? sql`JOIN automation_run r ON r.tenant_id = a.tenant_id AND r.automation_id = a.id` : sql``}
    WHERE a.tenant_id = ${scope.tenantId}::uuid
      ${run
        ? sql`AND r.id = ANY(${ids}::uuid[]) AND a.signoff_user_id = ${scope.userId}::uuid`
        : sql`AND a.id = ANY(${ids}::uuid[]) AND a.created_by = ${scope.userId}::uuid
          AND EXISTS (SELECT 1 FROM automation_trigger t WHERE t.automation_id = a.id
            AND t.trigger_type = 'schedule' AND t.cadence IS NOT NULL)`}
      AND NOT EXISTS (SELECT 1 FROM automation_graph g WHERE g.automation_id = a.id
        AND g.graph_json #>> '{metadata,routine_deleted_at}' IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM object_ref policy WHERE policy.tenant_id = a.tenant_id
        AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL
          OR (policy.visibility_scope <> 'tenant' AND policy.owner_user_id IS DISTINCT FROM ${scope.userId}::uuid))
        AND ((policy.object_type IN ('routine', 'automation') AND policy.object_id = a.id)
          ${run ? sql`OR (policy.object_type = 'automation_run' AND policy.object_id = r.id)` : sql``}))
  `.execute(db)
    const byId = new Map(rows.map(({ id, ...row }) => [id, row] as const))
    for (const item of kind) {
      const row = byId.get(item.id)
      if (row) sources.set(item.ref, { ...row, run_id: run ? item.id : null, href: `/work?routine=${row.routine_id}` })
    }
  }
  return sources
}

type ReadRoutineDetail = (
  input: RoutineWorkspaceReadInput, ref: string,
) => Promise<Record<string, unknown> | null>

export function readRoutineDetail(
  db: Kysely<Database>, completed: Pick<ActiveWorkProjectionService, 'getCompletedPage'>,
): ReadRoutineDetail {
  return async (input, ref) => {
    const source = await readRoutineSource(db, input, ref)
    if (!source) return null
    input.signal?.throwIfAborted()
    const { run_id, routine_id, name, text, run_status, run_kind, href } = source
    if (!run_id) return { ref, name, text, href }

    const page = await completed.getCompletedPage({
      tenantId: input.tenantId, userId: input.userId, tenantRole: null, isPlatformAdmin: false,
      source: 'automation_run', routineRunId: run_id, limit: 1, cursor: null,
    })
    const result = page.items[0]
    return { ref, name, text, href, routine_ref: `routine:${routine_id}`, run_status, run_kind,
      result: result?.result ?? null, closed_at: result?.closed_at ?? null,
      result_state: result?.result != null ? 'available' : 'unavailable' }
  }
}

/** Read the same schedule routines as GET /api/automations; never a second SQL query. */
export class RoutineReadAdapter implements ReadAdapter<RoutineWorkspaceReadInput, Record<string, unknown>> {
  readonly entity = 'routine'

  constructor(
    private readonly service: Pick<AutomationService, 'list'>,
    private readonly detail?: ReadRoutineDetail,
  ) {}

  async read(input: RoutineWorkspaceReadInput) {
    if (input.readMode === 'detail') return this.readDetail(input)
    if (!input.tenantId || !input.userId || input.readMode !== 'list' || input.recordRef ||
        !Number.isInteger(input.count) || input.count < 1 || input.count > 100) {
      throw new ReadAdapterRequestError('invalid_request', 'Routine reads require an authenticated user and a list page size from 1 to 100. Continue with page next for remaining routines.')
    }
    const rows = await listOwnedScheduledRoutines(this.service, input.tenantId, input.userId)
    const records = rows
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(routineRecord)
    const claims: ReadCursorBindingClaims = {
      scope: { tenantId: input.tenantId, actorId: input.userId },
      adapter: 'routine',
      shape: 'routine.list',
      binding: readCursorBinding({ count: input.count, answerContract: input.answerContract }),
      // Refuse a changed population instead of silently skipping/repeating offset rows.
      revision: readCursorBinding(records),
    }
    const offset = input.cursor
      ? decodeReadOffsetCursor({ ...claims, token: input.cursor, field: 'continuation_token' }).offset
      : 0
    const page = records.slice(offset, offset + input.count)
    const hasMore = offset + page.length < records.length
    const result = buildReadAdapterResult({
      records: page,
      sourceRefs: page.map(row => row.ref),
      examinedCount: records.length,
      hasMore,
      predicateExhausted: !hasMore,
      negativeClaimsAllowed: !hasMore && offset === 0,
      limitations: hasMore ? ['More routines remain. Continue with page next before claiming a complete list.'] : [],
      authority: { entity: this.entity, source_of_truth: 'AutomationService.list', tenant_scoped: true, read_path: 'canonical_domain_service' },
      queryShape: 'routine.list',
      answerContract: input.answerContract,
      continuation: { supported: true, token: hasMore
        ? encodeReadOffsetCursor({ ...claims, position: { offset: offset + page.length, character: 0 } })
        : null },
    })
    return { ...result, meta: { ...result.meta, coverage: { ...result.meta.coverage, total_count: records.length } } }
  }

  private async readDetail(input: RoutineWorkspaceReadInput) {
    const ref = input.recordRef?.toLowerCase()
    if (!input.tenantId || !input.userId || !ref || !routineSourceRef.test(ref)) {
      throw new ReadAdapterRequestError('invalid_request', 'Routine detail requires an exact routine or automation_run reference.')
    }
    let row = await this.detail?.(input, ref)
    if (row && ref.startsWith('routine:')) {
      const id = ref.slice('routine:'.length)
      const owned = (await listOwnedScheduledRoutines(this.service, input.tenantId, input.userId, id))
        .find(item => item.id === id)
      row = owned ? { ...row, ...routineRecord(owned) } : null
    }
    if (!row) throw new ReadAdapterRequestError('not_found', 'The routine source is unavailable.')
    input.signal?.throwIfAborted()
    const claims: ReadCursorBindingClaims = {
      scope: { tenantId: input.tenantId, actorId: input.userId },
      adapter: 'routine',
      shape: 'routine.detail',
      binding: readCursorBinding({ ref, answerContract: input.answerContract }),
      revision: readCursorBinding(row),
    }
    return pageExactReadRecord({
      record: row, fragmentIdentity: { ref }, claims, cursor: input.cursor,
      cursorField: 'continuation_token', signal: input.signal,
      build: (record, token, fragment) => buildReadAdapterResult({
        records: [record], sourceRefs: [ref], examinedCount: 1,
        hasMore: token !== null, predicateExhausted: !fragment && row.result_state !== 'unavailable',
        negativeClaimsAllowed: false,
        limitations: [
          ...(row.result_state === 'unavailable' ? ['No readable completed result was returned for this run.'] : []),
          ...(fragment ? [
            'Join the JSON content fragments in Unicode code point order. Use page next to recover the remaining text.',
          ] : []),
        ],
        authority: { entity: this.entity, source_of_truth: 'ActiveWorkProjectionService / automation', tenant_scoped: true, read_path: 'canonical_domain_service' },
        queryShape: 'routine.detail', answerContract: input.answerContract,
        continuation: { supported: true, token },
      }),
    })
  }
}
