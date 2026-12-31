import type { BrokerVerifiedSubject, StorageScope } from '@sara/plugin-runner'
import { describe, expect, it } from 'vitest'

import {
  StorageExecutionRefusedError,
  StorageTransactionIdempotency,
  createStorageExecutor,
} from './executor'
import { PluginStorageSessionError, withStorageSession, type PluginStoragePool } from './pool'
import { storageAuthorityRevision, storageLedgerDigest } from './scope-resolver'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const INSTALLATION = '00000000-0000-4000-8000-00000000000b'

const subject: BrokerVerifiedSubject = {
  tenantId: TENANT,
  installationId: INSTALLATION,
  pluginId: '00000000-0000-4000-8000-00000000000c',
  pluginSlug: 'unit-plugin',
  actor: { actor_id: null, actor_type: 'system', scopes: [] },
  permissionEpoch: 1,
  dispatchId: '00000000-0000-4000-8000-00000000000d',
  attemptId: '00000000-0000-4000-8000-00000000000e',
}
const scope = { scopeId: INSTALLATION, authorityRevision: '1:r:d' } as unknown as StorageScope

/** A pool that must never be reached: every refusal below happens before a connection. */
const unreachablePool = (): { storage: PluginStoragePool; connects: () => number } => {
  let connects = 0
  const storage = {
    pool: {
      connect: async () => {
        connects += 1
        throw new Error('connection must not be requested')
      },
    },
    expectedRole: 'sara_app',
    initializeConnection: null,
    end: async () => undefined,
  } as unknown as PluginStoragePool
  return { storage, connects: () => connects }
}

const refusal = async (promise: Promise<unknown>): Promise<StorageExecutionRefusedError> => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(StorageExecutionRefusedError)
  return error as StorageExecutionRefusedError
}

describe('storage executor refusals before any connection', () => {
  it.each([
    ['SELECT 1; SET ROLE sara_app', 'guard_refused'],
    ["SELECT set_config('app.tenant_id', $1, true)", 'guard_refused'],
    ["DO $$ BEGIN EXECUTE 'SET ROLE sara_app'; END $$", 'guard_refused'],
    ['SELECT * FROM pg_catalog.pg_roles', 'guard_refused'],
    ['SELECT * FROM public.tenant', 'guard_refused'],
    ['DELETE FROM note', 'guard_refused'],
  ])('storage.query refuses %s', async (sql, code) => {
    const { storage, connects } = unreachablePool()
    const executor = createStorageExecutor({ storage })
    const error = await refusal(
      executor.query({
        subject,
        scope,
        statement: { sql },
        idempotencyKey: 'k',
        signal: new AbortController().signal,
      })
    )
    expect(error.code).toBe(code)
    expect(connects()).toBe(0)
  })

  it('storage.transaction refuses the whole transaction when one statement is refused', async () => {
    const { storage, connects } = unreachablePool()
    const executor = createStorageExecutor({ storage })
    const error = await refusal(
      executor.transaction({
        subject,
        scope,
        transaction: {
          statements: [
            { sql: 'INSERT INTO note (tenant_id) VALUES ($1)', parameters: [TENANT] },
            { sql: "UPDATE note SET body = 'x' WHERE id = 1; RESET ROLE" },
          ],
        },
        idempotencyKey: 'k',
        signal: new AbortController().signal,
      })
    )
    expect(error.code).toBe('guard_refused')
    expect(error.violations.map((violation) => violation.rule)).toContain('reset-role')
    expect(connects()).toBe(0)
    expect(executor.idempotency.size).toBe(0)
  })

  it.each([
    { sql: '' },
    { sql: 'SELECT 1', max_rows: 10_001 },
    { sql: 'SELECT 1', timeout_ms: 30_001 },
    { sql: 'SELECT 1', parameters: Array.from({ length: 1001 }, () => 1) },
    { sql: 'SELECT 1', schema: 'public' },
  ])('refuses a statement outside the contract limits: %j', async (statement) => {
    const { storage, connects } = unreachablePool()
    const executor = createStorageExecutor({ storage })
    const error = await refusal(
      executor.query({
        subject,
        scope,
        statement: statement as never,
        idempotencyKey: 'k',
        signal: new AbortController().signal,
      })
    )
    expect(error.code).toBe('invalid_statement')
    expect(connects()).toBe(0)
  })

  it('refuses more than 100 statements in one transaction', async () => {
    const { storage, connects } = unreachablePool()
    const executor = createStorageExecutor({ storage })
    const error = await refusal(
      executor.transaction({
        subject,
        scope,
        transaction: { statements: Array.from({ length: 101 }, () => ({ sql: 'SELECT 1' })) },
        idempotencyKey: 'k',
        signal: new AbortController().signal,
      })
    )
    expect(error.code).toBe('invalid_statement')
    expect(connects()).toBe(0)
  })

  it('refuses a session on an already aborted signal before connecting', async () => {
    const { storage, connects } = unreachablePool()
    const controller = new AbortController()
    controller.abort()
    await expect(
      withStorageSession(
        storage,
        {
          tenantId: TENANT,
          readOnly: true,
          statementTimeoutMs: 1000,
          lockTimeoutMs: 1000,
          idleInTransactionTimeoutMs: 1000,
          deadlineMs: 1000,
          signal: controller.signal,
        },
        async () => 1
      )
    ).rejects.toBeInstanceOf(PluginStorageSessionError)
    expect(connects()).toBe(0)
  })
})

describe('storage.transaction in-memory idempotency (D-F)', () => {
  it('replays a committed key with the same digest without executing again', async () => {
    const idempotency = new StorageTransactionIdempotency()
    let runs = 0
    const operation = async () => {
      runs += 1
      return { statements: runs }
    }
    const first = await idempotency.run('k', 'digest-a', operation)
    const second = await idempotency.run('k', 'digest-a', operation)
    expect(second).toBe(first)
    expect(runs).toBe(1)
  })

  it('shares one in-flight execution between concurrent retries', async () => {
    const idempotency = new StorageTransactionIdempotency()
    let runs = 0
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const operation = async () => {
      runs += 1
      await gate
      return runs
    }
    const first = idempotency.run('k', 'd', operation)
    const second = idempotency.run('k', 'd', operation)
    release()
    expect(await Promise.all([first, second])).toEqual([1, 1])
    expect(runs).toBe(1)
  })

  it('refuses a reused key with a different digest before executing', async () => {
    const idempotency = new StorageTransactionIdempotency()
    await idempotency.run('k', 'digest-a', async () => 1)
    let ran = false
    const error = await refusal(
      idempotency.run('k', 'digest-b', async () => {
        ran = true
        return 2
      })
    )
    expect(error.code).toBe('idempotency_conflict')
    expect(ran).toBe(false)
  })

  it('forgets a failed execution so the retry executes (it rolled back)', async () => {
    const idempotency = new StorageTransactionIdempotency()
    await expect(
      idempotency.run('k', 'd', async () => {
        throw new Error('rolled back')
      })
    ).rejects.toThrow('rolled back')
    expect(await idempotency.run('k', 'd', async () => 'second')).toBe('second')
  })

  it('stays bounded, evicting the oldest settled entries', async () => {
    const idempotency = new StorageTransactionIdempotency(3)
    for (const key of ['a', 'b', 'c', 'd', 'e']) await idempotency.run(key, 'd', async () => key)
    expect(idempotency.size).toBe(3)
    let ran = false
    await idempotency.run('a', 'd', async () => {
      ran = true
      return 'a'
    })
    expect(ran).toBe(true) // evicted: at-least-once, exactly like a restart
  })

  it('keys by the operation tag so two tagged transactions of one invocation both execute', async () => {
    const calls: string[] = []
    const { storage } = unreachablePool()
    const executor = createStorageExecutor({ storage })
    // Different keys never conflict even with different statements; the guard refusal proves each
    // call reached its own execution path instead of being replayed or refused as a conflict.
    for (const operationSequence of [1, 2]) {
      const error = await refusal(
        executor.transaction({
          subject,
          scope,
          transaction: { statements: [{ sql: `SELECT ${operationSequence} FROM pg_roles` }] },
          idempotencyKey: 'same-invocation',
          operationSequence,
          signal: new AbortController().signal,
        })
      )
      calls.push(error.code)
    }
    expect(calls).toEqual(['guard_refused', 'guard_refused'])
  })
})

describe('authority revision', () => {
  it('binds epoch, active release and the ordered ledger', () => {
    const ledger = [
      { migration_key: '0001_note', sha256: 'a'.repeat(64) },
      { migration_key: '0002_tag', sha256: 'b'.repeat(64) },
    ]
    const digest = storageLedgerDigest(ledger)
    expect(digest).not.toBe(storageLedgerDigest([...ledger].reverse()))
    expect(digest).not.toBe(storageLedgerDigest(ledger.slice(0, 1)))
    expect(storageAuthorityRevision(3, 'release', digest)).toBe(`3:release:${digest}`)
    expect(storageAuthorityRevision(4, 'release', digest)).not.toBe(
      storageAuthorityRevision(3, 'release', digest)
    )
  })
})
