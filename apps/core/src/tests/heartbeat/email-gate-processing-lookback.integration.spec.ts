/**
 * Processing lookback — gate discovery, against a real database.
 *
 * The lookback is a *discovery* filter: `email.gate` discovery must not return mail older than the
 * tenant's configured window, and everything the gate never discovers stays untouched (raw state
 * preserved, no stamping, no deletion). That semantic lives in one compiled SQL predicate, so the
 * only honest place to assert it is a database with real rows — a mocked query builder would just
 * re-state the predicate back to itself.
 *
 * Run:
 *   pnpm test-db run --mode baseline --timeout 600 -- pnpm test:integration:core -- \
 *     src/tests/heartbeat/email-gate-processing-lookback.integration.spec.ts
 */
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { EmailGateLane } from '../../heartbeat/lanes/emailGateLane'
import type { EmailMessageItem, LaneModuleOptions } from '../../heartbeat/lanes/types'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from './test-fixtures'

const tenantId = id()
const userId = id()
const accountId = id()

let db: Kysely<Database>
let previousAllowAll: string | undefined

const DAY_MS = 24 * 3600 * 1000

function laneOptions(): LaneModuleOptions {
  return {
    db,
    queue: {} as never,
    worker_id: 'lookback-test-worker',
    batch_size: 500,
    lease_duration_seconds: 120,
  } as unknown as LaneModuleOptions
}

/** Discovery is cross-tenant, so only this spec's own tenant is inspected. */
async function discoverOwnMessageIds(): Promise<string[]> {
  const result = await new EmailGateLane().discover(laneOptions())
  return (result.items as EmailMessageItem[])
    .filter((item) => item.tenant_id === tenantId)
    .map((item) => item.message_id)
    .sort()
}

async function seedMessage(receivedAt: Date): Promise<string> {
  const messageId = await createEmailMessage(db, {
    tenantId,
    userId,
    accountId,
    spamState: 'done',
    direction: 'inbound',
  })
  await db
    .updateTable('email_message')
    .set({ received_at: receivedAt })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', messageId)
    .execute()
  return messageId
}

async function setStoredLaneASettings(value: Record<string, unknown> | null): Promise<void> {
  await db
    .deleteFrom('user_settings')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('key', '=', 'email_gate_lane_a')
    .execute()
  if (value === null) return
  await db
    .insertInto('user_settings')
    .values({
      tenant_id: tenantId,
      user_id: userId,
      key: 'email_gate_lane_a',
      value: value as never,
    })
    .execute()
}

/** Raw state of a message, to prove exclusion never mutates anything. */
async function readRawState(messageId: string) {
  return db
    .selectFrom('email_message')
    .select(['id', 'gate_state', 'sync_state', 'spam_state', 'deleted_at', 'gate_processed_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', messageId)
    .executeTakeFirstOrThrow()
}

describe('email gate discovery — processing lookback', () => {
  let oldMessageId: string
  let recentMessageId: string

  beforeAll(async () => {
    previousAllowAll = process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await createIntegrationAccount(db, { tenantId, userId, accountId, provider: 'imap' })
  }, 60_000)

  afterAll(async () => {
    if (db) {
      await db
        .deleteFrom('user_settings')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .execute()
      await db.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
      await cleanupTenant(db, tenantId)
      await db.destroy()
    }
    if (previousAllowAll === undefined) delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    else process.env.HEARTBEAT_ALLOW_ALL_TENANTS = previousAllowAll
  }, 60_000)

  beforeEach(async () => {
    await db.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
    // 400 days back: older than every window used below, and inside the 10-year bound.
    oldMessageId = await seedMessage(new Date(Date.now() - 400 * DAY_MS))
    recentMessageId = await seedMessage(new Date(Date.now() - 2 * DAY_MS))
  })

  it('discovers all mail when no lookback is stored (unlimited default)', async () => {
    await setStoredLaneASettings(null)

    expect(await discoverOwnMessageIds()).toEqual([oldMessageId, recentMessageId].sort())
  })

  it('discovers all mail when the lookback is the unlimited sentinel 0', async () => {
    await setStoredLaneASettings({ processing_lookback_days: 0 })

    expect(await discoverOwnMessageIds()).toEqual([oldMessageId, recentMessageId].sort())
  })

  it('excludes mail older than the window and keeps recent mail', async () => {
    await setStoredLaneASettings({ processing_lookback_days: 30 })

    expect(await discoverOwnMessageIds()).toEqual([recentMessageId])
  })

  it('leaves excluded mail untouched — a discovery filter, not a state stamp', async () => {
    const before = await readRawState(oldMessageId)
    await setStoredLaneASettings({ processing_lookback_days: 30 })

    await discoverOwnMessageIds()

    expect(await readRawState(oldMessageId)).toEqual(before)
    expect(before.deleted_at).toBeNull()
  })

  it('re-admits the same mail when the window is widened again', async () => {
    await setStoredLaneASettings({ processing_lookback_days: 30 })
    expect(await discoverOwnMessageIds()).toEqual([recentMessageId])

    await setStoredLaneASettings({ processing_lookback_days: 3650 })

    expect(await discoverOwnMessageIds()).toEqual([oldMessageId, recentMessageId].sort())
  })

  it('treats a junk stored window as unlimited instead of shrinking processing', async () => {
    for (const junk of ['abc', '', '30.5', -30, null]) {
      await setStoredLaneASettings({ processing_lookback_days: junk })

      expect(await discoverOwnMessageIds()).toEqual([oldMessageId, recentMessageId].sort())
    }
  })

  it('only applies the window to the owning tenant and user', async () => {
    const otherUserId = id()
    await setStoredLaneASettings({ processing_lookback_days: 30 })
    // A bounded window stored for a different user must not exclude this user's mail, and vice
    // versa: the correlated lookup keys on both tenant_id and user_id.
    await db
      .insertInto('user_settings')
      .values({
        tenant_id: tenantId,
        user_id: otherUserId,
        key: 'email_gate_lane_a',
        value: { processing_lookback_days: 1 } as never,
      })
      .execute()

    expect(await discoverOwnMessageIds()).toEqual([recentMessageId])

    await setStoredLaneASettings(null)

    expect(await discoverOwnMessageIds()).toEqual([oldMessageId, recentMessageId].sort())

    await db
      .deleteFrom('user_settings')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', otherUserId)
      .execute()
  })

  it('never excludes mail with an unknown received_at', async () => {
    await db
      .updateTable('email_message')
      .set({ received_at: null })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', oldMessageId)
      .execute()
    await setStoredLaneASettings({ processing_lookback_days: 30 })

    expect(await discoverOwnMessageIds()).toEqual([oldMessageId, recentMessageId].sort())
  })
})
