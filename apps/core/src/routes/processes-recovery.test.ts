import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

const originalRuntimeEnvironment = vi.hoisted(() => {
  const previous = process.env.SARA_RUNTIME_ENVIRONMENT
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  return previous
})

afterAll(() => {
  if (originalRuntimeEnvironment === undefined) delete process.env.SARA_RUNTIME_ENVIRONMENT
  else process.env.SARA_RUNTIME_ENVIRONMENT = originalRuntimeEnvironment
})

type EmailRecoveryMockInput = {
  laneId: string
  tenantId?: string | null
  allowAllTenants?: boolean
  limit?: number
  staleAfterMinutes?: number
  dryRun?: boolean
}

type AssetRecoveryMockInput = {
  tenantId?: string | null
  allowAllTenants?: boolean
  limit?: number
  staleRunningMinutes?: number
  force?: boolean
}

type ObjectRecoveryMockInput = {
  tenantId?: string | null
  allowAllTenants?: boolean
  limit?: number
  force?: boolean
}

const serviceMocks = vi.hoisted(() => ({
  retryFailedRelationJobs: vi.fn(async (input: { tenantId: string; jobIds: string[] }) => ({
    scheduled_job_ids: input.jobIds.slice(0, 1),
    refused: input.jobIds.slice(1).map((job_id) => ({ job_id, reason: 'not_retryable' })),
  })),
  inspectStaleActiveJob: vi.fn(async () => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    action: 'inspect_stale_active_job',
    dry_run: true,
    would_mutate: false,
    approval_required: true,
    target: { queue_name: 'queue.heartbeat.email_enrich' },
    evidence: { active_job_found: false },
    expected_mutation: null,
    stop_conditions: ['No apply endpoint exists.'],
    warnings: [],
  })),
  inspectStaleEmailLane: vi.fn(async () => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    action: 'inspect_stale_email_lane',
    dry_run: true,
    would_mutate: false,
    approval_required: true,
    target: { lane_id: 'email.enrich', tenant_id: null },
    evidence: {
      lane_id: 'email.enrich',
      stale_processing_count: 2,
      sample: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
    },
    expected_mutation: null,
    stop_conditions: ['No apply endpoint exists.'],
    warnings: ['read-only'],
  })),
  recoverStaleEmailProcessingLeases: vi.fn(async (input: EmailRecoveryMockInput) => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    action: 'recover_stale_email_processing_leases',
    dry_run: input.dryRun !== false,
    would_mutate: input.dryRun !== false,
    applied: input.dryRun === false,
    approval_required: input.dryRun !== false,
    target: {
      lane_id: input.laneId,
      tenant_id: input.tenantId ?? null,
      allow_all_tenants: input.allowAllTenants === true,
      tenant_scope: input.tenantId
        ? 'single_tenant'
        : input.allowAllTenants
          ? 'all_tenants'
          : 'rejected_unbounded',
      limit: input.limit ?? 10,
      stale_after_minutes: input.staleAfterMinutes ?? 15,
    },
    evidence: {
      lane_id: input.laneId,
      stale_processing_count: 1,
      recovered_count: input.dryRun === false ? 1 : 0,
    },
    expected_mutation: input.dryRun === false ? null : 'Would recover stale leases.',
    stop_conditions: ['bounded recovery only'],
    warnings: [],
  })),
  releaseExpiredLease: vi.fn(async () => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    action: 'release_expired_lease',
    dry_run: true,
    would_mutate: false,
    approval_required: true,
    target: { lane_id: 'email.enrich', object_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    evidence: { lease_expired: true },
    expected_mutation: 'Would clear lease fields in a separate approved operator action.',
    stop_conditions: ['No apply endpoint exists.'],
    warnings: ['manual_review'],
  })),
  retryFailedDownstreamJob: vi.fn(async () => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    action: 'retry_failed_downstream_job',
    dry_run: true,
    would_mutate: false,
    approval_required: true,
    target: { lane_id: 'email.enrich' },
    evidence: { failed_pipeline_run_count: 0 },
    expected_mutation: null,
    stop_conditions: ['No apply endpoint exists.'],
    warnings: [],
  })),
  dryRunStaleAssetProcessingJobs: vi.fn(async (input: AssetRecoveryMockInput) => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    mode: 'dry_run',
    dry_run: true,
    resource: 'asset_processing_jobs',
    tenant_id: input.tenantId ?? null,
    tenant_scope: input.tenantId
      ? 'single_tenant'
      : input.allowAllTenants
        ? 'all_tenants'
        : 'rejected_unbounded',
    limit: input.limit ?? 50,
    stale_running_minutes: input.staleRunningMinutes ?? 30,
    stale_cutoff: '2026-05-18T11:30:00.000Z',
    candidate_count: 1,
    applied: 0,
    would_mutate: true,
    approval_required: true,
    retryable_jobs: 1,
    dead_letter_jobs: 0,
    candidates: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
    evidence: { resource: 'asset_processing_jobs', candidate_count: 1 },
    warnings: [],
    stop_conditions: ['bounded recovery only'],
  })),
  applyStaleAssetProcessingJobs: vi.fn(async (input: AssetRecoveryMockInput) => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    mode: 'apply',
    dry_run: false,
    resource: 'asset_processing_jobs',
    tenant_id: input.tenantId ?? null,
    tenant_scope: input.tenantId
      ? 'single_tenant'
      : input.allowAllTenants
        ? 'all_tenants'
        : 'rejected_unbounded',
    limit: input.limit ?? 50,
    stale_running_minutes: input.staleRunningMinutes ?? 30,
    stale_cutoff: '2026-05-18T11:30:00.000Z',
    candidate_count: 1,
    applied: 1,
    would_mutate: false,
    approval_required: false,
    retryable_jobs: 1,
    dead_letter_jobs: 0,
    candidates: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
    evidence: { resource: 'asset_processing_jobs', applied: 1 },
    warnings: [],
    stop_conditions: ['bounded recovery only'],
    force_seen: input.force === true,
  })),
  dryRunExpiredObjectEnrichmentJobs: vi.fn(async (input: ObjectRecoveryMockInput) => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    mode: 'dry_run',
    dry_run: true,
    resource: 'object_enrichment_job',
    tenant_id: input.tenantId ?? null,
    tenant_scope: input.tenantId
      ? 'single_tenant'
      : input.allowAllTenants
        ? 'all_tenants'
        : 'rejected_unbounded',
    limit: input.limit ?? 50,
    candidate_count: 1,
    applied: 0,
    would_mutate: true,
    approval_required: true,
    requeued_jobs: 1,
    failed_jobs: 0,
    candidates: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
    evidence: { resource: 'object_enrichment_job', candidate_count: 1 },
    warnings: [],
    stop_conditions: ['bounded recovery only'],
  })),
  applyExpiredObjectEnrichmentJobs: vi.fn(async (input: ObjectRecoveryMockInput) => ({
    generated_at: '2026-05-18T12:00:00.000Z',
    mode: 'apply',
    dry_run: false,
    resource: 'object_enrichment_job',
    tenant_id: input.tenantId ?? null,
    tenant_scope: input.tenantId
      ? 'single_tenant'
      : input.allowAllTenants
        ? 'all_tenants'
        : 'rejected_unbounded',
    limit: input.limit ?? 50,
    candidate_count: 1,
    applied: 1,
    would_mutate: false,
    approval_required: false,
    requeued_jobs: 1,
    failed_jobs: 0,
    candidates: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
    evidence: { resource: 'object_enrichment_job', applied: 1 },
    warnings: [],
    stop_conditions: ['bounded recovery only'],
    force_seen: input.force === true,
  })),
}))

const {
  inspectStaleActiveJob,
  inspectStaleEmailLane,
  recoverStaleEmailProcessingLeases,
  releaseExpiredLease,
  retryFailedDownstreamJob,
  dryRunStaleAssetProcessingJobs,
  applyStaleAssetProcessingJobs,
  dryRunExpiredObjectEnrichmentJobs,
  applyExpiredObjectEnrichmentJobs,
} = serviceMocks

vi.mock('../services/ProcessRecoveryDryRunService', () => ({
  processRecoveryDryRunService: {
    inspectStaleActiveJob: serviceMocks.inspectStaleActiveJob,
    inspectStaleEmailLane: serviceMocks.inspectStaleEmailLane,
    recoverStaleEmailProcessingLeases: serviceMocks.recoverStaleEmailProcessingLeases,
    releaseExpiredLease: serviceMocks.releaseExpiredLease,
    retryFailedDownstreamJob: serviceMocks.retryFailedDownstreamJob,
  },
}))

vi.mock('../services/AssetObjectRecoveryService', () => ({
  MAX_ASSET_STALE_RUNNING_MINUTES: 24 * 60,
  MAX_RECOVERY_LIMIT: 500,
  MIN_ASSET_STALE_RUNNING_MINUTES: 5,
  assetObjectRecoveryService: {
    dryRunStaleAssetProcessingJobs: serviceMocks.dryRunStaleAssetProcessingJobs,
    applyStaleAssetProcessingJobs: serviceMocks.applyStaleAssetProcessingJobs,
    dryRunExpiredObjectEnrichmentJobs: serviceMocks.dryRunExpiredObjectEnrichmentJobs,
    applyExpiredObjectEnrichmentJobs: serviceMocks.applyExpiredObjectEnrichmentJobs,
  },
}))

vi.mock('../services/memory/MemoryFirewallService', () => ({
  MemoryFirewallService: class {
    retryFailedRelationJobs = serviceMocks.retryFailedRelationJobs
  },
}))

// Minimal Kysely stand-in: records audit inserts and serves the audit read. Anything else would fail loudly.
const auditDb = vi.hoisted(() => {
  const inserted: Array<{ table: string; values: Record<string, any> }> = []
  const state = { failInsert: false, rows: [] as Array<Record<string, unknown>> }
  const selectChain: Record<string, unknown> = {}
  for (const method of ['select', 'where', 'orderBy', 'limit'])
    selectChain[method] = () => selectChain
  selectChain.execute = async () => state.rows
  const db = {
    insertInto: (table: string) => ({
      values: (values: Record<string, any>) => ({
        execute: async () => {
          if (state.failInsert) throw new Error('insert failed')
          inserted.push({ table, values })
          return []
        },
      }),
    }),
    selectFrom: () => selectChain,
  }
  return { inserted, state, db }
})

vi.mock('../config/database', () => ({ getDatabase: vi.fn(() => auditDb.db) }))

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked. isPlatformAdmin and assertPlatformAdmin stay real, so this
  // route test exercises the same privilege decision production makes -- the previous mock
  // asserted `role === 'platform_admin'`, which is not the rule the product uses.
  const actual = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  return {
    ...actual,
    requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
      const userHeader = request.headers['x-test-user']
      if (userHeader !== '1') {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const tenantId = '11111111-1111-4111-8111-111111111111'
      request.tenantId = tenantId
      request.user = {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'operator@example.invalid',
        tenant_id: tenantId,
        is_platform_admin: request.headers['x-test-platform-admin'] === '1',
        tenant_role: request.headers['x-test-tenant-admin'] === '1' ? 'admin' : 'member',
      }
    },
  }
})

import { processRoutes } from './processes'

async function buildApp() {
  const app = Fastify()
  await app.register(processRoutes)
  return app
}

describe('process recovery dry-run routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    auditDb.inserted.length = 0
    auditDb.state.failInsert = false
    auditDb.state.rows = []
  })

  it('rejects unauthenticated dry-run requests', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/inspect-stale-active-job/dry-run',
      payload: { queue_name: 'queue.heartbeat.email_enrich' },
    })

    expect(response.statusCode).toBe(401)
    expect(inspectStaleActiveJob).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects non-platform operators', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/inspect-stale-active-job/dry-run',
      headers: { 'x-test-user': '1' },
      payload: { queue_name: 'queue.heartbeat.email_enrich' },
    })

    expect(response.statusCode).toBe(403)
    expect(inspectStaleActiveJob).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns read-only stale active job dry-run evidence for platform operators', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/inspect-stale-active-job/dry-run',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { queue_name: 'queue.heartbeat.email_enrich' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      dry_run: true,
      would_mutate: false,
      approval_required: true,
    })
    expect(inspectStaleActiveJob).toHaveBeenCalledWith({
      queueName: 'queue.heartbeat.email_enrich',
      jobId: undefined,
    })
    await app.close()
  })

  it('returns read-only stale email lane dry-run evidence for platform operators', async () => {
    const app = await buildApp()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/inspect-stale-email-lane/dry-run',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { lane_id: 'email.enrich', tenant_id: tenantId, limit: 5 },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      dry_run: true,
      would_mutate: false,
      approval_required: true,
      evidence: {
        stale_processing_count: 2,
      },
    })
    expect(inspectStaleEmailLane).toHaveBeenCalledWith({
      laneId: 'email.enrich',
      tenantId,
      limit: 5,
    })
    await app.close()
  })

  it('dry-runs stale email lease recovery without applying mutations', async () => {
    const app = await buildApp()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/stale-email-processing-leases/dry-run',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: {
        lane_id: 'email.gate',
        tenant_id: tenantId,
        limit: 3,
        stale_after_minutes: 20,
      },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      dry_run: true,
      applied: false,
      would_mutate: true,
      evidence: {
        stale_processing_count: 1,
      },
      stop_conditions: ['bounded recovery only'],
    })
    expect(recoverStaleEmailProcessingLeases).toHaveBeenCalledWith({
      laneId: 'email.gate',
      tenantId,
      allowAllTenants: false,
      limit: 3,
      staleAfterMinutes: 20,
      dryRun: true,
      force: false,
    })
    await app.close()
  })

  it('requires force before applying stale email lease recovery', async () => {
    const app = await buildApp()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/stale-email-processing-leases/apply',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { lane_id: 'email.enrich', tenant_id: tenantId },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      dry_run: true,
      applied: false,
      approval_required: true,
      warnings: ['Apply requires force=true; returned dry-run evidence instead.'],
    })
    expect(recoverStaleEmailProcessingLeases).toHaveBeenCalledWith({
      laneId: 'email.enrich',
      tenantId,
      allowAllTenants: false,
      limit: undefined,
      staleAfterMinutes: undefined,
      dryRun: true,
      force: false,
    })
    await app.close()
  })

  it('applies stale email lease recovery only after force approval', async () => {
    const app = await buildApp()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/stale-email-processing-leases/apply',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { lane_id: 'email.enrich', tenant_id: tenantId, force: true },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      dry_run: false,
      applied: true,
      approval_required: false,
      evidence: {
        recovered_count: 1,
      },
    })
    expect(recoverStaleEmailProcessingLeases).toHaveBeenCalledWith({
      laneId: 'email.enrich',
      tenantId,
      allowAllTenants: false,
      limit: undefined,
      staleAfterMinutes: undefined,
      dryRun: false,
      force: true,
    })
    await app.close()
  })

  it('dry-runs stale non-text asset recovery without invoking apply service', async () => {
    const app = await buildApp()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/stale-non-text-asset-processing-jobs/dry-run',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { tenant_id: tenantId, limit: 4, stale_running_minutes: 45 },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      mode: 'dry_run',
      dry_run: true,
      would_mutate: true,
      evidence: {
        resource: 'asset_processing_jobs',
        candidate_count: 1,
      },
      stop_conditions: ['bounded recovery only'],
    })
    expect(dryRunStaleAssetProcessingJobs).toHaveBeenCalledWith({
      tenantId,
      allowAllTenants: false,
      limit: 4,
      staleRunningMinutes: 45,
    })
    expect(applyStaleAssetProcessingJobs).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns dry-run evidence when stale asset apply lacks force', async () => {
    const app = await buildApp()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/stale-non-text-asset-processing-jobs/apply',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { tenant_id: tenantId, limit: 2 },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      mode: 'dry_run',
      dry_run: true,
      approval_required: true,
      warnings: ['Apply requires force=true; returned dry-run evidence instead.'],
    })
    expect(dryRunStaleAssetProcessingJobs).toHaveBeenCalledWith({
      tenantId,
      allowAllTenants: false,
      limit: 2,
      staleRunningMinutes: undefined,
    })
    expect(applyStaleAssetProcessingJobs).not.toHaveBeenCalled()
    await app.close()
  })

  it('invokes stale asset apply service with force after approval', async () => {
    const app = await buildApp()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/stale-non-text-asset-processing-jobs/apply',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { tenant_id: tenantId, limit: 2, force: true },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      mode: 'apply',
      dry_run: false,
      applied: 1,
      approval_required: false,
      force_seen: true,
    })
    expect(applyStaleAssetProcessingJobs).toHaveBeenCalledWith({
      tenantId,
      allowAllTenants: false,
      limit: 2,
      staleRunningMinutes: undefined,
      force: true,
    })
    await app.close()
  })

  it('requires explicit all-tenant confirmation before broad object-enrichment apply', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/expired-object-enrichment-jobs/apply',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { allow_all_tenants: true, force: true },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      mode: 'dry_run',
      dry_run: true,
      tenant_scope: 'all_tenants',
      warnings: [
        'All-tenant apply requires confirmation="RECOVER_EXPIRED_OBJECT_ENRICHMENT_JOBS_ALL_TENANTS"; returned dry-run evidence instead.',
      ],
    })
    expect(dryRunExpiredObjectEnrichmentJobs).toHaveBeenCalledWith({
      tenantId: null,
      allowAllTenants: true,
      limit: undefined,
    })
    expect(applyExpiredObjectEnrichmentJobs).not.toHaveBeenCalled()
    await app.close()
  })

  it('invokes all-tenant object-enrichment apply only with force and confirmation', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/expired-object-enrichment-jobs/apply',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: {
        allow_all_tenants: true,
        force: true,
        confirmation: 'RECOVER_EXPIRED_OBJECT_ENRICHMENT_JOBS_ALL_TENANTS',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      mode: 'apply',
      dry_run: false,
      tenant_scope: 'all_tenants',
      applied: 1,
      force_seen: true,
    })
    expect(applyExpiredObjectEnrichmentJobs).toHaveBeenCalledWith({
      tenantId: null,
      allowAllTenants: true,
      limit: undefined,
      force: true,
    })
    await app.close()
  })

  it('validates expired lease dry-run requests before calling the service', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/release-expired-lease/dry-run',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { lane_id: 'email.enrich', object_id: 'not-a-uuid' },
    })

    expect(response.statusCode).toBe(400)
    expect(releaseExpiredLease).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns read-only expired lease and failed retry dry-run evidence', async () => {
    const app = await buildApp()
    const objectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    const leaseResponse = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/release-expired-lease/dry-run',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { lane_id: 'email.enrich', object_id: objectId },
    })
    const retryResponse = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/retry-failed/downstream/dry-run',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { lane_id: 'email.enrich' },
    })

    expect(leaseResponse.statusCode).toBe(200)
    expect(retryResponse.statusCode).toBe(200)
    expect(leaseResponse.json()).toMatchObject({ dry_run: true, would_mutate: false })
    expect(retryResponse.json()).toMatchObject({ dry_run: true, would_mutate: false })
    expect(releaseExpiredLease).toHaveBeenCalledWith({
      laneId: 'email.enrich',
      tenantId: null,
      objectId,
    })
    expect(retryFailedDownstreamJob).toHaveBeenCalledWith({
      laneId: 'email.enrich',
      tenantId: null,
      objectId: null,
    })
    await app.close()
  })
})

describe('all-tenant recovery audit (24.5)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    auditDb.inserted.length = 0
    auditDb.state.failInsert = false
    auditDb.state.rows = []
  })

  const headers = { 'x-test-user': '1', 'x-test-platform-admin': '1' }
  const operatorId = '22222222-2222-4222-8222-222222222222'
  const operatorTenantId = '11111111-1111-4111-8111-111111111111'
  const routes: Array<{ url: string; payload: Record<string, unknown> }> = [
    {
      url: '/api/processes/recovery/stale-email-processing-leases/dry-run',
      payload: { lane_id: 'email.gate', allow_all_tenants: true },
    },
    {
      url: '/api/processes/recovery/stale-email-processing-leases/apply',
      payload: { lane_id: 'email.gate', allow_all_tenants: true, force: true },
    },
    {
      url: '/api/processes/recovery/stale-non-text-asset-processing-jobs/dry-run',
      payload: { allow_all_tenants: true },
    },
    {
      url: '/api/processes/recovery/stale-non-text-asset-processing-jobs/apply',
      payload: { allow_all_tenants: true, force: true },
    },
    {
      url: '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
      payload: { allow_all_tenants: true },
    },
    {
      url: '/api/processes/recovery/expired-object-enrichment-jobs/apply',
      payload: { allow_all_tenants: true, force: true },
    },
  ]

  it.each(routes)(
    'writes exactly one audit row for $url without confirmation',
    async ({ url, payload }) => {
      const app = await buildApp()
      const response = await app.inject({ method: 'POST', url, headers, payload })

      expect(response.statusCode).toBe(200)
      expect(auditDb.inserted).toHaveLength(1)
      const row = auditDb.inserted[0]!
      expect(row.table).toBe('audit_activity')
      expect(row.values).toMatchObject({
        tenant_id: operatorTenantId,
        actor_type: 'user',
        actor_id: operatorId,
        source: 'process_recovery_route',
        entity_type: 'process_recovery',
        entity_id: url,
        status: 'success',
      })
      expect(row.values.created_at).toBeInstanceOf(Date)
      expect(row.values.detail).toMatchObject({
        route: url,
        method: 'POST',
        dry_run: true,
        confirmation_matched: false,
        parameters: { allow_all_tenants: true },
      })
      // Without the confirmation phrase the apply routes still answer with dry-run evidence.
      expect(response.json().dry_run).toBe(true)
      await app.close()
    }
  )

  it('records a forced, confirmed apply as a non-dry-run row and never stores the confirmation phrase', async () => {
    const app = await buildApp()
    const url = '/api/processes/recovery/expired-object-enrichment-jobs/apply'
    const response = await app.inject({
      method: 'POST',
      url,
      headers,
      payload: {
        allow_all_tenants: true,
        force: true,
        confirmation: 'RECOVER_EXPIRED_OBJECT_ENRICHMENT_JOBS_ALL_TENANTS',
        limit: 7,
      },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ mode: 'apply', applied: 1 })
    expect(auditDb.inserted).toHaveLength(1)
    const detail = auditDb.inserted[0]!.values.detail
    expect(detail).toMatchObject({
      dry_run: false,
      force: true,
      confirmation_matched: true,
      outcome: 'success',
      parameters: { allow_all_tenants: true, force: true, limit: 7 },
    })
    expect(JSON.stringify(auditDb.inserted[0]!.values)).not.toContain('RECOVER_EXPIRED')
    await app.close()
  })

  it('marks the guard fallback as a dry run and keeps the guard answer unchanged', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/expired-object-enrichment-jobs/apply',
      headers,
      payload: { allow_all_tenants: true, force: true },
    })

    expect(response.json()).toMatchObject({
      mode: 'dry_run',
      warnings: [
        'All-tenant apply requires confirmation="RECOVER_EXPIRED_OBJECT_ENRICHMENT_JOBS_ALL_TENANTS"; returned dry-run evidence instead.',
      ],
    })
    expect(applyExpiredObjectEnrichmentJobs).not.toHaveBeenCalled()
    expect(auditDb.inserted).toHaveLength(1)
    expect(auditDb.inserted[0]!.values.detail).toMatchObject({
      dry_run: true,
      force: true,
      confirmation_matched: false,
      outcome: 'guard_blocked_dry_run',
    })
    await app.close()
  })

  it('writes no row for single-tenant calls', async () => {
    const app = await buildApp()
    for (const url of [
      '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
      '/api/processes/recovery/stale-non-text-asset-processing-jobs/dry-run',
    ]) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers,
        payload: { tenant_id: operatorTenantId },
      })
      expect(response.statusCode).toBe(200)
    }
    expect(auditDb.inserted).toHaveLength(0)
    await app.close()
  })

  it('lists the affected tenant ids found in the recovery result, once each', async () => {
    const tenantA = 'aaaaaaaa-0000-4000-8000-00000000000a'
    const tenantB = 'bbbbbbbb-0000-4000-8000-00000000000b'
    dryRunExpiredObjectEnrichmentJobs.mockResolvedValueOnce({
      generated_at: '2026-05-18T12:00:00.000Z',
      candidates: [
        { id: '1', tenant_id: tenantB },
        { id: '2', tenant_id: tenantA },
        { id: '3', tenant_id: tenantB },
      ],
      warnings: [],
    } as never)
    const app = await buildApp()
    await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
      headers,
      payload: { allow_all_tenants: true },
    })

    expect(auditDb.inserted).toHaveLength(1)
    expect(auditDb.inserted[0]!.values.detail).toMatchObject({
      affected_tenant_ids: [tenantA, tenantB],
      affected_tenant_count: 2,
    })
    await app.close()
  })

  it('records a failed service call as one failed row and still surfaces the error', async () => {
    dryRunStaleAssetProcessingJobs.mockRejectedValueOnce(new TypeError('boom'))
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/stale-non-text-asset-processing-jobs/dry-run',
      headers,
      payload: { allow_all_tenants: true },
    })

    expect(response.statusCode).toBe(500)
    expect(auditDb.inserted).toHaveLength(1)
    expect(auditDb.inserted[0]!.values.status).toBe('failed')
    expect(auditDb.inserted[0]!.values.detail).toMatchObject({
      outcome: 'error',
      error_code: 'TypeError',
    })
    await app.close()
  })

  it('answers as before, plus one warning, when the audit row cannot be written', async () => {
    auditDb.state.failInsert = true
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
      headers,
      payload: { allow_all_tenants: true },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().warnings).toEqual([
      'Audit row for this all-tenant recovery call could not be written.',
    ])
    expect(errorLog).toHaveBeenCalled()
    errorLog.mockRestore()
    await app.close()
  })

  it('serves the audit rows for the Verlauf read to platform operators only', async () => {
    auditDb.state.rows = [
      {
        id: 'cccccccc-0000-4000-8000-00000000000c',
        created_at: new Date('2026-10-25T01:00:00.000Z'),
        actor_id: operatorId,
        status: 'success',
        entity_id: '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
        detail: { dry_run: true, affected_tenant_ids: [] },
      },
    ]
    const app = await buildApp()
    const denied = await app.inject({
      method: 'GET',
      url: '/api/processes/recovery/audit',
      headers: { 'x-test-user': '1' },
    })
    expect(denied.statusCode).toBe(403)

    const response = await app.inject({
      method: 'GET',
      url: '/api/processes/recovery/audit?limit=5',
      headers,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().entries).toEqual([
      {
        id: 'cccccccc-0000-4000-8000-00000000000c',
        created_at: '2026-10-25T01:00:00.000Z',
        actor_id: operatorId,
        status: 'success',
        route: '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
        detail: { dry_run: true, affected_tenant_ids: [] },
      },
    ])
    const invalid = await app.inject({
      method: 'GET',
      url: '/api/processes/recovery/audit?limit=0',
      headers,
    })
    expect(invalid.statusCode).toBe(400)
    await app.close()
  })
})

describe('bounded memory firewall relation retry route', () => {
  const url = '/api/processes/recovery/memory-firewall/retry-failed'
  const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const refusedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const operatorHeaders = { 'x-test-user': '1', 'x-test-platform-admin': '1' }

  beforeEach(() => vi.clearAllMocks())

  it('rejects unauthenticated callers before scheduling', async () => {
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url, payload: { job_ids: [jobId] } })
    expect(response.statusCode).toBe(401)
    expect(serviceMocks.retryFailedRelationJobs).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([{}, { 'x-test-tenant-admin': '1' }])(
    'rejects non-platform callers, including tenant administrators (%j)',
    async (headers) => {
      const app = await buildApp()
      const response = await app.inject({
        method: 'POST',
        url,
        headers: { 'x-test-user': '1', ...headers },
        payload: { job_ids: [jobId] },
      })
      expect(response.statusCode).toBe(403)
      expect(serviceMocks.retryFailedRelationJobs).not.toHaveBeenCalled()
      await app.close()
    }
  )

  it('uses the authenticated tenant and returns every scheduled or refused job for a platform operator', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url,
      headers: operatorHeaders,
      payload: { job_ids: [jobId, refusedId] },
    })
    expect(response.statusCode).toBe(200)
    expect(serviceMocks.retryFailedRelationJobs).toHaveBeenCalledTimes(1)
    expect(serviceMocks.retryFailedRelationJobs).toHaveBeenCalledWith({
      tenantId: '11111111-1111-4111-8111-111111111111',
      jobIds: [jobId, refusedId],
    })
    expect(response.json()).toEqual({
      scheduled_job_ids: [jobId],
      refused: [{ job_id: refusedId, reason: 'not_retryable' }],
    })
    await app.close()
  })

  it.each([
    ['empty batch', { job_ids: [] }],
    ['invalid UUID', { job_ids: ['not-a-uuid'] }],
    ['duplicate IDs', { job_ids: [jobId, jobId] }],
    [
      'batch above 500',
      {
        job_ids: Array.from(
          { length: 501 },
          (_, index) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`
        ),
      },
    ],
    [
      'client tenant authority',
      { job_ids: [jobId], tenant_id: '33333333-3333-4333-8333-333333333333' },
    ],
  ])('rejects %s without invoking the retry service', async (_label, payload) => {
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url, headers: operatorHeaders, payload })
    expect(response.statusCode).toBe(400)
    expect(serviceMocks.retryFailedRelationJobs).not.toHaveBeenCalled()
    await app.close()
  })
})
