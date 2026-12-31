import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Kysely } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'

import { KyselyAtomicUnitProjectionPersistence } from './AtomicUnitProjectionStore'
import type { AtomicUnitProjectionDatabase } from './AtomicUnitProjectionSelectionStore'

const source = ['AtomicUnitProjectionStore.ts', 'AtomicUnitProjectionSelectionStore.ts']
  .map((file) => readFileSync(join(__dirname, file), 'utf8'))
  .join('\n')

describe('KyselyAtomicUnitProjectionPersistence SQL contract', () => {
  it('uses one bounded transaction and serializes each projection head', () => {
    expect(source).toContain('this.db.transaction().execute')
    expect(source).toContain('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
    expect(source).toContain("set local lock_timeout = '500ms'")
    expect(source).toContain('pg_advisory_xact_lock')
    expect(source).toContain('FOR UPDATE')
  })

  it('locks current assertion heads and rechecks source visibility', () => {
    expect(source).toContain('public.atomic_unit_projection_lock_heads_v1')
    expect(source).toContain('public.atomic_unit_visible_v1')
    expect(source).toContain("head_record.exposure_state = 'active'")
    expect(source).toContain("head_record.exposure_state = 'contested'")
    expect(source).toContain("latest_transition.next_state = 'contradicted'")
  })

  it('writes immutable projection lineage before the atomic transition and head commit', () => {
    expect(source).toContain("insertInto('object_projection')")
    expect(source).toContain("insertInto('object_projection_unit')")
    expect(source).toContain('public.object_projection_commit_head_v1')
  })
})

describe('projection writes disabled for runtime', () => {
  const originalProcessName = process.env.SARA_PROCESS_NAME
  const originalWritesEnabled = process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED
  const workerEnvironmentKeys = [
    'SARA_RUNTIME_ENVIRONMENT',
    'SARA_WORKER_PROCESS_ENABLED',
    'SARA_WORKER_RELEASE_CHANNEL',
    'SARA_WORKTREE_KEY',
  ] as const
  const originalWorkerEnvironment = Object.fromEntries(
    workerEnvironmentKeys.map((key) => [key, process.env[key]])
  )
  /* A distinguishable failure from the DB layer itself, never one the guard can produce, so a test
     that reaches it proves the guard let the call through rather than merely swallowing an error. */
  const reachedTheDatabase = new Error('reached the database transaction start')

  afterEach(() => {
    if (originalProcessName === undefined) delete process.env.SARA_PROCESS_NAME
    else process.env.SARA_PROCESS_NAME = originalProcessName
    if (originalWritesEnabled === undefined)
      delete process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED
    else process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED = originalWritesEnabled
    for (const key of workerEnvironmentKeys) {
      const original = originalWorkerEnvironment[key]
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    }
  })

  function persistenceOverUncallableTransaction(
    allowDemoWorkerObjectWikiRegeneration = false
  ): KyselyAtomicUnitProjectionPersistence {
    const db = {
      transaction: () => {
        throw reachedTheDatabase
      },
    } as unknown as Kysely<AtomicUnitProjectionDatabase>
    return new KyselyAtomicUnitProjectionPersistence(
      db,
      undefined,
      allowDemoWorkerObjectWikiRegeneration
    )
  }

  function setGovernedDemoWorkerEnvironment() {
    process.env.SARA_PROCESS_NAME = 'sara-core-worker-demo'
    process.env.SARA_RUNTIME_ENVIRONMENT = 'demo'
    process.env.SARA_WORKER_PROCESS_ENABLED = 'true'
    process.env.SARA_WORKER_RELEASE_CHANNEL = 'demo'
    process.env.SARA_WORKTREE_KEY = 'demo'
    delete process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED
  }

  it('fails closed for the Demo core process name without starting a transaction', async () => {
    delete process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED
    process.env.SARA_PROCESS_NAME = 'sara-core-demo'

    await expect(
      persistenceOverUncallableTransaction().transaction(async () => {})
    ).rejects.toThrow('Atomic Unit projection writes are disabled for this runtime.')
  })

  it('fails closed for the Demo worker process name without starting a transaction', async () => {
    setGovernedDemoWorkerEnvironment()

    await expect(
      persistenceOverUncallableTransaction().transaction(async () => {})
    ).rejects.toThrow('Atomic Unit projection writes are disabled for this runtime.')
  })

  it('allows only the canonical Wiki regeneration instance in the governed Demo worker', async () => {
    setGovernedDemoWorkerEnvironment()

    await expect(
      persistenceOverUncallableTransaction(true).transaction(async () => {})
    ).rejects.toBe(reachedTheDatabase)
  })

  it.each([
    ['SARA_RUNTIME_ENVIRONMENT', 'development'],
    ['SARA_WORKER_PROCESS_ENABLED', 'false'],
    ['SARA_WORKER_RELEASE_CHANNEL', 'dev'],
    ['SARA_WORKTREE_KEY', 'other'],
  ])('denies the Wiki instance when %s is %s', async (key, value) => {
    setGovernedDemoWorkerEnvironment()
    process.env[key] = value

    await expect(
      persistenceOverUncallableTransaction(true).transaction(async () => {})
    ).rejects.toThrow('Atomic Unit projection writes are disabled for this runtime.')
  })

  it.each([
    'SARA_RUNTIME_ENVIRONMENT',
    'SARA_WORKER_PROCESS_ENABLED',
    'SARA_WORKER_RELEASE_CHANNEL',
    'SARA_WORKTREE_KEY',
  ])('denies the Wiki instance when %s is missing', async (key) => {
    setGovernedDemoWorkerEnvironment()
    delete process.env[key]

    await expect(
      persistenceOverUncallableTransaction(true).transaction(async () => {})
    ).rejects.toThrow('Atomic Unit projection writes are disabled for this runtime.')
  })

  it('denies the Wiki instance in Demo Core', async () => {
    setGovernedDemoWorkerEnvironment()
    process.env.SARA_PROCESS_NAME = 'sara-core-demo'

    await expect(
      persistenceOverUncallableTransaction(true).transaction(async () => {})
    ).rejects.toThrow('Atomic Unit projection writes are disabled for this runtime.')
  })

  it('lets the explicit kill switch deny the Wiki instance in the governed Demo worker', async () => {
    setGovernedDemoWorkerEnvironment()
    process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED = 'false'

    await expect(
      persistenceOverUncallableTransaction(true).transaction(async () => {})
    ).rejects.toThrow('Atomic Unit projection writes are disabled for this runtime.')
  })

  it('fails closed when the explicit env switch is set, regardless of process name', async () => {
    process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED = 'false'
    process.env.SARA_PROCESS_NAME = 'sara-core-dev-preview'

    await expect(
      persistenceOverUncallableTransaction().transaction(async () => {})
    ).rejects.toThrow('Atomic Unit projection writes are disabled for this runtime.')
  })

  it('lets a non-Demo runtime reach the transaction start (the guard does not fire)', async () => {
    delete process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED
    process.env.SARA_PROCESS_NAME = 'sara-core-dev-preview'

    await expect(persistenceOverUncallableTransaction().transaction(async () => {})).rejects.toBe(
      reachedTheDatabase
    )
  })
})
