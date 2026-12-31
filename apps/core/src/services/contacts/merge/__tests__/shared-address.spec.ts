import type { FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../../../config/database'
import {
  assessDuplicate,
  ContactDuplicateService,
  DUPLICATE_RULE_VERSION,
  type DuplicateSignal,
} from '../detection'

const left = '00000000-0000-4000-8000-000000000101'
const right = '00000000-0000-4000-8000-000000000102'
const tenant = '00000000-0000-4000-8000-000000000001'

const shared: DuplicateSignal = {
  left_id: left,
  right_id: right,
  rule: 'shared_address',
  evidence_ref: 'ada@example.test',
  left_version: 1,
  right_version: 1,
  name_agrees: true,
  conflicting_name: false,
}

function recording(rows: Array<Record<string, unknown>>) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        return { rows }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

const request = {
  tenantId: tenant,
  user: { id: '00000000-0000-4000-8000-000000000011', tenant_role: 'user' },
  tenantRole: 'user',
} as unknown as FastifyRequest

describe('shared email addresses as duplicate evidence', () => {
  it('stays review-only, even with two shared addresses and the same name', () => {
    const one = assessDuplicate([shared], 'now')
    expect(one.signal_class).toBe('review')
    expect(one.confidence).toBe(0.6)
    const two = assessDuplicate([shared, { ...shared, evidence_ref: 'ada@work.test' }], 'now')
    expect(two.signal_class).toBe('review')
    expect(two.evidence).toEqual([
      { rule: 'shared_address', ref: 'ada@example.test' },
      { rule: 'shared_address', ref: 'ada@work.test' },
    ])
    // With a confirmed identity alongside, confirmed evidence alone decides.
    const verified = assessDuplicate(
      [shared, { ...shared, rule: 'verified_channel', evidence_ref: 'point-1' }],
      'now'
    )
    expect(verified.signal_class).toBe('review')
    const external = assessDuplicate(
      [shared, { ...shared, rule: 'external_source', evidence_ref: 'source-1' }],
      'now'
    )
    expect(external.signal_class).toBe('strong')
    expect(
      assessDuplicate([{ ...shared, conflicting_name: true, name_agrees: false }], 'now')
    ).toMatchObject({ confidence: 0.35, conflicts: ['name_mismatch'] })
  })

  it('fingerprints with the rule version that introduced the rule', () => {
    expect(DUPLICATE_RULE_VERSION).toBe(2)
    expect(assessDuplicate([shared], 'now').rule_version).toBe(2)
  })

  it('proposes a pair from the legacy record and canonical links in one tenant-bound query', async () => {
    const { db, statements } = recording([
      { ...shared, total_count: 1, in_page: true, decision_status: null },
    ])
    const result = await new ContactDuplicateService(db).list(request, 0, 25)
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      contact_ids: [left, right],
      signal_class: 'review',
      evidence: [{ rule: 'shared_address', ref: 'ada@example.test' }],
    })
    const query = statements[0]!
    // Canonical links and the legacy JSON both feed the address blocks.
    expect(query.sql).toContain('address_values AS')
    expect(query.sql).toContain("p.contacts->'emails'")
    expect(query.sql).toContain("l.type = 'email'")
    // Shared (ambiguous) or disproved links, trashed and merged contacts never give evidence.
    expect(query.sql).toContain('x.ambiguous OR x.verified IS FALSE')
    expect(query.sql).toContain('ap.deleted_at IS NULL')
    expect(query.sql).toContain('ar.source_id = ap.id')
    // A large block is a shared mailbox, and a verified pair is not counted twice.
    expect(query.sql).toContain("'shared_address'::text")
    expect(query.parameters).toContain(3)
    expect(query.sql).toContain('va.verified IS TRUE AND vb.verified IS TRUE')
    expect(query.parameters).toContain('^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$')
    for (const parameter of query.parameters.filter((value) => typeof value === 'string'))
      if (/^[0-9a-f-]{36}$/.test(parameter as string)) expect(parameter).toBe(tenant)
    await db.destroy()
  })
})
