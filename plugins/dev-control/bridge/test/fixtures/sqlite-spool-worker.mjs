import { DatabaseSync } from 'node:sqlite'
import process from 'node:process'

import { openSqliteDurableSpool, sha256CanonicalBridgeJson } from '@sara/dev-control/bridge'

const input = JSON.parse(process.argv[2] ?? 'null')

const candidate = (id) => {
  const payload = { event_id: id, data: { value: id } }
  return {
    id,
    idempotencyKey: `idem-${id}`,
    payloadSha256: sha256CanonicalBridgeJson(payload),
    payload,
    state: 'pending',
    attempts: 0,
    availableAt: 100,
    leaseId: null,
    leaseExpiresAt: null,
    fencingToken: 0,
    failureCode: null,
  }
}

const send = (message) => process.send?.(message)

const run = async () => {
  if (input.mode === 'hold-uncommitted') {
    const database = new DatabaseSync(input.databasePath)
    database.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; BEGIN IMMEDIATE;')
    database
      .prepare("UPDATE spool_records SET failure_code = 'UNCOMMITTED' WHERE id = ?")
      .run(input.id)
    send({ type: 'transaction-open' })
    setInterval(() => undefined, 60_000)
    return
  }

  const store = await openSqliteDurableSpool({
    rootDirectory: input.rootDirectory,
    clock: { now: () => 90 },
  })
  if (input.mode === 'crash-after-commit') {
    await store.enqueue(candidate(input.id))
    send({ type: 'committed' })
    setInterval(() => undefined, 60_000)
    return
  }
  if (input.mode === 'concurrent') {
    send({ type: 'ready' })
    await new Promise((resolve) => process.once('message', resolve))
    const enqueue = await store.enqueue(candidate(input.id))
    const claimed = await store.claim({
      now: 100,
      limit: 1,
      leaseId: input.leaseId,
      leaseExpiresAt: 200,
    })
    await store.close()
    send({ type: 'result', enqueue, claimed: claimed.map((record) => record.id) })
    return
  }
  throw new Error('Unsupported durable-spool worker mode.')
}

run().catch((error) => {
  send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  process.exitCode = 1
})
