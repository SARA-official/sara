import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import {
  getConnectorFetchLane,
  getEmailEnrichLane,
  getEmailSpamLane,
  getFeedMaterializeLane,
} from '../../heartbeat/lanes'
import type { LaneModuleOptions } from '../../heartbeat/lanes/types'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from './test-fixtures'

function options(db: Kysely<Database>, worker: string, leaseSeconds = 60): LaneModuleOptions {
  return {
    db,
    queue: null as any,
    worker_id: worker,
    batch_size: 10,
    lease_duration_seconds: leaseSeconds,
  }
}

describe('heartbeat lease atomicity', () => {
  let db: Kysely<Database>
  let tenantId: string
  let userId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    userId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('connector leases allow exactly one winner under concurrent claims', async () => {
    const lane = getConnectorFetchLane()
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const item = {
      tenant_id: tenantId,
      id: accountId,
      account_id: accountId,
      provider: 'imap',
      lane: 'connector.fetch',
    }

    const claims = await Promise.all([
      lane.claim(item as any, options(db, 'w1')),
      lane.claim(item as any, options(db, 'w2')),
      lane.claim(item as any, options(db, 'w3')),
    ])

    expect(claims.filter((c) => c.claimed)).toHaveLength(1)

    const row = await db
      .selectFrom('integration_account')
      .select(['processing_lease_owner', 'processing_lease_until'])
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow()

    expect(row.processing_lease_owner).toMatch(/^w[1-3]$/)
    expect(row.processing_lease_until).toBeInstanceOf(Date)
  })

  it('connector lease can be reclaimed after lease expiration', async () => {
    const lane = getConnectorFetchLane()
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const item = {
      tenant_id: tenantId,
      id: accountId,
      account_id: accountId,
      provider: 'imap',
      lane: 'connector.fetch',
    }

    const first = await lane.claim(item as any, options(db, 'owner-a', 60))
    expect(first.claimed).toBe(true)

    await db
      .updateTable('integration_account')
      .set({ processing_lease_until: new Date(Date.now() - 1_000) })
      .where('id', '=', accountId)
      .execute()

    const second = await lane.claim(item as any, options(db, 'owner-b', 60))
    expect(second.claimed).toBe(true)

    const row = await db
      .selectFrom('integration_account')
      .select('processing_lease_owner')
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow()

    expect(row.processing_lease_owner).toBe('owner-b')
  })

  it('spam/enrich/feed claims are state-gated and atomic', async () => {
    const spamLane = getEmailSpamLane()
    const enrichLane = getEmailEnrichLane()
    const feedLane = getFeedMaterializeLane()

    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const messageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'pending',
      aiProcessingState: 'pending',
      feedState: 'pending',
    })

    const base = {
      tenant_id: tenantId,
      id: messageId,
      message_id: messageId,
    }

    const spamClaims = await Promise.all([
      spamLane.claim({ ...base, lane: 'email.spam_scan' } as any, options(db, 'spam-a')),
      spamLane.claim({ ...base, lane: 'email.spam_scan' } as any, options(db, 'spam-b')),
    ])
    expect(spamClaims.filter((c) => c.claimed)).toHaveLength(1)

    const enrichEarly = await enrichLane.claim(
      { ...base, lane: 'email.enrich' } as any,
      options(db, 'enrich-a')
    )
    expect(enrichEarly.claimed).toBe(false)

    await db
      .updateTable('email_message')
      .set({ spam_state: 'done', ai_processing_state: 'pending' })
      .where('id', '=', messageId)
      .execute()

    const enrichOk = await enrichLane.claim(
      { ...base, lane: 'email.enrich' } as any,
      options(db, 'enrich-a')
    )
    expect(enrichOk.claimed).toBe(true)

    const feedEarly = await feedLane.claim(
      { ...base, lane: 'feed.materialize' } as any,
      options(db, 'feed-a')
    )
    expect(feedEarly.claimed).toBe(false)

    await db
      .updateTable('email_message')
      .set({ ai_processing_state: 'completed', feed_state: 'pending' })
      .where('id', '=', messageId)
      .execute()

    const feedOk = await feedLane.claim(
      { ...base, lane: 'feed.materialize' } as any,
      options(db, 'feed-a')
    )
    expect(feedOk.claimed).toBe(true)
  })
})
