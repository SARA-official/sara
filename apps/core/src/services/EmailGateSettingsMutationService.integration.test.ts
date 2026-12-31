import { createHash } from 'crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import { EmailGateLaneDService } from './EmailGateLaneDService'
import {
  EmailGateSettingsRevisionConflictError,
  emailGateSettingsLockIdentity,
  mutateEmailGateSettings,
} from './EmailGateSettingsMutationService'

interface RaceSettings {
  enabled: boolean
  legacy_marker: boolean
  expert_marker: boolean
}

const tenantId = id()
const userId = id()
const settingsKey = 'email_gate_lane_a'
const canonicalLockIdentity = emailGateSettingsLockIdentity({ tenantId, userId, settingsKey })
let legacySession: Kysely<Database>
let expertSession: Kysely<Database>

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function normalizeSettings(value: unknown): RaceSettings {
  const stored = value && typeof value === 'object' ? (value as Partial<RaceSettings>) : {}
  return {
    enabled: stored.enabled ?? true,
    legacy_marker: stored.legacy_marker ?? false,
    expert_marker: stored.expert_marker ?? false,
  }
}

function revision(settings: RaceSettings): string {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex')
}

function mutate(db: Kysely<Database>, settings: Partial<RaceSettings>, expectedRevision?: string) {
  return mutateEmailGateSettings({
    db,
    tenantId,
    userId,
    settingsKey,
    settings,
    expectedRevision,
    normalizeSettings,
    getEffectiveSettings: (current) => current,
    getConfigHash: revision,
  })
}

function holdCanonicalSettingsAdvisoryLock(db: Kysely<Database>) {
  const acquired = deferred<{ backendPid: number }>()
  const release = deferred<void>()
  const completion = db
    .transaction()
    .execute(async (transaction) => {
      const pidResult = await sql<{ pid: number }>`SELECT pg_backend_pid()::int AS pid`.execute(
        transaction
      )
      const backendPid = pidResult.rows[0]?.pid
      if (backendPid === undefined) throw new Error('Settings lock blocker has no backend PID')
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${canonicalLockIdentity}, 0))`.execute(
        transaction
      )
      acquired.resolve({ backendPid })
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

function startCanonicalSettingsContender(
  db: Kysely<Database>,
  settings: Partial<RaceSettings>,
  expectedRevision?: string
) {
  const backendPid = deferred<number>()
  const result = db.connection().execute(async (connection) => {
    try {
      const pidResult = await sql<{ pid: number }>`SELECT pg_backend_pid()::int AS pid`.execute(
        connection
      )
      const pid = pidResult.rows[0]?.pid
      if (pid === undefined) throw new Error('Settings mutation contender has no backend PID')
      backendPid.resolve(pid)
      return await mutate(connection, settings, expectedRevision)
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
  blocking_pids: number[]
  waits_on_blocker_lock: boolean
}

async function waitForCanonicalSettingsAdvisoryContention(
  observer: Kysely<Database>,
  contenderPids: readonly number[],
  blockerPid: number
): Promise<AdvisoryWaitObservation[]> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const observed = await sql<AdvisoryWaitObservation>`
      SELECT
        pid,
        state,
        wait_event_type,
        wait_event,
        query,
        pg_blocking_pids(activity.pid)::int[] AS blocking_pids,
        EXISTS (
          SELECT 1
          FROM pg_locks waiting_lock
          JOIN pg_locks blocker_lock
            ON blocker_lock.locktype = waiting_lock.locktype
           AND blocker_lock.database IS NOT DISTINCT FROM waiting_lock.database
           AND blocker_lock.classid IS NOT DISTINCT FROM waiting_lock.classid
           AND blocker_lock.objid IS NOT DISTINCT FROM waiting_lock.objid
           AND blocker_lock.objsubid IS NOT DISTINCT FROM waiting_lock.objsubid
          WHERE waiting_lock.pid = activity.pid
            AND waiting_lock.locktype = 'advisory'
            AND NOT waiting_lock.granted
            AND blocker_lock.pid = ${blockerPid}
            AND blocker_lock.granted
        ) AS waits_on_blocker_lock
      FROM pg_stat_activity activity
      WHERE activity.pid IN (${sql.join(contenderPids.map((pid) => sql`${pid}`))})
    `.execute(observer)
    const waiters = observed.rows.filter(
      (row) =>
        row.state === 'active' &&
        row.wait_event_type === 'Lock' &&
        row.wait_event === 'advisory' &&
        row.query.includes('pg_advisory_xact_lock') &&
        row.query.includes('hashtextextended') &&
        row.blocking_pids.includes(blockerPid) &&
        row.waits_on_blocker_lock
    )
    if (waiters.length === contenderPids.length) return waiters
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for both settings mutations on the canonical advisory lock')
}

async function storedSettings(): Promise<RaceSettings> {
  const row = await legacySession
    .selectFrom('user_settings')
    .select('value')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('key', '=', settingsKey)
    .executeTakeFirstOrThrow()
  return normalizeSettings(row.value)
}

describe('mutateEmailGateSettings PostgreSQL serialization', () => {
  beforeAll(async () => {
    // Separate Kysely instances own separate PostgreSQL pools/sessions. This prevents the race from
    // being accidentally serialized by one connection before it reaches the advisory lock.
    legacySession = createTestDb()
    expertSession = createTestDb()
    await ensureTenant(legacySession, tenantId)
  })

  beforeEach(async () => {
    await legacySession
      .deleteFrom('user_settings')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .execute()
  })

  afterAll(async () => {
    await legacySession.deleteFrom('user_settings').where('tenant_id', '=', tenantId).execute()
    await cleanupTenant(legacySession, tenantId)
    await Promise.all([legacySession.destroy(), expertSession.destroy()])
  })

  it('merges two independent first writers without a duplicate row or a lost field', async () => {
    const blockerDb = createTestDb()
    const observerDb = createTestDb()
    let blocker: ReturnType<typeof holdCanonicalSettingsAdvisoryLock> | null = null
    const contenders: Array<ReturnType<typeof startCanonicalSettingsContender>> = []
    try {
      blocker = holdCanonicalSettingsAdvisoryLock(blockerDb)
      const { backendPid: blockerPid } = await blocker.acquired
      contenders.push(
        startCanonicalSettingsContender(legacySession, { legacy_marker: true }),
        startCanonicalSettingsContender(expertSession, { expert_marker: true })
      )
      const contenderPids = await Promise.all(contenders.map((contender) => contender.backendPid))
      expect(new Set(contenderPids).size).toBe(2)
      expect(contenderPids).not.toContain(blockerPid)
      const waiters = await waitForCanonicalSettingsAdvisoryContention(
        observerDb,
        contenderPids,
        blockerPid
      )
      expect(new Set(waiters.map((waiter) => waiter.pid))).toEqual(new Set(contenderPids))
      expect(waiters.every((waiter) => waiter.blocking_pids.includes(blockerPid))).toBe(true)
      expect(waiters.every((waiter) => waiter.waits_on_blocker_lock)).toBe(true)

      blocker.release()
      await blocker.completion
      const outcomes = await Promise.allSettled(contenders.map((contender) => contender.result))
      expect(outcomes.every((outcome) => outcome.status === 'fulfilled')).toBe(true)
      expect(await storedSettings()).toEqual({
        enabled: true,
        legacy_marker: true,
        expert_marker: true,
      })
      const rows = await legacySession
        .selectFrom('user_settings')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('key', '=', settingsKey)
        .executeTakeFirstOrThrow()
      expect(Number(rows.count)).toBe(1)
    } finally {
      blocker?.release()
      await Promise.allSettled([
        ...(blocker ? [blocker.completion] : []),
        ...contenders.map((contender) => contender.result),
      ])
      await Promise.all([blockerDb.destroy(), observerDb.destroy()])
    }
  }, 30_000)

  it('allows only one independent CAS writer to consume the same revision', async () => {
    const initial = await mutate(legacySession, {})
    const expectedRevision = revision(initial)
    const blockerDb = createTestDb()
    const observerDb = createTestDb()
    let blocker: ReturnType<typeof holdCanonicalSettingsAdvisoryLock> | null = null
    const contenders: Array<ReturnType<typeof startCanonicalSettingsContender>> = []
    try {
      blocker = holdCanonicalSettingsAdvisoryLock(blockerDb)
      const { backendPid: blockerPid } = await blocker.acquired
      contenders.push(
        startCanonicalSettingsContender(legacySession, { legacy_marker: true }, expectedRevision),
        startCanonicalSettingsContender(expertSession, { expert_marker: true }, expectedRevision)
      )
      const contenderPids = await Promise.all(contenders.map((contender) => contender.backendPid))
      expect(new Set(contenderPids).size).toBe(2)
      expect(contenderPids).not.toContain(blockerPid)
      const waiters = await waitForCanonicalSettingsAdvisoryContention(
        observerDb,
        contenderPids,
        blockerPid
      )
      expect(new Set(waiters.map((waiter) => waiter.pid))).toEqual(new Set(contenderPids))
      expect(waiters.every((waiter) => waiter.blocking_pids.includes(blockerPid))).toBe(true)
      expect(waiters.every((waiter) => waiter.waits_on_blocker_lock)).toBe(true)

      blocker.release()
      await blocker.completion
      const outcomes = await Promise.allSettled(contenders.map((contender) => contender.result))
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
      const rejected = outcomes.find((outcome) => outcome.status === 'rejected')
      expect(rejected).toMatchObject({
        reason: expect.any(EmailGateSettingsRevisionConflictError),
      })
      expect((rejected as PromiseRejectedResult).reason).toMatchObject({
        code: 'INBOUND_EMAIL_EXPERT_SETTINGS_STALE',
        statusCode: 409,
      })

      const stored = await storedSettings()
      expect(Number(stored.legacy_marker) + Number(stored.expert_marker)).toBe(1)
    } finally {
      blocker?.release()
      await Promise.allSettled([
        ...(blocker ? [blocker.completion] : []),
        ...contenders.map((contender) => contender.result),
      ])
      await Promise.all([blockerDb.destroy(), observerDb.destroy()])
    }
  }, 30_000)

  it('validates the merged rating state and leaves a selected mailbox intact when clearing fails', async () => {
    const rating = new EmailGateLaneDService(expertSession)
    const selected = await rating.saveSettings({
      tenantId,
      userId,
      settings: {
        sent_reference_mailbox_mode: 'selected',
        sent_reference_mailbox_id: userId,
      },
    })

    await expect(
      rating.updateSettings({
        tenantId,
        userId,
        settings: { sent_reference_mailbox_id: null },
        expectedRevision: rating.getConfigHash(rating.getEffectiveSettings(selected)),
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })

    expect(await rating.getSettings({ tenantId, userId })).toMatchObject({
      sent_reference_mailbox_mode: 'selected',
      sent_reference_mailbox_id: userId,
    })
  })
})
