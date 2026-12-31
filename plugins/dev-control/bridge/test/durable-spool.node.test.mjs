import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DurableSpoolOutcomeIndeterminateError,
  DurableSpoolStorageError,
  InvalidSpoolTransition,
  openSqliteDurableSpool,
  retryDelayMilliseconds,
  sha256CanonicalBridgeJson,
} from '@sara/dev-control/bridge'

const roots = []
const stores = []
const workers = []
const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sqlite-spool-worker.mjs')

const testRoot = () => {
  const parent = mkdtempSync(join(process.cwd(), '.sara-dev-control-spool-'))
  chmodSync(parent, 0o700)
  roots.push(parent)
  return join(parent, 'store')
}

const deepTestRoot = () => {
  const root = testRoot()
  let parent = dirname(root)
  for (let depth = 0; depth < 20; depth += 1) {
    parent = join(parent, `protected-${String(depth)}`)
    mkdirSync(parent, { mode: 0o700 })
  }
  return join(parent, 'store')
}

const clock = (now) => ({ now: () => now })

const record = (id, idempotencyKey = `idem-${id}`, value = id, availableAt = 100) => {
  const payload = { event_id: id, data: { value } }
  return {
    id,
    idempotencyKey,
    payloadSha256: sha256CanonicalBridgeJson(payload),
    payload,
    state: 'pending',
    attempts: 0,
    availableAt,
    leaseId: null,
    leaseExpiresAt: null,
    fencingToken: 0,
    failureCode: null,
  }
}

const open = async (rootDirectory, overrides = {}) => {
  const store = await openSqliteDurableSpool({
    rootDirectory,
    clock: clock(90),
    ...overrides,
  })
  stores.push(store)
  return store
}

const describeThrown = (value) => {
  if (value instanceof Error) {
    const name = value.constructor?.name ?? value.name ?? 'Error'
    return value.message ? `${name}: ${value.message}` : name
  }
  return `${typeof value} ${String(value)}`
}

const rejectsWithCode = async (promise, code) => {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.code, code)
    return true
  })
}

const startWorker = (input) => {
  const worker = fork(fixture, [JSON.stringify(input)], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  workers.push(worker)
  return worker
}

const nextWorkerMessage = (worker, expectedType) =>
  new Promise((resolve, reject) => {
    const onExit = (code, signal) => {
      reject(new Error(`Worker exited before ${expectedType}: ${code ?? signal}`))
    }
    worker.once('exit', onExit)
    worker.on('message', function onMessage(message) {
      if (message?.type === 'error') {
        worker.off('exit', onExit)
        worker.off('message', onMessage)
        reject(new Error(message.message))
      } else if (message?.type === expectedType) {
        worker.off('exit', onExit)
        worker.off('message', onMessage)
        resolve(message)
      }
    })
  })

const stopWorker = async (worker) => {
  if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL')
  await new Promise((resolve) => {
    if (worker.exitCode !== null || worker.signalCode !== null) resolve()
    else worker.once('exit', resolve)
  })
  const index = workers.indexOf(worker)
  if (index >= 0) workers.splice(index, 1)
}

afterEach(async () => {
  for (const worker of workers.splice(0)) {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL')
    if (worker.exitCode === null && worker.signalCode === null)
      await new Promise((resolve) => worker.once('exit', resolve))
  }
  for (const store of stores.splice(0)) {
    try {
      await store.close()
    } catch {
      // Tests may deliberately corrupt or quarantine an open store.
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('SQLite durable bridge spool', () => {
  it('persists monotonic sequence, leases, retries, acknowledgements, and backoff over restart', async () => {
    const rootDirectory = testRoot()
    const first = await open(rootDirectory, {
      clock: clock(90),
      retryBaseMilliseconds: 100,
      retryMaximumMilliseconds: 1_000,
    })
    const firstRecord = record('event-1')
    const secondRecord = record('event-2', 'idem-event-2', 'second', 220)

    assert.equal(await first.enqueue(firstRecord), 'created')
    assert.equal(await first.enqueue(firstRecord), 'duplicate')
    assert.equal(
      await first.enqueue(record('event-1', 'idem-event-1', 'conflicting-payload')),
      'idempotency_conflict'
    )
    assert.equal(await first.enqueue(secondRecord), 'created')
    await first.close()

    const restarted = await open(rootDirectory, {
      clock: clock(91),
      retryBaseMilliseconds: 100,
      retryMaximumMilliseconds: 1_000,
    })
    const claimed = await restarted.claim({
      now: 100,
      limit: 1,
      leaseId: 'lease-1',
      leaseExpiresAt: 500,
    })
    assert.equal(claimed.length, 1)
    assert.deepEqual(
      {
        id: claimed[0].id,
        sequence: claimed[0].sequence,
        attempts: claimed[0].attempts,
        fencingToken: claimed[0].fencingToken,
        state: claimed[0].state,
      },
      { id: 'event-1', sequence: 1, attempts: 1, fencingToken: 1, state: 'in_flight' }
    )
    await assert.rejects(
      restarted.transition('event-1', {
        type: 'retry',
        now: 110,
        availableAt: 209,
        leaseId: 'lease-1',
        fencingToken: 1,
        failureCode: 'GATEWAY_OFFLINE',
      }),
      InvalidSpoolTransition
    )
    const retried = await restarted.transition('event-1', {
      type: 'retry',
      now: 110,
      availableAt: 210,
      leaseId: 'lease-1',
      fencingToken: 1,
      failureCode: 'GATEWAY_OFFLINE',
    })
    assert.equal(retried.state, 'pending')
    assert.equal(retried.availableAt, 210)
    assert.equal(retried.sequence, 1)
    assert.deepEqual(
      await restarted.claim({
        now: 209,
        limit: 1,
        leaseId: 'lease-early',
        leaseExpiresAt: 600,
      }),
      []
    )
    const reclaimed = await restarted.claim({
      now: 210,
      limit: 1,
      leaseId: 'lease-2',
      leaseExpiresAt: 600,
    })
    assert.equal(reclaimed.length, 1)
    assert.equal(reclaimed[0].id, 'event-1')
    assert.equal(reclaimed[0].sequence, 1)
    assert.equal(reclaimed[0].attempts, 2)
    assert.equal(reclaimed[0].fencingToken, 2)
    await assert.rejects(
      restarted.transition('event-1', {
        type: 'acknowledge',
        now: 220,
        leaseId: 'lease-1',
        fencingToken: 1,
      }),
      InvalidSpoolTransition
    )
    const acknowledged = await restarted.transition('event-1', {
      type: 'acknowledge',
      now: 220,
      leaseId: 'lease-2',
      fencingToken: 2,
    })
    assert.equal(acknowledged.state, 'acknowledged')
    assert.equal(acknowledged.sequence, 1)

    const next = await restarted.claim({
      now: 220,
      limit: 1,
      leaseId: 'lease-3',
      leaseExpiresAt: 700,
    })
    assert.equal(next.length, 1)
    assert.equal(next[0].id, 'event-2')
    assert.equal(next[0].sequence, 2)
    assert.equal(next[0].fencingToken, 1)
    assert.equal(await restarted.depth(['acknowledged']), 1)
    assert.equal(await restarted.depth(['in_flight']), 1)
    assert.equal(retryDelayMilliseconds(1, 100, 1_000), 100)
    assert.equal(retryDelayMilliseconds(2, 100, 1_000), 200)
    assert.equal(retryDelayMilliseconds(20, 100, 1_000), 1_000)
  })

  it('recovers an expired delivery after ACK loss and rejects every stale delivery fence', async () => {
    const rootDirectory = testRoot()
    const sender = await open(rootDirectory)
    await sender.enqueue(record('event-ack-loss'))
    const original = await sender.claim({
      now: 100,
      limit: 1,
      leaseId: 'delivery-1',
      leaseExpiresAt: 120,
    })
    assert.equal(original[0].attempts, 1)
    assert.equal(original[0].fencingToken, 1)
    await sender.close()

    const reconnected = await open(rootDirectory, { clock: clock(121) })
    const duplicateDelivery = await reconnected.claim({
      now: 120,
      limit: 1,
      leaseId: 'delivery-2',
      leaseExpiresAt: 200,
    })
    assert.equal(duplicateDelivery[0].id, 'event-ack-loss')
    assert.equal(duplicateDelivery[0].sequence, 1)
    assert.equal(duplicateDelivery[0].attempts, 2)
    assert.equal(duplicateDelivery[0].fencingToken, 2)
    await assert.rejects(
      reconnected.transition('event-ack-loss', {
        type: 'acknowledge',
        now: 130,
        leaseId: 'delivery-1',
        fencingToken: 1,
      }),
      InvalidSpoolTransition
    )
    const acknowledged = await reconnected.transition('event-ack-loss', {
      type: 'acknowledge',
      now: 130,
      leaseId: 'delivery-2',
      fencingToken: 2,
    })
    assert.equal(acknowledged.state, 'acknowledged')
  })

  it('bounds expired lease recovery to each claim window while resuming the full backlog', async () => {
    const rootDirectory = testRoot()
    const sender = await open(rootDirectory)
    for (let sequence = 1; sequence <= 6; sequence += 1) {
      await sender.enqueue(record(`event-expired-window-${sequence}`))
    }
    assert.equal(
      (
        await sender.claim({
          now: 100,
          limit: 6,
          leaseId: 'offline-delivery',
          leaseExpiresAt: 110,
        })
      ).length,
      6
    )
    await sender.close()

    const resumed = await open(rootDirectory)
    for (let window = 0; window < 3; window += 1) {
      const leaseId = `resume-window-${window + 1}`
      const claimed = await resumed.claim({
        now: 120,
        limit: 2,
        leaseId,
        leaseExpiresAt: 200,
      })
      assert.deepEqual(
        claimed.map(({ sequence }) => sequence),
        [window * 2 + 1, window * 2 + 2]
      )
      for (let sequence = window * 2 + 3; sequence <= 6; sequence += 1) {
        assert.equal(
          (await resumed.reconcile(`event-expired-window-${sequence}`))?.state,
          'in_flight'
        )
      }
      for (const candidate of claimed) {
        await resumed.transition(candidate.id, {
          type: 'acknowledge',
          now: 121,
          leaseId,
          fencingToken: candidate.fencingToken,
        })
      }
    }

    assert.equal(await resumed.depth(['acknowledged']), 6)
    for (let sequence = 1; sequence <= 6; sequence += 1) {
      assert.equal((await resumed.reconcile(`event-expired-window-${sequence}`))?.attempts, 2)
    }
  })

  it('drains an offline burst after restart and recovers an expired lease without silent loss', async () => {
    const rootDirectory = testRoot()
    const burstSize = 24
    const queued = await open(rootDirectory, { clock: clock(90) })
    for (let index = 1; index <= burstSize; index += 1) {
      const id = `event-offline-burst-${String(index).padStart(2, '0')}`
      assert.equal(await queued.enqueue(record(id, `idem-${id}`, index)), 'created')
    }
    assert.equal(await queued.depth(['pending']), burstSize)
    await queued.close()

    const firstConnection = await open(rootDirectory, { clock: clock(100) })
    const interruptedBatch = await firstConnection.claim({
      now: 100,
      limit: 7,
      leaseId: 'before-disconnect',
      leaseExpiresAt: 110,
    })
    assert.deepEqual(
      interruptedBatch.map((candidate) => candidate.sequence),
      [1, 2, 3, 4, 5, 6, 7]
    )
    for (const candidate of interruptedBatch.slice(0, -1)) {
      await firstConnection.transition(candidate.id, {
        type: 'acknowledge',
        now: 101,
        leaseId: 'before-disconnect',
        fencingToken: candidate.fencingToken,
      })
    }
    await firstConnection.close()

    const reconnected = await open(rootDirectory, { clock: clock(111) })
    const acknowledgedSequences = new Set(
      interruptedBatch.slice(0, -1).map(({ sequence }) => sequence)
    )
    const resumedSequences = []
    let batchNumber = 0
    while (true) {
      batchNumber += 1
      const leaseId = `after-reconnect-${batchNumber}`
      const batch = await reconnected.claim({
        now: 111,
        limit: 5,
        leaseId,
        leaseExpiresAt: 211,
      })
      assert.ok(batch.length <= 5)
      if (batch.length === 0) break
      for (const candidate of batch) {
        resumedSequences.push(candidate.sequence)
        acknowledgedSequences.add(candidate.sequence)
        await reconnected.transition(candidate.id, {
          type: 'acknowledge',
          now: 112,
          leaseId,
          fencingToken: candidate.fencingToken,
        })
      }
    }

    assert.deepEqual(
      resumedSequences,
      Array.from({ length: burstSize - 6 }, (_, index) => index + 7)
    )
    assert.equal(acknowledgedSequences.size, burstSize)
    assert.deepEqual(
      [...acknowledgedSequences].sort((left, right) => left - right),
      Array.from({ length: burstSize }, (_, index) => index + 1)
    )
    assert.equal(await reconnected.depth(['pending', 'in_flight']), 0)
    assert.equal(await reconnected.depth(['acknowledged']), burstSize)

    for (let index = 1; index <= burstSize; index += 1) {
      const id = `event-offline-burst-${String(index).padStart(2, '0')}`
      const durable = await reconnected.reconcile(id)
      assert.equal(durable?.state, 'acknowledged')
      assert.equal(durable?.sequence, index)
      assert.equal(durable?.attempts, index === 7 ? 2 : 1)
    }
  })

  it('recovers a committed record after an abrupt process death without close', async () => {
    const rootDirectory = testRoot()
    const initialized = await open(rootDirectory)
    await initialized.close()
    const worker = startWorker({
      mode: 'crash-after-commit',
      rootDirectory,
      id: 'event-process-crash',
    })
    await nextWorkerMessage(worker, 'committed')
    await stopWorker(worker)

    const recovered = await open(rootDirectory)
    const durable = await recovered.reconcile('event-process-crash')
    assert.equal(durable?.id, 'event-process-crash')
    assert.equal(durable?.state, 'pending')
    assert.equal(durable?.sequence, 1)
  })

  it('rolls back a hot journal left by a killed transaction process', async () => {
    const rootDirectory = testRoot()
    const store = await open(rootDirectory)
    await store.enqueue(record('event-hot-journal'))
    await store.close()
    const worker = startWorker({
      mode: 'hold-uncommitted',
      databasePath: join(rootDirectory, 'spool.sqlite3'),
      id: 'event-hot-journal',
    })
    await nextWorkerMessage(worker, 'transaction-open')
    await stopWorker(worker)

    const recovered = await open(rootDirectory)
    assert.equal((await recovered.reconcile('event-hot-journal'))?.failureCode, null)
  })

  it('atomically deduplicates and claims across two independent Node processes', async () => {
    const rootDirectory = testRoot()
    const initialized = await open(rootDirectory)
    await initialized.close()
    const first = startWorker({
      mode: 'concurrent',
      rootDirectory,
      id: 'event-concurrent',
      leaseId: 'worker-1',
    })
    const second = startWorker({
      mode: 'concurrent',
      rootDirectory,
      id: 'event-concurrent',
      leaseId: 'worker-2',
    })
    await Promise.all([nextWorkerMessage(first, 'ready'), nextWorkerMessage(second, 'ready')])
    first.send('go')
    second.send('go')
    const [firstResult, secondResult] = await Promise.all([
      nextWorkerMessage(first, 'result'),
      nextWorkerMessage(second, 'result'),
    ])
    assert.deepEqual([firstResult.enqueue, secondResult.enqueue].sort(), ['created', 'duplicate'])
    assert.equal(firstResult.claimed.length + secondResult.claimed.length, 1)
    assert.equal([...firstResult.claimed, ...secondResult.claimed][0], 'event-concurrent')
    await Promise.all([stopWorker(first), stopWorker(second)])
  })

  it('bounds a claim by both record count and canonical payload bytes', async () => {
    const store = await open(testRoot(), {
      maximumPayloadBytes: 160,
      maximumClaimBytes: 160,
    })
    await store.enqueue(record('event-batch-1', 'idem-batch-1', 'x'.repeat(80)))
    await store.enqueue(record('event-batch-2', 'idem-batch-2', 'y'.repeat(80)))

    const firstBatch = await store.claim({
      now: 100,
      limit: 100,
      leaseId: 'batch-1',
      leaseExpiresAt: 200,
    })
    assert.equal(firstBatch.length, 1)
    assert.equal(firstBatch[0].id, 'event-batch-1')
  })

  it('rejects incompatible lower reopen limits instead of wedging a pending record', async () => {
    const rootDirectory = testRoot()
    const original = await open(rootDirectory, {
      maximumPayloadBytes: 512,
      maximumClaimBytes: 512,
    })
    await original.enqueue(record('event-reopen-limit', 'idem-reopen-limit', 'x'.repeat(240)))
    await original.close()

    await rejectsWithCode(
      open(rootDirectory, { maximumPayloadBytes: 128, maximumClaimBytes: 128 }),
      'DURABLE_SPOOL_CAPACITY_EXCEEDED'
    )
    assert.equal(readdirSync(rootDirectory).includes('QUARANTINED'), false)

    const compatible = await open(rootDirectory, {
      maximumPayloadBytes: 512,
      maximumClaimBytes: 512,
    })
    const claimed = await compatible.claim({
      now: 100,
      limit: 1,
      leaseId: 'reopen-limit-worker',
      leaseExpiresAt: 200,
    })
    assert.equal(claimed[0]?.id, 'event-reopen-limit')

    const recordLimitRoot = testRoot()
    const twoRecords = await open(recordLimitRoot, { maximumRecords: 2 })
    await twoRecords.enqueue(record('event-record-limit-1'))
    await twoRecords.enqueue(record('event-record-limit-2'))
    await twoRecords.close()
    await rejectsWithCode(
      open(recordLimitRoot, { maximumRecords: 1 }),
      'DURABLE_SPOOL_CAPACITY_EXCEEDED'
    )
  })

  it('rejects deeply nested payloads before recursive canonicalization', async () => {
    const store = await open(testRoot())
    let payload = { leaf: true }
    for (let depth = 0; depth < 65; depth += 1) payload = { child: payload }
    const candidate = record('event-deep-payload')
    candidate.payload = payload
    candidate.payloadSha256 = '0'.repeat(64)
    await assert.rejects(store.enqueue(candidate), /structural limits/u)
    let getterCalls = 0
    const accessorCandidate = record('event-accessor')
    Object.defineProperty(accessorCandidate, 'payload', {
      enumerable: true,
      get: () => {
        getterCalls += 1
        return { forbidden: true }
      },
    })
    await assert.rejects(store.enqueue(accessorCandidate), /accessor fields/u)
    assert.equal(getterCalls, 0)
    assert.equal(await store.depth(['pending']), 0)
  })

  // The identity change is injected deterministically, inside the write transaction: the spool
  // reads its trusted clock exactly once per enqueue, after the pre-transaction identity check and
  // before COMMIT, so an armed clock revokes the database's owner-only mode at a point the
  // pre-check has already passed and only the post-COMMIT revalidation can observe. SQLite commits
  // through its already-open descriptor regardless of the mode, so the record is durable and the
  // outcome must be reported as indeterminate. An earlier fixture raced a second process against
  // the microsecond gap between rollback-journal deletion and that revalidation and missed it on
  // roughly one run in ten. If the clock read ever moves out of the transaction this test fails
  // loudly -- `invalidations` or the outcome type -- rather than passing silently, so do not
  // relax, tolerate, retry or skip the assertions below.
  it('reports a post-COMMIT identity failure as indeterminate and reconciles after reopen', async () => {
    const rootDirectory = deepTestRoot()
    const databasePath = join(rootDirectory, 'spool.sqlite3')
    let armed = false
    let invalidations = 0
    const store = await open(rootDirectory, {
      maximumPayloadBytes: 900_000,
      clock: {
        now: () => {
          if (armed) {
            armed = false
            invalidations += 1
            chmodSync(databasePath, 0o640)
          }
          return 90
        },
      },
    })
    let outcome
    try {
      armed = true
      await store.enqueue(record('event-reconcile', 'idem-event-reconcile', 'x'.repeat(700_000)))
      assert.fail('Expected post-COMMIT validation to fail closed.')
    } catch (error) {
      outcome = error
    } finally {
      armed = false
    }
    assert.equal(invalidations, 1)
    assert.ok(
      outcome instanceof DurableSpoolOutcomeIndeterminateError,
      `Expected DurableSpoolOutcomeIndeterminateError, got ${describeThrown(outcome)}`
    )
    assert.equal(outcome.code, 'DURABLE_SPOOL_OUTCOME_INDETERMINATE')
    assert.equal(outcome.operation, 'enqueue')
    assert.deepEqual(outcome.recordIds, ['event-reconcile'])
    assert.equal(Object.isFrozen(outcome.recordIds), true)
    assert.throws(() => outcome.recordIds.push('forged'), TypeError)
    await rejectsWithCode(store.depth(['pending']), 'DURABLE_SPOOL_CLOSED')

    chmodSync(databasePath, 0o600)
    const reopened = await open(rootDirectory, { maximumPayloadBytes: 900_000 })
    assert.equal((await reopened.reconcile('event-reconcile'))?.payload.event_id, 'event-reconcile')
    assert.equal(await reopened.reconcile('event-missing'), null)
  })

  it('enforces record, payload, and SQLite page limits without dropping durable data', async () => {
    const recordBound = await open(testRoot(), { maximumRecords: 1 })
    await recordBound.enqueue(record('event-capacity-1'))
    await rejectsWithCode(
      recordBound.enqueue(record('event-capacity-2')),
      'DURABLE_SPOOL_CAPACITY_EXCEEDED'
    )
    assert.equal(await recordBound.depth(['pending']), 1)

    const payloadBound = await open(testRoot(), { maximumPayloadBytes: 32 })
    await rejectsWithCode(
      payloadBound.enqueue(record('event-large', 'idem-large', 'x'.repeat(200))),
      'DURABLE_SPOOL_CAPACITY_EXCEEDED'
    )

    const byteBound = await open(testRoot(), {
      maximumDatabaseBytes: 64 * 1024,
      maximumPayloadBytes: 8 * 1024,
      maximumRecords: 1_000,
    })
    let capacityReached = false
    for (let index = 0; index < 100 && !capacityReached; index += 1) {
      try {
        await byteBound.enqueue(
          record(`event-byte-${index}`, `idem-byte-${index}`, `${index}:${'x'.repeat(4_000)}`)
        )
      } catch (error) {
        assert.equal(error?.code, 'DURABLE_SPOOL_CAPACITY_EXCEEDED')
        capacityReached = true
      }
    }
    assert.equal(capacityReached, true)
  })

  it('requires a canonical owner-only root and preserves database identity and modes', async () => {
    const rootDirectory = testRoot()
    const store = await open(rootDirectory)
    await store.enqueue(record('event-secure'))
    assert.equal(lstatSync(rootDirectory).mode & 0o777, 0o700)
    assert.equal(lstatSync(join(rootDirectory, 'spool.sqlite3')).mode & 0o777, 0o600)
    await store.close()

    chmodSync(join(rootDirectory, 'spool.sqlite3'), 0o644)
    await rejectsWithCode(open(rootDirectory), 'DURABLE_SPOOL_SECURITY_INVALID')

    const insecureRoot = testRoot()
    mkdirSync(insecureRoot, { mode: 0o755 })
    chmodSync(insecureRoot, 0o755)
    await rejectsWithCode(open(insecureRoot), 'DURABLE_SPOOL_SECURITY_INVALID')

    const symlinkRoot = testRoot()
    const symlinkParent = dirname(symlinkRoot)
    const target = join(symlinkParent, 'target')
    mkdirSync(target, { mode: 0o700 })
    const linkedRoot = symlinkRoot
    symlinkSync(target, linkedRoot, 'dir')
    await rejectsWithCode(open(linkedRoot), 'DURABLE_SPOOL_SECURITY_INVALID')

    const databaseSymlinkRoot = testRoot()
    const databaseSymlinkStore = await open(databaseSymlinkRoot)
    await databaseSymlinkStore.close()
    const originalDatabase = join(databaseSymlinkRoot, 'spool.sqlite3')
    const movedDatabase = join(databaseSymlinkRoot, '..', 'moved.sqlite3')
    renameSync(originalDatabase, movedDatabase)
    symlinkSync(movedDatabase, originalDatabase, 'file')
    await rejectsWithCode(open(databaseSymlinkRoot), 'DURABLE_SPOOL_SECURITY_INVALID')

    const journalSymlinkRoot = testRoot()
    const journalSymlinkStore = await open(journalSymlinkRoot)
    await journalSymlinkStore.close()
    symlinkSync(
      join(journalSymlinkRoot, 'spool.sqlite3'),
      join(journalSymlinkRoot, 'spool.sqlite3-journal'),
      'file'
    )
    await rejectsWithCode(open(journalSymlinkRoot), 'DURABLE_SPOOL_SECURITY_INVALID')
  })

  it('enforces and continuously rechecks the protected ancestor ownership boundary', async () => {
    const rootDirectory = testRoot()
    const parent = dirname(rootDirectory)
    const store = await open(rootDirectory)
    await store.enqueue(record('event-protected-parent'))

    chmodSync(parent, 0o770)
    await rejectsWithCode(store.depth(['pending']), 'DURABLE_SPOOL_SECURITY_INVALID')
    chmodSync(parent, 0o700)
    assert.equal(await store.depth(['pending']), 1)

    const rejectedRoot = testRoot()
    chmodSync(dirname(rejectedRoot), 0o707)
    await rejectsWithCode(open(rejectedRoot), 'DURABLE_SPOOL_SECURITY_INVALID')
    chmodSync(dirname(rejectedRoot), 0o700)
  })

  it('uses full integrity validation when quick_check misses a UNIQUE index violation', async () => {
    const rootDirectory = testRoot()
    const store = await open(rootDirectory, { clock: clock(450) })
    await store.enqueue(record('event-index-corrupt'))
    await store.close()
    const databasePath = join(rootDirectory, 'spool.sqlite3')

    let database = new DatabaseSync(databasePath)
    const table = database
      .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'spool_records'")
      .get()
    database.exec('PRAGMA writable_schema = ON')
    database
      .prepare(
        "DELETE FROM sqlite_schema WHERE name IN ('sqlite_autoindex_spool_records_1', 'sqlite_autoindex_spool_records_2')"
      )
      .run()
    database
      .prepare(
        "UPDATE sqlite_schema SET sql = replace(replace(sql, 'id TEXT NOT NULL UNIQUE CHECK', 'id TEXT NOT NULL CHECK'), 'idempotency_key TEXT NOT NULL UNIQUE CHECK', 'idempotency_key TEXT NOT NULL CHECK') WHERE name = 'spool_records'"
      )
      .run()
    database.exec('PRAGMA writable_schema = RESET')
    database.close()

    database = new DatabaseSync(databasePath)
    database.exec('VACUUM')
    database.exec(`
      INSERT INTO spool_records (
        id, idempotency_key, payload_sha256, payload_json, payload_bytes, state, attempts,
        available_at, lease_id, lease_expires_at, fencing_token, failure_code, created_at
      )
      SELECT id, idempotency_key || '-duplicate', payload_sha256, payload_json, payload_bytes,
             state, attempts, available_at, lease_id, lease_expires_at, fencing_token,
             failure_code, created_at
      FROM spool_records;
      CREATE INDEX temporary_spool_id_index ON spool_records(id);
      CREATE UNIQUE INDEX temporary_spool_idempotency_index ON spool_records(idempotency_key);
    `)
    database.exec('PRAGMA writable_schema = ON')
    database.prepare("UPDATE sqlite_schema SET sql = ? WHERE name = 'spool_records'").run(table.sql)
    database
      .prepare(
        "UPDATE sqlite_schema SET name = 'sqlite_autoindex_spool_records_1', sql = NULL WHERE name = 'temporary_spool_id_index'"
      )
      .run()
    database
      .prepare(
        "UPDATE sqlite_schema SET name = 'sqlite_autoindex_spool_records_2', sql = NULL WHERE name = 'temporary_spool_idempotency_index'"
      )
      .run()
    database.exec('PRAGMA writable_schema = RESET')
    database.close()

    database = new DatabaseSync(databasePath)
    const quickCheck = database.prepare('PRAGMA quick_check').all()
    assert.equal(quickCheck.length, 1)
    assert.equal(quickCheck[0]?.quick_check, 'ok')
    assert.match(
      String(database.prepare('PRAGMA integrity_check').get()?.integrity_check),
      /non-unique entry in index sqlite_autoindex_spool_records_1/u
    )
    database.close()

    await rejectsWithCode(open(rootDirectory, { clock: clock(451) }), 'DURABLE_SPOOL_CORRUPT')
    assert.equal(lstatSync(join(rootDirectory, 'QUARANTINED')).mode & 0o777, 0o600)
  })

  it('quarantines committed SQLite corruption and refuses every later reopen', async () => {
    const rootDirectory = testRoot()
    const store = await open(rootDirectory, { clock: clock(500) })
    await store.enqueue(record('event-corrupt'))
    await store.close()

    const database = new DatabaseSync(join(rootDirectory, 'spool.sqlite3'))
    database
      .prepare("UPDATE spool_records SET payload_sha256 = ? WHERE id = 'event-corrupt'")
      .run('f'.repeat(64))
    database.close()

    await rejectsWithCode(open(rootDirectory, { clock: clock(501) }), 'DURABLE_SPOOL_CORRUPT')
    assert.equal(lstatSync(join(rootDirectory, 'QUARANTINED')).mode & 0o777, 0o600)
    assert.equal(readdirSync(join(rootDirectory, 'quarantine')).length, 1)
    await rejectsWithCode(open(rootDirectory, { clock: clock(502) }), 'DURABLE_SPOOL_CORRUPT')
  })

  it('quarantines a missing middle or tail record instead of accepting silent sequence loss', async () => {
    for (const missingSequence of [2, 3]) {
      const rootDirectory = testRoot()
      const store = await open(rootDirectory, { clock: clock(600 + missingSequence) })
      for (let sequence = 1; sequence <= 3; sequence += 1) {
        await store.enqueue(record(`event-gap-${missingSequence}-${sequence}`))
      }
      await store.close()

      const database = new DatabaseSync(join(rootDirectory, 'spool.sqlite3'))
      database.prepare('DELETE FROM spool_records WHERE sequence = ?').run(missingSequence)
      assert.equal(database.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
      database.close()

      await rejectsWithCode(
        open(rootDirectory, { clock: clock(610 + missingSequence) }),
        'DURABLE_SPOOL_CORRUPT'
      )
      assert.equal(lstatSync(join(rootDirectory, 'QUARANTINED')).mode & 0o777, 0o600)
    }
  })

  it('quarantines a non-SQLite database before exposing any record', async () => {
    const rootDirectory = testRoot()
    const store = await open(rootDirectory, { clock: clock(700) })
    await store.enqueue(record('event-not-a-database'))
    await store.close()
    writeFileSync(join(rootDirectory, 'spool.sqlite3'), 'not a sqlite database', { mode: 0o600 })

    await assert.rejects(open(rootDirectory, { clock: clock(701) }), DurableSpoolStorageError)
    await rejectsWithCode(open(rootDirectory, { clock: clock(702) }), 'DURABLE_SPOOL_CORRUPT')
  })
})
