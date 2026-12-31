import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it } from 'vitest'
import { ContactsV2WaitingSchema } from '@sara/contracts'
import type { Database } from '../../../../config/database'
import { clearMailCoverageMemo } from '../scope/MailCoverage'
import { ContactListReadService } from './ContactListReadService'
import { testFastifyRequest } from '../test-helpers'

/**
 * F-2 / decision D3: what the list says about waiting once a rule assessor exists.
 *
 * The rule assessor writes no row for a conversation it could not decide, so the count of decided
 * conversations alone cannot tell "nobody is waiting" from "not looked at". The run record does,
 * and these tests pin that the list never turns the difference into a zero.
 */

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000002'
const contact = '00000000-0000-4000-8000-000000000004'
const now = new Date('2026-09-20T12:00:00.000Z')

const head = (overrides: Record<string, unknown> = {}) => ({
  id: null,
  total: '0',
  max_total_count: null,
  max_updated_at: null,
  max_last_contact_at: null,
  projection_digest: '0:0',
  all_count: '7',
  favourite_count: '1',
  labelled_count: '0',
  frequent_count: '0',
  gone_quiet_count: '0',
  last_from_contact_count: '0',
  last_from_us_count: '0',
  never_answered_count: '0',
  waiting_on_us_count: '2',
  waiting_on_them_count: '1',
  waiting_assessed_count: '3',
  open_work_facet_count: '0',
  groups: [],
  ...overrides,
})

const row = (overrides: Record<string, unknown> = {}) => ({
  id: contact,
  display_name: 'Jörg Example',
  initials: 'JE',
  primary_channel: 'joerg@example.de',
  primary_email: 'joerg@example.de',
  primary_phone: null,
  company_name: null,
  job_title: null,
  open_work_count: 0,
  open_work_items: [],
  is_self: false,
  label_ids: [],
  is_favourite: false,
  tags: null,
  updated_at: now,
  record_version: 1,
  waiting_quality: 'partial',
  waiting_value: 'us',
  waiting_us_count: 1,
  waiting_them_count: 0,
  waiting_none_count: 3,
  waiting_unknown_count: 2,
  waiting_source: 'rule_v1',
  waiting_assessed_at: now,
  waiting_reason_code: 'conversations_not_decidable',
  inbound_count: null,
  outbound_count: null,
  total_count: null,
  last_contact_at: null,
  last_sender: null,
  sort_key: 'joerg example',
  group_key: 'J',
  group_label: 'J',
  ordinal: 1,
  ...overrides,
})

function listDatabase(options: {
  runsReady: boolean
  head?: Record<string, unknown>
  page?: Record<string, unknown>[]
}) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes("to_regclass('public.contact_favourite')"))
          return { rows: [{ ready: true }] }
        if (query.sql.includes("to_regclass('public.contact_group')"))
          return { rows: [{ ready: false }] }
        if (query.sql.includes("to_regclass('public.contact_waiting_assessment')"))
          return {
            rows: [
              {
                relation: 'contact_waiting_assessment',
                run_relation: options.runsReady ? 'contact_waiting_assessment_run' : null,
              },
            ],
          }
        if (query.sql.includes('from "integration_account"')) return { rows: [] }
        if (query.sql.includes('facet_summary'))
          return {
            rows: [
              { ...head(options.head), ...(options.page?.[0] ?? {}) },
              ...(options.page ?? [])
                .slice(1)
                .map((entry) => ({ ...head(options.head), ...entry })),
            ],
          }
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

const read = (db: Kysely<Database>, view?: string) =>
  new ContactListReadService(db, { now: () => now, cursorSecret: Buffer.alloc(32, 7) }).read(
    testFastifyRequest(tenant, alice),
    { ...(view ? { view } : {}) }
  )

beforeEach(() => clearMailCoverageMemo())

describe('D3 the list keeps unassessed conversations out of its waiting numbers', () => {
  it('reads the run record, so conversations nobody could decide are counted as unknown', async () => {
    const { db, statements } = listDatabase({ runsReady: true, page: [row()] })
    const response = await read(db)
    expect(ContactsV2WaitingSchema.safeParse(response.data!.items[0].waiting).success).toBe(true)
    const candidate = statements.find((query) => query.sql.includes('waiting_unknown_count'))
    expect(candidate?.sql).toContain('contact_waiting_assessment_run')
    expect(response.data!.items[0].waiting).toMatchObject({
      quality: 'partial',
      value: 'us',
      counts: { us: 1, them: 0, none: 3, unknown: 2 },
      reason_code: 'conversations_not_decidable',
      source: 'rule_v1',
      assessed_at: now.toISOString(),
    })
  })

  it('never joins the run relation before its migration exists', async () => {
    const { db, statements } = listDatabase({
      runsReady: false,
      head: { waiting_on_us_count: '0', waiting_on_them_count: '0', waiting_assessed_count: '0' },
      page: [
        row({
          waiting_quality: 'unknown',
          waiting_value: null,
          waiting_us_count: 0,
          waiting_none_count: 0,
          waiting_unknown_count: 0,
          waiting_source: null,
          waiting_assessed_at: null,
          waiting_reason_code: null,
        }),
      ],
    })
    const response = await read(db)
    const candidate = statements.find((query) => query.sql.includes('waiting_unknown_count'))
    expect(candidate).toBeDefined()
    expect(candidate?.sql).not.toContain('from contact_waiting_assessment_run')
    expect(response.data!.items[0].waiting).toMatchObject({
      quality: 'unknown',
      value: null,
      counts: null,
      reason_code: 'not_assessed',
    })
    expect(ContactsV2WaitingSchema.safeParse(response.data!.items[0].waiting).success).toBe(true)
  })

  it('says why the waiting views are empty when no run has ever produced one', async () => {
    const { db } = listDatabase({
      runsReady: true,
      head: { waiting_on_us_count: '0', waiting_on_them_count: '0', waiting_assessed_count: '0' },
    })
    const response = await read(db)
    expect(response.data!.adjustments).toContain('waiting_assessment_not_produced')
    const rail = Object.fromEntries(response.facets.rail.map((item) => [item.key, item.count]))
    expect(rail.waiting_on_us).toEqual({ value: null, relation: 'unknown' })
    expect(rail.waiting_on_them).toEqual({ value: null, relation: 'unknown' })
  })

  it('reports a waiting count as a floor while some contacts are still unassessed', async () => {
    const { db } = listDatabase({ runsReady: true })
    const response = await read(db)
    const rail = Object.fromEntries(response.facets.rail.map((item) => [item.key, item.count]))
    // 3 of 7 contacts carry an assessment: "2 waiting on you" is a floor, not a total.
    expect(rail.waiting_on_us).toEqual({ value: 2, relation: 'lower_bound' })
    expect(rail.waiting_on_them).toEqual({ value: 1, relation: 'lower_bound' })
    // Views that do not depend on the assessment stay exact.
    expect(rail.favourites).toEqual({ value: 1, relation: 'exact' })
  })

  it('states an exact waiting count once every listed contact has been assessed', async () => {
    const { db } = listDatabase({ runsReady: true, head: { waiting_assessed_count: '7' } })
    const response = await read(db)
    const rail = Object.fromEntries(response.facets.rail.map((item) => [item.key, item.count]))
    expect(rail.waiting_on_us).toEqual({ value: 2, relation: 'exact' })
    expect(rail.waiting_on_them).toEqual({ value: 1, relation: 'exact' })
  })

  it('gives the waiting view itself a floor, not a total, while assessments are partial', async () => {
    const { db } = listDatabase({ runsReady: true, head: { total: '2' } })
    const response = await read(db, 'waiting_on_us')
    expect(response.data!.count).toEqual({ value: 2, relation: 'lower_bound' })
  })
})
