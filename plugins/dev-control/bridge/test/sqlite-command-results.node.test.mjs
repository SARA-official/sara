import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, it } from 'node:test'

import { CommandResultLedger, openSqliteCommandResultStore } from '@sara/dev-control/bridge'

const roots = []
const stores = []

const testRoot = () => {
  const parent = mkdtempSync(join(process.cwd(), '.sara-dev-control-command-results-'))
  chmodSync(parent, 0o700)
  roots.push(parent)
  return join(parent, 'store')
}

const open = async (rootDirectory) => {
  const store = await openSqliteCommandResultStore({
    rootDirectory,
    clock: { now: () => 100 },
  })
  stores.push(store)
  return store
}

afterEach(async () => {
  await Promise.allSettled(stores.splice(0).map((store) => store.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('persists delivery, acknowledgement, application and retry outcomes across reopen', async () => {
  const rootDirectory = testRoot()
  let store = await open(rootDirectory)
  let ledger = new CommandResultLedger(store)

  assert.equal(
    await ledger.deliver({
      commandId: 'command-1',
      idempotencyKey: 'idempotency-1',
      payloadSha256: 'a'.repeat(64),
      hostId: 'host-1',
      deliveredAtMs: 101,
    }),
    'created'
  )
  await ledger.acknowledge('command-1', 102)
  await ledger.apply('command-1', { appliedAtMs: 103 })
  await store.close()
  stores.splice(stores.indexOf(store), 1)

  store = await open(rootDirectory)
  ledger = new CommandResultLedger(store)
  assert.deepEqual(await store.get('command-1'), {
    commandId: 'command-1',
    idempotencyKey: 'idempotency-1',
    payloadSha256: 'a'.repeat(64),
    hostId: 'host-1',
    deliveredAtMs: 101,
    applicationState: 'applied',
    deliveryAttempts: 1,
    retryCount: 0,
    terminalOutcome: 'applied',
    acknowledgedAtMs: 102,
    appliedAtMs: 103,
    failureCode: null,
    waiverReason: null,
    waiverActor: null,
  })
  assert.equal((await store.findByIdempotencyKey('idempotency-1'))?.commandId, 'command-1')
  assert.equal(lstatSync(rootDirectory).mode & 0o777, 0o700)
  assert.equal(lstatSync(join(rootDirectory, 'spool.sqlite3')).mode & 0o777, 0o600)

  assert.equal(
    await ledger.deliver({
      commandId: 'command-2',
      idempotencyKey: 'idempotency-2',
      payloadSha256: 'b'.repeat(64),
      hostId: 'host-1',
      deliveredAtMs: 104,
    }),
    'created'
  )
  await ledger.recordFailure('command-2', { failureCode: 'temporary', terminal: false })
  await ledger.retry('command-2')
  assert.equal((await store.get('command-2'))?.retryCount, 1)
})

it('serializes delivery admission and competing terminal outcomes in SQLite transactions', async () => {
  const store = await open(testRoot())
  const ledger = new CommandResultLedger(store)
  const sharedDelivery = {
    idempotencyKey: 'shared-idempotency',
    payloadSha256: 'c'.repeat(64),
    hostId: 'host-1',
    deliveredAtMs: 101,
  }

  const admissions = await Promise.all([
    ledger.deliver({ ...sharedDelivery, commandId: 'command-a' }),
    ledger.deliver({ ...sharedDelivery, commandId: 'command-b' }),
  ])
  assert.deepEqual(admissions.sort(), ['created', 'duplicate'])

  const commandId = admissions[0] === 'created' ? 'command-a' : 'command-b'
  await ledger.acknowledge(commandId, 102)
  const outcomes = await Promise.allSettled([
    ledger.apply(commandId, { appliedAtMs: 103 }),
    ledger.waive(commandId, { actor: 'owner-1', reason: 'host retired' }),
  ])
  assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1)
  assert.equal(outcomes.filter(({ status }) => status === 'rejected').length, 1)
  assert.equal(
    (await store.get(commandId))?.terminalOutcome,
    outcomes[0]?.status === 'fulfilled' ? 'applied' : 'waived'
  )
})

it('quarantines a command-result database whose schema identity was corrupted', async () => {
  const rootDirectory = testRoot()
  const store = await open(rootDirectory)
  await store.close()
  stores.splice(stores.indexOf(store), 1)

  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(join(rootDirectory, 'spool.sqlite3'))
  database.exec('PRAGMA user_version = 999')
  database.close()

  await assert.rejects(open(rootDirectory), (error) => {
    assert.equal(error?.code, 'DURABLE_SPOOL_CORRUPT')
    return true
  })
  assert.equal(readdirSync(rootDirectory).includes('QUARANTINED'), true)
  assert.equal(readdirSync(join(rootDirectory, 'quarantine')).length, 1)
})
