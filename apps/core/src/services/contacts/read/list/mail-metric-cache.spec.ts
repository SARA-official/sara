import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../../config/database'
import { clearMailCoverageMemo } from '../scope/MailCoverage'
import { ContactListReadService, contactListMailMetricDiagnostics } from './ContactListReadService'
import {
  MAIL_METRIC_CACHE_MAX_AGE_MS,
  MAIL_METRIC_CACHE_MAX_ENTRIES,
  MailMetricCache,
  mailMetricCache,
  mailMetricScopeKey,
} from './mailMetricCache'
import { testFastifyRequest } from '../test-helpers'

const tenant = '00000000-0000-4000-8000-000000000001'
const otherTenant = '00000000-0000-4000-8000-000000000009'
const alice = '00000000-0000-4000-8000-000000000002'
const bob = '00000000-0000-4000-8000-000000000004'
const accountA = '00000000-0000-4000-8000-000000000003'
const company = '00000000-0000-4000-8000-000000000456'
const person = '00000000-0000-4000-8000-000000000123'
const now = new Date('2026-09-20T12:00:00.000Z')

const metricRow = {
  person_id: person,
  inbound_count: 2,
  outbound_count: 1,
  total_count: 3,
  last_contact_at: '2026-09-19T08:00:00.123456Z',
  last_sender: 'inbound',
}

const head = {
  id: null,
  total: '0',
  max_total_count: null,
  max_updated_at: null,
  max_last_contact_at: null,
  projection_digest: '0:0',
  all_count: '1',
  favourite_count: '0',
  labelled_count: '0',
  frequent_count: '0',
  gone_quiet_count: '0',
  last_from_contact_count: '1',
  last_from_us_count: '0',
  never_answered_count: '0',
  waiting_on_us_count: '0',
  waiting_on_them_count: '0',
  waiting_assessed_count: '0',
  open_work_facet_count: '0',
  groups: [],
}

type ProbeAnswer = (query: CompiledQuery) => unknown

/** A database whose context statement answers the cache probe with whatever `probe` returns. */
function listDatabase(
  probe: ProbeAnswer,
  hasAccounts = true,
  listRows: (query: CompiledQuery) => readonly unknown[] = () => [head]
) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes("to_regclass('public.contact_favourite')"))
          return { rows: [{ ready: true }] }
        if (query.sql.includes("to_regclass('public.contact_waiting_assessment')")) {
          const row: Record<string, unknown> = { relation: null, run_relation: null }
          if (query.sql.includes('as mail_metric_probe')) row.mail_metric_probe = probe(query)
          return { rows: [row] }
        }
        if (query.sql.includes('as mail_metric_probe'))
          return { rows: [{ mail_metric_probe: probe(query) }] }
        if (query.sql.includes('as earliest'))
          return { rows: [{ source_account_id: accountA, earliest: now }] }
        if (query.sql.includes('select latest.company_id')) {
          const cachedRows = query.parameters.find(
            (value) => typeof value === 'string' && value.startsWith('[{"person_id":')
          )
          const metric = typeof cachedRows === 'string' ? JSON.parse(cachedRows)[0] : metricRow
          return { rows: [{
            company_id: company,
            last_email_at: new Date(metric.last_contact_at),
            last_email_direction: metric.last_sender,
          }] }
        }
        if (query.sql.includes('from "integration_account"'))
          return {
            rows: hasAccounts ? [
              {
                id: accountA,
                provider: 'google',
                updated_at: now,
                last_full_sync_at: now,
                last_delta_sync_at: now,
              },
            ] : [],
          }
        if (query.sql.includes('facet_summary')) return { rows: listRows(query) }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  return {
    statements,
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
  }
}

function service(db: Kysely<Database>) {
  return new ContactListReadService(db, { now: () => now, cursorSecret: Buffer.alloc(32, 7) })
}

const listStatements = (statements: CompiledQuery[]) =>
  statements.filter((query) => query.sql.includes('facet_summary'))
const probeStatements = (statements: CompiledQuery[]) =>
  statements.filter((query) => query.sql.includes('as mail_metric_probe'))

/** Answers like the database: reusable when handed the current revisions, the rows otherwise. */
function database(state: { epoch: string; mail: string; address: string }): ProbeAnswer {
  return (query) => ({
    rls_tenant: null,
    epoch: state.epoch,
    mail_revision: state.mail,
    address_revision: state.address,
    metrics:
      query.parameters.includes(state.mail) && query.parameters.includes(state.address)
        ? null
        : [metricRow],
  })
}

afterEach(() => vi.unstubAllEnvs())

beforeEach(() => {
  vi.stubEnv('CONTACTS_MAIL_METRIC_CACHE', 'on')
  clearMailCoverageMemo()
  mailMetricCache.clear()
})

describe('the contact list reuses its mail metrics only while their sources are unchanged', () => {
  it('runs the mail pass once, then reads the same rows for every view, sort and page', async () => {
    const state = { epoch: '10', mail: '3:111', address: '1:aaa' }
    const { db, statements } = listDatabase(database(state))
    const first = testFastifyRequest(tenant, alice)
    await service(db).read(first, {})
    expect(contactListMailMetricDiagnostics(first)?.outcome).toBe('miss')
    const second = testFastifyRequest(tenant, alice)
    await service(db).read(second, { view: 'frequent', sort: 'last_contact', order: 'desc' })
    expect(contactListMailMetricDiagnostics(second)?.outcome).toBe('hit')

    const lists = listStatements(statements)
    expect(lists).toHaveLength(2)
    for (const list of lists) {
      // Both list statements read the stored rows; neither walks the mailbox itself.
      expect(list.sql).toContain('jsonb_to_recordset(')
      expect(list.sql).not.toContain('person_message')
      expect(list.parameters).toContain(JSON.stringify([metricRow]))
    }
    // The second probe hands the database the revisions it is to confirm.
    expect(probeStatements(statements)[1]!.parameters).toEqual(
      expect.arrayContaining(['10', '3:111', '1:aaa'])
    )
    expect(mailMetricCache.stats().entries).toBe(1)
  })

  it('keeps the rows when only the tenant epoch moved, and recomputes when the mail did', async () => {
    const state = { epoch: '10', mail: '3:111', address: '1:aaa' }
    const { db } = listDatabase(database(state))
    await service(db).read(testFastifyRequest(tenant, alice), {})

    state.epoch = '11'
    const unrelated = testFastifyRequest(tenant, alice)
    await service(db).read(unrelated, {})
    expect(contactListMailMetricDiagnostics(unrelated)?.outcome).toBe('revalidated')
    const settled = testFastifyRequest(tenant, alice)
    await service(db).read(settled, {})
    expect(contactListMailMetricDiagnostics(settled)?.outcome).toBe('hit')

    state.epoch = '12'
    state.mail = '4:222'
    const arrived = testFastifyRequest(tenant, alice)
    await service(db).read(arrived, {})
    expect(contactListMailMetricDiagnostics(arrived)?.outcome).toBe('miss')

    state.address = '2:bbb'
    const edited = testFastifyRequest(tenant, alice)
    await service(db).read(edited, {})
    expect(contactListMailMetricDiagnostics(edited)?.outcome).toBe('miss')
  })

  it('serves inactive contact mail metrics from the cache and invalidates on a kind-only change', async () => {
    const state = { epoch: '10', mail: '3:111', address: '1:aaa' }
    const { db, statements } = listDatabase(database(state), true, (query) => {
      const cachedRows = query.parameters.find(
        (value) => typeof value === 'string' && value.startsWith('[{"person_id":')
      )
      const [metrics] = typeof cachedRows === 'string' ? JSON.parse(cachedRows) : [metricRow]
      return [{
        ...head,
        ...metrics,
        id: person,
        total: '1',
        is_active: false,
        mail_quality: 'complete',
        waiting_quality: 'unknown',
        updated_at: now,
        last_contact_at: new Date(metrics.last_contact_at),
      }]
    })
    const reader = service(db)
    const query = { activity: 'all' }

    const first = testFastifyRequest(tenant, alice)
    await reader.read(first, query)
    expect(contactListMailMetricDiagnostics(first)?.outcome).toBe('miss')
    const second = testFastifyRequest(tenant, alice)
    const hit = await reader.read(second, query)
    expect(contactListMailMetricDiagnostics(second)?.outcome).toBe('hit')

    vi.stubEnv('CONTACTS_MAIL_METRIC_CACHE', 'off')
    const direct = await reader.read(testFastifyRequest(tenant, alice), query)
    expect(hit.data.items).toMatchObject([{
      id: person,
      is_active: false,
      traffic: { inbound: { value: 2 }, outbound: { value: 1 } },
      last_contact_at: '2026-09-19T08:00:00.123Z',
    }])
    expect(hit.data.items).toEqual(direct.data.items)

    const [probe] = probeStatements(statements)
    expect(probe!.sql).not.toContain('"p"."is_active"')
    expect(probe!.sql).toContain(
      "em.id::text || ':' || em.updated_at::text || ':' || coalesce(em.message_kind, '')"
    )
    expect(listStatements(statements)[1]!.parameters).toContain(JSON.stringify([metricRow]))
    expect(listStatements(statements).at(-1)!.sql).toContain('person_message')

    // The kind backfill changes the revision without changing message count or updated_at.
    vi.stubEnv('CONTACTS_MAIL_METRIC_CACHE', 'on')
    state.epoch = '11'
    state.mail = '3:222'
    const changed = testFastifyRequest(tenant, alice)
    await reader.read(changed, query)
    expect(contactListMailMetricDiagnostics(changed)?.outcome).toBe('miss')
  })

  it('never offers one principal or tenant the entry of another', async () => {
    const state = { epoch: '10', mail: '3:111', address: '1:aaa' }
    const { db, statements } = listDatabase(database(state))
    const asAlice = testFastifyRequest(tenant, alice)
    await service(db).read(asAlice, {})
    for (const request of [
      testFastifyRequest(tenant, bob),
      testFastifyRequest(otherTenant, alice),
    ]) {
      await service(db).read(request, {})
      const diagnostics = contactListMailMetricDiagnostics(request)!
      // Same revisions in the database, yet nothing to confirm: this scope has no entry.
      expect(diagnostics.outcome).toBe('miss')
      expect(diagnostics.scope).not.toBe(contactListMailMetricDiagnostics(asAlice)!.scope)
      const probe = probeStatements(statements).at(-1)!
      expect(probe.parameters).not.toContain('3:111')
      expect(probe.parameters).not.toContain('1:aaa')
    }
    expect(mailMetricCache.stats().entries).toBe(3)
    expect(mailMetricScopeKey(tenant, alice, [accountA])).not.toBe(
      mailMetricScopeKey(tenant, alice, [accountA, person])
    )
  })

  it('neither uses nor keeps rows read under another tenant context', async () => {
    const { db, statements } = listDatabase(() => ({
      rls_tenant: otherTenant,
      epoch: '10',
      mail_revision: '3:111',
      address_revision: '1:aaa',
      metrics: [metricRow],
    }))
    const request = testFastifyRequest(tenant, alice)
    await service(db).read(request, {})
    expect(contactListMailMetricDiagnostics(request)?.outcome).toBe('bypass')
    expect(listStatements(statements)[0]!.sql).toContain('person_message')
    expect(mailMetricCache.stats().entries).toBe(0)
  })

  it('answers from the direct query when the cache check fails', async () => {
    let attempts = 0
    const { db, statements } = listDatabase(() => {
      attempts += 1
      throw new Error('relation "board_query_epoch" does not exist')
    })
    const response = await service(db).read(testFastifyRequest(tenant, alice), {})
    expect(response.availability.state).toBe('ready')
    expect(attempts).toBe(1)
    const lists = listStatements(statements)
    expect(lists).toHaveLength(1)
    expect(lists[0]!.sql).toContain('person_message')
    expect(lists[0]!.sql).not.toContain('jsonb_to_recordset(')
    expect(mailMetricCache.stats().entries).toBe(0)
  })
})

describe('company mail projection reads direct mail metrics', () => {
  it('returns direct values without a cache probe', async () => {
    const { db, statements } = listDatabase(() => { throw new Error('must not probe') })
    const result = await service(db).readCompanyMailProjection(testFastifyRequest(tenant, alice), [company])
    expect(result.items).toEqual([{
      company_id: company,
      last_email_at: '2026-09-19T08:00:00.123Z',
      last_email_direction: 'inbound',
    }])
    expect(probeStatements(statements)).toHaveLength(0)
    expect(statements.find((query) => query.sql.includes('select latest.company_id'))?.sql)
      .toContain('person_message')
    expect(mailMetricCache.stats().entries).toBe(0)
  })

  it('keeps unknown coverage without touching the cache when no accounts are active', async () => {
    const { db, statements } = listDatabase(() => { throw new Error('must not probe') }, false)
    const result = await service(db).readCompanyMailProjection(testFastifyRequest(tenant, alice), [company])
    expect(result.quality).toBe('unknown')
    expect(result.items).toEqual([])
    expect(probeStatements(statements)).toHaveLength(0)
    expect(mailMetricCache.stats().entries).toBe(0)
  })
})

describe('the mail-metric cache itself', () => {
  const probe = (epoch: string, metrics: readonly unknown[] | null) => ({
    epoch,
    mailRevision: 'm1',
    addressRevision: 'a1',
    metrics,
  })

  it('lets a burst of reads of one scope run the mail pass once', async () => {
    const cache = new MailMetricCache()
    const leader = await cache.begin('scope')
    expect(leader.candidate).toBeNull()
    let followerStarted = false
    const follower = cache.begin('scope').then((ticket) => {
      followerStarted = true
      return ticket
    })
    await Promise.resolve()
    expect(followerStarted).toBe(false)
    cache.settle('scope', leader, probe('1', [metricRow]))
    leader.release()
    const ticket = await follower
    expect(ticket.waited).toBe(true)
    expect(ticket.candidate?.metricsJson).toBe(JSON.stringify([metricRow]))
    // Another scope is never held up by this one.
    expect((await cache.begin('other')).waited).toBe(false)
  })

  it('releases waiting reads when the leading read fails', async () => {
    const cache = new MailMetricCache()
    const leader = await cache.begin('scope')
    const follower = cache.begin('scope')
    leader.release()
    expect((await follower).candidate).toBeNull()
  })

  it('stops relying on the epoch at the time backstop and has the mail hashed again', async () => {
    const cache = new MailMetricCache()
    const first = await cache.begin('scope', 1_000)
    cache.settle('scope', first, probe('1', [metricRow]), 1_000)
    first.release()
    const inside = await cache.begin('scope', 1_000 + MAIL_METRIC_CACHE_MAX_AGE_MS)
    expect(inside.trustEpoch).toBe(true)
    expect(cache.settle('scope', inside, probe('1', null)).outcome).toBe('hit')
    inside.release()
    // Past the backstop the entry is still offered, but an equal epoch no longer vouches for it.
    const later = 1_001 + MAIL_METRIC_CACHE_MAX_AGE_MS
    const outside = await cache.begin('scope', later)
    expect(outside.candidate).not.toBeNull()
    expect(outside.trustEpoch).toBe(false)
    expect(cache.settle('scope', outside, probe('1', null), later).outcome).toBe('revalidated')
    outside.release()
    // The check itself renews the window; the rows keep the time they were computed at.
    const renewed = await cache.begin('scope', later + 1)
    expect(renewed.trustEpoch).toBe(true)
    expect(renewed.candidate).toMatchObject({ computedAt: 1_000, verifiedAt: later })
  })

  it('evicts the least recently used scope and keeps its byte count exact', async () => {
    const cache = new MailMetricCache()
    for (let index = 0; index <= MAIL_METRIC_CACHE_MAX_ENTRIES; index += 1) {
      cache.settle(`scope-${index}`, { candidate: null, trustEpoch: true }, probe('1', [metricRow]))
      // Reading the first scope again keeps it ahead of the second.
      if (index === 1) {
        const again = await cache.begin('scope-0')
        cache.settle('scope-0', again, probe('1', null))
        again.release()
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify([metricRow]))
    expect(cache.stats()).toEqual({
      entries: MAIL_METRIC_CACHE_MAX_ENTRIES,
      bytes: MAIL_METRIC_CACHE_MAX_ENTRIES * bytes,
    })
    expect((await cache.begin('scope-0')).candidate).not.toBeNull()
    expect((await cache.begin('scope-1')).candidate).toBeNull()
  })

  it('does not vouch for a reuse it holds no matching entry for', async () => {
    const cache = new MailMetricCache()
    expect(
      cache.settle('scope', { candidate: null, trustEpoch: true }, probe('1', null)).outcome
    ).toBe('bypass')
  })
})
