import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { LaneModuleOptions, ObjectEnrichItem } from '../../heartbeat/lanes/types'
import type { Database } from '../../config/database'
import {
  getObjectEnrichSourceCutoff,
  ObjectEnrichLane,
} from '../../heartbeat/lanes/objectEnrichLane'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import {
  effectivePreparedWorkPriority,
  preparedWorkEffectiveRank,
} from '../prepared-work/PreparedWorkAdmissionService'
import * as sourceAdmission from '../semantic-memory/admission/SemanticSourceAdmissionService'

const CUTOFF = new Date('2026-09-29T08:20:00Z')
const JOB = '22222222-2222-4222-8222-222222222222'

function recordingDb(respond: (sqlText: string) => unknown[] = () => []) {
  const statements: { sql: string; parameters: readonly unknown[] }[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push({ sql: query.sql, parameters: query.parameters })
      return { rows: respond(query.sql) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not used')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

const isDiscovery = (sqlText: string) =>
  /from "object_enrichment_job" as "job"/.test(sqlText) && /"work"\."run_after" <=/.test(sqlText)

describe('object enrichment honours the Demo arrival fence', () => {
  it.each([true, false])(
    'verifies the exact selected generation was reopened before resetting metadata (reopened=%s)',
    async (reopened) => {
      const tenantId = '00000000-0000-4000-8000-000000000001'
      const policyHash = 'a'.repeat(64)
      const row = {
        id: JOB,
        tenant_id: tenantId,
        object_ref_id: JOB,
        parent_broker_run_id: null,
        source_job_table: 'object_enrichment_job',
        source_job_id: JOB,
        source_hash: 'current-source',
        source_version: null,
        processing_revision: null,
        job_version: 'deterministic.object_ref_v1@1',
        idempotency_key: 'prepared:existing-metadata',
        priority_class: 'p3',
        max_attempts: 3,
        run_after: CUTOFF,
        trace_id: null,
        requirement_id: JOB,
        metadata_job_id: JOB,
        model_profile_key: null,
        admission_policy_revision: 'policy.v2',
        admission_policy_hash: policyHash,
      }
      const { db, statements } = recordingDb((sqlText) =>
        isDiscovery(sqlText)
          ? [row, { ...row, id: 'next-page' }]
          : sqlText.includes('from "prepared_job" as "reopened"') && reopened
            ? [{ id: JOB }]
            : []
      )
      const read = vi.fn().mockResolvedValue({
        admitted: true,
        object: { sourceHash: row.source_hash },
        policyRevision: row.admission_policy_revision,
        policyHash,
      })
      const admission = vi
        .spyOn(sourceAdmission, 'createSemanticSourceAdmissionService')
        .mockReturnValue({ read } as never)
      const ensure = vi
        .spyOn(PreparedWorkLedgerService.prototype, 'ensure')
        .mockResolvedValue({ id: JOB, requirementId: JOB } as never)
      try {
        const recovery = new PreparedObjectMetadataService(db).recoverPolicyInvalidatedJobs({
          tenantIds: [tenantId],
          limit: 1,
          sourceCutoffAt: CUTOFF,
        })
        if (!reopened) {
          await expect(recovery).rejects.toThrow(
            'PREPARED_METADATA_POLICY_REPROCESS_GENERATION_NOT_REOPENED'
          )
          expect(
            statements.some((statement) => /^update "object_enrichment_job"/i.test(statement.sql))
          ).toBe(false)
          return
        }
        expect(await recovery).toEqual({ recovered: 1, hasMore: true })
        expect(ensure).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId,
            objectRefId: JOB,
            sourceJobId: JOB,
            idempotencyKey: row.idempotency_key,
            requirementVariant: row.job_version,
            configVersion: row.job_version,
            reactivateCancelled: true,
            requirementKey: 'metadata',
          })
        )
        expect(read).toHaveBeenCalledWith({ tenantId, objectRefId: JOB })
        const selection = statements.find((statement) => isDiscovery(statement.sql))!
        for (const predicate of [
          'SEMANTIC_SOURCE_POLICY_GENERATION_INVALIDATED',
          'cardinality(requirement.dependency_keys) = 0',
          'source_discovery_pending',
          'current_requirement.is_current',
          'for update of "job", "work", "requirement"',
          'for share of "ref", "recipe", "checkpoint"',
        ])
          expect(selection.sql).toContain(predicate)
        for (const value of [
          'prepared.object_enrich',
          'SOURCE_POLICY_REPROCESS_REQUIRED',
          'metadata',
          'base',
          'partial',
          'scanning',
          'profile_change',
          'expansion',
          tenantId,
          CUTOFF,
        ])
          expect(selection.parameters).toContain(value)
        expect(selection.sql).toContain('"ref"."no_ai_usage" =')
        expect(selection.sql).toContain('"ref"."deleted_at" is null')
        expect(selection.sql).toContain('"arrival_mail"."received_at"')
        expect(selection.sql).toContain('NOT EXISTS')
        expect(selection.parameters.at(-1)).toBe(2)
        expect(
          statements.filter((statement) => /^update "object_enrichment_job"/i.test(statement.sql))
        ).toHaveLength(1)
      } finally {
        admission.mockRestore()
        ensure.mockRestore()
      }
    }
  )

  it('reopens 36 exact admitted generations in one bounded recovery call without claiming execution slots', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const rows = Array.from({ length: 36 }, (_, index) => {
      const id = `22222222-2222-4222-8222-${String(index + 1).padStart(12, '0')}`
      return { id, tenant_id: tenantId, object_ref_id: id, requirement_id: id,
        source_hash: 'current-source', admission_policy_revision: 'policy.v2',
        admission_policy_hash: 'a'.repeat(64), source_job_table: 'object_enrichment_job',
        source_job_id: id, metadata_job_id: id, job_version: 'deterministic.object_ref_v1@1',
        idempotency_key: `existing:${id}`, priority_class: 'p3', max_attempts: 3,
        run_after: CUTOFF, reprocess_rank: 1, cursor_run_after: CUTOFF.toISOString(),
        cursor_created_at: CUTOFF.toISOString(), model_profile_key: null,
      }
    })
    const { db, statements } = recordingDb(sqlText => isDiscovery(sqlText) ? rows :
      sqlText.includes('from "prepared_job" as "reopened"') ? [{ id: JOB }] : [])
    const admission = vi.spyOn(sourceAdmission, 'createSemanticSourceAdmissionService')
      .mockReturnValue({ read: vi.fn().mockResolvedValue({ admitted: true,
        object: { sourceHash: 'current-source' }, policyRevision: 'policy.v2', policyHash: 'a'.repeat(64),
      }) } as never)
    const ensure = vi.spyOn(PreparedWorkLedgerService.prototype, 'ensure')
      .mockImplementation(async input => ({ id: input.sourceJobId, requirementId: input.objectRefId }) as never)
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim')
    try {
      expect(await new PreparedObjectMetadataService(db).recoverPolicyInvalidatedJobs({
        tenantIds: [tenantId], limit: 100, sourceCutoffAt: CUTOFF,
      })).toEqual({ recovered: 36, hasMore: false })
      expect(ensure).toHaveBeenCalledTimes(36)
      expect(claim).not.toHaveBeenCalled()
      expect(statements.filter(s => /^update "object_enrichment_job"/i.test(s.sql))).toHaveLength(36)
      const selection = statements.filter(s => isDiscovery(s.sql))
      expect(selection).toHaveLength(1)
      expect(selection[0].parameters.at(-1)).toBe(101)
      expect(selection[0].sql).toContain('SEMANTIC_SOURCE_POLICY_GENERATION_INVALIDATED')
      expect(selection[0].parameters).toContain('SOURCE_POLICY_REPROCESS_REQUIRED')
      expect(selection[0].sql).toContain('source_discovery_pending')
    } finally { admission.mockRestore(); ensure.mockRestore(); claim.mockRestore() }
  })

  it('keyset-pages past a denied prefix to an eligible tail without spending its recovery budget', async () => {
    const common = {
      id: JOB,
      tenant_id: JOB,
      object_ref_id: JOB,
      requirement_id: JOB,
      source_hash: 'current-source',
      admission_policy_revision: 'policy.v2',
      admission_policy_hash: 'a'.repeat(64),
      source_job_table: 'object_enrichment_job',
      source_job_id: JOB,
      metadata_job_id: JOB,
      job_version: 'deterministic.object_ref_v1@1',
      idempotency_key: 'existing',
      priority_class: 'p3',
      max_attempts: 3,
      run_after: CUTOFF,
      reprocess_rank: 1,
      cursor_run_after: '2026-10-17 18:00:00.000001+00',
      cursor_created_at: '2026-10-17 18:00:00.000001+00',
    }
    const denied = { ...common, id: '11111111-1111-4111-8111-111111111111' }
    const eligible = { ...common, id: '33333333-3333-4333-8333-333333333333' }
    let pages = 0
    const { db, statements } = recordingDb((sqlText) => {
      if (sqlText.includes('from "prepared_job" as "reopened"')) return [{ id: eligible.id }]
      if (!isDiscovery(sqlText)) return []
      return ++pages === 1 ? [denied, eligible] : [eligible]
    })
    const read = vi
      .fn()
      .mockResolvedValueOnce({ admitted: false })
      .mockResolvedValueOnce({
        admitted: true,
        object: { sourceHash: common.source_hash },
        policyRevision: common.admission_policy_revision,
        policyHash: common.admission_policy_hash,
      })
    const admission = vi
      .spyOn(sourceAdmission, 'createSemanticSourceAdmissionService')
      .mockReturnValue({ read } as never)
    const ensure = vi
      .spyOn(PreparedWorkLedgerService.prototype, 'ensure')
      .mockResolvedValue({ id: eligible.id, requirementId: JOB } as never)
    try {
      expect(
        await new PreparedObjectMetadataService(db).recoverPolicyInvalidatedJobs({
          tenantIds: [JOB],
          limit: 1,
          sourceCutoffAt: CUTOFF,
        })
      ).toEqual({ recovered: 1, hasMore: false })
      expect(pages).toBe(2)
      expect(read).toHaveBeenCalledTimes(2)
      expect(ensure).toHaveBeenCalledTimes(1)
      const second = statements.filter((statement) => isDiscovery(statement.sql))[1]!
      expect(second.sql).toContain('work.run_after, work.created_at, work.id')
      expect(second.parameters).toContain(denied.id)
      expect(second.parameters).toContain(denied.cursor_created_at)
      expect(second.parameters.at(-1)).toBe(2)
    } finally {
      admission.mockRestore()
      ensure.mockRestore()
    }
  })

  it.each(['denied', 'policy_revision_changed', 'policy_hash_changed', 'source_changed'])(
    'does not revive cancelled metadata when current admission is %s',
    async (reason) => {
      const row = {
        id: JOB,
        tenant_id: JOB,
        object_ref_id: JOB,
        requirement_id: JOB,
        source_hash: 'current-source',
        admission_policy_revision: 'policy.v2',
        admission_policy_hash: 'a'.repeat(64),
      }
      const { db, statements } = recordingDb((sqlText) => (isDiscovery(sqlText) ? [row] : []))
      const read = vi.fn().mockResolvedValue({
        admitted: reason !== 'denied',
        object: { sourceHash: reason === 'source_changed' ? 'changed-source' : row.source_hash },
        policyRevision:
          reason === 'policy_revision_changed' ? 'policy.v3' : row.admission_policy_revision,
        policyHash: reason === 'policy_hash_changed' ? 'b'.repeat(64) : row.admission_policy_hash,
      })
      const admission = vi
        .spyOn(sourceAdmission, 'createSemanticSourceAdmissionService')
        .mockReturnValue({ read } as never)
      const ensure = vi.spyOn(PreparedWorkLedgerService.prototype, 'ensure')
      try {
        expect(
          await new PreparedObjectMetadataService(db).recoverPolicyInvalidatedJobs({
            tenantIds: [JOB],
            limit: 1,
            sourceCutoffAt: CUTOFF,
          })
        ).toEqual({ recovered: 0, hasMore: false })
        expect(ensure).not.toHaveBeenCalled()
        expect(
          statements.some((statement) => /^(?:update|insert|delete)/i.test(statement.sql))
        ).toBe(false)
      } finally {
        admission.mockRestore()
        ensure.mockRestore()
      }
    }
  )

  it.each([null, []])(
    'never reprocesses an unbounded or empty tenant scope (%s)',
    async (tenantIds) => {
      const { db, statements } = recordingDb()
      expect(
        await new PreparedObjectMetadataService(db).recoverPolicyInvalidatedJobs({
          tenantIds,
          limit: 5,
          sourceCutoffAt: CUTOFF,
        })
      ).toEqual({ recovered: 0, hasMore: false })
      expect(statements).toEqual([])
    }
  )

  it('offers the aged admission rank and exact queue tie breakers before the discovery limit', async () => {
    const { db, statements } = recordingDb()
    const now = new Date('2026-10-17T21:00:00Z')
    vi.useFakeTimers()
    vi.setSystemTime(now)
    try {
      await new PreparedObjectMetadataService(db).discoverPendingJobs(10, {
        sourceCutoffAt: CUTOFF,
      })
      const discovery = statements.find((statement) => isDiscovery(statement.sql))!
      const order = discovery.sql.slice(discovery.sql.indexOf('order by'))
      const rank = preparedWorkEffectiveRank(now, 'work').compile(db)
      // The expression is shared with admission; only parameter positions differ in the full query.
      expect(order.replace(/\$\d+/g, '?')).toContain(rank.sql.replace(/\$\d+/g, '?'))
      expect(order).toMatch(
        /END asc, source_order\.source_arrival desc nulls last, "work"\."run_after" asc, "work"\."created_at" asc, "work"\."id" asc limit/
      )
      expect(order).not.toContain('"job"."priority"')
      expect(order).not.toContain('"job"."run_after"')
      expect(discovery.parameters.at(-1)).toBe(10)
      expect(
        effectivePreparedWorkPriority({
          priority: 'p5',
          createdAt: new Date('2026-10-12T21:00:00Z'),
          now,
        })
      ).toBe('p1')
      expect(effectivePreparedWorkPriority({ priority: 'p2', createdAt: now, now })).toBe('p2')
    } finally {
      vi.useRealTimers()
    }
  })

  it('resolves a cutoff only on Demo, and refuses to run Demo without one', () => {
    expect(getObjectEnrichSourceCutoff({ runtimeEnvironment: 'dev', cutoff: undefined })).toBe(
      undefined
    )
    expect(
      getObjectEnrichSourceCutoff({
        runtimeEnvironment: 'production',
        cutoff: CUTOFF.toISOString(),
      })
    ).toBe(undefined)
    expect(
      getObjectEnrichSourceCutoff({ runtimeEnvironment: 'demo', cutoff: '2026-09-29T08:20:00Z' })
    ).toEqual(CUTOFF)
    expect(() =>
      getObjectEnrichSourceCutoff({ runtimeEnvironment: 'demo', cutoff: undefined })
    ).toThrow(/cutoff/i)
  })

  it('discovery lists only sources that arrived after the cutoff; a mail by its received time', async () => {
    const { db, statements } = recordingDb()
    await new PreparedObjectMetadataService(db).discoverPendingJobs(11, {
      tenantIds: ['00000000-0000-4000-8000-000000000001'],
      sourceCutoffAt: CUTOFF,
    })
    const discovery = statements.find((statement) => isDiscovery(statement.sql))!
    expect(discovery.sql).toContain(`WHEN "ref"."object_type" = 'email_message'`)
    expect(discovery.sql).toMatch(
      /COALESCE\(\s*"arrival_mail"\."received_at",\s*"arrival_mail"\."sent_at"\s*\) > \$\d+/
    )
    expect(discovery.sql).toMatch(/ELSE "ref"\."created_at" > \$\d+/)
    expect(discovery.sql).not.toContain('ingested_at')
    expect(discovery.sql).not.toContain('to_jsonb(work)')
    expect(discovery.sql).toContain('\"work\".\"admission_policy_revision\" as \"prepared_work_admission_policy_revision\"')
    expect(
      discovery.parameters.filter((value) => value instanceof Date && +value === +CUTOFF)
    ).toHaveLength(2)
    // Lease recovery on the same tick carries the same boundary.
    const recovery = statements.find((statement) => /job\.lease_until < /.test(statement.sql))!
    expect(recovery.sql).toMatch(/"source_ref"\."created_at" > \$\d+/)
  })

  it('App/Dev: no cutoff, no fence, recovery unchanged', async () => {
    const { db, statements } = recordingDb()
    await new PreparedObjectMetadataService(db).discoverPendingJobs(11, { tenantIds: null })
    const discovery = statements.find((statement) => isDiscovery(statement.sql))!
    // Ordering still reads canonical arrival on App/Dev; only the cutoff predicate is absent.
    expect(discovery.parameters).not.toContain(CUTOFF)
    const recovery = statements.find((statement) => /job\.lease_until < /.test(statement.sql))!
    expect(recovery.sql).not.toContain('"source_ref"."created_at"')
  })

  it('claim: a fenced job is refused before anything is written', async () => {
    const { db, statements } = recordingDb(() => [])
    const claim = await new PreparedObjectMetadataService(db).claimJob({
      jobId: JOB,
      workerId: 'worker',
      leaseSeconds: 120,
      sourceCutoffAt: CUTOFF,
    })
    expect(claim).toEqual({ claimed: false })
    expect(statements).toHaveLength(1)
    expect(statements[0]!.sql).toContain('"arrival_mail"."received_at"')
    expect(statements.some((statement) => /^(update|insert|delete)/i.test(statement.sql))).toBe(
      false
    )
  })

  it.each([CUTOFF, undefined])(
    'claim passes the source cutoff into admission and reports its refusal (%s)',
    async (sourceCutoffAt) => {
      const tenantId = '00000000-0000-4000-8000-000000000001'
      const { db, statements } = recordingDb((sqlText) =>
        sqlText.includes('contact_source')
          ? [
              {
                id: JOB,
                tenant_id: tenantId,
                prepared_job_id: JOB,
                no_ai_usage: false,
                connector_source_ai_visible: true,
                source_hash: 'current-source',
                prepared_source_hash: 'current-source',
              },
            ]
          : [{ id: JOB }]
      )
      const ledger = new PreparedWorkLedgerService(db)
      const claimPrepared = vi.spyOn(ledger, 'claim').mockResolvedValue({
        claimed: false,
        reason: 'capacity',
        envelope: null,
        leaseUntil: null,
      })
      const service = new PreparedObjectMetadataService(db, undefined, undefined, ledger)
      const claim = await service.claimJob({
        jobId: JOB,
        workerId: 'worker',
        leaseSeconds: 120,
        ...(sourceCutoffAt ? { sourceCutoffAt } : {}),
      })
      expect(claimPrepared).toHaveBeenCalledWith({
        tenantId,
        preparedJobId: JOB,
        workerId: 'worker',
        leaseSeconds: 120,
        ...(sourceCutoffAt ? { sourceCutoffAt } : {}),
      })
      expect(claim).toEqual({ claimed: false, reason: 'capacity' })
      expect(statements.some((statement) => /^(update|insert|delete)/i.test(statement.sql))).toBe(
        false
      )
    }
  )

  it('the heartbeat lane preserves the ledger refusal reason for claim telemetry', async () => {
    const { db } = recordingDb()
    const claimJob = vi
      .spyOn(PreparedObjectMetadataService.prototype, 'claimJob')
      .mockResolvedValueOnce({ claimed: false, reason: 'capacity' })
    try {
      const item = { job_id: JOB } as ObjectEnrichItem
      const result = await new ObjectEnrichLane().claim(item, {
        db,
        worker_id: 'worker',
        lease_duration_seconds: 120,
      } as LaneModuleOptions)
      expect(result).toMatchObject({ claimed: false, reason: 'capacity', item })
    } finally {
      claimJob.mockRestore()
    }
  })

  it('executor guard: a fenced claim is given back, attempts refunded, nothing failed', async () => {
    const { db, statements } = recordingDb((sqlText) =>
      /^update "object_enrichment_job"/i.test(sqlText)
        ? [{ tenant_id: '00000000-0000-4000-8000-000000000001' }]
        : /^update "prepared_job"/i.test(sqlText)
          ? [{ id: JOB }]
          : []
    )
    await new PreparedObjectMetadataService(db).releaseFencedClaim({
      jobId: JOB,
      workerId: 'worker',
      preparedJobId: JOB,
      leaseGeneration: 3,
    })
    const source = statements.find((s) => /^update "object_enrichment_job"/i.test(s.sql))!
    expect(source.sql).toContain('GREATEST(attempt - 1, 0)')
    expect(source.parameters).toContain('pending')
    const work = statements.find((s) => /^update "prepared_job"/i.test(s.sql))!
    expect(work.sql).toContain('GREATEST(attempt - 1, 0)')
    expect(JSON.stringify(work.parameters)).toContain('DEMO_OBJECT_ENRICH_SOURCE_CUTOFF_DENIED')
    expect(JSON.stringify(statements.map((s) => s.parameters))).not.toContain('permanent_error')
    expect(JSON.stringify(statements.map((s) => s.parameters))).not.toContain('"failed"')
  })

  it('claim reads the job with a uuid = uuid contact lookup (finding F66)', async () => {
    // `object_ref.object_id` and `contact.id` are both uuid. The expression compared
    // `contact.id::text` with the uuid column, which PostgreSQL rejects ("operator does not exist:
    // text = uuid") -- every claim of the lane failed the first time the lane ran.
    const { db, statements } = recordingDb()
    await new PreparedObjectMetadataService(db).claimJob({
      jobId: JOB,
      workerId: 'worker',
      leaseSeconds: 120,
    })
    const read = statements.find((statement) => statement.sql.includes('contact_source'))!
    expect(read.sql).toContain('contact_source.id = "ref"."object_id"')
    expect(read.sql).not.toContain('contact_source.id::text = "ref"."object_id"')
    if (process.env.PRINT_CLAIM_SQL) console.log(`CLAIM_SQL ${read.sql}`)
  })
})
