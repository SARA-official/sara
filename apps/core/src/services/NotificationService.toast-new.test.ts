import { afterEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
import { NOTIFICATION_DELIVERY_PAUSE_KEY, NOTIFICATION_QUIET_HOURS_KEY, NotificationService } from './NotificationService'
import ownerEvents from './__fixtures__/toast-owner-20261107.json'
import legacyFeed from './__fixtures__/toast-feed-legacy-20261107.json'
import { providerCredentialIssueDedupeKey } from '../ai-runtime/usage/providerKeyIssue'

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '84485db2-0c69-411a-bb35-39eeb31349f1'
const credential = ownerEvents[0].credential_id
const start = '2026-11-07T08:00:00.000Z'
const row = { id: credential, tenant_id: tenant, user_id: actor, user_profile_id: null,
  type: 'sara.info', severity: 'info', title: 'TEST 21.28 S94', body: null, href: null,
  entity_type: null, entity_id: null, dedupe_key: 'test:21.28:s94', metadata: {},
  read_at: null, dismissed_at: null, resolved_at: null, toast_shown_at: null,
  created_at: new Date('2026-11-07T08:01:00.000Z'), updated_at: new Date('2026-11-07T08:01:00.000Z') }
function fixture(execute: (q: CompiledQuery) => unknown[] = () => []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (q: CompiledQuery) => { queries.push(q); return { rows: execute(q) } },
    streamQuery: async function* () { yield { rows: [] } },
  }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries, service: new NotificationService(db as never) }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
function prepareClaims() {
  const reconcile = vi.spyOn(NotificationService.prototype, 'resolveFinishedConditions').mockResolvedValue(undefined)
  vi.spyOn(NotificationService.prototype, 'resolveRecoveredProviderIssues').mockResolvedValue(undefined)
  return reconcile
}

describe('Toast nur Neues', () => {
  it('uses the same strict seven-day and pending-state conditions for the toast count and list', async () => {
    const f = fixture()
    prepareClaims()
    const scope = { tenantId: tenant, userId: actor }
    await f.service.readStoredSummary(scope)
    await f.service.listForUser({ ...scope, state: 'toast_pending' })

    const counts = f.queries.find(q => q.sql.includes('as "toast_pending_count"'))!
    const toastCount = counts.sql.split('count(*) filter(where ').at(-1)!
    const toastList = f.queries.at(-1)!
    for (const predicate of [
      '"created_at" > now() - interval \'7 days\'',
      '"toast_shown_at" is null',
      '"dismissed_at" is null',
      '"resolved_at" is null',
    ]) {
      expect(toastCount).toContain(predicate)
      expect(toastList.sql).toContain(predicate)
    }
    expect(counts.sql.match(/FROM public\.test_object_marker/g)).toHaveLength(1)
    await f.db.destroy()
  })

  it.each([
    { name: 'actual owner DeepSeek 402 rows (read-only snapshot 07.11.)', events: ownerEvents },
    { name: 'twelve repeated 402 observations over 24 hours', events: Array.from({ length: 12 }, (_, hour) => ({
      credential_id: credential, dedupe_key: `provider.outage:deepseek:${1993378 + hour * 4}`,
      provider: 'deepseek', reason: 'PROVIDER_BILLING_REQUIRED', observed_at: new Date(Date.parse(start) + hour * 3600000).toISOString(),
    })) },
  ])('replays $name into one credential/class row', async ({ events }) => {
    const rows = new Map<string, unknown>()
    const f = fixture(q => {
      if (q.sql.includes('from "user_profiles"')) return [{ id: actor, user_id: actor, language: 'de' }]
      if (q.sql.includes('from "user_notification"')) return [...rows.values()]
      if (q.sql.startsWith('insert into "user_notification"')) {
        const key = q.parameters.find(x => typeof x === 'string' && x.startsWith('provider.state:')) as string
        if (rows.has(key)) return []
        const saved = { id: credential, resolved_at: null, dismissed_at: null }
        rows.set(key, saved); return [saved]
      }
      return []
    })
    let created = 0
    for (const event of events) created += await f.service.notifyProviderKeyIssue({
      tenantId: tenant, actorUserId: actor, credentialId: event.credential_id,
      dedupeKey: event.dedupe_key, severity: 'error',
      metadata: { provider: event.provider, reason: event.reason, observed_at: event.observed_at },
      text: () => ({ title: 'DeepSeek: Anbieterproblem', body: 'TEST 10.73 — Guthaben prüfen' }),
    })
    expect(created).toBe(1)
    expect(rows.size).toBe(1)
    expect([...rows.keys()]).toEqual([`provider.state:deepseek:${credential}:billing`])
    const repeats = f.queries.filter(q => q.sql.startsWith('update "user_notification"') && q.sql.includes('"metadata" ='))
    expect(repeats).toHaveLength(events.length - 1)
    for (const q of repeats) {
      expect(q.sql).not.toContain('"toast_shown_at" =')
      expect(q.sql).not.toContain('"read_at" =')
      expect(q.sql).toContain("'observed_at'")
      expect(q.parameters).toEqual(expect.arrayContaining([tenant, actor]))
    }
    await f.db.destroy()
  })

  it('inherits delivery of legacy bucket rows and resolves them without deleting history', async () => {
    const f = fixture(q => {
      if (q.sql.includes('from "user_profiles"')) return [{ id: actor, user_id: actor, language: 'de' }]
      if (q.sql.includes('returning "toast_shown_at"')) return [{ toast_shown_at: new Date(start) }]
      if (q.sql.startsWith('insert into "user_notification"')) return [{ id: credential }]
      return []
    })
    await f.service.notifyProviderKeyIssue({ tenantId: tenant, actorUserId: actor, credentialId: credential,
      dedupeKey: 'provider.outage:deepseek:old-bucket', severity: 'error', metadata: { provider: 'deepseek', reason: 'billing' },
      text: () => ({ title: 'TEST', body: 'TEST' }) })
    const legacy = f.queries.find(q => q.sql.includes('returning "toast_shown_at"'))!
    expect(legacy.sql).toContain('"resolved_at" =')
    expect(legacy.parameters).toEqual(expect.arrayContaining([tenant, actor, credential, 'PROVIDER_BILLING_REQUIRED']))
    const insert = f.queries.find(q => q.sql.startsWith('insert into "user_notification"'))!
    // INSERT columns retain the delivery timestamp inherited from the already-announced state.
    const columns = insert.sql.slice(insert.sql.indexOf('('), insert.sql.indexOf(') values')).replace(/["()]/g, '').split(', ')
    expect(insert.parameters[columns.indexOf('toast_shown_at')]).toBeInstanceOf(Date)
    expect(f.queries.some(q => /^delete/i.test(q.sql))).toBe(false)
    await f.db.destroy()
  })

  it('opens a genuinely new state after measured recovery, even if the old episode was dismissed', async () => {
    const f = fixture(q => {
      if (q.sql.includes('from "user_profiles"')) return [{ id: actor, user_id: actor, language: 'de' }]
      if (q.sql.includes('from "user_notification"')) return [{ id: credential, resolved_at: new Date(start), dismissed_at: new Date(start) }]
      if (q.sql.includes('returning "id"')) return [{ id: credential }]
      return []
    })
    expect(await f.service.notifyProviderKeyIssue({ tenantId: tenant, actorUserId: actor, credentialId: credential,
      dedupeKey: 'provider.outage:deepseek:old-bucket', severity: 'error', metadata: { provider: 'deepseek', reason: 'billing' },
      text: () => ({ title: 'TEST', body: 'TEST' }) })).toBe(1)
    const reopened = f.queries.find(q => q.sql.startsWith('update "user_notification"'))!
    expect(reopened.sql).toContain('"toast_shown_at" =')
    expect(reopened.sql).toContain('"resolved_at" is not null')
    expect(reopened.parameters).toContainEqual(expect.objectContaining({ toast_event_at: expect.any(String) }))
    await f.db.destroy()
  })

  it('separates credentials and error classes, but merges equivalent billing classifications', () => {
    const key = providerCredentialIssueDedupeKey('DeepSeek', credential, 'billing')
    expect(providerCredentialIssueDedupeKey('deepseek', credential, 'PROVIDER_BILLING_REQUIRED')).toBe(key)
    expect(providerCredentialIssueDedupeKey('deepseek', 'other', 'billing')).not.toBe(key)
    expect(providerCredentialIssueDedupeKey('deepseek', credential, 'credentials')).not.toBe(key)
    expect(providerCredentialIssueDedupeKey('deepseek', credential, 'timeout')).toBeNull()
  })

  it('silently acknowledges an unlimited old backlog while retaining unread bell history', async () => {
    const f = fixture()
    const reconcile = prepareClaims()
    const result = await f.service.claimToasts(tenant, actor, null)
    expect(result.notifications).toEqual([])
    expect(result.missed_count).toBe(0)
    expect(Date.parse(result.visible_since)).toBeGreaterThan(0)
    expect(reconcile.mock.calls).toEqual([[tenant, actor]])
    const settings = f.queries.filter(q => q.sql.includes('from "user_settings"')).map(q => q.parameters)
    expect(settings).toHaveLength(3)
    expect(settings).toEqual(expect.arrayContaining([
      [tenant, actor, 'notification_last_visible.v1'],
      [tenant, actor, NOTIFICATION_DELIVERY_PAUSE_KEY],
      [tenant, actor, NOTIFICATION_QUIET_HOURS_KEY],
    ]))
    const silent = f.queries.find(q => q.sql.startsWith('update "user_notification"'))!
    expect(silent.sql).toContain('"toast_shown_at" =')
    expect(silent.sql).toContain('created_at) <=')
    expect(silent.sql.split(' where ')[0]).not.toMatch(/read_at|dismissed_at|resolved_at/)
    expect(silent.sql).not.toContain('limit')
    expect(silent.parameters).toEqual(expect.arrayContaining([tenant, actor]))
    const pending = f.queries.find(q => q.sql.includes('from "user_notification"'))!
    expect(pending.sql).toContain('order by created_at asc, "id" asc')
    expect(pending.parameters).toEqual(expect.arrayContaining([tenant, actor, 11]))
    expect(f.queries.find(q => q.sql.startsWith('insert into "user_settings"'))?.parameters).toContain('notification_last_visible.v1')
    await f.db.destroy()
  })

  it('counts only newly acknowledged events after the persisted last-visible time for one summary', async () => {
    const f = fixture(q => {
      if (q.sql.includes('from "user_settings"') && q.parameters.includes('notification_last_visible.v1')) {
        return [{ value: { last_visible_at: start } }]
      }
      if (q.sql.includes('returning "created_at", "metadata"')) return [
        { created_at: new Date('2026-11-06T12:00:00.000Z'), metadata: {} },
        { created_at: new Date('2026-11-07T08:01:00.000Z'), metadata: {} },
      ]
      return []
    })
    prepareClaims()
    const result = await f.service.claimToasts(tenant, actor, null)
    expect(result.missed_count).toBe(1)
    const cursorRead = f.queries.find(q => q.sql.includes('from "user_settings"'))!
    expect(cursorRead.parameters).toEqual([tenant, actor, 'notification_last_visible.v1'])
    await f.db.destroy()
  })

  it('returns an atomically claimed row to exactly one of two competing tabs', async () => {
    let pending = true
    const f = fixture(q => {
      if (q.sql.startsWith('select *') && q.sql.includes('from "user_notification"')) {
        return [{ ...row, notification_order_at: row.created_at }]
      }
      if (q.sql.includes('returning *')) {
        if (!pending) return []
        pending = false
        return [{ ...row, toast_shown_at: new Date() }]
      }
      return []
    })
    prepareClaims()
    const results = await Promise.all([f.service.claimToasts(tenant, actor, start), f.service.claimToasts(tenant, actor, start)])
    expect(results.flatMap(result => result.notifications.map(notification => notification.id))).toEqual([row.id])
    for (const result of results) {
      expect(result.visible_since).toBe(start)
      expect(result.missed_count).toBe(0)
    }
    const locks = f.queries.filter(q => q.sql.includes('pg_advisory_xact_lock'))
    expect(locks.map(q => q.parameters)).toEqual(Array(2).fill([`notification-visit:${tenant}:${actor}`]))
    const silent = f.queries.filter(q => q.sql.includes('returning "created_at", "metadata"'))
    expect(silent).toHaveLength(2)
    for (const q of silent) {
      expect(q.sql).toContain('created_at) <=')
      expect(q.parameters).toContainEqual(new Date(start))
    }
    const updates = f.queries.filter(q => q.sql.includes('returning *'))
    expect(updates).toHaveLength(2)
    for (const q of updates) {
      expect(q.sql).toContain('"toast_shown_at" is null')
      expect(q.sql).toContain('"dismissed_at" is null')
      expect(q.sql).toContain('"resolved_at" is null')
      expect(q.sql).toContain('created_at) >')
      expect(q.parameters).toEqual(expect.arrayContaining([tenant, actor, credential, new Date(start)]))
    }
    await f.db.destroy()
  })

  it.each([
    {
      name: 'pause', key: NOTIFICATION_DELIVERY_PAUSE_KEY,
      value: { pause_until: '2026-11-07T09:00:00.000Z' },
    },
    {
      name: 'quiet hours', key: NOTIFICATION_QUIET_HOURS_KEY,
      value: { version: 1, quiet_hours: { timezone: 'UTC', start_local: '07:00', end_local: '09:00', days_of_week: [6] } },
    },
  ])('keeps silent receipts and the visit cursor during active $name', async ({ key, value }) => {
    const now = '2026-11-07T08:02:00.000Z'
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(now))
    const f = fixture(q => {
      if (q.sql.includes('from "user_settings"')) {
        if (q.parameters.includes(key)) return [{ value }]
        if (q.parameters.includes('notification_last_visible.v1')) return [{ value: { last_visible_at: start } }]
      }
      if (q.sql.includes('returning "created_at", "metadata"')) return [row]
      if (q.sql.includes('from "user_notification"')) return [{ ...row, notification_order_at: row.created_at }]
      return []
    })
    prepareClaims()
    expect(await f.service.claimToasts(tenant, actor, null)).toEqual({
      notifications: [], visible_since: now, missed_count: 0,
    })
    expect(f.queries.some(q => q.sql.includes('returning "created_at", "metadata"'))).toBe(true)
    const visit = f.queries.find(q => q.sql.startsWith('insert into "user_settings"'))!
    expect(visit.parameters).toEqual(expect.arrayContaining([
      tenant, actor, 'notification_last_visible.v1', { last_visible_at: now },
    ]))
    expect(f.queries.some(q => q.sql.includes('from "user_notification"'))).toBe(false)
    expect(f.queries.some(q => q.sql.includes('returning *'))).toBe(false)
    await f.db.destroy()
  })

  it('rejects future boundaries before opening the claim transaction', async () => {
    const f = fixture()
    await expect(f.service.claimToasts(tenant, actor, '2999-01-01T00:00:00.000Z')).rejects.toThrow()
    expect(f.queries).toHaveLength(0)
    await f.db.destroy()
  })

  it('preserves the monitoring receipt on reopen; only a higher severity resets it', async () => {
    const f = fixture(q => q.sql.includes('FROM user_profiles') ? [{ id: actor, tenant_id: tenant, user_id: actor }] : [])
    for (let n = 0; n < 17; n++) await f.service.syncPipelineFindings({ scope: 'workspace', environment: 'demo', tenantId: tenant,
      findings: [{ code: 'pipeline', key: 'TEST-10.73', title: 'TEST', body: 'TEST' }], measuredCodes: ['pipeline'] })
    const inserts = f.queries.filter(q => q.sql.startsWith('insert into "user_notification"'))
    expect(inserts).toHaveLength(17)
    for (const q of inserts) {
      const receipt = q.sql.slice(q.sql.indexOf('"toast_shown_at" =')).split(' where ')[0]
      expect(receipt).not.toContain('resolved_at IS NOT NULL')
      expect(receipt).toContain("array_position(ARRAY['info','success','warning','error']")
      expect(receipt).toContain('THEN NULL ELSE user_notification.toast_shown_at END')
      expect(q.parameters).toContain(tenant)
    }
    await f.db.destroy()
  })

  it.each([legacyFeed.title, 'Feed-Aufbereitung (alt): 360 Sperren hängen'])(
    'preserves the real legacy feed receipt on reopen/update: %s', async title => {
      const f = fixture(q => q.sql.includes('FROM user_profiles')
        ? [{ id: actor, tenant_id: legacyFeed.tenant_id, user_id: legacyFeed.user_id }] : [])
      expect(legacyFeed.toast_shown_at).not.toBeNull()
      expect(legacyFeed.severity).toBe('error')
      await f.service.syncPipelineFindings({ scope: 'platform', environment: legacyFeed.metadata.environment,
        recipientUserId: legacyFeed.user_id, measuredCodes: ['leases'],
        findings: [{ code: legacyFeed.metadata.code, key: legacyFeed.metadata.finding_key,
          title, body: 'TEST 10.73: unveränderte Schwere des Legacy-Befunds' }] })
      const upsert = f.queries.find(q => q.sql.startsWith('insert into "user_notification"'))!
      expect(upsert.parameters).toEqual(expect.arrayContaining([
        legacyFeed.tenant_id, legacyFeed.user_id, legacyFeed.dedupe_key, title,
      ]))
      const receipt = upsert.sql.match(/"toast_shown_at" = (CASE[\s\S]*?END)/)![1]
      expect(receipt).not.toContain('resolved_at')
      expect(receipt).toContain('> array_position')
      expect(receipt).toContain('THEN NULL ELSE user_notification.toast_shown_at END')
      expect(f.queries.some(q => /^delete/i.test(q.sql))).toBe(false)
      await f.db.destroy()
    }
  )

})
