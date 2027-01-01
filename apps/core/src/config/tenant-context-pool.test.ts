import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Kysely, PostgresDialect, sql, type PostgresPoolClient } from 'kysely'
import type pgTypes from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { assertPreparedSourceCurrent } from '../services/prepared-work/PreparedChunkService'
import { emailIndexSources } from '../services/email-index/EmailIndexSource'
import { RequestConnectionProvider, withDatabaseConnectionScope } from './database-connection-scope'
import { executeReadOnlyDatabaseTransaction, ScopedQueryExecutor } from './database-query-access'
import { installTenantContextPoolHardening, NAMED_PLAN_SHAPES, summarizeMemoryPassPoolHolds,
  withMemoryPassPoolHoldMeasurement, type MemoryPassPoolHoldMeasurement } from './tenant-context-pool'

// PreparedChunkService reaches config/env through its imports; this suite needs no environment.
vi.mock('./env', async () => ({
  ...await vi.importActual<typeof import('./env-loader')>('./env-loader'),
  env: {}, isDevelopment: () => false, isProduction: () => false, isTest: () => true,
}))

/**
 * G0-S1 regression suite (Decision 0002 §2), JS half.
 *
 * Proves the two barriers independently: the context is re-applied when it changes, and a
 * released connection is both cleared at the wire level and stripped of its memo, so no later
 * query can inherit the privilege of the request that just finished. The Postgres half — that
 * `app_is_platform_admin()` actually answers false on the released connection — is
 * `src/tests/security/pooled-platform-privilege-reset.integration.spec.ts`.
 */

interface RecordedQuery {
  name?: string
  text: string
  values?: unknown[]
}

class FakeClient extends EventEmitter {
  readonly queries: RecordedQuery[] = []
  /** Session GUC state of this connection; the context statement reads it and rewrites it. */
  readonly gucs: Record<string, string> = {}
  /** When set, the clearing statement issued on release never settles. */
  stallClearingStatement = false
  failedQueryText: string | null = null
  commitResultCommand: 'COMMIT' | 'ROLLBACK' | undefined = 'COMMIT'
  readError?: Error
  release!: (error?: Error | boolean) => void

  query(config: any, values?: unknown[]): Promise<{ rows: unknown[]; command?: string }> {
    const recorded = { name: config?.name, text: String(config?.text ?? config), values: config?.values ?? values }
    this.queries.push(recorded)
    if (recorded.text === 'SELECT failing_read' && this.readError) return Promise.reject(this.readError)
    if (recorded.text === this.failedQueryText) return Promise.reject(new Error('boundary failed'))
    if (this.stallClearingStatement && isClearingStatement(recorded)) {
      return new Promise<{ rows: unknown[] }>(() => {})
    }
    // The context statement returns the GUCs as they were and then sets the values.
    if (recorded.text.includes("current_setting('app.tenant_id'")) {
      const observed = {
        observed_tenant_id: this.gucs.tenant_id ?? null,
        observed_user_id: this.gucs.user_id ?? null,
        observed_tenant_role: this.gucs.tenant_role ?? null,
        observed_is_platform_admin: this.gucs.is_platform_admin ?? null,
        observed_tenant_proof: this.gucs.tenant_proof ?? null,
      }
      const next = recorded.values ?? []
      ;['tenant_id', 'user_id', 'tenant_role', 'is_platform_admin', 'tenant_proof'].forEach((column, index) => {
        this.gucs[column] = String(next[index] ?? '')
      })
      return Promise.resolve({ rows: [observed], command: 'SELECT' })
    }
    // A plain statement can change one GUC on the connection, as application SQL can.
    const directSet = /set_config\('app\.(tenant_id|user_id|tenant_role|is_platform_admin|tenant_proof)',\s*'([^']*)'/i.exec(recorded.text)
    if (directSet) {
      this.gucs[directSet[1]!] = directSet[2]!
      return Promise.resolve({ rows: [] })
    }
    if (/^\s*(?:COMMIT|END)\b/i.test(recorded.text)) {
      return Promise.resolve({ rows: [], command: this.commitResultCommand })
    }
    return Promise.resolve({ rows: [] })
  }
}

function isClearingStatement(query: RecordedQuery): boolean {
  return (
    query.text.includes('app.is_platform_admin') &&
    JSON.stringify(query.values) === JSON.stringify(['', '', '', 'false', ''])
  )
}

class FakePool extends EventEmitter {
  readonly clients: FakeClient[] = []
  readonly releases: Array<Error | boolean | undefined> = []

  connect(): FakeClient {
    const client = new FakeClient()
    this.clients.push(client)
    this.emit('connect', client)
    this.emit('acquire', client)
    client.release = error => this.release(client, error)
    return client
  }

  release(client: FakeClient, error?: Error | boolean): void {
    this.releases.push(error)
    this.emit('release', error, client)
  }

  readonly options = { max: 10 }
  ended = false

  end(): Promise<void> {
    this.ended = true
    return Promise.resolve()
  }
}

class QueuedFakePool extends EventEmitter {
  readonly options = { max: 2 }
  waitingCount = 0
  idleCount = 0
  totalCount = 1
  private held = false
  private readonly waiting: Array<(client: FakeClient) => void> = []

  connect(): Promise<FakeClient> {
    return new Promise(resolve => {
      if (this.held) { this.waiting.push(resolve); this.waitingCount += 1; return }
      this.held = true
      resolve(this.acquire())
    })
  }

  release(client: FakeClient): void {
    this.emit('release', undefined, client)
    const queued = this.waiting.shift()
    if (queued) { this.waitingCount -= 1; queued(this.acquire()) }
    else this.held = false
  }

  private acquire(): FakeClient {
    const client = new FakeClient()
    client.release = () => this.release(client)
    this.emit('connect', client)
    this.emit('acquire', client)
    return client
  }

  end(): Promise<void> { return Promise.resolve() }
}

function harden(privilegedPool = false): FakePool {
  const pool = new FakePool()
  installTenantContextPoolHardening(pool as unknown as pgTypes.Pool, { privilegedPool })
  return pool
}

function contextValuesOf(query: RecordedQuery): unknown[] {
  return query.values ?? []
}

const platformAdminContext = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
  tenantRole: 'platform_admin',
  isPlatformAdmin: true,
}

const tenantUserContext = {
  tenantId: '33333333-3333-4333-8333-333333333333',
  userId: '44444444-4444-4444-8444-444444444444',
  tenantRole: 'user',
  isPlatformAdmin: false,
}

// An empty value means unsigned; `undefined` would be stored as the text "undefined" and sign.
beforeEach(() => { vi.stubEnv('SARA_TENANT_CONTEXT_PROOF_KEY', '') })
afterEach(() => { vi.unstubAllEnvs() })

describe('read-only transaction checkout', () => {
  it.each([
    { code: '25P04', source: 'active SQL', discard: true },
    { code: '25P04', source: 'idle client', discard: true },
    { code: 'ECONNRESET', source: 'idle client', discard: true },
    { code: '57014', source: 'active SQL', discard: false },
    { code: undefined, source: 'success', discard: false },
  ])('handles $source ($code) before the next Actor uses the same scope', async ({ code, source, discard }) => {
    const pool = harden(true)
    const dialect = new PostgresDialect({ pool: {
      connect: async () => pool.connect() as unknown as PostgresPoolClient,
      end: () => pool.end(),
    } })
    const driver = dialect.createDriver()
    dialect.createDriver = () => driver
    const root = new Kysely({ dialect })
    const executor = root.getExecutor()
    const provider = new RequestConnectionProvider(executor)
    const db = new Kysely({ config: { dialect }, dialect, driver,
      executor: new ScopedQueryExecutor(executor.withConnectionProvider(provider)) })
    const failure = Object.assign(new Error('read connection failure'), { code })
    try {
      await withDatabaseConnectionScope(async () => {
        const read = runWithDatabaseTenantContext(tenantUserContext, () =>
          executeReadOnlyDatabaseTransaction(db, async trx => {
            const client = pool.clients[0]!
            expect(client.listenerCount('error')).toBe(1)
            if (source === 'idle client') {
              client.emit('error', failure)
              throw new Error('ranking wait aborted')
            }
            if (code) client.readError = failure
            await sql`SELECT failing_read`.execute(trx)
          }, 'repeatable read', { watchForTransactionTimeout: true }))

        if (code) await expect(read).rejects.toBe(failure)
        else await expect(read).resolves.toBeUndefined()
        const firstClient = pool.clients[0]!
        expect(firstClient.listenerCount('error')).toBe(0)
        expect(pool.releases).toEqual(discard ? [failure] : [])
        expect(firstClient.queries.some(query => query.text.toLowerCase() === 'rollback')).toBe(code === '57014')
        expect(firstClient.queries.some(isClearingStatement)).toBe(false)

        await runWithDatabaseTenantContext(platformAdminContext, () => sql`SELECT next_actor`.execute(db))
        expect(pool.clients).toHaveLength(discard ? 2 : 1)
        const nextQueries = pool.clients.at(-1)!.queries
        expect(nextQueries.at(-2)?.values).toEqual([
          platformAdminContext.tenantId, platformAdminContext.userId, platformAdminContext.tenantRole, 'false', '',
        ])
        expect(nextQueries.at(-1)?.text).toBe('SELECT next_actor')
      })
    } finally { await root.destroy() }
  })
})

describe('tenant context pool hardening', () => {
  it('signs once per ten-minute window on a retained checkout and clears the proof on release', async () => {
    const key = 'fixture signing key'
    vi.stubEnv('SARA_TENANT_CONTEXT_PROOF_KEY', key)
    const now = vi.spyOn(Date, 'now').mockReturnValue(599_999)
    try {
      const pool = harden(true), client = pool.connect()
      const { tenantId, userId, tenantRole } = tenantUserContext
      await runWithDatabaseTenantContext(tenantUserContext, async () => {
        await client.query('SELECT before_boundary')
        await client.query('SELECT same_window')
        now.mockReturnValue(600_000)
        await client.query('SELECT after_boundary')
      })
      const sets = client.queries.filter(query => query.name === 'sara_tenant_context_v1')
      expect(sets).toHaveLength(2)
      for (const [window, query] of sets.entries()) {
        const mac = createHmac('sha256', key).update(`v1|${window}|${tenantId}|${userId}|${tenantRole}`).digest('hex')
        expect(query.text).toContain("set_config('app.tenant_proof', $5, false)")
        expect(query.values).toEqual([tenantId, userId, tenantRole, 'false', `${window}.${mac}`])
      }
      pool.release(client)
      expect(client.gucs.tenant_proof).toBe('')
    } finally { now.mockRestore() }
  })

  it('never sends session admin authority, even when only the context flag changes', async () => {
    const client = harden().connect()
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('SELECT before'))
    await runWithDatabaseTenantContext({ ...tenantUserContext, isPlatformAdmin: true },
      () => client.query('SELECT after'))
    expect(client.queries.filter(query => query.text.includes('app.is_platform_admin'))
      .map(contextValuesOf)).toEqual([[
        tenantUserContext.tenantId, tenantUserContext.userId, 'user', 'false', '',
      ]])
    expect(client.queries.at(-1)?.text).toBe('SELECT after')
  })

  it('can roll back an aborted transaction after an identity change without issuing set_config inside it', async () => {
    const pool = harden(), client = pool.connect()
    await runWithDatabaseTenantContext(platformAdminContext, () => client.query('BEGIN'))
    const beforeRollback = client.queries.length
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('ROLLBACK'))
    expect(client.queries.slice(beforeRollback).map(query => query.text)).toEqual(['ROLLBACK'])
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('SELECT after_rollback'))
    expect(contextValuesOf(client.queries[beforeRollback + 1])).toEqual([
      tenantUserContext.tenantId, tenantUserContext.userId, 'user', 'false', '',
    ])
  })

  it.each(['ROLLBACK', 'ROLLBACK TO SAVEPOINT "admin_scope"', 'ABORT'])(
    'reapplies tenant identity on a retained checkout after %s', async (boundary) => {
      const client = harden().connect()
      await runWithDatabaseTenantContext(platformAdminContext, async () => {
        await client.query({ text: 'BEGIN' })
        await client.query({ text: 'SAVEPOINT "admin_scope"' })
      })
      await runWithDatabaseTenantContext(tenantUserContext, async () => {
        await client.query({ text: 'SELECT before_boundary' })
        await client.query({ text: boundary })
        const afterBoundary = client.queries.length
        await client.query({ text: 'SELECT after_boundary' })
        expect(contextValuesOf(client.queries[afterBoundary])).toEqual([
          tenantUserContext.tenantId, tenantUserContext.userId, 'user', 'false', '',
        ])
        expect(client.queries[afterBoundary + 1].text).toBe('SELECT after_boundary')
      })
    }
  )

  it.each(['COMMIT', 'END'])(
    'retains the same identity after %s reports a successful COMMIT', async (boundary) => {
      const client = harden().connect()
      await runWithDatabaseTenantContext(tenantUserContext, async () => {
        await client.query('BEGIN')
        await client.query('SELECT before_commit')
        const committed = await client.query(boundary)
        expect(committed.command).toBe('COMMIT')
        const afterCommit = client.queries.length
        await client.query('SELECT after_commit')
        expect(client.queries.slice(afterCommit).map(query => query.text)).toEqual(['SELECT after_commit'])
      })
    }
  )

  it.each([
    { tenantId: platformAdminContext.tenantId },
    { userId: platformAdminContext.userId },
    { tenantRole: 'admin' },
  ])('reapplies a changed identity component after a successful COMMIT: %o', async (changed) => {
    const client = harden().connect()
    await runWithDatabaseTenantContext(tenantUserContext, async () => {
      await client.query('BEGIN')
      await client.query('COMMIT')
    })
    const changedContext = { ...tenantUserContext, ...changed }
    const afterCommit = client.queries.length
    await runWithDatabaseTenantContext(changedContext, () => client.query('SELECT changed_actor'))
    expect(contextValuesOf(client.queries[afterCommit])).toEqual([
      changedContext.tenantId, changedContext.userId, changedContext.tenantRole,
      'false', '',
    ])
    expect(client.queries[afterCommit + 1].text).toBe('SELECT changed_actor')
  })

  it.each(['ROLLBACK', undefined] as const)(
    'reapplies after COMMIT returns %s instead of a successful COMMIT', async (command) => {
      const client = harden().connect()
      client.commitResultCommand = command
      await runWithDatabaseTenantContext(tenantUserContext, async () => {
        await client.query('BEGIN')
        await client.query('COMMIT')
        const afterCommit = client.queries.length
        await client.query('SELECT after_aborted_commit')
        expect(contextValuesOf(client.queries[afterCommit])).toEqual([
          tenantUserContext.tenantId, tenantUserContext.userId, 'user', 'false', '',
        ])
        expect(client.queries[afterCommit + 1].text).toBe('SELECT after_aborted_commit')
      })
    }
  )

  it('invalidates after a failed COMMIT instead of retaining its identity', async () => {
    const client = harden().connect()
    await runWithDatabaseTenantContext(tenantUserContext, async () => {
      await client.query('BEGIN')
      client.failedQueryText = 'COMMIT'
      await expect(client.query('COMMIT')).rejects.toThrow('boundary failed')
      const afterCommit = client.queries.length
      await client.query('SELECT after_failed_commit')
      expect(contextValuesOf(client.queries[afterCommit])).toEqual([
        tenantUserContext.tenantId, tenantUserContext.userId, 'user', 'false', '',
      ])
      expect(client.queries[afterCommit + 1].text).toBe('SELECT after_failed_commit')
    })
  })

  it('invalidates after a failed rollback and preserves callback error delivery', async () => {
    const client = harden().connect()
    const rollback = 'rollback to savepoint "admin_scope"'
    await runWithDatabaseTenantContext(tenantUserContext, async () => {
      await client.query({ text: 'SELECT before_boundary' })
      client.failedQueryText = rollback
      let calls = 0
      const failure = await new Promise<Error | null>((resolve) => {
        const result = (client as any).query({ text: rollback }, (error: Error | null) => {
          calls += 1
          resolve(error)
        })
        expect(result).toBeUndefined()
      })
      expect(failure?.message).toBe('boundary failed')
      expect(calls).toBe(1)
      const afterBoundary = client.queries.length
      await client.query({ text: 'SELECT after_failed_boundary' })
      expect(contextValuesOf(client.queries[afterBoundary])).toEqual([
        tenantUserContext.tenantId, tenantUserContext.userId, 'user', 'false', '',
      ])
    })
  })

  it('applies the active context before the query and memoizes it for the checkout', async () => {
    const pool = harden()
    const client = pool.connect()

    await runWithDatabaseTenantContext(tenantUserContext, async () => {
      await client.query({ text: 'SELECT 1' })
      await client.query({ text: 'SELECT 2' })
    })

    expect(client.queries.map((query) => query.text.trim().split('\n')[0])).toEqual([
      'WITH observed AS MATERIALIZED (',
      'SELECT 1',
      'SELECT 2',
    ])
    expect(client.queries[0].name).toBe('sara_tenant_context_v1')
    expect(contextValuesOf(client.queries[0])).toEqual([
      tenantUserContext.tenantId,
      tenantUserContext.userId,
      'user',
      'false', '',
    ])
  })

  it('clears the context on release instead of leaving it on the idle connection', async () => {
    const pool = harden(true)
    const client = pool.connect()

    await runWithDatabaseTenantContext(platformAdminContext, async () => {
      await client.query({ text: 'SELECT 1' })
    })
    expect(contextValuesOf(client.queries[0])[3]).toBe('false')

    pool.release(client)
    await Promise.resolve()

    const clearing = client.queries[client.queries.length - 1]
    expect(clearing.name).toBe('sara_tenant_context_v1')
    expect(clearing.text).toContain('app.is_platform_admin')
    expect(contextValuesOf(clearing)).toEqual(['', '', '', 'false', ''])
  })

  it('drops the memoization on release so the next checkout cannot skip re-application', async () => {
    const pool = harden(true)
    const client = pool.connect()

    // Same context on both checkouts: without invalidation the memo would short-circuit and the
    // connection would serve the second checkout on GUCs nobody re-established.
    await runWithDatabaseTenantContext(platformAdminContext, async () => {
      await client.query({ text: 'SELECT 1' })
    })
    pool.release(client)
    await Promise.resolve()
    const afterRelease = client.queries.length

    await runWithDatabaseTenantContext(platformAdminContext, async () => {
      await client.query({ text: 'SELECT 2' })
    })

    const reapplied = client.queries[afterRelease]
    expect(reapplied.text).toContain('app.is_platform_admin')
    expect(contextValuesOf(reapplied)).toEqual([
      platformAdminContext.tenantId,
      platformAdminContext.userId,
      'platform_admin',
      'false', '',
    ])
  })

  it('does not carry platform privilege into the next checkout of the same connection', async () => {
    const pool = harden(true)
    const client = pool.connect()

    await runWithDatabaseTenantContext(platformAdminContext, async () => {
      await client.query({ text: 'SELECT 1' })
    })
    pool.release(client)
    await Promise.resolve()

    await runWithDatabaseTenantContext(tenantUserContext, async () => {
      await client.query({ text: 'SELECT 2' })
    })

    const platformAdminFlags = client.queries
      .filter((query) => query.text.includes('app.is_platform_admin'))
      .map((query) => contextValuesOf(query)[3])
    expect(platformAdminFlags).toEqual(['false', 'false', 'false'])
  })

  it('leaves the context-application bypass closed while the clearing statement is in flight', async () => {
    const pool = harden(true)
    const client = pool.connect()

    await runWithDatabaseTenantContext(platformAdminContext, async () => {
      await client.query({ text: 'SELECT 1' })
    })

    client.stallClearingStatement = true
    pool.release(client)

    // The clearing statement never settles. A consumer acquiring this client now must still get
    // its own context applied — the release path must not leave the patched query()'s bypass
    // flag open, and must not make the next context application wait on it.
    await runWithDatabaseTenantContext(tenantUserContext, async () => {
      await client.query({ text: 'SELECT 2' })
    })

    const applied = client.queries.filter((query) => query.text.includes('app.is_platform_admin'))
    expect(applied.map((query) => contextValuesOf(query)[3])).toEqual(['false', 'false', 'false'])
    expect(contextValuesOf(applied[2])[0]).toBe(tenantUserContext.tenantId)
    expect(client.queries[client.queries.length - 1].text).toBe('SELECT 2')
  })

  it('verifies retained ordinary context at the next checkout and applies a changed tenant once', async () => {
    const pool = harden(), client = pool.connect()
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('SELECT first'))
    const beforeRelease = client.queries.length
    pool.release(client)
    expect(client.queries).toHaveLength(beforeRelease)
    // The retained context is read back once per checkout instead of trusted from the memo.
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('SELECT same'))
    expect(client.queries.slice(beforeRelease).map(q => q.text.includes("current_setting('app.tenant_id'") ? 'context' : q.text)).toEqual(['context', 'SELECT same'])
    expect(contextValuesOf(client.queries[beforeRelease])[0]).toBe(tenantUserContext.tenantId)
    const beforeChange = client.queries.length
    await runWithDatabaseTenantContext({ ...tenantUserContext, tenantId: platformAdminContext.tenantId }, () => client.query('SELECT changed'))
    expect(client.queries.slice(beforeChange)).toHaveLength(2)
    expect(contextValuesOf(client.queries[beforeChange])[0]).toBe(platformAdminContext.tenantId)
  })

  it('clears an unknown ordinary context on release', async () => {
    const pool = harden(), client = pool.connect()
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('SELECT first'))
    await client.query('ROLLBACK')
    const beforeRelease = client.queries.length
    pool.release(client)
    expect(client.queries.slice(beforeRelease).filter(isClearingStatement)).toHaveLength(1)
  })

  it('skips the clearing statement for a connection that is already context-free', async () => {
    const pool = harden()
    const client = pool.connect()

    await client.query({ text: 'SELECT 1' })
    const afterQuery = client.queries.length

    pool.release(client)
    await Promise.resolve()

    expect(client.queries).toHaveLength(afterQuery)
  })

  it('keeps pool.end() working after wrapping it for shutdown detection', async () => {
    const pool = harden()

    await pool.end()

    expect(pool.ended).toBe(true)
  })

  it('does not clear a connection it never patched', async () => {
    const pool = harden()
    const stranger = new FakeClient()

    pool.emit('release', undefined, stranger)
    await Promise.resolve()

    expect(stranger.queries).toHaveLength(0)
  })
})

describe('pool checkout diagnostic verbosity', () => {
  it('attributes a queued checkout to its caller, not an unmeasured releaser context', async () => {
    const now = vi.spyOn(Date, 'now')
    try {
      const pool = new QueuedFakePool()
      installTenantContextPoolHardening(pool as unknown as pgTypes.Pool)
      now.mockReturnValue(100)
      const initial = await pool.connect()
      const memoryPass: MemoryPassPoolHoldMeasurement = { intervals: [] }
      const releaser: MemoryPassPoolHoldMeasurement = { intervals: [] }
      now.mockReturnValue(200)
      const queued = withMemoryPassPoolHoldMeasurement(memoryPass, () => pool.connect())
      now.mockReturnValue(300)
      withMemoryPassPoolHoldMeasurement(releaser, () => pool.release(initial))
      const memoryClient = await queued
      now.mockReturnValue(450)
      pool.release(memoryClient)
      expect(summarizeMemoryPassPoolHolds(memoryPass, 450)).toEqual({
        checkoutCount: 1, totalHoldMs: 150, heldWallMs: 150, longestHoldMs: 150, openAtEnd: 0,
      })
      expect(summarizeMemoryPassPoolHolds(releaser, 450)).toEqual({
        checkoutCount: 0, totalHoldMs: 0, heldWallMs: 0, longestHoldMs: 0, openAtEnd: 0,
      })
    } finally { now.mockRestore() }
  })

  it('measures simultaneous holds once as wall time, reports open holds, and ignores checkouts outside a pass', () => {
    const now = vi.spyOn(Date, 'now')
    try {
      const pool = harden()
      const measurement: MemoryPassPoolHoldMeasurement = { intervals: [] }
      now.mockReturnValue(100)
      const first = withMemoryPassPoolHoldMeasurement(measurement, () => pool.connect())
      now.mockReturnValue(200)
      const second = withMemoryPassPoolHoldMeasurement(measurement, () => pool.connect())
      now.mockReturnValue(300)
      pool.release(first)
      now.mockReturnValue(425)
      const open = withMemoryPassPoolHoldMeasurement(measurement, () => pool.connect())
      now.mockReturnValue(450)
      pool.release(second)
      const end = summarizeMemoryPassPoolHolds(measurement, 500)
      expect(end).toEqual({ checkoutCount: 3, totalHoldMs: 525, heldWallMs: 400, longestHoldMs: 250, openAtEnd: 1 })
      pool.release(open)

      const inactive: MemoryPassPoolHoldMeasurement = { intervals: [] }
      now.mockReturnValue(600)
      const unrelated = pool.connect()
      now.mockReturnValue(650)
      pool.release(unrelated)
      expect(summarizeMemoryPassPoolHolds(inactive, 700)).toEqual({
        checkoutCount: 0, totalHoldMs: 0, heldWallMs: 0, longestHoldMs: 0, openAtEnd: 0,
      })
    } finally { now.mockRestore() }
  })

  it('suppresses the routine checkout line at the default, info and warn levels', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      for (const level of [undefined, 'info', 'warn'] as const) {
        vi.stubEnv('LOG_LEVEL', level)
        const pool = harden()
        const client = pool.connect()
        pool.release(client)
      }
      expect(info).not.toHaveBeenCalled()
    } finally { info.mockRestore() }
  })

  it('emits the routine checkout line at debug and trace', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      for (const level of ['debug', 'trace'] as const) {
        vi.stubEnv('LOG_LEVEL', level)
        const pool = harden()
        const client = pool.connect()
        pool.release(client)
      }
      expect(info).toHaveBeenCalledTimes(2)
      expect(info.mock.calls[0]?.[0]).toBe('[database] pool_checkout')
      expect(JSON.parse(info.mock.calls[0]?.[1] as string)).toMatchObject({ pool: 'sara_app' })
    } finally { info.mockRestore() }
  })

  it('keeps the long-hold warning at the normal info level', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const now = vi.spyOn(Date, 'now')
    try {
      vi.stubEnv('LOG_LEVEL', 'info')
      now.mockReturnValue(1_000)
      const pool = harden()
      const client = pool.connect()
      now.mockReturnValue(3_501)
      pool.release(client)
      expect(info).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(
        '[database] pool_hold',
        expect.objectContaining({ pool: 'sara_app', hold_ms: 2_501 }),
      )
    } finally {
      info.mockRestore()
      warn.mockRestore()
      now.mockRestore()
    }
  })
})

describe('named plan shapes', () => {
  const shape = 'test_shape_v1'
  const listed = `/* named_plan:${shape} */ SELECT $1`
  beforeEach(() => { NAMED_PLAN_SHAPES.add(shape) })
  afterEach(() => { NAMED_PLAN_SHAPES.delete(shape) })

  it('sends a listed shape named and reuses that name on the same connection', async () => {
    const client = harden().connect() as any
    await client.query(listed, [1])
    await client.query({ text: listed, values: [2] })

    const [first, second] = client.queries.slice(-2) as RecordedQuery[]
    expect(first).toEqual({ name: expect.stringMatching(/^test_shape_v1_[0-9a-f]{12}$/), text: listed, values: [1] })
    expect(second).toEqual({ name: first!.name, text: listed, values: [2] })
  })

  it.each([
    'knowledge_terms_v1', 'knowledge_symbol_v1', 'knowledge_correction_v1', 'knowledge_hook_rank_v1',
    'knowledge_chat_rank_v1', 'knowledge_chat_reference_rank_v1', 'knowledge_bundle_v1',
  ])('keys %s by SQL text independently of array length and actor', async (shape) => {
    const client = harden().connect() as any
    const text = `/* named_plan:${shape} */ SELECT unnest($1::int[])`
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query(text, [[1]]))
    await runWithDatabaseTenantContext({ ...tenantUserContext, userId: null }, () => client.query(text, [[2, 3]]))
    await client.query(text + ' ORDER BY 1', [[1]])
    const named = (client.queries as RecordedQuery[]).filter(q => q.name?.startsWith(shape + '_'))
    expect(named).toHaveLength(3)
    expect(named[1]).toEqual({ name: named[0]!.name, text, values: [[2, 3]] })
    expect(named[2]!.name).not.toBe(named[0]!.name)
  })

  it('names a WITH statement only when its trailing marker is listed', async () => {
    const client = harden().connect() as any
    const text = 'with candidate as (select $1::int as id) select id from candidate'
    const marked = `${text} /* named_plan:${shape} */`
    await client.query(marked, [1])
    expect(client.queries.at(-1)).toEqual({
      name: expect.stringMatching(/^test_shape_v1_/), text: marked, values: [1],
    })

    const unlisted = `${text} /* named_plan:unlisted_v1 */`
    await client.query(unlisted, [2])
    expect(client.queries.at(-1)).toEqual({ name: undefined, text: unlisted, values: [2] })
  })

  it('still applies the current tenant context before every named execution', async () => {
    const client = harden().connect() as any
    const otherTenant = { ...tenantUserContext, tenantId: '55555555-5555-4555-8555-555555555555' }
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query(listed, [1]))
    await runWithDatabaseTenantContext(otherTenant, () => client.query(listed, [1]))

    const sent = client.queries as RecordedQuery[]
    const named = sent.filter(query => query.name?.startsWith('test_shape_v1_'))
    expect(named).toHaveLength(2)
    expect(named[1]!.name).toBe(named[0]!.name)
    const before = sent[sent.indexOf(named[1]!) - 1]!
    expect(before.name).toBe('sara_tenant_context_v1')
    expect(contextValuesOf(before)[0]).toBe(otherTenant.tenantId)
  })

  it('names each SQL text of a shape separately, because pg binds a name to one text', async () => {
    const client = harden().connect() as any
    await client.query(listed, [1])
    await client.query(`${listed}, $2`, [1, 2])

    const [first, second] = client.queries.slice(-2) as RecordedQuery[]
    expect(second!.name).toMatch(/^test_shape_v1_/)
    expect(second!.name).not.toBe(first!.name)
  })

  it('recognises the marker a Kysely query builder writes with modifyFront', async () => {
    const pool = harden()
    const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
      connect: async () => pool.connect() as unknown as PostgresPoolClient,
      end: () => pool.end(),
    } }) })
    try {
      await db.selectFrom('object_ref').modifyFront(sql`/* named_plan:test_shape_v1 */`)
        .select('id').where('id', '=', 'ref').execute()
    } finally { await db.destroy() }

    const sent = pool.clients[0]!.queries.at(-1)!
    expect(sent.name).toMatch(/^test_shape_v1_/)
    expect(sent.values).toEqual(['ref'])
  })

  it.each([
    'SELECT $1',
    '/* test_shape_v1 */ SELECT $1',
    '/* named_plan:unlisted_v1 */ SELECT $1',
    "SELECT '/* named_plan:test_shape_v1 */', $1",
  ])('leaves any other query unnamed: %s', async (text) => {
    const client = harden().connect() as any
    await client.query(text, [1])
    expect(client.queries.at(-1)).toEqual({ name: undefined, text, values: [1] })
  })
})

describe('listed read-gateway shapes', () => {
  // The four gateway heads no longer force a custom plan; these shapes carry the opt-in marker
  // instead. Each must be in NAMED_PLAN_SHAPES or the marker is inert and the shape plans per call.
  it.each([
    'email_attachment_detail_v1',
    'task_due_scan_v1',
    'knowledge_subject_ref_v1',
    'initiative_overview_v1',
    'prepared_scan_sources_v1',
    'knowledge_rule_status_v1',
    'knowledge_id_candidates_v1',
    'knowledge_id_payload_v1',
    'knowledge_id_lineage_v1',
    'knowledge_id_roots_v1',
  ])('sends %s named when its marker is present', async (shape) => {
    const client = harden().connect() as any
    const text = `/* named_plan:${shape} */ SELECT 1`
    await client.query(text, [])

    const sent = client.queries.at(-1) as RecordedQuery
    expect(sent.name).toMatch(new RegExp(`^${shape}_[0-9a-f]{12}$`))
    expect(sent.text).toBe(text)
  })
})

describe('listed shape prepared_source_current_v1', () => {
  it('sends the source check of assertPreparedSourceCurrent named, twice under one name, and the unmarked text unnamed', async () => {
    const pool = harden()
    const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
      connect: async () => pool.connect() as unknown as PostgresPoolClient,
      end: () => pool.end(),
    } }) })
    const input = { tenantId: tenantUserContext.tenantId, objectRefId: '66666666-6666-4666-8666-666666666666' }
    try {
      for (let call = 0; call < 2; call += 1) {
        await runWithDatabaseTenantContext(tenantUserContext, () =>
          expect(assertPreparedSourceCurrent(db, input)).rejects.toThrow('POLICY_SOURCE_UNAVAILABLE'))
      }
    } finally { await db.destroy() }

    const sent = pool.clients.flatMap(client => client.queries).filter(query => query.text.includes('from "object_ref"'))
    expect(sent).toHaveLength(2)
    expect(sent[0]!.text).toMatch(/^select \/\* named_plan:prepared_source_current_v1 \*\//)
    expect(sent[0]!.name).toMatch(/^prepared_source_current_v1_[0-9a-f]{12}$/)
    expect(sent[1]!.name).toBe(sent[0]!.name)

    const client = harden().connect() as any
    const unmarked = sent[0]!.text.replace('/* named_plan:prepared_source_current_v1 */ ', '')
    await client.query(unmarked, sent[0]!.values)
    expect(client.queries.at(-1)).toEqual({ name: undefined, text: unmarked, values: sent[0]!.values })
  })
})

describe('listed shape email_index_sources_v1', () => {
  it('sends the one-id source read named under one name and the several-id read unnamed', async () => {
    const pool = harden()
    const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
      connect: async () => pool.connect() as unknown as PostgresPoolClient,
      end: () => pool.end(),
    } }) })
    const scope = { tenantId: tenantUserContext.tenantId, userId: tenantUserContext.userId }
    const cutoff = new Date('2026-12-11T00:00:00Z')
    const one = '77777777-7777-4777-8777-777777777777'
    try {
      await runWithDatabaseTenantContext(tenantUserContext, async () => {
        for (let call = 0; call < 2; call += 1) {
          await emailIndexSources(scope, cutoff, { ids: [one], limit: 1, verdict: true, pendingOnly: true }).execute(db)
        }
        await emailIndexSources(scope, cutoff, { ids: [one, one], limit: 2, verdict: true, pendingOnly: true }).execute(db)
      })
    } finally { await db.destroy() }

    const sent = pool.clients.flatMap(client => client.queries).filter(query => query.text.includes('email_index_sources_v1'))
    expect(sent).toHaveLength(3)
    expect(sent[0]!.text).toMatch(/^\/\* named_plan:email_index_sources_v1 \*\/ WITH/)
    expect(sent[0]!.name).toMatch(/^email_index_sources_v1_[0-9a-f]{12}$/)
    expect(sent[1]!.name).toBe(sent[0]!.name)
    expect(sent[2]!.text).toMatch(/^\/\* email_index_sources_v1 \*\/ WITH/)
    expect(sent[2]!.name).toBeUndefined()
  })
})

describe('tenant context drift', () => {
  const foreignTenantId = '99999999-9999-4999-8999-999999999999'
  const driftLines = (warn: ReturnType<typeof vi.spyOn>): string[] =>
    warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('tenant_context_drift'))

  afterEach(() => { vi.restoreAllMocks() })

  it('restores the own tenant at the next checkout and logs one line without values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pool = harden(), client = pool.connect()

    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('SELECT 1'))
    expect(client.gucs.tenant_id).toBe(tenantUserContext.tenantId)

    // A statement on this connection turns the session GUC to another tenant.
    await runWithDatabaseTenantContext(tenantUserContext, () =>
      client.query(`SELECT set_config('app.tenant_id', '${foreignTenantId}', false)`))
    expect(client.gucs.tenant_id).toBe(foreignTenantId)

    pool.release(client)
    const afterRelease = client.queries.length

    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('SELECT 2'))

    expect(client.gucs.tenant_id).toBe(tenantUserContext.tenantId)
    expect(contextValuesOf(client.queries[afterRelease])[0]).toBe(tenantUserContext.tenantId)

    const lines = driftLines(warn)
    expect(lines).toHaveLength(1)
    const payload = JSON.parse(lines[0]!.slice(lines[0]!.indexOf('{')))
    expect(payload.caller).toMatch(/^job:/)
    expect(lines[0]).not.toContain(foreignTenantId)
    expect(lines[0]).not.toContain(tenantUserContext.tenantId)
  })

  it('does not log drift when a checkout legitimately changes the tenant', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pool = harden(), client = pool.connect()

    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('SELECT 1'))
    pool.release(client)
    await runWithDatabaseTenantContext(platformAdminContext, () => client.query('SELECT 2'))

    expect(driftLines(warn)).toHaveLength(0)
  })
})

describe('tenant identity ownership', () => {
  const identityWrite = /set_config\('app\.(?:tenant_id|user_id|tenant_role|is_platform_admin|tenant_proof)'/

  const sourceFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return sourceFiles(path)
      return entry.name.endsWith('.ts') ? [path] : []
    })

  it('writes the tenant GUCs only through the pool on the request path', () => {
    const sourceRoot = fileURLToPath(new URL('..', import.meta.url))
    // Two owners keep their own LOCAL writes: the plugin storage pool deliberately runs plugin
    // SQL on an unpatched connection and clears the GUC at COMMIT, and the one-shot operator
    // scripts open their own pg.Pool/pg.Client that never passes through
    // installTenantContextPoolHardening. Every other module reads its identity from the pool.
    const ownConnection = new Set([
      join(sourceRoot, 'plugins', 'storage', 'pool.ts'),
      ...sourceFiles(join(sourceRoot, 'scripts')),
    ])
    const requestPathPool = join(sourceRoot, 'config', 'tenant-context-pool.ts')
    const offenders = sourceFiles(sourceRoot)
      .filter((path) => !/\.(?:test|spec)\.ts$|\.integration\.[a-z]+\.ts$/.test(path))
      .filter(
        (path) => !path.includes(`${sep}tests${sep}`) && !path.includes(`${sep}__tests__${sep}`)
      )
      .filter((path) => path !== requestPathPool && !ownConnection.has(path))
      .filter((path) => identityWrite.test(readFileSync(path, 'utf8')))
      .map((path) => relative(sourceRoot, path))
    expect(offenders).toEqual([])
  })
})

/** pg's protocol side, as far as the shared round trip uses it: it records what is sent. */
class WireClient extends FakeClient {
  readonly sent: string[] = []
  failNext = false
  parsedDuringQueue?: Record<string, string>
  readonly connection = {
    parsedStatements: { sara_tenant_context_v1: 'context' } as Record<string, string>,
    stream: {},
    parse: () => this.sent.push('parse'),
    bind: (config: { statement?: string }) => this.sent.push(config.statement === 'sara_tenant_context_v1' ? 'context' : 'bind'),
    describe: () => {},
    execute: () => this.sent.push('execute'),
    sync: () => this.sent.push('sync'),
    query: () => this.sent.push('simple'),
  }

  override query(config: any, values?: unknown): any {
    if (typeof config?.submit !== 'function') return super.query(config, values as unknown[])
    Object.assign(this.connection.parsedStatements, this.parsedDuringQueue)
    this.queries.push({ text: config.text, values: config.values })
    const done = values as (error: Error | null, result?: unknown) => void
    const failed = this.failNext ? new Error('statement failed') : null
    this.failNext = false
    // pg stores the callback on the query before it submits it.
    let refused = false
    config.callback = (error: Error | null, result?: unknown) => { refused ||= error !== null; done(error, result) }
    config.submit(this.connection)
    queueMicrotask(() => { if (!refused) done(failed, { rows: [] }) })
    return config
  }
}

describe('the context statement in one round trip', () => {
  const warm = () => {
    const pool = harden()
    const client = new WireClient()
    pool.emit('connect', client)
    pool.emit('acquire', client)
    return client
  }

  it('sends context and statement with one Sync, and applies again after a failure', async () => {
    const client = warm()
    await runWithDatabaseTenantContext(tenantUserContext, async () => {
      await client.query('SELECT $1', [1])
      expect(client.sent).toEqual(['context', 'execute', 'parse', 'bind', 'execute', 'sync'])
      client.sent.length = 0
      // The memo holds within the checkout: no context statement goes with the next one.
      await client.query('SELECT $1', [2])
      expect(client.sent).toEqual([])
    })
    client.failNext = true
    await runWithDatabaseTenantContext(platformAdminContext, async () => {
      await expect(client.query('SELECT $1', [3])).rejects.toThrow('statement failed')
      client.sent.length = 0
      await client.query('SELECT $1', [4])
      expect(client.sent[0]).toBe('context')
    })
  })

  it('keeps BEGIN out of the shared round trip', async () => {
    const client = warm()
    await runWithDatabaseTenantContext(tenantUserContext, () => client.query('BEGIN'))
    expect(client.queries.map(query => query.text.includes('set_config') ? 'context' : query.text))
      .toEqual(['context', 'BEGIN'])
    expect(client.sent).toEqual([])
  })

  it('sends the Sync when pg refuses the statement behind the context', async () => {
    const client = warm()
    client.parsedDuringQueue = { probe: 'SELECT 1' }
    await expect(runWithDatabaseTenantContext(tenantUserContext,
      () => client.query({ name: 'probe', text: 'SELECT 2' }))).rejects.toThrow()
    expect(client.sent).toEqual(['context', 'execute', 'sync'])
  })
})

it('hands out the free connection that already has the plan, the same text before another text of the statement', async () => {
  const { leaveConnectionWithPlan, onConnectionWithPlan, takeConnectionWithPlan } = await import('./tenant-context-pool')
  const { createHash } = await import('node:crypto')
  const name = (text: string) => 'large_v1_' + createHash('sha256').update(text).digest('hex').slice(0, 12)
  const client = (id: string, ...plans: string[]) => ({ client: { id, connection: { parsedStatements: Object.fromEntries(plans.map(plan => [plan, 'text'])) } } })
  const idle = () => [client('none'), client('same', name('a')), client('other text', name('b')), client('newest', 'large_v10_x')]
  const next = (list: ReturnType<typeof idle>) => list.at(-1)!.client.id
  const wish = (text?: string) => { const list = idle(); onConnectionWithPlan('large_v1', text, () => takeConnectionWithPlan(list)); expect(list).toHaveLength(4); return next(list) }
  expect(wish('a')).toBe('same')
  expect(wish('c')).toBe('other text')
  expect(wish()).toBe('other text')
  const untouched = idle()
  takeConnectionWithPlan(untouched)
  onConnectionWithPlan('unknown_v1', undefined, () => takeConnectionWithPlan(untouched))
  expect(untouched.map(item => item.client.id)).toEqual(['none', 'same', 'other text', 'newest'])
  // Who holds a connection beside the statement leaves the one with its plan free, unless there is no other.
  const held = [client('older'), client('none'), client('same', name('a'))], planned = [client('one', name('a')), client('two', name('b'))]
  leaveConnectionWithPlan('large_v1', () => { takeConnectionWithPlan(held); takeConnectionWithPlan(planned) })
  expect(held.map(item => item.client.id)).toEqual(['older', 'same', 'none'])
  expect(planned.map(item => item.client.id)).toEqual(['one', 'two'])
})
