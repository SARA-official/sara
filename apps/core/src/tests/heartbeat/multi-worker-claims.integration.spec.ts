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

function options(db: Kysely<Database>, worker: string): LaneModuleOptions {
  return {
    db,
    queue: null as any,
    worker_id: worker,
    batch_size: 10,
    lease_duration_seconds: 60,
  }
}

describe('heartbeat multi-worker claim contention', () => {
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

  it('connector lane grants one lease for many workers', async () => {
    const lane = getConnectorFetchLane()
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const item = {
      tenant_id: tenantId,
      id: accountId,
      account_id: accountId,
      provider: 'imap',
      lane: 'connector.fetch',
    }

    const results = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((w) => lane.claim(item as any, options(db, `connector-${w}`)))
    )

    expect(results.filter((r) => r.claimed)).toHaveLength(1)
  })

  it('spam lane grants one lease for many workers', async () => {
    const lane = getEmailSpamLane()
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const messageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'pending',
    })
    const item = {
      tenant_id: tenantId,
      id: messageId,
      message_id: messageId,
      lane: 'email.spam_scan',
    }

    const results = await Promise.all(
      ['a', 'b', 'c', 'd'].map((w) => lane.claim(item as any, options(db, `spam-${w}`)))
    )

    expect(results.filter((r) => r.claimed)).toHaveLength(1)

    const row = await db
      .selectFrom('email_message')
      .select('spam_lease_owner')
      .where('id', '=', messageId)
      .executeTakeFirstOrThrow()

    expect(row.spam_lease_owner).toMatch(/^spam-[a-d]$/)
  })

  it('enrich and feed lanes each enforce single-worker ownership when eligible', async () => {
    const enrichLane = getEmailEnrichLane()
    const feedLane = getFeedMaterializeLane()

    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const enrichMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'done',
      aiProcessingState: 'pending',
      feedState: 'pending',
    })

    const feedMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'done',
      aiProcessingState: 'completed',
      feedState: 'pending',
    })

    const enrichItem = {
      tenant_id: tenantId,
      id: enrichMessageId,
      message_id: enrichMessageId,
      lane: 'email.enrich',
    }

    const feedItem = {
      tenant_id: tenantId,
      id: feedMessageId,
      message_id: feedMessageId,
      lane: 'feed.materialize',
    }

    const enrichResults = await Promise.all(
      ['1', '2', '3'].map((w) => enrichLane.claim(enrichItem as any, options(db, `enrich-${w}`)))
    )
    expect(enrichResults.filter((r) => r.claimed)).toHaveLength(1)

    const feedResults = await Promise.all(
      ['1', '2', '3'].map((w) => feedLane.claim(feedItem as any, options(db, `feed-${w}`)))
    )
    expect(feedResults.filter((r) => r.claimed)).toHaveLength(1)
  })
})
