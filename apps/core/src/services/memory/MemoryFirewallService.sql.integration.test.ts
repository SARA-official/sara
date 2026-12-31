import { describe, expect, it } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import type { Database } from '../../config/database'
import { MemoryFirewallService } from './MemoryFirewallService'

describe('Memory Firewall scoped SQL', () => {
  it('requeues only explicit failed, resolved, current unique pairs in the authenticated tenant', async () => {
    const statements: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const tenantId = 'tenant-owner'
    const jobs = new Map(
      Array.from({ length: 8 }, (_, i) => [
        String(i + 1),
        {
          id: String(i + 1),
          tenant_id: tenantId,
          candidate_id: String(i + 1),
          candidate_kind: 'relation',
          action: 'promote_relation',
          status: 'failed',
          attempt: 5,
          max_attempts: 5,
        },
      ])
    )
    jobs.get('2')!.tenant_id = 'another-tenant'
    jobs.get('3')!.status = 'running'
    jobs.get('8')!.candidate_kind = 'memory'
    const candidates = new Map(
      Array.from({ length: 8 }, (_, i) => [
        String(i + 1),
        {
          id: String(i + 1),
          source_object_ref_id: `source-${i + 1}`,
          target_object_ref_id: 'target' as string | null,
          relation_type: 'belongs_to',
          source_hash: 'current',
          invalidated_at: null as Date | null,
          candidate_status: 'candidate',
          policy_state: 'auto_accept_eligible',
        },
      ])
    )
    candidates.get('4')!.invalidated_at = new Date()
    candidates.get('5')!.target_object_ref_id = null
    candidates.get('6')!.source_object_ref_id = 'source-1'
    const client = {
      query: async (sql: string, parameters: readonly unknown[] = []) => {
        statements.push({ sql, parameters })
        let rows: unknown[] = []
        if (sql.startsWith('select * from "memory_firewall_job"')) {
          const job = jobs.get(String(parameters[1]))
          rows = job?.tenant_id === parameters[0] ? [job] : []
        } else if (sql.startsWith('select * from "prepared_object_relation_candidate"')) {
          rows = [candidates.get(String(parameters[1]))]
        } else if (sql.startsWith('select "id" from "object_relationship"')) {
          rows = parameters[1] === 'source-7' ? [{ id: 'existing-relation' }] : []
        } else if (sql.startsWith('update "memory_firewall_job"')) {
          const job = [...jobs.values()].find((job) => parameters.includes(job.id))!
          job.status = 'retry_scheduled'
        }
        return {
          command: sql.startsWith('update') ? 'UPDATE' : 'SELECT',
          rowCount: rows.length,
          rows,
        }
      },
      release: () => {},
    }
    const pool = { connect: async () => client, end: async () => {} }
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as any }) })
    const service = new MemoryFirewallService(db)
    const result = await service.retryFailedRelationJobs({ tenantId, jobIds: [...jobs.keys()] })
    expect(result).toEqual({
      scheduled_job_ids: ['1'],
      refused: [
        { job_id: '2', reason: 'NOT_FOUND_OR_NOT_FAILED' },
        { job_id: '3', reason: 'NOT_FOUND_OR_NOT_FAILED' },
        { job_id: '4', reason: 'UNRESOLVED_OR_STALE' },
        { job_id: '5', reason: 'UNRESOLVED_OR_STALE' },
        { job_id: '6', reason: 'DUPLICATE_PAIR' },
        { job_id: '7', reason: 'RELATION_EXISTS' },
        { job_id: '8', reason: 'NOT_RELATION_PROMOTION' },
      ],
    })
    expect(await service.retryFailedRelationJobs({ tenantId, jobIds: ['1'] })).toEqual({
      scheduled_job_ids: [],
      refused: [{ job_id: '1', reason: 'NOT_FOUND_OR_NOT_FAILED' }],
    })
    const updates = statements.filter(({ sql }) => sql.startsWith('update'))
    expect(updates).toHaveLength(1)
    expect(updates[0]!.sql).toMatch(/where "tenant_id" = .* and "id" = .* and "status" = /)
    expect(updates[0]!.parameters).toContain('failed')
    expect(updates[0]!.sql).not.toContain('"attempt" =')
    expect(statements.some(({ sql }) => sql.startsWith('insert'))).toBe(false)
    // A source invalidated after scheduling must still be refused by normal worker execution.
    candidates.get('1')!.invalidated_at = new Date()
    Object.assign(jobs.get('1')!, { status: 'running', lease_owner: 'worker', lease_generation: '1' })
    await expect(service.executeClaimedJob({
      tenantId, jobId: '1', workerId: 'worker', leaseGeneration: 1,
    })).rejects.toThrow('POLICY_BLOCKED: relation candidate is not promotable.')
    expect(statements.at(-1)?.parameters).toContain('skipped')
    expect(statements.some(({ sql }) => sql.startsWith('insert'))).toBe(false)
    await db.destroy()
  })

  it('applies the same tenant and cutoff fence to recovery, lifecycle, and claim SQL', async () => {
    const statements: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const client = {
      query: async (sql: string, parameters: readonly unknown[]) => {
        statements.push({ sql, parameters })
        return { command: 'UPDATE', rowCount: 0, rows: [] }
      },
      release: () => {},
    }
    const pool = {
      connect: async () => client,
      end: async () => {},
    }
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as any }) })
    const service = new MemoryFirewallService(db)
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const sourceCutoff = new Date('2026-09-29T08:20:00.000Z')
    const scope = { tenantIds: [tenantId], sourceCutoff }

    await service.recoverExpiredJobs(scope)
    await service.sweepDueLifecycle(10, scope)
    await service.claimJob({
      tenantId,
      jobId: '10000000-0000-4000-8000-000000000001',
      workerId: 'worker-test',
      leaseSeconds: 30,
      sourceCutoff,
    })

    expect(statements).toHaveLength(3)
    expect(statements[0]?.sql).toContain('tenant_id IN ($1::uuid)')
    expect(statements[0]?.sql).toContain('created_at > $2')
    expect(statements[0]?.parameters).toEqual([tenantId, sourceCutoff])
    expect(statements[1]?.sql).toContain('tenant_id IN (')
    expect(statements[1]?.sql.match(/created_at > \$\d/g)).toHaveLength(2)
    expect(statements[1]?.parameters).toContain(tenantId)
    expect(statements[1]?.parameters).toContain(sourceCutoff)
    expect(statements[2]?.sql).toContain('tenant_id = $3::uuid')
    expect(statements[2]?.sql).toContain('created_at > $')
    expect(statements[2]?.parameters).toContain(sourceCutoff)
    await db.destroy()
  })
})
