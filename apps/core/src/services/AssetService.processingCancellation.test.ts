import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { AssetService } from './AssetService'

vi.mock('../config/env', () => ({ env: {} }))

const TENANT = '00000000-0000-4000-8000-0000000000a1'
const OTHER_TENANT = '00000000-0000-4000-8000-0000000000a2'
const OWNER = '00000000-0000-4000-8000-0000000000a3'
const OTHER_USER = '00000000-0000-4000-8000-0000000000a4'
const JOB = '00000000-0000-4000-8000-0000000000a5'
const ASSET = '00000000-0000-4000-8000-0000000000a6'
const VERSION = '00000000-0000-4000-8000-0000000000a7'
const CANCEL_CODE = 'ASSET_JOB_CANCELLED_BY_USER'

function scriptedDb() {
  const queries: CompiledQuery[] = []
  const state = {
    status: 'pending',
    attempts: 1,
    maxAttempts: 5,
    lastError: null as unknown,
    auditCount: 0,
  }
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const normalized = query.sql.toLowerCase()
        if (normalized.includes('from "asset_processing_jobs" as "job"')) {
          const parameters = query.parameters
          const ownerFiltered = normalized.includes('"asset"."owner_id" =')
          const canRead =
            parameters.includes(JOB) &&
            parameters.includes(TENANT) &&
            (!ownerFiltered || parameters.includes(OWNER))
          return {
            rows: canRead
              ? [
                  {
                    id: JOB,
                    tenant_id: TENANT,
                    asset_id: ASSET,
                    asset_version_id: VERSION,
                    prepared_job_id: null,
                    job_type: 'text_extract',
                    status: state.status,
                    attempts: state.attempts,
                    max_attempts: state.maxAttempts,
                    last_error: state.lastError,
                    owner_id: OWNER,
                  },
                ]
              : [],
          }
        }
        if (normalized.includes('from "asset_processing_jobs"')) {
          if (normalized.includes('"status" =') && state.status !== 'running') return { rows: [] }
          return { rows: [{ last_error: state.lastError }] }
        }
        if (normalized.startsWith('update "asset_processing_jobs"')) {
          state.status = 'failed'
          state.attempts = state.maxAttempts
          state.lastError = { code: CANCEL_CODE }
          return { rows: [{ prepared_job_id: null }] }
        }
        if (normalized.startsWith('insert into "asset_audit_log"')) {
          state.auditCount += 1
          return { rows: [] }
        }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries, state }
}

describe('AssetService.cancelTextExtractionJob', () => {
  it('terminalizes a tenant-owned text/OCR job, audits the actor and is idempotent', async () => {
    const { db, queries, state } = scriptedDb()
    const service = new AssetService(db)

    await expect(
      service.cancelTextExtractionJob({
        tenantId: TENANT,
        jobId: JOB,
        actorId: OWNER,
        allowTenantAdmin: false,
      })
    ).resolves.toEqual({ status: 'cancelled' })

    expect(state).toMatchObject({
      status: 'failed',
      attempts: 5,
      lastError: { code: CANCEL_CODE },
      auditCount: 1,
    })
    const select = queries.find((query) =>
      query.sql.toLowerCase().includes('from "asset_processing_jobs" as "job"')
    )
    expect(select?.sql).toContain('"job"."tenant_id" =')
    expect(select?.sql).toContain('"asset"."owner_id" =')
    const audit = queries.find((query) =>
      query.sql.toLowerCase().startsWith('insert into "asset_audit_log"')
    )
    expect(audit?.parameters).toContain(OWNER)
    expect(JSON.stringify(audit?.parameters)).toContain(CANCEL_CODE)

    await expect(
      service.cancelTextExtractionJob({
        tenantId: TENANT,
        jobId: JOB,
        actorId: OWNER,
        allowTenantAdmin: false,
      })
    ).resolves.toEqual({ status: 'already_cancelled' })
    expect(state.auditCount).toBe(1)
  })

  it.each([
    ['foreign tenant', OTHER_TENANT, OWNER],
    ['non-owner actor', TENANT, OTHER_USER],
  ])('denies %s rows without updating or auditing', async (_label, tenantId, actorId) => {
    const { db, queries, state } = scriptedDb()
    const service = new AssetService(db)

    await expect(
      service.cancelTextExtractionJob({ tenantId, jobId: JOB, actorId, allowTenantAdmin: false })
    ).resolves.toEqual({ status: 'not_found' })

    expect(state).toMatchObject({ status: 'pending', attempts: 1, auditCount: 0 })
    expect(
      queries.some((query) => query.sql.toLowerCase().startsWith('update "asset_processing_jobs"'))
    ).toBe(false)
    expect(
      queries.some((query) => query.sql.toLowerCase().startsWith('insert into "asset_audit_log"'))
    ).toBe(false)
  })

  it('allows same-tenant tenant admins and audits both the actor and target owner', async () => {
    const { db, queries, state } = scriptedDb()
    const service = new AssetService(db)

    await expect(
      service.cancelTextExtractionJob({
        tenantId: TENANT,
        jobId: JOB,
        actorId: OTHER_USER,
        allowTenantAdmin: true,
      })
    ).resolves.toEqual({ status: 'cancelled' })

    const select = queries.find((query) =>
      query.sql.toLowerCase().includes('from "asset_processing_jobs" as "job"')
    )
    expect(select?.sql).toContain('"job"."tenant_id" =')
    expect(select?.sql).not.toContain('"asset"."owner_id" =')
    const audit = queries.find((query) =>
      query.sql.toLowerCase().startsWith('insert into "asset_audit_log"')
    )
    expect(audit?.parameters).toContain(OTHER_USER)
    expect(JSON.stringify(audit?.parameters)).toContain(OWNER)
    expect(JSON.stringify(audit?.parameters)).toContain(CANCEL_CODE)
    expect(state.auditCount).toBe(1)
  })

  it('still denies tenant admins for a different tenant', async () => {
    const { db, queries, state } = scriptedDb()
    const service = new AssetService(db)

    await expect(
      service.cancelTextExtractionJob({
        tenantId: OTHER_TENANT,
        jobId: JOB,
        actorId: OTHER_USER,
        allowTenantAdmin: true,
      })
    ).resolves.toEqual({ status: 'not_found' })

    const select = queries.find((query) =>
      query.sql.toLowerCase().includes('from "asset_processing_jobs" as "job"')
    )
    expect(select?.sql).toContain('"job"."tenant_id" =')
    expect(state).toMatchObject({ status: 'pending', attempts: 1, auditCount: 0 })
  })

  it('lets an in-flight worker observe the cancellation sentinel without rewriting the job', async () => {
    const { db, queries, state } = scriptedDb()
    state.status = 'failed'
    state.attempts = state.maxAttempts
    state.lastError = { code: CANCEL_CODE }
    const service = new AssetService(db)

    await expect(
      service.processClaimedJob({
        tenantId: TENANT,
        jobId: JOB,
        workerId: 'asset-worker-1',
      })
    ).resolves.toMatchObject({ status: 'cancelled' })

    expect(
      queries.some((query) => query.sql.toLowerCase().startsWith('update "asset_processing_jobs"'))
    ).toBe(false)
    expect(state).toMatchObject({ status: 'failed', attempts: 5, lastError: { code: CANCEL_CODE } })
  })
})
