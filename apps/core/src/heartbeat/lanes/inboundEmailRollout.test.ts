import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
  type LogEvent,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { DEMO_ASSET_PROCESSING_TENANT_ID } from '../../config/env-loader'
import {
  hashHeartbeatEmailCanaryCohort,
  resolveHeartbeatEmailCanarySnapshot,
  type HeartbeatEmailCanarySnapshot,
  type HeartbeatEmailCanaryStage,
  type HeartbeatEmailCanaryStoredValueV1,
} from '../rollout'
import { EmailEnrichLane } from './emailEnrichLane'
import { EmailGateLane } from './emailGateLane'
import { EmailSpamLane } from './emailSpamLane'
import { FeedMaterializeLane } from './feedMaterializeLane'
import type { LaneModule, LaneModuleOptions } from './types'

const runtimeEnvironmentHarness = vi.hoisted(() => ({
  value: 'dev' as 'production' | 'dev' | 'demo' | undefined,
}))

vi.mock('../../config/runtimeEnvironment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/runtimeEnvironment')>()),
  getCapturedRuntimeEnvironmentIfPresent: () => runtimeEnvironmentHarness.value,
}))

const TARGET_TENANT_ID = '11111111-1111-4111-8111-111111111111'
const LEGACY_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ROLLOUT_ID = '33333333-3333-4333-8333-333333333333'
const COHORT_IDS = ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555']
const SOURCE_CUTOFF = '2026-09-30T12:00:00.000Z'

function hasDateParameter(parameters: unknown[], expected: Date): boolean {
  return parameters.some((value) => value instanceof Date && value.getTime() === expected.getTime())
}

function storedValue(
  stageCeiling: HeartbeatEmailCanaryStage = 'feed',
  targetTenantId = TARGET_TENANT_ID
): HeartbeatEmailCanaryStoredValueV1 {
  return {
    version: 1,
    rollout_id: ROLLOUT_ID,
    status: 'active',
    target_tenant_id: targetTenantId,
    selection_policy: 'newest_spam_pending_v1',
    message_ids: [...COHORT_IDS],
    cohort_hash: hashHeartbeatEmailCanaryCohort(COHORT_IDS),
    stage_ceiling: stageCeiling,
    prepared_at: '2026-08-23T20:00:00.000Z',
    activated_at: '2026-08-23T20:01:00.000Z',
    expires_at: '2026-08-23T22:00:00.000Z',
    killed_at: null,
    operation_history: [
      {
        operation_id: ROLLOUT_ID,
        request_hash: `sha256:${'a'.repeat(64)}`,
        operation: 'prepare',
        applied_revision: 1,
        applied_at: '2026-08-23T20:00:00.000Z',
      },
    ],
  }
}

function snapshot(
  stageCeiling: HeartbeatEmailCanaryStage = 'feed',
  targetTenantId = TARGET_TENANT_ID
): HeartbeatEmailCanarySnapshot {
  return resolveHeartbeatEmailCanarySnapshot(
    {
      value: storedValue(stageCeiling, targetTenantId),
      revision: 4,
      updatedAt: '2026-08-23T20:02:00.000Z',
    },
    new Date('2026-08-23T20:30:00.000Z')
  )
}

function invalidSnapshotWithoutTarget(): HeartbeatEmailCanarySnapshot {
  return resolveHeartbeatEmailCanarySnapshot(
    {
      value: { version: 1, target_tenant_id: 'not-a-uuid', message_ids: COHORT_IDS },
      revision: 9,
      updatedAt: '2026-08-23T20:02:00.000Z',
    },
    new Date('2026-08-23T20:30:00.000Z')
  )
}

function captureLane(
  lane: LaneModule,
  emailCanarySnapshot: HeartbeatEmailCanarySnapshot
): {
  db: Kysely<Database>
  options: LaneModuleOptions
  queries: Array<Extract<LogEvent, { level: 'query' }>>
} {
  const queries: Array<Extract<LogEvent, { level: 'query' }>> = []
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  const db = new Kysely<Database>({
    dialect,
    log(event) {
      if (event.level === 'query') queries.push(event)
    },
  })
  return {
    db,
    options: {
      db,
      queue: {} as never,
      worker_id: 'canary-sql-worker',
      batch_size: 5,
      lease_duration_seconds: 120,
      email_canary_snapshot: emailCanarySnapshot,
    },
    queries,
  }
}

function controlledLanes(): Array<{ label: string; lane: LaneModule; queryCount: number }> {
  return [
    // 1 -> 2 when the spam lane gained its abandoned-lease sweep. The invariant this suite pins is
    // that EVERY query a lane compiles carries the cohort fence before its LIMIT; the count is the
    // completeness anchor that stops a newly added query from escaping the loop unnoticed. Raising
    // it is required when a lane legitimately grows a query — lowering the assertion to a range,
    // or dropping it, would remove exactly the protection it exists for.
    { label: 'spam', lane: new EmailSpamLane(), queryCount: 2 },
    { label: 'gate', lane: new EmailGateLane(), queryCount: 4 },
    { label: 'enrich', lane: new EmailEnrichLane(), queryCount: 1 },
    { label: 'feed', lane: new FeedMaterializeLane(), queryCount: 1 },
  ]
}

// Exercise independent jobs as well as fast arrivals: splitting dispatch must retain every fence.
async function discoverAllPaths(lane: LaneModule, options: LaneModuleOptions) {
  const result = await lane.discover(options)
  if (lane instanceof EmailGateLane) {
    // Retry discovery pre-checks the two small result tables first (no message data) and only
    // then compiles the fenced email_message query. DummyDriver returns no rows, so execute that
    // fenced query directly with a stand-in candidate to keep asserting its fences.
    await lane.buildDiscoveryQuery(options, true, undefined, [
      { tenant_id: 'retry-candidate-tenant', email_id: 'retry-candidate-message' },
    ])?.execute()
    await lane.recover(options)
  }
  return result
}

describe('COM-007 inbound-email discovery SQL fence', () => {
  const originalAllowlist = process.env.HEARTBEAT_TENANT_ALLOWLIST
  const originalAllowAll = process.env.HEARTBEAT_ALLOW_ALL_TENANTS
  const originalSourceCutoff = process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  const originalAssetTenantIds = process.env.SARA_ASSET_PROCESSING_TENANT_IDS
  const originalAssetScopeRequired = process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED

  beforeEach(() => {
    runtimeEnvironmentHarness.value = 'dev'
    delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
    delete process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    delete process.env.SARA_ASSET_PROCESSING_TENANT_IDS
    delete process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED
  })

  afterEach(() => {
    if (originalAllowlist === undefined) delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    else process.env.HEARTBEAT_TENANT_ALLOWLIST = originalAllowlist
    if (originalAllowAll === undefined) delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    else process.env.HEARTBEAT_ALLOW_ALL_TENANTS = originalAllowAll
    if (originalSourceCutoff === undefined) delete process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    else process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = originalSourceCutoff
    if (originalAssetTenantIds === undefined) delete process.env.SARA_ASSET_PROCESSING_TENANT_IDS
    else process.env.SARA_ASSET_PROCESSING_TENANT_IDS = originalAssetTenantIds
    if (originalAssetScopeRequired === undefined) {
      delete process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED
    } else {
      process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED = originalAssetScopeRequired
    }
  })

  it('fences every normal and recovery query before LIMIT even when legacy discovery allows all', async () => {
    for (const { label, lane, queryCount } of controlledLanes()) {
      const capture = captureLane(lane, snapshot('feed'))
      await discoverAllPaths(lane, capture.options)

      expect(capture.queries, label).toHaveLength(queryCount)
      for (const event of capture.queries) {
        const compiled = event.query
        const sql = compiled.sql.toLowerCase()
        const limitIndex = sql.lastIndexOf('limit')
        expect(limitIndex, label).toBeGreaterThanOrEqual(0)
        for (const cohortPredicateFragment of ['"tenant_id" !=', '"tenant_id" =', '"id" in']) {
          const predicateIndex = sql.indexOf(cohortPredicateFragment)
          expect(predicateIndex, `${label}:${cohortPredicateFragment}`).toBeGreaterThanOrEqual(0)
          expect(predicateIndex, `${label}:${cohortPredicateFragment}`).toBeLessThan(limitIndex)
        }
        expect(compiled.parameters, label).toContain(TARGET_TENANT_ID)
        for (const messageId of COHORT_IDS) {
          expect(compiled.parameters, label).toContain(messageId)
        }
      }
      await capture.db.destroy()
    }
  })

  it('keeps the legacy allowlist branch for non-target tenants and admits the exact target cohort independently', async () => {
    delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    process.env.HEARTBEAT_TENANT_ALLOWLIST = LEGACY_TENANT_ID
    const lane = new EmailSpamLane()
    const capture = captureLane(lane, snapshot('spam'))

    await discoverAllPaths(lane, capture.options)

    const compiled = capture.queries[0].query
    expect(compiled.sql).toContain('"tenant_id" in')
    expect(compiled.sql).toContain('"tenant_id" !=')
    expect(compiled.parameters).toEqual(
      expect.arrayContaining([LEGACY_TENANT_ID, TARGET_TENANT_ID, ...COHORT_IDS])
    )
    await capture.db.destroy()
  })

  it('admits an active exact cohort when the generic tenant gate is default-denied', async () => {
    delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    const lane = new EmailSpamLane()
    const capture = captureLane(lane, snapshot('spam'))

    await discoverAllPaths(lane, capture.options)

    // Both queries: normal discovery and the abandoned-lease sweep. Asserting the cohort on every
    // one of them rather than only on queries[0] — a sweep that skipped the cohort fence while
    // discovery kept it would be exactly the hole this suite exists to close.
    expect(capture.queries).toHaveLength(2)
    for (const event of capture.queries) {
      expect(event.query.parameters).toEqual(
        expect.arrayContaining([TARGET_TENANT_ID, ...COHORT_IDS])
      )
    }
    await capture.db.destroy()
  })

  it('blocks the target from gate and both recovery sweeps above the active spam ceiling', async () => {
    const lane = new EmailGateLane()
    const capture = captureLane(lane, snapshot('spam'))

    await discoverAllPaths(lane, capture.options)

    expect(capture.queries).toHaveLength(4)
    for (const event of capture.queries) {
      expect(event.query.sql).toContain('"tenant_id" !=')
      expect(event.query.parameters).toContain(TARGET_TENANT_ID)
      for (const messageId of COHORT_IDS) {
        expect(event.query.parameters).not.toContain(messageId)
      }
    }
    await capture.db.destroy()
  })

  it('blocks every controlled lane without issuing a query when invalid storage has no target', async () => {
    for (const { label, lane } of controlledLanes()) {
      const capture = captureLane(lane, invalidSnapshotWithoutTarget())

      const result = await discoverAllPaths(lane, capture.options)

      expect(result, label).toEqual({ items: [], has_more: false })
      expect(capture.queries, label).toHaveLength(0)
      await capture.db.destroy()
    }
  })

  it('fences Demo normal and recovery queries to the owner and post-cutoff source rows', async () => {
    runtimeEnvironmentHarness.value = 'demo'
    process.env.SARA_ASSET_PROCESSING_TENANT_IDS = DEMO_ASSET_PROCESSING_TENANT_ID
    process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED = 'true'
    process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = SOURCE_CUTOFF

    for (const { label, lane, queryCount } of controlledLanes()) {
      // A canary for another tenant cannot override the independent Demo owner fence.
      const capture = captureLane(lane, snapshot('feed', TARGET_TENANT_ID))
      await discoverAllPaths(lane, capture.options)

      expect(capture.queries, label).toHaveLength(queryCount)
      for (const event of capture.queries) {
        const compiled = event.query
        const sql = compiled.sql.toLowerCase()
        const limitIndex = sql.lastIndexOf('limit')
        const ownerIndex = sql.indexOf('and "tenant_id" =')
        expect(sql, label).toMatch(/\)\s+and "tenant_id" = \$/)
        expect(sql, label).toMatch(/and "ingested_at" > \$/)
        expect(ownerIndex, label).toBeGreaterThanOrEqual(0)
        expect(ownerIndex, label).toBeLessThan(limitIndex)
        expect(sql.indexOf('"ingested_at" >'), label).toBeLessThan(limitIndex)
        expect(compiled.parameters, label).toContain(DEMO_ASSET_PROCESSING_TENANT_ID)
        expect(compiled.parameters, label).toContain(TARGET_TENANT_ID)
        expect(hasDateParameter(compiled.parameters, new Date(SOURCE_CUTOFF)), label).toBe(true)
      }
      await capture.db.destroy()
    }
  })

  it('does not let a Demo canary bypass a default-denied owner Heartbeat gate', async () => {
    runtimeEnvironmentHarness.value = 'demo'
    process.env.SARA_ASSET_PROCESSING_TENANT_IDS = DEMO_ASSET_PROCESSING_TENANT_ID
    process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED = 'true'
    process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = SOURCE_CUTOFF
    delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    process.env.HEARTBEAT_TENANT_ALLOWLIST = LEGACY_TENANT_ID

    for (const { label, lane } of controlledLanes()) {
      const capture = captureLane(lane, snapshot('feed'))
      const result = await discoverAllPaths(lane, capture.options)

      expect(result, label).toEqual({ items: [], has_more: false })
      expect(capture.queries, label).toHaveLength(0)
      await capture.db.destroy()
    }
  })

  it('requires a valid Demo processing cutoff before compiling any lane query', async () => {
    runtimeEnvironmentHarness.value = 'demo'
    process.env.SARA_ASSET_PROCESSING_TENANT_IDS = DEMO_ASSET_PROCESSING_TENANT_ID
    process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED = 'true'
    delete process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC

    for (const { label, lane } of controlledLanes()) {
      const capture = captureLane(lane, snapshot('feed'))

      await expect(discoverAllPaths(lane, capture.options), label).rejects.toThrow(
        /root-managed background processing cutoff/
      )
      expect(capture.queries, label).toHaveLength(0)
      await capture.db.destroy()
    }
  })

  it.each(['production', 'dev'] as const)(
    'preserves %s query behavior when the Demo cutoff and owner binding are present',
    async (runtimeEnvironment) => {
      process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = SOURCE_CUTOFF
      process.env.SARA_ASSET_PROCESSING_TENANT_IDS = ''
      process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED = ''
      runtimeEnvironmentHarness.value = runtimeEnvironment
      const runtimeQueries = new Map<string, Array<{ sql: string; parameters: unknown[] }>>()

      for (const { label, lane, queryCount } of controlledLanes()) {
        const capture = captureLane(lane, snapshot('feed'))
        await discoverAllPaths(lane, capture.options)

        expect(capture.queries, `${runtimeEnvironment}:${label}`).toHaveLength(queryCount)
        runtimeQueries.set(
          label,
          capture.queries.map(({ query }) => ({
            sql: query.sql,
            parameters: query.parameters.map((value) => (value instanceof Date ? '<date>' : value)),
          }))
        )
        for (const event of capture.queries) {
          expect(hasDateParameter(event.query.parameters, new Date(SOURCE_CUTOFF))).toBe(false)
          expect(event.query.sql).not.toContain('and "ingested_at" >')
        }
        await capture.db.destroy()
      }

      runtimeEnvironmentHarness.value = runtimeEnvironment === 'production' ? 'dev' : 'production'
      for (const { label, lane, queryCount } of controlledLanes()) {
        const capture = captureLane(lane, snapshot('feed'))
        await discoverAllPaths(lane, capture.options)

        expect(capture.queries, `${runtimeEnvironment}:${label}:comparison`).toHaveLength(
          queryCount
        )
        expect(
          capture.queries.map(({ query }) => ({
            sql: query.sql,
            parameters: query.parameters.map((value) => (value instanceof Date ? '<date>' : value)),
          })),
          `${runtimeEnvironment}:${label}:App/Dev parity`
        ).toEqual(runtimeQueries.get(label))
        await capture.db.destroy()
      }
    }
  )
})
