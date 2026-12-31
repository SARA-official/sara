import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createRecordingKysely } from '../../tests/recording-kysely'
let getDatabaseTenantContext: typeof import('../DatabaseTenantContext').getDatabaseTenantContext
let runWithDatabaseTenantContext: typeof import('../DatabaseTenantContext').runWithDatabaseTenantContext

// Discovery compiles real registry/admission queries; execution-only provider pipelines
// are outside this unit's contract and need no runtime or database configuration.
vi.mock('../chat/memory-pass/ChatMemoryPassExecutor', () => ({ ChatMemoryPassExecutor: vi.fn() }))
vi.mock('./PreparedEmailSignalPipelineService', () => ({ PreparedEmailSignalPipelineService: vi.fn() }))
vi.mock('./PreparedEmailSignalRefreshService', () => ({ PreparedEmailSignalRefreshService: vi.fn() }))
vi.mock('./PreparedRetrievalPipelineService', () => ({ PreparedRetrievalPipelineService: vi.fn() }))
vi.mock('./PreparedAtomicUnitShadowPipelineService', () => ({ PreparedAtomicUnitShadowPipelineService: vi.fn() }))
vi.mock('./PreparedAtomicUnitChatMaterializationPipelineService', () => ({ PreparedAtomicUnitChatMaterializationPipelineService: vi.fn() }))
vi.mock('./PreparedSemanticSourcePolicyLifecycleService', () => ({ PreparedSemanticSourcePolicyLifecycleService: vi.fn() }))

let PreparedLaneExecutionService: typeof import('./PreparedLaneExecutionService').PreparedLaneExecutionService
let mergeRunnableWindow: typeof import('./PreparedLaneExecutionService').mergeRunnableWindow
let mergeUntrackedRows: typeof import('./PreparedLaneExecutionService').mergeUntrackedRows

const TENANT_ID = '11111111-1111-4111-8111-111111111111'

/**
 * Kysely double for `discoverRunnable`'s two queries. Every builder method returns the builder;
 * the terminal `execute()` answers whichever row set belongs to the chain, told apart by the table
 * name the chain started from — `prepared_job as job` is the tracked (requirement-joined) query,
 * bare `prepared_job` is the untracked one. It asserts nothing about SQL: what is under test is
 * which rows survive the merge, not how they were fetched.
 */
function db(tracked: unknown[], untracked: unknown[], calls: unknown[] = []) {
  const chain = (table: string, rows: unknown[]) => {
    const builder = new Proxy(
      {},
      {
        get: (_target, property) => {
          if (property === 'execute') return async () => rows
          if (property === '$if') {
            return (condition: boolean, callback: (query: unknown) => unknown) =>
              condition ? callback(builder) : builder
          }
          return (...args: unknown[]) => {
            calls.push({ table, method: property, args })
            return builder
          }
        },
      }
    )
    return builder
  }
  const database = {
    with: () => database,
    selectFrom: (table: string) =>
      chain(table, table === 'prepared_job as job' ? tracked : untracked),
  }
  return database as never
}

function trackedRow(index: number) {
  return {
    id: `tracked-${index}`,
    tenant_id: TENANT_ID,
    object_ref_id: `ref-${index}`,
    lane: 'prepared.atomic_unit',
    requirement_key: 'atomic_units',
    lane_variant: null,
  }
}

function trackedLaneRow(index: number, lane: string, requirementKey: string) {
  return {
    id: `${lane}-${index}`,
    tenant_id: TENANT_ID,
    object_ref_id: `${lane}-ref-${index}`,
    lane,
    requirement_key: requirementKey,
    lane_variant: 'default',
  }
}

/** A real `prepared.object_wiki` row: no `requirement_id`, so it can only ever be untracked. */
function objectWikiRow(index: number) {
  return {
    id: `object_wiki-${index}`,
    tenant_id: TENANT_ID,
    object_ref_id: `wiki-ref-${index}`,
    lane: 'prepared.object_wiki',
    job_version: 'object-wiki-regeneration.v1',
    priority_class: 'p2',
    effective_rank: 2,
    run_after: new Date(Date.UTC(2026, 9, 8, 12, 0, index)),
    created_at: new Date(Date.UTC(2026, 9, 8, 11, 0, index)),
  }
}

const rows = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`)

describe('PreparedLaneExecutionService.discoverRunnable', () => {
  beforeEach(() => {
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'dev')
    vi.resetModules()
    return Promise.all([import('./PreparedLaneExecutionService'), import('../DatabaseTenantContext')]).then(([service, context]) => {
      getDatabaseTenantContext = context.getDatabaseTenantContext
      runWithDatabaseTenantContext = context.runWithDatabaseTenantContext
      PreparedLaneExecutionService = service.PreparedLaneExecutionService
      mergeRunnableWindow = service.mergeRunnableWindow
      mergeUntrackedRows = service.mergeUntrackedRows
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('dispatches TEST journal apply only to its supplied executor and fails closed without it', async () => {
    const fixture = createRecordingKysely(() => [{ lane: 'prepared.atomic_unit',
      job_version: 'chat_memory_apply.v1', requirement_key: null, lane_variant: null }])
    const input = { tenantId: TENANT_ID, preparedJobId: 'TEST-apply-job', workerId: 'TEST-worker', leaseGeneration: 2 }
    const result = { preparedJobId: input.preparedJobId, lane: 'prepared.atomic_unit' as const,
      completed: true, nextPreparedJobId: null, metrics: { proposed: 3, applied: 2, pending: 1 } }
    const executeClaimed = vi.fn(async () => result)
    try {
      await expect(new PreparedLaneExecutionService(fixture.db).executeClaimed(input))
        .rejects.toThrow('CHAT_MEMORY_APPLY_EXECUTOR_UNAVAILABLE')
      await expect(new PreparedLaneExecutionService(fixture.db, { chatMemoryApply: { executeClaimed } })
        .executeClaimed(input)).resolves.toEqual(result)
      expect(executeClaimed).toHaveBeenCalledTimes(1)
      expect(executeClaimed).toHaveBeenCalledWith(input)
    } finally { await fixture.db.destroy() }
  })

  it('returns the queued object wiki jobs even behind a tracked backlog deeper than the window', async () => {
    // The positive case, in the measured shape: 112 tracked-eligible rows,
    // the two `prepared.object_wiki` jobs that had been `pending` at `attempt = 0` for hours, and
    // the heartbeat's own limit of `batch_size + 1` = 6. Before the fix the returned window was
    // six tracked rows and the lane was never handed to a worker at all.
    const service = new PreparedLaneExecutionService(
      db(
        Array.from({ length: 112 }, (_, index) => trackedRow(index + 1)),
        [objectWikiRow(1), objectWikiRow(2)]
      )
    )

    const window = await service.discoverRunnable({ limit: 6 })

    expect(window.map((row) => row.id)).toContain('object_wiki-1')
    expect(window.map((row) => row.id)).toContain('object_wiki-2')
    expect(window.filter((row) => row.lane === 'prepared.object_wiki')).toEqual([
      {
        id: 'object_wiki-1',
        tenantId: TENANT_ID,
        objectRefId: 'wiki-ref-1',
        lane: 'prepared.object_wiki',
      },
      {
        id: 'object_wiki-2',
        tenantId: TENANT_ID,
        objectRefId: 'wiki-ref-2',
        lane: 'prepared.object_wiki',
      },
    ])
    // And the tracked lane still gets the rest of the window rather than being displaced by it.
    expect(window).toHaveLength(6)
    expect(window.filter((row) => row.lane === 'prepared.atomic_unit')).toHaveLength(4)
  })

  it('still fills the window entirely from the tracked backlog when no wiki job is due', async () => {
    const service = new PreparedLaneExecutionService(
      db(
        Array.from({ length: 112 }, (_, index) => trackedRow(index + 1)),
        []
      )
    )

    const window = await service.discoverRunnable({ limit: 6 })

    expect(window).toHaveLength(6)
    expect(window.every((row) => row.lane === 'prepared.atomic_unit')).toBe(true)
  })

  it('keeps the first source embedding visible beside a deep chunk backlog', async () => {
    // The database returns this order from the lane-round SQL below: one due row from each p3
    // lane before the second chunk. Two untracked rows still retain their existing reservation.
    const fairTracked = [
      trackedLaneRow(1, 'prepared.atomic_unit', 'atomic_units'),
      trackedLaneRow(1, 'prepared.chunk', 'chunks'),
      trackedLaneRow(1, 'prepared.embedding', 'embeddings'),
      ...Array.from({ length: 103 }, (_, index) =>
        trackedLaneRow(index + 2, 'prepared.chunk', 'chunks')
      ),
    ]
    const service = new PreparedLaneExecutionService(
      db(fairTracked, [objectWikiRow(1), objectWikiRow(2)])
    )

    const window = await service.discoverRunnable({ limit: 6 })

    expect(window).toHaveLength(6)
    expect(window.map((row) => row.id)).toContain('prepared.embedding-1')
    expect(window.filter((row) => row.lane === 'prepared.chunk')).toHaveLength(3)
    expect(window.filter((row) => row.lane === 'prepared.object_wiki')).toHaveLength(2)
  })

  it.each(['foss', 'hosted'])('waits for the tenant Jev credential before claiming rejudgments on every installation (%s)', async mode => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    const { db, queries } = createRecordingKysely(() => [])
    await new PreparedLaneExecutionService(db).discoverRunnable({ limit: 6, lanes: ['prepared.atomic_unit'] })
    const discovery = queries[1]!
    expect(discovery.sql).toContain('credential.tenant_id = prepared_job.tenant_id')
    expect(discovery.sql).toContain("credential.is_active AND credential.auth_mode = 'api_key'")
    expect(discovery.parameters.flat()).toEqual(expect.arrayContaining(['memory-write-rejudgment.v1', 'typesafe', 'jev']))
  })

  it('offers each lane head before other lanes refill and never resets rounds at priority boundaries', async () => {
    const now = new Date('2026-10-20T14:00:00.000Z')
    const { db: recordingDb, queries } = createRecordingKysely(() => [])

    await new PreparedLaneExecutionService(recordingDb).discoverRunnable({ limit: 6, now })

    const tracked = queries[0]!.sql.toLowerCase().replaceAll('"', '').replace(/,\s*/g, ', ')
    expect(tracked).toContain('row_number() over')
    expect(tracked).toMatch(/row_number\(\) over \(\s*partition by job\.lane\s+order by case/i)
    expect(tracked).toContain("when job.lane in ('prepared.chunk', 'prepared.embedding') then job.priority_class")
    expect(tracked).toContain("else 'p' || (case job.priority_class")
    expect(tracked).toContain('source_family_queue.family_position asc nulls last, job.run_after, job.created_at, job.id')
    expect(tracked).toMatch(
      /order by lane_round asc, discovery_priority asc, job\.lane asc, job\.run_after asc, job\.created_at asc, job\.id asc/i
    )
    expect(queries[0]!.parameters.filter((value) => value === now).length).toBeGreaterThan(0)
  })

  it.each(['prepared.chunk', 'prepared.embedding'])(
    'uses the same lane-isolated family order for %s discovery', async (lane) => {
      const now = new Date('2026-10-21T17:00:00Z')
      const cutoff = new Date('2026-09-29T08:20:00Z')
      const { db: recordingDb, queries } = createRecordingKysely(() => [])
      await new PreparedLaneExecutionService(recordingDb).discoverRunnable({
        limit: 6, now, lanes: [lane], tenantIds: [TENANT_ID], sourceCutoffAt: cutoff,
      })
      const tracked = queries[0]!
      const query = tracked.sql.toLowerCase().replaceAll('"', '')
      expect(query).toContain('source_family_queue as materialized')
      expect(query).toContain('with served as materialized')
      expect(query).toContain('group by job.lane,job.tenant_id,job.priority_class,ref.object_type')
      expect(query).toContain('served.lane=job.lane and served.tenant_id=job.tenant_id')
      expect(query).toContain('partition by job.lane,job.tenant_id,job.priority_class,ref.object_type')
      expect(query).toContain('partition by lane,priority_class')
      expect(query).toContain('order by family_round,last_served_at nulls first,source_family,tenant_id,')
      expect(query).toContain('source_family_queue.family_position asc nulls last')
      expect(query).toContain("when job.lane in ('prepared.chunk', 'prepared.embedding') then job.priority_class")
      expect(query).toContain('order by lane_round asc, discovery_priority asc')
      expect(tracked.parameters).toContain(lane)
      expect(tracked.parameters).not.toContain(lane === 'prepared.chunk' ? 'prepared.embedding' : 'prepared.chunk')
      expect(tracked.parameters).toContain(TENANT_ID)
      expect(tracked.parameters).toContain(cutoff)
    }
  )

  it('keeps both source lane rounds independent when discovery includes both', async () => {
    const { db: recordingDb, queries } = createRecordingKysely(() => [])
    await new PreparedLaneExecutionService(recordingDb).discoverRunnable({ limit: 6 })
    expect(queries[0]!.parameters).toContain('prepared.chunk')
    expect(queries[0]!.parameters).toContain('prepared.embedding')
    expect(queries[0]!.sql).toContain('PARTITION BY lane,priority_class')
  })

  it('shares the untracked window before both limits despite p2 overview and wiki backlogs', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const now = new Date('2026-10-23T04:00:00Z')
    const overview = Array.from({ length: 51 }, (_, index) => ({
      ...objectWikiRow(index),
      id: `overview-${index}`,
      object_ref_id: null,
      lane: 'prepared.refresh',
      job_version: 'contact-overview.v1',
    }))
    const representation = Array.from({ length: 25 }, (_, index) => ({
      ...objectWikiRow(index),
      id: `representation-${index}`,
      lane: 'prepared.embedding',
      job_version: 'prepared.atomic-representation.v1',
      priority_class: 'p3',
      effective_rank: 3,
    }))
    // Source-fenced SQL must expose each class before its LIMIT: a deep p2 wiki
    // backlog and the p3 representation class both appear in this 51-row fetch.
    const sourceWindow = Array.from({ length: 26 }, (_, index) => [
      objectWikiRow(index),
      ...(representation[index] ? [representation[index]!] : []),
    ]).flat()
    const { db: recordingDb, queries } = createRecordingKysely((index) =>
      index === 0 ? Array.from({ length: 51 }, (_, i) => trackedRow(i)) :
      index === 1 ? sourceWindow : index === 4 ? overview : []
    )
    const window = await new PreparedLaneExecutionService(recordingDb).discoverRunnable({
      limit: 51, now, tenantIds: [TENANT_ID], sourceCutoffAt: cutoff,
      lanes: ['prepared.atomic_unit', 'prepared.embedding', 'prepared.object_wiki', 'prepared.refresh'],
    })

    // The consumer drops the final lookahead row. All three untracked classes must
    // still reach claim, even when every selected contact overview is refused there.
    const batch = window.slice(0, 50)
    expect(batch.some((row) => row.id === 'representation-0')).toBe(true)
    expect(batch.some((row) => row.id === 'overview-0')).toBe(true)
    expect(batch.some((row) => row.id === 'object_wiki-0')).toBe(true)
    expect(batch.filter((row) => row.lane === 'prepared.atomic_unit')).toHaveLength(25)
    expect(window.filter((row) => row.lane === 'prepared.embedding').map((row) => row.id))
      .toEqual(Array.from({ length: 8 }, (_, index) => `representation-${index}`))
    for (const query of queries.slice(1)) {
      const statement = query.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ')
      expect(statement).toContain('partition by prepared_job.lane, prepared_job.job_version')
      expect(statement).toContain('order by case prepared_job.priority_class')
      expect(statement).toContain('end, prepared_job.run_after, prepared_job.created_at, prepared_job.id')
      expect(statement).toContain('order by untracked_round asc, effective_rank asc')
      expect(query.parameters).toContain(TENANT_ID)
      expect(query.parameters).toContain(cutoff)
      expect(query.parameters).toContain(now)
    }
  })

  it('puts the source cutoff in both tracked and refresh queries', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const { db: recordingDb, queries } = createRecordingKysely(() => [])
    await new PreparedLaneExecutionService(recordingDb).discoverRunnable({
      limit: 4, sourceCutoffAt: cutoff,
    })

    for (const [index, alias] of [[0, 'object_ref'], [1, 'source_object_ref']] as const) {
      const statement = queries[index]!.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ')
      expect(statement).toContain(`case when ${alias}.object_type = 'email_message'`)
      expect(statement).toContain('coalesce( arrival_mail.received_at, arrival_mail.sent_at ) >')
      expect(statement).toContain(`arrival_mail.tenant_id = ${alias}.tenant_id`)
      expect(statement).toContain(`arrival_mail.id = ${alias}.object_id`)
      expect(statement).toContain(`else ${alias}.created_at >`)
      expect(queries[index]!.parameters.filter((value) => value === cutoff).length).toBeGreaterThanOrEqual(2)
    }
  })

  it('compiles an unambiguous refresh query with a fail-closed source join', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const { db: recordingDb, queries } = createRecordingKysely(() => [])

    await new PreparedLaneExecutionService(recordingDb).discoverRunnable({
      limit: 4,
      sourceCutoffAt: cutoff,
    })

    const tracked = queries[0]!
    expect(tracked.sql).not.toContain('to_jsonb(')
    expect(tracked.sql).toContain('\"job\".\"requirement_id\" is not null')
    expect(tracked.sql).toMatch(/"requirement"\."admission_policy_revision"\s+IS NOT DISTINCT FROM\s+"job"\."admission_policy_revision"/)
    expect(tracked.sql).toMatch(/"requirement"\."admission_policy_hash"\s+IS NOT DISTINCT FROM\s+"job"\."admission_policy_hash"/)
    const refresh = queries[1]!
    const normalizedSql = refresh.sql.toLowerCase().replaceAll('"', '')
    expect(normalizedSql).toContain('left join')
    expect(normalizedSql).toContain('source_object_ref')
    expect(normalizedSql).toContain('source_object_ref.created_at')
    expect(normalizedSql).toContain('prepared_job.created_at')
    expect(refresh.parameters).toContain(cutoff)
    // One fence per query. As an `OR` across `prepared_job` and `object_ref` the planner had
    // nothing to drive from and scanned `prepared_job` sequentially on every heartbeat tick.
    expect(normalizedSql).not.toMatch(/\bor\b/u)

    const requestArrival = queries[2]!
    const requestArrivalSql = requestArrival.sql.toLowerCase().replaceAll('"', '')
    expect(requestArrivalSql).toContain('inner join')
    expect(requestArrivalSql).toContain('prepared_job.created_at >')
    expect(requestArrivalSql).toContain('source_object_ref.deleted_at is null')
    expect(requestArrivalSql).not.toContain('source_object_ref.created_at')
    expect(requestArrival.parameters).toContain('prepared.object_wiki')
    expect(requestArrival.parameters).toContain(cutoff)
  })

  it('admits an old source only through a persisted exact active user correction', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const { db: recordingDb, queries } = createRecordingKysely(() => [])
    await new PreparedLaneExecutionService(recordingDb).discoverRunnable({
      limit: 4, sourceCutoffAt: cutoff, lanes: ['prepared.embedding'], tenantIds: [TENANT_ID],
    })
    const correction = queries.find((query) => query.sql.includes("correction.transition_type='user_correct'"))!
    expect(correction).toBeDefined()
    const statement = correction.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ')
    expect(statement).toContain('correction.effective_at>')
    expect(statement).toContain("correction.transition_type='user_correct'")
    expect(statement).toContain("corrected.creation_origin_kind='user'")
    expect(statement).toContain('action.actor_user_id=actor.user_id')
    expect(statement).toContain('action.expected_head_versions')
    expect(statement).toContain('order by lifecycle.unit_sequence desc limit 1')
    expect(statement).toContain("current_head.exposure_state='active'")
    expect(statement).toContain("lineage.unit_id::text=prepared_job.metrics_json->>'atomic_correction_unit_id'")
    expect(statement).toContain('lineage.source_version=source.source_version::text')
    expect(statement).toContain('source.deleted_at is null and not source.no_ai_usage')
    expect(correction.parameters).toContain(TENANT_ID)
    expect(correction.parameters).toContain(cutoff)
    // Original source-arrival query keeps its original fence, without a cross-table OR.
    expect(queries[1]!.sql.toLowerCase()).not.toMatch(/\bor\b/u)
    expect(queries[1]!.sql).toContain('\"prepared_job\".\"job_version\" !=')
    expect(queries[1]!.parameters).toContain('prepared.atomic-correction-representation.v1')
  })

  it('proves corrections inside each existing worker tenant scope', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const contexts: unknown[] = []
    const otherTenant = '22222222-2222-4222-8222-222222222222'
    const { db: recordingDb, queries } = createRecordingKysely(() => {
      contexts.push(getDatabaseTenantContext())
      return []
    })
    await runWithDatabaseTenantContext({ isPlatformAdmin: true, tenantRole: 'platform_worker' }, () =>
      new PreparedLaneExecutionService(recordingDb).discoverRunnable({
        limit: 4, sourceCutoffAt: cutoff, lanes: ['prepared.embedding'], tenantIds: [TENANT_ID, otherTenant],
      }))
    const correctionContexts = queries.flatMap((query, index) =>
      query.sql.includes("correction.transition_type='user_correct'") ? [contexts[index]] : [])
    expect(correctionContexts).toEqual([
      expect.objectContaining({ tenantId: TENANT_ID, userId: null, isPlatformAdmin: true }),
      expect.objectContaining({ tenantId: otherTenant, userId: null, isPlatformAdmin: true }),
    ])
  })

  it('refuses to switch an authenticated caller into another correction tenant', async () => {
    const { db: recordingDb } = createRecordingKysely(() => [])
    await expect(runWithDatabaseTenantContext({ tenantId: 'other', userId: 'actor' }, () =>
      new PreparedLaneExecutionService(recordingDb).discoverRunnable({
        limit: 4, sourceCutoffAt: new Date('2026-09-29T08:20:00Z'), lanes: ['prepared.embedding'], tenantIds: [TENANT_ID],
      }))).rejects.toThrow('POLICY_TENANT_MISMATCH')
  })

  it('asks for request-arrival rows only where the wiki lane can be claimed and a fence exists', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    for (const input of [
      { limit: 4 },
      { limit: 4, sourceCutoffAt: cutoff, lanes: ['prepared.atomic_unit'] },
    ]) {
      const { db: recordingDb, queries } = createRecordingKysely(() => [])
      await new PreparedLaneExecutionService(recordingDb).discoverRunnable(input)
      expect(queries).toHaveLength(2)
    }
  })
})

describe('mergeUntrackedRows', () => {
  const row = (id: string, priority: string, runAfter: number, createdAt: number) => ({
    id,
    lane: 'prepared.object_wiki',
    job_version: 'object-wiki-regeneration.v1',
    priority_class: priority,
    effective_rank: Number(priority.slice(1)),
    run_after: new Date(runAfter),
    created_at: new Date(createdAt),
  })

  it('shares variants of one lane while keeping each class priority and FIFO', () => {
    const overview = (id: string, priority: string, runAfter: number) => ({
      ...row(id, priority, runAfter, 1), lane: 'prepared.refresh', job_version: 'contact-overview.v1',
    })
    const policy = { ...row('policy', 'p3', 5, 1), lane: 'prepared.refresh', job_version: 'semantic-source-policy.v1' }
    const first = overview('first', 'p1', 30)
    const second = overview('second', 'p2', 10)
    const third = overview('third', 'p2', 20)
    expect(mergeUntrackedRows([third, second, first], [first, policy], 4).map((entry) => entry.id))
      .toEqual(['first', 'policy', 'second', 'third'])
  })

  it('offers an aged retry before a younger pending job with the same raw priority before slicing', () => {
    // Live failure: the retry's later run_after put it outside discovery even though
    // admission's aged p1 rank made it block every younger p2 candidate in the window.
    const retry = { ...row('older-retry', 'p2', 20, 1), effective_rank: 1 }
    const pending = { ...row('younger-pending', 'p2', 10, 2), effective_rank: 2 }
    expect(mergeUntrackedRows([pending], [retry], 1).map((entry) => entry.id))
      .toEqual(['older-retry'])
    const sameRank = { ...row('same-rank-earlier-fifo', 'p2', 15, 3), effective_rank: 1 }
    expect(mergeUntrackedRows([pending, retry], [sameRank, retry], 2).map((entry) => entry.id))
      .toEqual(['same-rank-earlier-fifo', 'older-retry'])
  })

  it('restores the fetch order across both sets and keeps a shared row once', () => {
    const fenced = [row('b', 'p2', 20, 5), row('d', 'p4', 1, 1)]
    const requestArrival = [row('a', 'p2', 10, 9), row('b', 'p2', 20, 5), row('c', 'p2', 20, 6)]
    expect(mergeUntrackedRows(fenced, requestArrival, 3).map((entry) => entry.id)).toEqual([
      'a',
      'b',
      'c',
    ])
  })
})

describe('mergeRunnableWindow', () => {
  it('reserves part of the window for untracked rows behind a deep tracked backlog', () => {
    // The measured shape: 112 tracked rows, 2 untracked
    // `prepared.object_wiki` jobs, and the heartbeat's own limit of `batch_size + 1` = 6.
    const window = mergeRunnableWindow(rows('tracked-', 112), rows('object_wiki-', 2), 6)

    expect(window).toHaveLength(6)
    expect(window).toContain('object_wiki-1')
    expect(window).toContain('object_wiki-2')
    // The old `[...tracked, ...untracked].slice(0, limit)` returned six tracked rows here, which
    // is why the lane was never leased once.
    expect(window.filter((row) => row.startsWith('tracked-'))).toEqual([
      'tracked-1',
      'tracked-2',
      'tracked-3',
      'tracked-4',
    ])
  })

  it('gives the whole window to tracked rows when nothing untracked is due', () => {
    expect(mergeRunnableWindow(rows('tracked-', 20), [], 6)).toEqual(rows('tracked-', 6))
  })

  it('never lets the reservation take more than half the window', () => {
    const window = mergeRunnableWindow(rows('tracked-', 20), rows('untracked-', 20), 6)

    expect(window.filter((row) => row.startsWith('untracked-'))).toHaveLength(3)
    expect(window.filter((row) => row.startsWith('tracked-'))).toHaveLength(3)
  })

  it('keeps a single untracked row reachable at the smallest window the heartbeat can ask for', () => {
    // `limit` is `batch_size + 1`, so 2 is the floor. Half of it rounds to 1, and the guard keeps
    // that from becoming 0 — a reservation that rounds itself away is the original defect again.
    expect(mergeRunnableWindow(rows('tracked-', 9), rows('untracked-', 9), 2)).toEqual([
      'untracked-1',
      'tracked-1',
    ])
  })

  it('does not pad the window when one side is short', () => {
    expect(mergeRunnableWindow(rows('tracked-', 2), rows('untracked-', 1), 6)).toEqual([
      'untracked-1',
      'tracked-1',
      'tracked-2',
    ])
  })
})
