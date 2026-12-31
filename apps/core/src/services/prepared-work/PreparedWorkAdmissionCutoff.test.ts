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
import * as runtimeIdentity from '../../config/runtimeEnvironment'
import { CONTACT_OVERVIEW_REFRESH_VERSION } from './PreparedContactOverviewRefresh'

import type { Database } from '../../config/database'
import { PREPARATION_LANE_REGISTRY_HASH } from './PreparationLaneRegistry'
import {
  PreparedWorkAdmissionService,
  preparedMailKnowledgeSource,
  preparedPolicyCheckpointAfterCutoff,
} from './PreparedWorkAdmissionService'

import {
  PREPARED_SEMANTIC_SOURCE_POLICY_VERSION,
  PREPARED_SEMANTIC_SOURCE_POLICY_JOB_SCHEMA,
} from './PreparedSemanticSourcePolicySchedule'

const TENANT = '11111111-1111-4111-8111-111111111111'
const JOB = '22222222-2222-4222-8222-222222222222'

function recordingDb(counts: Record<string, string>, options: {
  lane?: string
  boundDeterministicRecipe?: boolean
  job?: Record<string, unknown>
} = {}) {
  const statements: { sql: string; parameters: readonly unknown[] }[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push({ sql: query.sql, parameters: query.parameters })
      const rows = query.sql.includes('from "object_enrichment_job" as "metadata"')
        ? options.boundDeterministicRecipe ? [{ id: JOB }] : []
        : /ranked AS \(/.test(query.sql)
        ? [counts]
        : [
            {
              id: JOB,
              lane: options.lane ?? 'prepared.atomic_unit',
              priority_class: 'p2',
              created_at: new Date('2026-10-08T10:00:00Z'),
              run_after: new Date('2026-10-08T10:00:00Z'),
              requirement_id: '33333333-3333-4333-8333-333333333333',
              lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
              source_job_table: 'object_enrichment_job',
              source_job_id: JOB,
              ...options.job,
            },
          ]
      return { rows: rows as R[] }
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

const idle = {
  tenant_queued: '242',
  global_queued: '242',
  tenant_running: '0',
  global_running: '0',
  interactive_queued: '0',
  tenant_ahead: '0',
  global_ahead: '0',
}

describe('prepared work admission and the Demo source cutoff (finding F67)', () => {
  it('keeps mail knowledge lookups in separate type-bound EXISTS with tenant and ID equality', () => {
    const { db } = recordingDb(idle)
    const query = db.selectFrom('object_ref as source_ref')
      .select(preparedMailKnowledgeSource('source_ref').as('eligible')).compile()
    const sql = query.sql.replace(/\s+/g, ' ')

    expect(sql).toContain(`("source_ref"."object_type" = 'email_message' AND EXISTS (`)
    expect(sql).toContain(`OR ("source_ref"."object_type" = 'email_attachment' AND EXISTS (`)
    expect(sql.match(/public\.email_message AS memory_mail/g)).toHaveLength(2)
    expect(sql).toContain('FROM public.email_message AS memory_mail WHERE memory_mail.tenant_id = "source_ref"."tenant_id" AND memory_mail.id = "source_ref"."object_id" AND EXISTS (')
    expect(sql).toContain('JOIN public.email_message AS memory_mail ON memory_mail.tenant_id = memory_attachment.tenant_id AND memory_mail.id = memory_attachment.email_message_id WHERE memory_attachment.tenant_id = "source_ref"."tenant_id" AND memory_attachment.id = "source_ref"."object_id"')
    expect(sql).toContain('"memory_mail"."is_auto_generated" IS NOT TRUE')
    expect(query.parameters).toEqual([])
  })

  it('with a cutoff, only jobs whose source arrived after it count as ahead', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const { db, statements } = recordingDb(idle)
    const decision = await new PreparedWorkAdmissionService(db).evaluate({
      tenantId: TENANT,
      preparedJobId: JOB,
      enforceQueueLimits: true,
      sourceCutoffAt: cutoff,
    })
    expect(decision).toMatchObject({ admitted: true, reason: 'admitted' })
    const ranked = statements.find((statement) => /ranked AS \(/.test(statement.sql))!
    expect(ranked.sql).toMatch(/"source_ref"\."created_at" > \$\d+/)
    expect(ranked.sql.match(/AND runnable/g)).toHaveLength(2)
    expect(ranked.sql).toContain('semantic_source_admission_checkpoint')
    expect(ranked.sql).toMatch(/checkpoint.scan_floor_at >= \$\d+/)
    expect(ranked.parameters.some((value) => value instanceof Date && +value === +cutoff)).toBe(
      true
    )
  })

  it('the canonical policy checkpoint predicate binds tenant, version, policy and scan floor', () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const { db } = recordingDb(idle)
    const query = db
      .selectFrom('prepared_job')
      .select(preparedPolicyCheckpointAfterCutoff(cutoff).as('eligible'))
      .compile()
    expect(query.sql).toContain(`"prepared_job"."lane" = 'prepared.refresh'`)
    expect(query.sql).toContain(
      `"prepared_job"."job_version" = '${PREPARED_SEMANTIC_SOURCE_POLICY_VERSION}'`
    )
    expect(query.sql).toContain(PREPARED_SEMANTIC_SOURCE_POLICY_JOB_SCHEMA)
    expect(query.sql).toContain(
      `"prepared_job"."source_job_table" = 'semantic_source_admission_checkpoint'`
    )
    expect(query.sql).toContain('"prepared_job"."object_ref_id" IS NULL')
    expect(query.sql).toContain('checkpoint.tenant_id = "prepared_job"."tenant_id"')
    expect(query.sql).toContain('checkpoint.id::text = "prepared_job"."source_job_id"')
    expect(query.sql).toContain("'{semantic_source_policy,checkpoint_id}'")
    expect(query.sql).toContain("checkpoint.scope_kind = 'tenant'")
    expect(query.sql).toContain('checkpoint.owner_user_id IS NULL')
    expect(query.sql).toContain("checkpoint.control_state = 'active'")
    expect(query.sql).toMatch(/checkpoint.scan_floor_at >= \$\d+/)
    expect(query.parameters).toEqual([cutoff])
    for (const column of ['admission_policy_revision', 'admission_policy_hash']) {
      expect(query.sql).toContain(`checkpoint.${column} = "prepared_job"."${column}"`)
    }
    for (const path of ['policy,revision', 'policy,hash', 'source_family', 'change_kind']) {
      expect(query.sql).toContain(`'{semantic_source_policy,${path}}'`)
    }
  })

  it('without a cutoff current waiting jobs still obey the queue limit', async () => {
    const { db, statements } = recordingDb({ ...idle, tenant_ahead: '26' })
    const decision = await new PreparedWorkAdmissionService(db).evaluate({
      tenantId: TENANT,
      preparedJobId: JOB,
      enforceQueueLimits: true,
    })
    expect(decision).toMatchObject({ admitted: false, reason: 'tenant_queue_limit' })
    const ranked = statements.find((statement) => /ranked AS \(/.test(statement.sql))!
    expect(ranked.sql).toContain('CASE WHEN prepared_job.requirement_id IS NOT NULL THEN EXISTS')
    expect(ranked.sql).toContain('"requirement"."is_current" = TRUE')
    expect(ranked.sql).not.toContain('"source_ref"."created_at"')
  })
})

describe('prepared retrieval lane admission', () => {
  it.each(['prepared.chunk', 'prepared.embedding'])(
    'uses the discovery family order for native %s admission', async (lane) => {
      const now = new Date('2026-10-21T17:00:00Z')
      const cutoff = new Date('2026-09-29T08:20:00Z')
      const { db, statements } = recordingDb(idle, {
        lane, job: { priority_class: 'p3', created_at: now, run_after: now },
      })
      const decision = await new PreparedWorkAdmissionService(db).evaluate({
        tenantId: TENANT, preparedJobId: JOB, now, sourceCutoffAt: cutoff,
        enforceQueueLimits: true,
      })
      expect(decision).toMatchObject({ admitted: true, reason: 'admitted' })
      const ranked = statements.find((statement) => /ranked AS \(/.test(statement.sql))!
      expect(ranked.sql).toContain('source_family_queue AS MATERIALIZED')
      expect(ranked.sql).toContain('GROUP BY job.lane,job.tenant_id,job.priority_class,ref.object_type')
      expect(ranked.sql).toContain('served.lane=job.lane AND served.tenant_id=job.tenant_id')
      expect(ranked.sql).toContain('PARTITION BY lane,priority_class')
      expect(ranked.sql).toContain('ORDER BY family_round,last_served_at NULLS FIRST,source_family,tenant_id,')
      expect(ranked.sql).toContain('effective_rank,run_after,created_at,id')
      expect(ranked.sql).toContain('max(job.updated_at) AS last_served_at')
      expect(ranked.sql).toContain("job.status IN ('running','completed') AND job.attempt>0")
      expect(ranked.sql).toContain('ranked.priority_class <')
      expect(ranked.sql).toContain('ranked.family_position <')
      expect(ranked.sql).toContain('FROM source_family_queue WHERE id=')
      expect(ranked.sql).toContain("AND \"requirement\".\"policy_status\" = 'allowed'")
      expect(ranked.sql).toContain('"ref"."deleted_at" IS NULL AND "ref"."no_ai_usage" = FALSE')
      expect(ranked.sql).toContain('"ref"."source_hash" = "job"."source_hash"')
      expect(ranked.sql).toContain('"requirement"."admission_policy_hash" IS NOT DISTINCT FROM "job"."admission_policy_hash"')
      expect(ranked.sql).toContain('"requirement"."source_version" IS NOT DISTINCT FROM "job"."source_version"')
      expect(ranked.parameters).toContain(lane)
      expect(ranked.parameters).not.toContain(lane === 'prepared.chunk' ? 'prepared.embedding' : 'prepared.chunk')
      expect(ranked.parameters).toContain(cutoff)
      expect(ranked.parameters).toContain(now)
    }
  )

  it.each(['prepared.chunk', 'prepared.embedding'])(
    'keeps unadmitted mail out of a direct %s claim before charging queue capacity',
    async lane => {
      const { db, statements } = recordingDb(idle, {
        lane, job: { mail_verdict_allows_work: false, requirement_id: null },
      })
      const decision = await new PreparedWorkAdmissionService(db).evaluate({
        tenantId: TENANT, preparedJobId: JOB,
      })
      expect(decision.admitted).toBe(false)
      expect(statements).toHaveLength(1)
      expect(statements[0].sql).toContain('work_mail.tenant_id = "mail_work_ref"."tenant_id"')
      expect(statements[0].sql).toContain('public.email_index_classification')
      expect(statements[0].parameters).toEqual(expect.arrayContaining(['relevant', 'unclear']))
      await db.destroy()
    }
  )

  it.each([{ tenantIds: [] }, { lanes: [] }, { tenantIds: ['foreign-tenant'] }, { lanes: ['prepared.embedding'] }])(
    'does not broaden an explicitly excluded discovery scope %j', async (scope) => {
      const { db, statements } = recordingDb(idle, { lane: 'prepared.chunk' })
      await expect(new PreparedWorkAdmissionService(db).evaluate({
        tenantId: TENANT, preparedJobId: JOB, ...scope,
      })).resolves.toMatchObject({ admitted: false, reason: 'outside_discovery_scope' })
      expect(statements.some(statement => /ranked AS \(/.test(statement.sql))).toBe(false)
    }
  )

  it('binds the discovery tenant allowlist without hiding running lease capacity', async () => {
    const { db, statements } = recordingDb(idle, { lane: 'prepared.chunk' })
    await new PreparedWorkAdmissionService(db).evaluate({
      tenantId: TENANT, preparedJobId: JOB, tenantIds: [TENANT], lanes: ['prepared.chunk'],
    })
    const ranked = statements.find(statement => /ranked AS \(/.test(statement.sql))!
    expect(ranked.sql).toContain('job.tenant_id IN (')
    expect(ranked.sql).toContain('"job"."tenant_id" IN (')
    expect(ranked.sql).toContain('"job"."lane" IN (')
    expect(ranked.sql).toContain('family_order.family_position IS NOT NULL AS runnable')
    expect(ranked.sql).toContain("SELECT tenant_id FROM ranked WHERE status = 'running' AND lease_until > statement_timestamp()")
    expect(ranked.parameters.filter(value => value === TENANT).length).toBeGreaterThan(3)
  })

  it('ranks source embeddings only against embeddings and preserves queue and concurrency caps', async () => {
    const now = new Date('2026-10-20T14:00:00.000Z')
    const admitted = recordingDb(idle, {
      lane: 'prepared.embedding',
      job: { priority_class: 'p3', created_at: now, run_after: now },
    })
    await expect(
      new PreparedWorkAdmissionService(admitted.db).evaluate({
        tenantId: TENANT,
        preparedJobId: JOB,
        enforceQueueLimits: true,
        now,
      })
    ).resolves.toMatchObject({ admitted: true, reason: 'admitted' })
    const ranked = admitted.statements.find((statement) => /ranked AS \(/.test(statement.sql))!
    expect(ranked.sql).toContain('AND lane =')
    expect(ranked.parameters).toContain('prepared.embedding')
    expect(ranked.sql).not.toContain('prepared.chunk')

    const concurrent = recordingDb({ ...idle, tenant_running: '99' }, {
      lane: 'prepared.embedding',
      job: { priority_class: 'p3', created_at: now, run_after: now },
    })
    await expect(
      new PreparedWorkAdmissionService(concurrent.db).evaluate({
        tenantId: TENANT,
        preparedJobId: JOB,
        now,
      })
    ).resolves.toMatchObject({ admitted: false, reason: 'tenant_concurrency_limit' })

    const queued = recordingDb({ ...idle, tenant_ahead: '99' }, {
      lane: 'prepared.embedding',
      job: { priority_class: 'p3', created_at: now, run_after: now },
    })
    await expect(
      new PreparedWorkAdmissionService(queued.db).evaluate({
        tenantId: TENANT,
        preparedJobId: JOB,
        enforceQueueLimits: true,
        now,
      })
    ).resolves.toMatchObject({ admitted: false, reason: 'tenant_queue_limit' })
  })
})

describe('recipe-bound deterministic metadata admission', () => {
  it('uses one database snapshot and exact canonical arrival tuples for both queue-ahead counters', async () => {
    const { db, statements } = recordingDb(idle, { lane: 'prepared.object_enrich', boundDeterministicRecipe: true })
    await new PreparedWorkAdmissionService(db).evaluate({ tenantId: TENANT, preparedJobId: JOB })
    const ranked = statements.find((q) => /ranked AS \(/.test(q.sql))!
    expect(ranked.sql).toContain('LEFT JOIN LATERAL')
    expect(ranked.sql).toContain('COALESCE(arrival_mail.received_at, arrival_mail.sent_at)')
    expect(ranked.sql).toContain("recipe.recipe_key = 'deterministic.object_ref_v1'")
    expect(ranked.sql).toContain('recipe.model_profile_key IS NULL')
    expect(ranked.sql).toContain('source_ref.source_hash = "prepared_job"."source_hash"')
    expect(ranked.sql.match(/FROM ranked AS candidate/g)).toHaveLength(2)
    expect(ranked.sql.match(/"ranked"\."source_arrival" IS NULL/g)).toHaveLength(2)
    expect(ranked.sql).not.toContain('metrics_json')
    expect(ranked.sql).not.toContain('updated_at')
  })

  it.each(['prepared.object_enrich', 'object.enrich', 'prepared.atomic_unit'])(
    'counts only database-current leases for %s without changing queue/ranking time', async (lane) => {
      const now = new Date('2026-10-18T01:00:00Z')
      const { db, statements } = recordingDb(idle, { lane })
      await new PreparedWorkAdmissionService(db).evaluate({ tenantId: TENANT, preparedJobId: JOB, now })
      const ranked = statements.find((q) => /ranked AS \(/.test(q.sql))!
      expect(ranked.sql).toContain('lease_until,')
      expect(ranked.sql).toContain("status = 'running' AND lease_until > statement_timestamp()")
      expect(ranked.parameters).toContain(now)
      expect(ranked.sql).toContain("status IN ('pending', 'retry_scheduled', 'running')")
      expect(ranked.sql.match(/AND runnable/g)).toHaveLength(2)
      if (lane !== 'prepared.atomic_unit') expect(ranked.parameters).toContain('object.enrich')
    }
  )

  it.each([0, 1, 2, 3])('admits a verified deterministic recipe with %i tenant jobs running', async (running) => {
    const { db } = recordingDb({ ...idle, tenant_running: String(running), global_running: String(running) },
      { lane: 'prepared.object_enrich', boundDeterministicRecipe: true })
    expect(await new PreparedWorkAdmissionService(db).evaluate({ tenantId: TENANT, preparedJobId: JOB }))
      .toMatchObject({ admitted: true, reason: 'admitted' })
  })

  it.each([
    ['tenant_running', '4', 'tenant_concurrency_limit'],
    ['global_running', '4', 'global_concurrency_limit'],
    ['tenant_ahead', '10', 'tenant_queue_limit'],
    ['global_ahead', '25', 'global_queue_limit'],
  ])('preserves the %s boundary for the deterministic recipe', async (counter, value, reason) => {
    const now = new Date('2026-10-18T00:00:00Z')
    const { db } = recordingDb({ ...idle, [counter]: value },
      { lane: 'prepared.object_enrich', boundDeterministicRecipe: true,
        job: { priority_class: 'p3', created_at: now, run_after: now } })
    expect(await new PreparedWorkAdmissionService(db).evaluate({
      tenantId: TENANT, preparedJobId: JOB, enforceQueueLimits: true, now,
    })).toMatchObject({ admitted: false, reason })
  })

  it.each([
    ['unbound or AI recipe', {}, false],
    ['raw metadata assertion', { metrics_json: { deterministic: true, recipe_key: 'deterministic.object_ref_v1' } }, false],
    ['wrong source table', { source_job_table: 'email_message' }, true],
    ['noncanonical source ID', { source_job_id: 'deterministic.object_ref_v1' }, true],
  ])('keeps one tenant slot for %s', async (_name, job, boundDeterministicRecipe) => {
    const { db } = recordingDb({ ...idle, tenant_running: '1' },
      { lane: 'prepared.object_enrich', boundDeterministicRecipe, job })
    expect(await new PreparedWorkAdmissionService(db).evaluate({ tenantId: TENANT, preparedJobId: JOB }))
      .toMatchObject({ admitted: false, reason: 'tenant_concurrency_limit' })
  })

  it('keeps the generic mixed/AI global cap at two and interactive backfill protection intact', async () => {
    const generic = recordingDb({ ...idle, global_running: '2' }, { lane: 'prepared.object_enrich' })
    expect(await new PreparedWorkAdmissionService(generic.db).evaluate({ tenantId: TENANT, preparedJobId: JOB }))
      .toMatchObject({ admitted: false, reason: 'global_concurrency_limit' })
    const now = new Date('2026-10-18T00:00:00Z')
    const backfill = recordingDb({ ...idle, interactive_queued: '1' }, {
      lane: 'prepared.object_enrich', boundDeterministicRecipe: true,
      job: { priority_class: 'p5', created_at: now, run_after: now },
    })
    expect(await new PreparedWorkAdmissionService(backfill.db).evaluate({ tenantId: TENANT, preparedJobId: JOB, now }))
      .toMatchObject({ admitted: false, reason: 'interactive_capacity_reserved' })
  })

  it.each([
    ['prepared.object_enrich', { requirement_id: null }],
    ['prepared.object_enrich', { lane_registry_hash: 'prior-registry' }],
    ['object.enrich', { requirement_id: null }],
  ])('keeps legacy %s metadata at generic capacity without broadening queue accounting', async (lane, job) => {
    const { db, statements } = recordingDb({ ...idle, tenant_running: '1' }, {
      lane, job, boundDeterministicRecipe: true,
    })
    expect(await new PreparedWorkAdmissionService(db).evaluate({ tenantId: TENANT, preparedJobId: JOB }))
      .toMatchObject({ admitted: false, reason: 'tenant_concurrency_limit' })
    expect(statements.some((q) => q.sql.includes('from "object_enrichment_job" as "metadata"'))).toBe(false)
    const ranked = statements.find((q) => /ranked AS \(/.test(q.sql))!
    expect(ranked.sql).toContain('WHERE requirement_id IS NOT NULL')
    expect(ranked.sql).toContain('running_capacity AS')
    expect(ranked.parameters).toContain('object.enrich')
  })

  it('keeps legacy metadata global capacity two but leaves other lanes legacy behavior intact', async () => {
    const metadata = recordingDb({ ...idle, global_running: '2' }, {
      lane: 'object.enrich', job: { requirement_id: null },
    })
    expect(await new PreparedWorkAdmissionService(metadata.db).evaluate({ tenantId: TENANT, preparedJobId: JOB }))
      .toMatchObject({ admitted: false, reason: 'global_concurrency_limit' })
    const other = recordingDb({ ...idle, tenant_running: '99' }, { job: { requirement_id: null } })
    expect(await new PreparedWorkAdmissionService(other.db).evaluate({ tenantId: TENANT, preparedJobId: JOB }))
      .toMatchObject({ admitted: true, reason: 'legacy_untracked' })
    expect(other.statements).toHaveLength(1)
    const idleLegacy = recordingDb({ ...idle, tenant_ahead: '99', interactive_queued: '1' }, {
      lane: 'object.enrich', job: { requirement_id: null, priority_class: 'p5' },
    })
    expect(await new PreparedWorkAdmissionService(idleLegacy.db).evaluate({ tenantId: TENANT, preparedJobId: JOB, enforceQueueLimits: true }))
      .toMatchObject({ admitted: true, reason: 'legacy_untracked' })
  })

  it('binds capacity to the tenant/source job, active deterministic recipe/version and current private source identity', async () => {
    const { db, statements } = recordingDb(idle, { lane: 'prepared.object_enrich', boundDeterministicRecipe: true })
    await new PreparedWorkAdmissionService(db).evaluate({ tenantId: TENANT, preparedJobId: JOB })
    const binding = statements.find((q) => q.sql.includes('from "object_enrichment_job" as "metadata"'))!
    for (const text of [
      '"work"."id" = "metadata"."prepared_job_id"',
      '"work"."tenant_id" = "metadata"."tenant_id"',
      '"work"."object_ref_id" = "metadata"."object_ref_id"',
      '"requirement"."id" = "work"."requirement_id"',
      '"requirement"."source_hash" = "work"."source_hash"',
      '"ref"."source_hash" = "work"."source_hash"',
      '"recipe"."model_profile_key" is null', '"ref"."deleted_at" is null',
      "recipe.recipe_key || '@' || recipe.version::text", 'for share of "metadata", "recipe"',
    ]) expect(binding.sql).toContain(text)
    expect(binding.parameters).toContain(TENANT)
    expect(binding.parameters).toContain(JOB)
    expect(binding.parameters).toContain('deterministic.object_ref_v1')
    expect(binding.parameters).toContain('deterministic')
    expect(binding.sql).toContain('"recipe"."is_active" =')
    expect(binding.sql).toContain('"requirement"."is_current" =')
    expect(binding.sql).not.toContain('metrics_json')
  })
})


describe('Demo contact-overview admission projection set', () => {
  it('reuses the visible global cutoff set for cohort and runnable checks without changing counters', async () => {
    const spy = vi.spyOn(runtimeIdentity, 'getCapturedRootManagedRuntimeIdentity').mockReturnValue({
      runtimeEnvironment: 'demo', processName: 'sara-core-worker-demo',
    })
    try {
      const now = new Date('2026-10-23T10:00:00Z')
      const cutoff = new Date('2026-09-29T08:20:00Z')
      const { db, statements } = recordingDb({ ...idle,
        tenant_queued: '8', global_queued: '12', tenant_ahead: '3', global_ahead: '8',
      }, { lane: 'prepared.refresh', job: {
        job_version: CONTACT_OVERVIEW_REFRESH_VERSION, requirement_id: null,
        source_job_table: 'contact_overview_projection', demo_contact_overview: true,
        priority_class: 'p3', created_at: now, run_after: now,
      } })
      const decision = await new PreparedWorkAdmissionService(db).evaluate({
        tenantId: TENANT, preparedJobId: JOB, now, sourceCutoffAt: cutoff,
        enforceQueueLimits: true,
      })
      expect(decision.counts).toEqual({ tenantQueued: 8, globalQueued: 12,
        tenantRunning: 0, globalRunning: 0, interactiveQueued: 0, tenantAhead: 3, globalAhead: 8,
      })
      const ranked = statements.find(q => /ranked AS \(/.test(q.sql))!
      expect(ranked.sql).toContain('eligible_contact_overviews AS MATERIALIZED')
      expect(ranked.sql.match(/FROM public.contact_overview_projection AS projection/g)).toHaveLength(1)
      expect(ranked.sql.match(/contact_source.source_job_id IS NOT NULL/g)).toHaveLength(2)
      expect(ranked.sql).toContain('contact_source.tenant_id=prepared_job.tenant_id')
      expect(ranked.sql).toContain('contact_source.source_job_id=prepared_job.source_job_id')
      expect(ranked.sql).toContain('requirement_id IS NOT NULL OR CASE WHEN')
      expect(ranked.sql).toContain('"prepared_job"."object_ref_id" IS NULL')
      expect(ranked.sql).toContain('"prepared_job"."source_job_table" =')
      expect(ranked.sql).not.toContain('projection.id::text =')
      expect(ranked.sql.split('ranked AS (')[0]).not.toMatch(/projection.tenant_id\s*=/)
      expect(ranked.parameters).toContain(cutoff)
      expect(ranked.parameters).toContain(CONTACT_OVERVIEW_REFRESH_VERSION)
      // Only the single candidate lookup retains the direct canonical source check.
      expect(statements[0].sql).toContain('projection.id::text =')
      expect(statements[0].sql).not.toContain('eligible_contact_overviews')
    } finally {
      spy.mockRestore()
    }
  })
})


describe('explicit preparation concurrency caps', () => {
  it.each([
    ['PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT', 'tenant_running', 'tenant_concurrency_limit'],
    ['PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL', 'global_running', 'global_concurrency_limit'],
  ] as const)('honors a lower %s even for the dedicated deterministic allowance', async (key, counter, reason) => {
    vi.stubEnv(key, '2')
    try {
      const { db } = recordingDb({ ...idle, [counter]: '2' },
        { lane: 'prepared.object_enrich', boundDeterministicRecipe: true })
      expect(await new PreparedWorkAdmissionService(db).evaluate({ tenantId: TENANT, preparedJobId: JOB }))
        .toMatchObject({ admitted: false, reason })
    } finally { vi.unstubAllEnvs() }
  })
})
