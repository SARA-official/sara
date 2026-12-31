import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import { applyProbe, selectProbe, reportProbe, renderProbeReport } from './email-index-release-probe'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

const scope = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '84485db2-0c69-411a-bb35-39eeb31349f1',
}
const cutoff = new Date('2026-09-29T08:20:00Z')
const mails = Array.from({ length: 200 }, (_, i) => ({
  id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  stage: i < 100 ? 0 : 1,
  message_at: '2020-01-01 00:00:00.123456+00',
  source_hash: i.toString(16).padStart(64, '0'),
}))
const manifest = {
  card: '8.35' as const,
  test: true as const,
  ...scope,
  cutoff: cutoff.toISOString(),
  plannedAt: '2026-11-16T00:00:00Z',
  mails,
  before: [],
  settingsBefore: null,
  daysBefore: [],
}
const owner = <T>(fn: () => T) =>
  runWithDatabaseTenantContext({ ...scope, tenantRole: 'worker', isPlatformAdmin: false }, fn)
function fixture() {
  const state = {
    queries: [] as string[],
    reportRows: [] as any[],
    approved: [] as Array<{
      email_message_id: string
      source_hash: string
      approval_origin: string
    }>,
    allowed: 200,
    missingBody: false,
    changedHash: false,
    commits: 0,
    rollbacks: 0,
  }
  const connection = {
    executeQuery: async (q: any) => {
      state.queries.push(q.sql)
      const rows = (rows: any[]) => ({ rows })
      if (q.sql.includes('WITH cohort AS')) return rows(state.reportRows)
      if (q.sql.includes('SELECT email_message_id,source_hash,approval_origin'))
        return rows(state.approved)
      if (q.sql.includes('WITH ranked AS'))
        return rows(
          mails
            .filter((m) => m.stage === q.parameters.at(-1))
            .map(({ id, stage, message_at }) => ({ id, stage, message_at }))
        )
      if (q.sql.includes('SELECT src.id,src.source_hash'))
        return rows(
          mails
            .filter((m) => q.parameters.includes(m.id))
            .map((m) => ({ ...m, source_hash: state.changedHash ? 'f'.repeat(64) : m.source_hash }))
        )
      if (q.sql.includes('NULLIF(btrim(body_clean_text)'))
        return rows(state.missingBody ? [{ id: mails[0].id }] : [])
      if (q.sql.includes(' AS day')) return rows([{ day: '2026-11-16' }])
      if (q.sql.includes('INSERT INTO public.email_index_release(')) {
        state.approved.push({
          email_message_id: q.parameters[2],
          source_hash: q.parameters[3],
          approval_origin: 'probe',
        })
        return rows([])
      }
      if (q.sql.includes('SELECT m.id FROM public.email_message m'))
        return rows(mails.slice(0, state.allowed))
      if (q.sql.includes('email_index_sources_v1')) return rows(mails)
      return rows([])
    },
    streamQuery: async function* () {
      yield { rows: [] }
    },
  }
  let before: typeof state.approved = []
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createDriver: () => ({
      init: async () => {},
      acquireConnection: async () => connection,
      beginTransaction: async () => {
        before = [...state.approved]
      },
      commitTransaction: async () => {
        state.commits++
      },
      rollbackTransaction: async () => {
        state.approved = before
        state.rollbacks++
      },
      releaseConnection: async () => {},
      destroy: async () => {},
    }),
  }
  return { db: new Kysely<any>({ dialect }), state }
}
describe('Bounded probe', () => {
  it('writes exactly 100+100, with no settings write or daily increment, and repeats idempotently', async () => {
    const { db, state } = fixture()
    expect(await owner(() => applyProbe(db, scope, manifest))).toEqual({
      approved: 200,
      alreadyApproved: 0,
    })
    expect(state.approved).toHaveLength(200)
    expect(await owner(() => applyProbe(db, scope, manifest))).toEqual({
      approved: 0,
      alreadyApproved: 200,
    })
    expect(state.approved).toHaveLength(200)
    expect(
      state.queries.some(
        (q) => q.includes('SET admitted') || q.includes('UPDATE public.user_settings')
      )
    ).toBe(false)
    expect(state.queries.some((q) => q.includes("index_approval.approval_origin='probe'"))).toBe(
      true
    )
  })
  it('rolls back the whole cohort when the final canonical admission revokes one source', async () => {
    const { db, state } = fixture()
    state.allowed = 199
    await expect(owner(() => applyProbe(db, scope, manifest))).rejects.toThrow('ADMISSION_CHANGED')
    expect(state.approved).toHaveLength(0)
    expect(state.rollbacks).toBe(1)
    expect(state.commits).toBe(0)
  })
  it('rejects absent/foreign actor, malformed cohort and a different prior probe', async () => {
    const { db, state } = fixture()
    await expect(applyProbe(db, scope, manifest)).rejects.toThrow('OWNER_REQUIRED')
    await expect(
      owner(() => applyProbe(db, { ...scope, userId: mails[0].id }, manifest))
    ).rejects.toThrow('OWNER_REQUIRED')
    await expect(
      owner(() => applyProbe(db, scope, { ...manifest, mails: mails.slice(0, 199) }))
    ).rejects.toThrow('EXACTLY_100')
    state.approved = [
      {
        email_message_id: mails[0].id,
        source_hash: mails[0].source_hash,
        approval_origin: 'probe',
      },
    ]
    await expect(owner(() => applyProbe(db, scope, manifest))).rejects.toThrow('DIFFERENT_COHORT')
    expect(state.queries.some((q) => q.includes('INSERT'))).toBe(false)
  })
  it('requires prepared bodies and rejects a hash change before writing', async () => {
    const { db, state } = fixture()
    state.missingBody = true
    await expect(owner(() => selectProbe(db, scope, cutoff))).rejects.toThrow('BODY_NOT_PREPARED')
    state.missingBody = false
    state.changedHash = true
    await expect(owner(() => applyProbe(db, scope, manifest))).rejects.toThrow('SELECTION_CHANGED')
    expect(state.queries.some((q) => q.includes('INSERT'))).toBe(false)
  })
})

describe('Cost and gate evidence', () => {
  it('deduplicates attempts, separates currencies and unknown costs, and recognizes explicit sent-mail skips', async () => {
    const { db, state } = fixture()
    const attempts = [
      {
        id: 'known',
        costs: [
          { currency: 'USD', quality: 'estimated', amount_micros: '1000000', unknown_events: '0' },
          { currency: 'EUR', quality: 'reconciled', amount_micros: '2000000', unknown_events: '1' },
        ],
      },
      { id: 'missing', costs: [] },
      {
        id: 'unknown',
        costs: [{ currency: 'USD', quality: 'unknown', amount_micros: null, unknown_events: '1' }],
      },
    ]
    state.reportRows = mails
      .slice(0, 2)
      .map((m) => ({
        ...m,
        approved_at: '2026-01-01T00:00:00Z',
        gate_state: 'skipped',
        gate_decision: null,
        gate_skip_reason: 'non_inbound_message',
        embeddings: 1,
        units: 0,
        jobs: [],
        attempts,
        unit_examples: [],
        notifications: [],
      }))
    const report = await owner(() => reportProbe(db, scope, manifest))
    expect(report.costs).toMatchObject({
      known: { USD: 1, EUR: 2 },
      knownPer1000: { USD: 5, EUR: 10 },
      calls: 3,
      unknownCalls: 2,
      unknownEventCalls: 2,
    })
    expect(report.gateMissingAfter24h).toEqual([])
    expect(report.mails[0].gateOutcome).toBe('skipped:non_inbound_message')
    expect(report.complete).toBe(false)
    expect(report.examplesMissing).toBe(10)
    expect(renderProbeReport(report)).toContain('KARTE: 8.35\nSCHRITT: S7')
    expect(renderProbeReport(report)).toContain('skipped:non_inbound_message')
  })
})
