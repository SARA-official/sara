import Fastify, { type FastifyInstance, type preHandlerHookHandler } from 'fastify'
import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import {
  cleanupAtomicObjectContextFixture,
  requirementRow,
  seedObjectRef,
} from '../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures'
import { createSemanticSourceCoverageService } from '../services/semantic-memory/admission/SemanticSourceCoverageService'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import {
  settingsSemanticMemoryRoutes,
  type SettingsSemanticMemoryRouteService,
} from './settings-semantic-memory'

/**
 * The source-status surface with the requirement aggregate reading a real database.
 *
 * Two things only a live read can settle: that the bounded per-tenant aggregate SQL executes at
 * all, and that what reaches the client is still nothing but coverage state. C4-2 (KNO-003,
 * KNO-004) makes the second point a hard boundary — no counts, no identifiers, no source content —
 * so the leak assertion pins the exact response key set rather than checking a sample of fields.
 */

const STATUS_PATH = '/api/settings/semantic-memory/source-status'
const REQUIREMENT_LIMITATIONS = [
  'REQUIREMENT_WORK_OPEN',
  'REQUIREMENT_WORK_RETRYING',
  'REQUIREMENT_GENERATION_STALE',
  'LEGACY_UNVERSIONED_LINEAGE',
]

const unusedService: SettingsSemanticMemoryRouteService = {
  getEffective: vi.fn(),
  update: vi.fn(),
}

const allowRead: preHandlerHookHandler = async () => {}
/**
 * Skips instead of failing when the isolated integration harness is absent: these suites need the
 * provisioned test database, and the runner is the only place that env exists.
 */
const integration =
  process.env.SARA_INTEGRATION_TESTS === '1' && process.env.SARA_TEST_ADMIN_DATABASE_URL
    ? describe.sequential
    : describe.skip

integration('Semantic Memory source status with a live requirement aggregate', () => {
  let db: Kysely<Database>
  let tenantId: string
  let objectRefId: string
  let sourceHash: string
  let fastify: FastifyInstance

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
    const seeded = await seedObjectRef(db, { tenantId })
    objectRefId = seeded.objectRefId
    sourceHash = seeded.sourceHash

    // The onRequest hook inside buildServer stands in for the auth middleware that establishes
    // verified tenant context.
    fastify = await buildServer(db)
  })

  afterEach(async () => {
    await fastify.close()
    await cleanupAtomicObjectContextFixture(db, tenantId)
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  async function seedRequirements(): Promise<void> {
    await db
      .insertInto('prepared_object_requirement')
      .values([
        requirementRow(
          { tenantId, objectRefId, sourceHash },
          { requirement_key: 'text', state: 'running', readiness_status: 'preparing' }
        ),
        requirementRow(
          { tenantId, objectRefId, sourceHash },
          {
            requirement_key: 'chunks',
            state: 'retry_scheduled',
            retry_status: 'scheduled',
            readiness_status: 'preparing',
          }
        ),
        requirementRow(
          { tenantId, objectRefId, sourceHash },
          { requirement_key: 'embeddings', state: 'stale', freshness_status: 'stale' }
        ),
        requirementRow(
          { tenantId, objectRefId, sourceHash },
          { requirement_key: 'atomic_units', source_version: null }
        ),
      ])
      .execute()
  }

  it('folds live requirement work into the content-safe snapshot', async () => {
    await seedRequirements()

    const response = await fastify.inject({ method: 'GET', url: STATUS_PATH })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.force_partial).toBe(true)
    expect(body.stale).toBe(true)
    expect(body.limitations).toEqual(expect.arrayContaining(REQUIREMENT_LIMITATIONS))
    expect(response.headers['cache-control']).toBe('private, no-store')
  })

  it('exposes coverage state only, never counts, identifiers, or source content', async () => {
    await seedRequirements()

    const response = await fastify.inject({ method: 'GET', url: STATUS_PATH })
    const body = response.json()

    // The whole contract: three keys, and nothing that could carry tenant data outward.
    expect(Object.keys(body).sort()).toEqual(['force_partial', 'limitations', 'stale'])
    for (const limitation of body.limitations) {
      // Codes only: a digit anywhere would mean a count reached the client.
      expect(limitation).toMatch(/^[A-Z][A-Z_]*$/)
    }
    const serialized = response.body
    expect(serialized).not.toContain(tenantId)
    expect(serialized).not.toContain(objectRefId)
    expect(serialized).not.toContain(sourceHash)
    expect(serialized).not.toMatch(/[0-9]/)
  })

  it('reports no requirement limitation for a tenant whose current work is settled', async () => {
    await db
      .insertInto('prepared_object_requirement')
      .values([
        requirementRow({ tenantId, objectRefId, sourceHash }, { requirement_key: 'text' }),
        requirementRow({ tenantId, objectRefId, sourceHash }, { requirement_key: 'chunks' }),
      ])
      .execute()

    const response = await fastify.inject({ method: 'GET', url: STATUS_PATH })
    const body = response.json()

    for (const limitation of REQUIREMENT_LIMITATIONS) {
      expect(body.limitations).not.toContain(limitation)
    }
  })

  it('ignores superseded generations and other tenants requirement work', async () => {
    await db
      .insertInto('prepared_object_requirement')
      .values(
        requirementRow(
          { tenantId, objectRefId, sourceHash },
          {
            requirement_key: 'text',
            generation_number: 1,
            is_current: false,
            state: 'running',
            superseded_at: new Date(),
          }
        )
      )
      .execute()
    const otherTenantId = id()
    await ensureTenant(db, otherTenantId)
    try {
      const other = await seedObjectRef(db, { tenantId: otherTenantId })
      await db
        .insertInto('prepared_object_requirement')
        .values(
          requirementRow(
            {
              tenantId: otherTenantId,
              objectRefId: other.objectRefId,
              sourceHash: other.sourceHash,
            },
            { requirement_key: 'text', state: 'running' }
          )
        )
        .execute()

      const body = (await fastify.inject({ method: 'GET', url: STATUS_PATH })).json()

      expect(body.limitations).not.toContain('REQUIREMENT_WORK_OPEN')
    } finally {
      await cleanupAtomicObjectContextFixture(db, otherTenantId)
      await cleanupTenant(db, otherTenantId)
    }
  })

  it('degrades truthfully instead of failing when only the requirement aggregate breaks', async () => {
    await seedRequirements()
    const degraded = await buildServer(withBrokenRequirementAggregate(db))

    const response = await degraded.inject({ method: 'GET', url: STATUS_PATH })
    const body = response.json()

    // An aggregate that cannot be read is a coverage limitation, not an outage: the checkpoint
    // half of the snapshot is still truthful, so the surface answers with it and says what it
    // could not measure.
    expect(response.statusCode).toBe(200)
    expect(body.force_partial).toBe(true)
    expect(body.limitations).toContain('REQUIREMENT_AGGREGATE_UNAVAILABLE')
    for (const limitation of REQUIREMENT_LIMITATIONS) {
      expect(body.limitations).not.toContain(limitation)
    }
    expect(Object.keys(body).sort()).toEqual(['force_partial', 'limitations', 'stale'])
    await degraded.close()
  })

  it('fails closed rather than answering complete when the checkpoint read breaks', async () => {
    const closed = createTestDb()
    // Kysely initialises its driver lazily, so destroying an unused handle leaves the pool open
    // and nothing actually breaks. One real query forces initialisation first.
    await closed.selectFrom('tenant').select('id').limit(1).execute()
    await closed.destroy()
    const broken = await buildServer(closed)

    const response = await broken.inject({ method: 'GET', url: STATUS_PATH })

    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ code: 'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE' })
    await broken.close()
  })

  async function buildServer(coverageDb: Kysely<Database>): Promise<FastifyInstance> {
    const server = Fastify()
    server.addHook('onRequest', async (request) => {
      request.tenantId = tenantId
    })
    await server.register(settingsSemanticMemoryRoutes, {
      service: unusedService,
      coverage: {
        readTenant: (input) => createSemanticSourceCoverageService(coverageDb).readTenant(input),
      },
      readGuard: allowRead,
      mutationGuard: allowRead,
      canManage: () => false,
    })
    return server
  }
})

/**
 * Breaks exactly one of the coverage service's reads while everything else stays live, so the
 * aggregate-failure path is exercised through the real service and the real checkpoint SQL rather
 * than through a hand-built repository that could encode a rule the product does not have.
 */
function withBrokenRequirementAggregate(db: Kysely<Database>): Kysely<Database> {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'selectFrom') return Reflect.get(target, property, receiver)
      return (table: string) => {
        if (table === 'prepared_object_requirement') {
          throw new Error('requirement aggregate read unavailable')
        }
        return (target as Kysely<Database>).selectFrom(table as never)
      }
    },
  })
}
