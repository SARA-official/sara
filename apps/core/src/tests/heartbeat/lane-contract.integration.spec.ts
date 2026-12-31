import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import {
  getConnectorFetchLane,
  getEmailEnrichLane,
  getEmailGateLane,
  getEmailSpamLane,
  getFeedMaterializeLane,
  getActivityAggregateLane,
} from '../../heartbeat/lanes'
import type { LaneModuleOptions } from '../../heartbeat/lanes/types'
import {
  hashHeartbeatEmailCanaryCohort,
  type HeartbeatEmailCanarySnapshot,
  type HeartbeatEmailCanaryStage,
} from '../../heartbeat/rollout'
import { PlatformControlSettingsService } from '../../settings/PlatformControlSettingsService'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from './test-fixtures'

function options(
  db: Kysely<Database>,
  worker = 'lane-contract-worker',
  batchSize = 20,
  emailCanarySnapshot?: HeartbeatEmailCanarySnapshot
): LaneModuleOptions {
  return {
    db,
    queue: null as any,
    worker_id: worker,
    batch_size: batchSize,
    lease_duration_seconds: 60,
    ...(emailCanarySnapshot ? { email_canary_snapshot: emailCanarySnapshot } : {}),
  }
}

function activeEmailCanarySnapshot(input: {
  targetTenantId: string
  messageIds: readonly string[]
  stageCeiling?: HeartbeatEmailCanaryStage
}): HeartbeatEmailCanarySnapshot {
  const messageIds = Object.freeze([...input.messageIds])
  return Object.freeze({
    version: 1,
    revision: 3,
    status: 'active',
    rolloutId: id(),
    targetTenantId: input.targetTenantId,
    selectionPolicy: 'newest_spam_pending_v1',
    stageCeiling: input.stageCeiling ?? 'spam',
    cohortHash: hashHeartbeatEmailCanaryCohort(messageIds),
    cohortSize: messageIds.length,
    messageIds,
    preparedAt: '2026-08-23T20:00:00.000Z',
    activatedAt: '2026-08-23T20:01:00.000Z',
    expiresAt: '2026-08-23T22:00:00.000Z',
    killedAt: null,
    updatedAt: '2026-08-23T20:02:00.000Z',
    invalidReason: null,
  })
}

const PLATFORM_EMAIL_CANARY_ADVISORY_LOCK_KEY =
  'sara:platform_runtime_settings:heartbeat.email_canary'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function holdPlatformEmailCanaryAdvisoryLock(db: Kysely<Database>) {
  const acquired = deferred<void>()
  const release = deferred<void>()
  const completion = db
    .transaction()
    .execute(async (transaction) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${PLATFORM_EMAIL_CANARY_ADVISORY_LOCK_KEY}, 0))`.execute(
        transaction
      )
      acquired.resolve()
      await release.promise
    })
    .catch((error) => {
      acquired.reject(error)
      throw error
    })
  return {
    acquired: acquired.promise,
    release: () => release.resolve(),
    completion,
  }
}

function startPlatformEmailCanaryContender(
  db: Kysely<Database>,
  input: { writer: string; expectedRevision: number; reason: string }
) {
  const backendPid = deferred<number>()
  const result = db.connection().execute(async (connection) => {
    try {
      const pidResult = await sql<{ pid: number }>`SELECT pg_backend_pid()::int AS pid`.execute(
        connection
      )
      const pid = pidResult.rows[0]?.pid
      if (pid === undefined) throw new Error('Canonical settings contender has no backend PID')
      backendPid.resolve(pid)
      return await new PlatformControlSettingsService(connection).update({
        key: 'heartbeat.email_canary',
        value: { writer: input.writer },
        expectedRevision: input.expectedRevision,
        reason: input.reason,
        idempotencyKey: id(),
      })
    } catch (error) {
      backendPid.reject(error)
      throw error
    }
  })
  return { backendPid: backendPid.promise, result }
}

interface AdvisoryWaitObservation {
  pid: number
  state: string
  wait_event_type: string | null
  wait_event: string | null
  query: string
}

async function waitForPlatformEmailCanaryAdvisoryContention(
  observer: Kysely<Database>,
  backendPids: readonly number[]
): Promise<AdvisoryWaitObservation[]> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const observed = await sql<AdvisoryWaitObservation>`
      SELECT pid, state, wait_event_type, wait_event, query
      FROM pg_stat_activity
      WHERE pid IN (${sql.join(backendPids.map((pid) => sql`${pid}`))})
    `.execute(observer)
    const waiters = observed.rows.filter(
      (row) =>
        row.state === 'active' &&
        row.wait_event_type === 'Lock' &&
        row.wait_event === 'advisory' &&
        row.query.includes('pg_advisory_xact_lock') &&
        row.query.includes('hashtextextended')
    )
    if (waiters.length === backendPids.length) return waiters
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for both canonical settings mutations on the advisory lock')
}

async function clearPlatformEmailCanarySetting(db: Kysely<Database>): Promise<void> {
  const untypedDb = db as Kysely<any>
  await untypedDb
    .deleteFrom('settings_mutation_event')
    .where('setting_key', '=', 'heartbeat.email_canary')
    .execute()
  await untypedDb
    .deleteFrom('platform_runtime_settings')
    .where('key', '=', 'heartbeat.email_canary')
    .execute()
}

async function completeEmailEnrichGatePrerequisites(
  db: Kysely<Database>,
  input: { tenantId: string; accountId: string; messageId: string }
): Promise<void> {
  const processedAt = new Date()

  await db
    .updateTable('email_message')
    .set({ gate_state: 'done', gate_processed_at: processedAt })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .execute()

  await db
    .insertInto('email_qualification')
    .values({
      tenant_id: input.tenantId,
      email_id: input.messageId,
      lane_version: 'lane-contract.enrich.v1',
      config_version: 'lane-contract',
      config_hash: `lane-contract-enrich-${input.messageId}`,
      source_provider: 'imap',
      source_account_id: input.accountId,
      gate_decision: 'keep_normal',
      mailbox_context_json: { bulk_band: null },
      processed_at: processedAt,
    })
    .execute()
}

describe('heartbeat lane contract (runtime-aligned)', () => {
  let db: Kysely<Database>
  let tenantId: string
  let userId: string
  let tenantIds: string[]
  let originalHeartbeatTenantAllowlist: string | undefined
  let originalHeartbeatAllowAllTenants: string | undefined

  beforeEach(async () => {
    originalHeartbeatTenantAllowlist = process.env.HEARTBEAT_TENANT_ALLOWLIST
    originalHeartbeatAllowAllTenants = process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS

    db = createTestDb()
    tenantId = id()
    tenantIds = [tenantId]
    userId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    for (const cleanupTenantId of tenantIds.reverse()) {
      await cleanupTenant(db, cleanupTenantId)
    }
    await db.destroy()
    if (originalHeartbeatTenantAllowlist === undefined) {
      delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    } else {
      process.env.HEARTBEAT_TENANT_ALLOWLIST = originalHeartbeatTenantAllowlist
    }
    if (originalHeartbeatAllowAllTenants === undefined) {
      delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    } else {
      process.env.HEARTBEAT_ALLOW_ALL_TENANTS = originalHeartbeatAllowAllTenants
    }
  })

  it('exposes discover/claim/dispatch for all lanes', () => {
    const lanes = [
      getConnectorFetchLane(),
      getEmailSpamLane(),
      getEmailGateLane(),
      getEmailEnrichLane(),
      getFeedMaterializeLane(),
      getActivityAggregateLane(),
    ]

    for (const lane of lanes) {
      expect(typeof lane.discover).toBe('function')
      expect(typeof lane.claim).toBe('function')
      expect(typeof lane.dispatch).toBe('function')
    }
  })

  it('connector.fetch discovers only due + enabled accounts and claims them atomically', async () => {
    const lane = getConnectorFetchLane()
    process.env.HEARTBEAT_TENANT_ALLOWLIST = tenantId

    const dueAccountId = await createIntegrationAccount(db, {
      tenantId,
      userId,
      nextSyncAt: new Date(Date.now() - 30_000),
      heartbeatSyncEnabled: true,
    })

    await createIntegrationAccount(db, {
      tenantId,
      userId,
      nextSyncAt: new Date(Date.now() + 300_000),
      heartbeatSyncEnabled: true,
    })

    await createIntegrationAccount(db, {
      tenantId,
      userId,
      nextSyncAt: new Date(Date.now() - 30_000),
      heartbeatSyncEnabled: false,
    })

    const discovered = await lane.discover(options(db))
    expect(discovered.items.map((item) => item.id)).toContain(dueAccountId)

    const item = discovered.items.find((discoveredItem) => discoveredItem.id === dueAccountId)
    expect(item).toBeDefined()

    const claim = await lane.claim(item as any, options(db))
    expect(claim.claimed).toBe(true)

    const secondClaim = await lane.claim(item as any, options(db, 'another-worker'))
    expect(secondClaim.claimed).toBe(false)
  })

  it('connector.fetch default-denies discovery when no tenant rollout gate is explicit', async () => {
    const lane = getConnectorFetchLane()

    const accountId = await createIntegrationAccount(db, {
      tenantId,
      userId,
      nextSyncAt: new Date(Date.now() - 30_000),
      heartbeatSyncEnabled: true,
    })

    const discovered = await lane.discover(options(db))

    expect(discovered.items.map((item) => item.id)).not.toContain(accountId)
    expect(discovered.items).toHaveLength(0)
    expect(discovered.has_more).toBe(false)
  })

  it('connector.fetch discovers only allowlisted tenants unless all-tenant discovery is explicit', async () => {
    const lane = getConnectorFetchLane()
    const blockedTenantId = id()
    tenantIds.push(blockedTenantId)
    await ensureTenant(db, blockedTenantId)

    const allowedAccountId = await createIntegrationAccount(db, {
      tenantId,
      userId,
      nextSyncAt: new Date(Date.now() - 30_000),
      heartbeatSyncEnabled: true,
    })
    const blockedAccountId = await createIntegrationAccount(db, {
      tenantId: blockedTenantId,
      userId,
      nextSyncAt: new Date(Date.now() - 30_000),
      heartbeatSyncEnabled: true,
    })

    process.env.HEARTBEAT_TENANT_ALLOWLIST = tenantId
    const allowlisted = await lane.discover(options(db))
    expect(allowlisted.items.map((item) => item.id)).toContain(allowedAccountId)
    expect(allowlisted.items.map((item) => item.id)).not.toContain(blockedAccountId)

    delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
    const explicitAllTenants = await lane.discover(options(db))
    expect(explicitAllTenants.items.map((item) => item.id)).toContain(allowedAccountId)
    expect(explicitAllTenants.items.map((item) => item.id)).toContain(blockedAccountId)
  })

  it('email.spam_scan discovers pending/error-due and claim sets processing state', async () => {
    const lane = getEmailSpamLane()
    process.env.HEARTBEAT_TENANT_ALLOWLIST = tenantId
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const messageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'pending',
    })

    const discovered = await lane.discover(options(db, 'lane-contract-worker', 5000))
    expect(discovered.items.map((item) => item.id)).toContain(messageId)

    const item = discovered.items.find((discoveredItem) => discoveredItem.id === messageId)
    expect(item).toBeDefined()

    const claim = await lane.claim(item as any, options(db))
    expect(claim.claimed).toBe(true)

    const row = await db
      .selectFrom('email_message')
      .select(['spam_state', 'spam_lease_owner'])
      .where('id', '=', messageId)
      .executeTakeFirstOrThrow()

    expect(row.spam_state).toBe('processing')
    expect(row.spam_lease_owner).toBe('lane-contract-worker')
  }, 30_000)

  it('email.spam_scan default-denies discovery when no tenant rollout gate is explicit', async () => {
    const lane = getEmailSpamLane()
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const messageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'pending',
    })

    const discovered = await lane.discover(options(db, 'lane-contract-worker', 5000))

    expect(discovered.items.map((item) => item.id)).not.toContain(messageId)
    expect(discovered.items).toHaveLength(0)
    expect(discovered.has_more).toBe(false)
  }, 30_000)

  it('email.spam_scan discovers only allowlisted tenants', async () => {
    const lane = getEmailSpamLane()
    const blockedTenantId = id()
    tenantIds.push(blockedTenantId)
    await ensureTenant(db, blockedTenantId)

    const allowedAccountId = await createIntegrationAccount(db, { tenantId, userId })
    const blockedAccountId = await createIntegrationAccount(db, {
      tenantId: blockedTenantId,
      userId,
    })
    const allowedMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: allowedAccountId,
      spamState: 'pending',
    })
    const blockedMessageId = await createEmailMessage(db, {
      tenantId: blockedTenantId,
      userId,
      accountId: blockedAccountId,
      spamState: 'pending',
    })

    process.env.HEARTBEAT_TENANT_ALLOWLIST = tenantId
    const allowlisted = await lane.discover(options(db, 'lane-contract-worker', 5000))
    expect(allowlisted.items.map((item) => item.id)).toContain(allowedMessageId)
    expect(allowlisted.items.map((item) => item.id)).not.toContain(blockedMessageId)
  }, 30_000)

  it('selects only the immutable spam cohort without authorizing connector fetch', async () => {
    const connectorLane = getConnectorFetchLane()
    const spamLane = getEmailSpamLane()
    const accountId = await createIntegrationAccount(db, {
      tenantId,
      userId,
      nextSyncAt: new Date(Date.now() - 30_000),
      heartbeatSyncEnabled: true,
    })

    const nonCohortMessageIds = await Promise.all(
      Array.from({ length: 3 }, () =>
        createEmailMessage(db, {
          tenantId,
          userId,
          accountId,
          spamState: 'pending',
        })
      )
    )
    const cohortMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'pending',
    })
    const canarySnapshot = activeEmailCanarySnapshot({
      targetTenantId: tenantId,
      messageIds: [cohortMessageId],
      stageCeiling: 'spam',
    })

    // The generic tenant gate remains default-denied. The canary authorizes only canonical
    // inbound processing, never connector fetch.
    const connector = await connectorLane.discover(
      options(db, 'lane-contract-worker', 1, canarySnapshot)
    )
    expect(connector.items).toHaveLength(0)

    const firstTick = await spamLane.discover(
      options(db, 'lane-contract-worker', 1, canarySnapshot)
    )
    expect(firstTick.items.map((item) => item.id)).toEqual([cohortMessageId])
    for (const nonCohortMessageId of nonCohortMessageIds) {
      expect(firstTick.items.map((item) => item.id)).not.toContain(nonCohortMessageId)
    }

    const newArrivalId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'pending',
    })
    const afterArrivalAndRestart = await getEmailSpamLane().discover(
      options(db, 'restarted-lane-contract-worker', 1, canarySnapshot)
    )
    expect(afterArrivalAndRestart.items.map((item) => item.id)).toEqual([cohortMessageId])
    expect(afterArrivalAndRestart.items.map((item) => item.id)).not.toContain(newArrivalId)
  }, 30_000)

  it('blocks target gate discovery above the active spam ceiling while non-target allowlisted work continues', async () => {
    const legacyTenantId = id()
    tenantIds.push(legacyTenantId)
    await ensureTenant(db, legacyTenantId)
    const targetAccountId = await createIntegrationAccount(db, { tenantId, userId })
    const legacyAccountId = await createIntegrationAccount(db, {
      tenantId: legacyTenantId,
      userId,
    })
    const targetMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: targetAccountId,
      spamState: 'done',
      direction: 'inbound',
    })
    const legacyMessageId = await createEmailMessage(db, {
      tenantId: legacyTenantId,
      userId,
      accountId: legacyAccountId,
      spamState: 'done',
      direction: 'inbound',
    })
    const canarySnapshot = activeEmailCanarySnapshot({
      targetTenantId: tenantId,
      messageIds: [targetMessageId],
      stageCeiling: 'spam',
    })
    process.env.HEARTBEAT_TENANT_ALLOWLIST = `${tenantId},${legacyTenantId}`

    const discovered = await getEmailGateLane().discover(
      options(db, 'lane-contract-worker', 5000, canarySnapshot)
    )

    expect(discovered.items.map((item) => item.id)).not.toContain(targetMessageId)
    expect(discovered.items.map((item) => item.id)).toContain(legacyMessageId)
  }, 30_000)

  it('email.spam_scan claims retry-due error messages but not future retries', async () => {
    const lane = getEmailSpamLane()
    process.env.HEARTBEAT_TENANT_ALLOWLIST = tenantId
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const dueMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'error',
      spamNextRetryAt: new Date(Date.now() - 60_000),
    })
    const futureMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'error',
      spamNextRetryAt: new Date(Date.now() + 60_000),
    })

    const discovered = await lane.discover(options(db, 'lane-contract-worker', 5000))
    expect(discovered.items.map((item) => item.id)).toContain(dueMessageId)
    expect(discovered.items.map((item) => item.id)).not.toContain(futureMessageId)

    const item = discovered.items.find((discoveredItem) => discoveredItem.id === dueMessageId)
    expect(item).toBeDefined()

    const claim = await lane.claim(item as any, options(db))
    expect(claim.claimed).toBe(true)

    const row = await db
      .selectFrom('email_message')
      .select(['spam_state', 'spam_lease_owner'])
      .where('id', '=', dueMessageId)
      .executeTakeFirstOrThrow()

    expect(row.spam_state).toBe('processing')
    expect(row.spam_lease_owner).toBe('lane-contract-worker')
  }, 30_000)

  it('email.enrich requires spam_state=done and claims only eligible messages', async () => {
    const lane = getEmailEnrichLane()
    process.env.HEARTBEAT_TENANT_ALLOWLIST = tenantId
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const eligibleId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'done',
      aiProcessingState: 'pending',
    })
    await completeEmailEnrichGatePrerequisites(db, {
      tenantId,
      accountId,
      messageId: eligibleId,
    })

    const spamPendingId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'pending',
      aiProcessingState: 'pending',
    })
    await completeEmailEnrichGatePrerequisites(db, {
      tenantId,
      accountId,
      messageId: spamPendingId,
    })

    const discovered = await lane.discover(options(db, 'lane-contract-worker', 5000))
    expect(discovered.items.map((item) => item.id)).toContain(eligibleId)
    expect(discovered.items.map((item) => item.id)).not.toContain(spamPendingId)

    const item = discovered.items.find((discoveredItem) => discoveredItem.id === eligibleId)
    expect(item).toBeDefined()

    const claim = await lane.claim(item as any, options(db))
    expect(claim.claimed).toBe(true)
  }, 30_000)

  it('email.gate, email.enrich, and feed.materialize default-deny without a tenant rollout gate', async () => {
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'done',
      aiProcessingState: 'completed',
      feedState: 'pending',
      direction: 'inbound',
    })

    for (const lane of [getEmailGateLane(), getEmailEnrichLane(), getFeedMaterializeLane()]) {
      const discovered = await lane.discover(options(db, 'lane-contract-worker', 5000))
      expect(discovered.items).toHaveLength(0)
      expect(discovered.has_more).toBe(false)
    }
  }, 30_000)

  it('email.gate, email.enrich, and feed.materialize discover only allowlisted tenants', async () => {
    const blockedTenantId = id()
    tenantIds.push(blockedTenantId)
    await ensureTenant(db, blockedTenantId)

    const allowedAccountId = await createIntegrationAccount(db, { tenantId, userId })
    const blockedAccountId = await createIntegrationAccount(db, {
      tenantId: blockedTenantId,
      userId,
    })

    const allowedGateId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: allowedAccountId,
      spamState: 'done',
      direction: 'inbound',
    })
    const blockedGateId = await createEmailMessage(db, {
      tenantId: blockedTenantId,
      userId,
      accountId: blockedAccountId,
      spamState: 'done',
      direction: 'inbound',
    })
    const allowedEnrichId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: allowedAccountId,
      spamState: 'done',
      aiProcessingState: 'pending',
    })
    const blockedEnrichId = await createEmailMessage(db, {
      tenantId: blockedTenantId,
      userId,
      accountId: blockedAccountId,
      spamState: 'done',
      aiProcessingState: 'pending',
    })
    await completeEmailEnrichGatePrerequisites(db, {
      tenantId,
      accountId: allowedAccountId,
      messageId: allowedEnrichId,
    })
    await completeEmailEnrichGatePrerequisites(db, {
      tenantId: blockedTenantId,
      accountId: blockedAccountId,
      messageId: blockedEnrichId,
    })
    const allowedFeedId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: allowedAccountId,
      aiProcessingState: 'completed',
      feedState: 'pending',
    })
    const blockedFeedId = await createEmailMessage(db, {
      tenantId: blockedTenantId,
      userId,
      accountId: blockedAccountId,
      aiProcessingState: 'completed',
      feedState: 'pending',
    })

    process.env.HEARTBEAT_TENANT_ALLOWLIST = tenantId

    const gate = await getEmailGateLane().discover(options(db, 'lane-contract-worker', 5000))
    expect(gate.items.map((item) => item.id)).toContain(allowedGateId)
    expect(gate.items.map((item) => item.id)).not.toContain(blockedGateId)

    const enrich = await getEmailEnrichLane().discover(options(db, 'lane-contract-worker', 5000))
    expect(enrich.items.map((item) => item.id)).toContain(allowedEnrichId)
    expect(enrich.items.map((item) => item.id)).not.toContain(blockedEnrichId)

    const feed = await getFeedMaterializeLane().discover(options(db, 'lane-contract-worker', 5000))
    expect(feed.items.map((item) => item.id)).toContain(allowedFeedId)
    expect(feed.items.map((item) => item.id)).not.toContain(blockedFeedId)
  }, 30_000)

  it('feed.materialize requires ai_processing_state=completed and claims only eligible messages', async () => {
    const lane = getFeedMaterializeLane()
    process.env.HEARTBEAT_TENANT_ALLOWLIST = tenantId
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const eligibleId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'done',
      aiProcessingState: 'completed',
      feedState: 'pending',
    })

    await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'done',
      aiProcessingState: 'processing',
      feedState: 'pending',
    })

    const discovered = await lane.discover(options(db, 'lane-contract-worker', 5000))
    expect(discovered.items.map((item) => item.id)).toContain(eligibleId)

    const item = discovered.items.find((discoveredItem) => discoveredItem.id === eligibleId)
    expect(item).toBeDefined()

    const claim = await lane.claim(item as any, options(db))
    expect(claim.claimed).toBe(true)

    const row = await db
      .selectFrom('email_message')
      .select(['feed_state', 'feed_lease_owner'])
      .where('id', '=', eligibleId)
      .executeTakeFirstOrThrow()

    expect(row.feed_state).toBe('processing')
    expect(row.feed_lease_owner).toBe('lane-contract-worker')
  }, 30_000)

  it('serializes two real PostgreSQL first-write contenders at revision zero', async () => {
    const secondDb = createTestDb()
    const blockerDb = createTestDb()
    const observerDb = createTestDb()
    let blocker: ReturnType<typeof holdPlatformEmailCanaryAdvisoryLock> | null = null
    const contenders: Array<ReturnType<typeof startPlatformEmailCanaryContender>> = []
    try {
      await clearPlatformEmailCanarySetting(db)
      blocker = holdPlatformEmailCanaryAdvisoryLock(blockerDb)
      await blocker.acquired
      contenders.push(
        startPlatformEmailCanaryContender(db, {
          writer: 'first',
          expectedRevision: 0,
          reason: 'First-write race contender first',
        }),
        startPlatformEmailCanaryContender(secondDb, {
          writer: 'second',
          expectedRevision: 0,
          reason: 'First-write race contender second',
        })
      )
      const backendPids = await Promise.all(contenders.map((contender) => contender.backendPid))
      const waiters = await waitForPlatformEmailCanaryAdvisoryContention(observerDb, backendPids)
      expect(new Set(waiters.map((waiter) => waiter.pid))).toEqual(new Set(backendPids))

      blocker.release()
      await blocker.completion
      const results = await Promise.allSettled(contenders.map((contender) => contender.result))
      const fulfilled = results.filter(
        (
          result
        ): result is PromiseFulfilledResult<
          Awaited<ReturnType<typeof startPlatformEmailCanaryContender>['result']>
        > => result.status === 'fulfilled'
      )
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      )
      expect(fulfilled).toHaveLength(1)
      expect(fulfilled[0].value.revision).toBe(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0].reason).toMatchObject({ code: 'STALE_SETTING_REVISION' })
      expect(
        await new PlatformControlSettingsService(db).get<{ writer: string }>(
          'heartbeat.email_canary'
        )
      ).toMatchObject({ revision: 1, value: { writer: expect.stringMatching(/^(first|second)$/) } })
    } finally {
      blocker?.release()
      await Promise.allSettled([
        ...(blocker ? [blocker.completion] : []),
        ...contenders.map(({ result }) => result),
      ])
      await clearPlatformEmailCanarySetting(db)
      await secondDb.destroy()
      await blockerDb.destroy()
      await observerDb.destroy()
    }
  }, 30_000)

  it('serializes two real PostgreSQL contenders for the same existing revision', async () => {
    const secondDb = createTestDb()
    const blockerDb = createTestDb()
    const observerDb = createTestDb()
    let blocker: ReturnType<typeof holdPlatformEmailCanaryAdvisoryLock> | null = null
    const contenders: Array<ReturnType<typeof startPlatformEmailCanaryContender>> = []
    try {
      await clearPlatformEmailCanarySetting(db)
      const firstService = new PlatformControlSettingsService(db)
      await firstService.update({
        key: 'heartbeat.email_canary',
        value: { writer: 'seed' },
        expectedRevision: 0,
        reason: 'Seed the revision race',
        idempotencyKey: id(),
      })
      blocker = holdPlatformEmailCanaryAdvisoryLock(blockerDb)
      await blocker.acquired
      contenders.push(
        startPlatformEmailCanaryContender(db, {
          writer: 'first',
          expectedRevision: 1,
          reason: 'Existing-revision race contender first',
        }),
        startPlatformEmailCanaryContender(secondDb, {
          writer: 'second',
          expectedRevision: 1,
          reason: 'Existing-revision race contender second',
        })
      )
      const backendPids = await Promise.all(contenders.map((contender) => contender.backendPid))
      const waiters = await waitForPlatformEmailCanaryAdvisoryContention(observerDb, backendPids)
      expect(new Set(waiters.map((waiter) => waiter.pid))).toEqual(new Set(backendPids))

      blocker.release()
      await blocker.completion
      const results = await Promise.allSettled(contenders.map((contender) => contender.result))
      const fulfilled = results.filter(
        (
          result
        ): result is PromiseFulfilledResult<
          Awaited<ReturnType<typeof startPlatformEmailCanaryContender>['result']>
        > => result.status === 'fulfilled'
      )
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      )
      expect(fulfilled).toHaveLength(1)
      expect(fulfilled[0].value.revision).toBe(2)
      expect(rejected).toHaveLength(1)
      expect(rejected[0].reason).toMatchObject({ code: 'STALE_SETTING_REVISION' })
      expect(
        await new PlatformControlSettingsService(secondDb).get<{ writer: string }>(
          'heartbeat.email_canary'
        )
      ).toMatchObject({ revision: 2, value: { writer: expect.stringMatching(/^(first|second)$/) } })
    } finally {
      blocker?.release()
      await Promise.allSettled([
        ...(blocker ? [blocker.completion] : []),
        ...contenders.map(({ result }) => result),
      ])
      await clearPlatformEmailCanarySetting(db)
      await secondDb.destroy()
      await blockerDb.destroy()
      await observerDb.destroy()
    }
  }, 30_000)

  it('activity.aggregate discovers workspace activity and claims the checkpoint', async () => {
    const lane = getActivityAggregateLane()
    const eventId = id()

    await db
      .insertInto('activity_events')
      .values({
        id: eventId,
        event_type: 'task.opened',
        event_version: 1,
        occurred_at: new Date(),
        received_at: new Date(),
        workspace_id: tenantId,
        tenant_id: tenantId,
        user_id: userId,
        actor_type: 'human_user',
        action: 'opened',
        metadata: {},
        created_at: new Date(),
      } as any)
      .execute()

    const discovered = await lane.discover(options(db))
    expect(discovered.items.map((item) => item.id)).toContain(tenantId)

    const item = discovered.items.find((discoveredItem) => discoveredItem.id === tenantId)
    expect(item).toBeDefined()

    const claim = await lane.claim(item as any, options(db))
    expect(claim.claimed).toBe(true)

    const checkpoint = await db
      .selectFrom('aggregation_checkpoints')
      .select(['state', 'lease_owner'])
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .executeTakeFirstOrThrow()

    expect(checkpoint.state).toBe('running')
    expect(checkpoint.lease_owner).toBe('lane-contract-worker')
  })
})
