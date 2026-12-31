import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import { toolBrokerRolloutLockKey } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import { withEmailAtomicUnitMaterializationSharedLock } from './EmailAtomicUnitMaterializationRolloutFence'

const KEY = Object.freeze({
  tenant_id: '11111111-1111-4111-8111-111111111111',
  capability_id: 'atomic-units.email-message-extraction',
  capability_version: '1.0.0',
})

describe('EmailAtomicUnitMaterializationRolloutFence advisory lock', () => {
  let db: Kysely<Database>

  beforeEach(() => {
    db = createTestDb()
  })

  afterEach(async () => {
    await db.destroy()
  })

  it('allows concurrent shared egress and blocks the canonical exclusive rollout key until release', async () => {
    let announceShared = () => {}
    const sharedHasLock = new Promise<void>((resolve) => {
      announceShared = resolve
    })
    let releaseShared = () => {}
    const sharedReleased = new Promise<void>((resolve) => {
      releaseShared = resolve
    })
    const sharedHolder = db.transaction().execute((transaction) =>
      withEmailAtomicUnitMaterializationSharedLock(transaction, KEY, async () => {
        announceShared()
        await sharedReleased
      })
    )

    await sharedHasLock
    await expect(
      db
        .transaction()
        .execute((transaction) =>
          withEmailAtomicUnitMaterializationSharedLock(transaction, KEY, async () => 'concurrent')
        )
    ).resolves.toBe('concurrent')

    const lockKey = toolBrokerRolloutLockKey(
      KEY.tenant_id,
      KEY.capability_id,
      KEY.capability_version
    )
    let exclusiveSettled = false
    const exclusive = db
      .transaction()
      .execute(async (transaction) => {
        await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(
          transaction
        )
      })
      .then(() => {
        exclusiveSettled = true
      })

    await waitForExclusiveWaiter(db, lockKey)
    expect(exclusiveSettled).toBe(false)

    releaseShared()
    await sharedHolder
    await exclusive
    expect(exclusiveSettled).toBe(true)
  })
})

async function waitForExclusiveWaiter(db: Kysely<Database>, lockKey: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const locks = await sql<{ granted: boolean }>`
      SELECT granted
      FROM pg_locks,
           (SELECT hashtextextended(${lockKey}, 0) AS key) AS advisory
      WHERE locktype = 'advisory'
        AND objsubid = 1
        AND classid = ((advisory.key >> 32) & 4294967295)::oid
        AND objid = (advisory.key & 4294967295)::oid
    `.execute(db)
    if (locks.rows.some((row) => !row.granted)) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Exclusive rollout lock did not queue behind the shared provider fence.')
}
