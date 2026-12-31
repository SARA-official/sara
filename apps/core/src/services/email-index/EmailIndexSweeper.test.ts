import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { EMAIL_INDEX_BILLING_ERROR, sweepEmailIndexInTransaction } from './EmailIndexSweeper'
import type { IndexVerdict } from './EmailIndexClassifier'
import type { EmailIndexSource } from './EmailIndexSource'

const policy = vi.hoisted(() => ({ read: vi.fn(), unregistered: vi.fn() }))
vi.mock('../JevOutageState', () => ({ readJevOutageState: async () => ({ rejudge_paused: false }) }))
vi.mock('../semantic-memory/admission/SemanticSourceAdmissionService', () => ({
  createSemanticSourceAdmissionService: () => ({
    read: policy.read, admitsUnregisteredEmailMessage: policy.unregistered,
    readEmailMessagePolicyIdentity: async () => ({ hash: 'rules-identity' }),
  }),
}))

const scope = { tenantId: 'tenant', userId: 'owner' }
const pitch: IndexVerdict = {
  kind: 'vendor_pitch', deal_direction: 'owner_would_pay', reason: 'vendor_pitch',
  confidence: 0.65, is_inquiry: false, inquiry_confidence: 0.2, individual: true, model: 'jev-1.14.0',
}
const relationship = {
  owner_in_thread: false, prior_address_both_ways: false, prior_company_domain_both_ways: false,
  sender_contact: false, calendar_with_sender: false,
}

function source(id: string, facts: Partial<NonNullable<EmailIndexSource['verdict_facts']>> = {}): EmailIndexSource {
  return {
    id, direction: 'inbound', source_hash: id, source_revision: id, sender_kind: 'unknown',
    sender: 'sender@example.test', sender_name: null, subject: 'TEST', body_head: 'TEST body',
    message_at: '2026-11-20T01:00:00Z', owner_address: 'owner@example.test',
    recipient_count: 1, has_attachments: false, has_list_id: false, is_auto_generated: false,
    verdict_facts: {
      object_ref_id: id, thread_id: null, sender_hidden: false, answered: false,
      reply_to: [], carrier_owned: false, carrier_domain_owned: false, dmarc_aligned: false,
      bulk_band: false, dkim_pass: null, rspamd_score: null, rspamd_action: null, ...facts,
    },
  }
}

function sweepFixture(mails: EmailIndexSource[], options: { relationship?: Partial<typeof relationship>; lock?: boolean; history?: boolean } = {}) {
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const writes: unknown[][] = []
  const withheld: unknown[][] = []
  const forgotten: unknown[] = []
  policy.read.mockReset().mockResolvedValue({ admitted: true })
  policy.unregistered.mockReset().mockResolvedValue(true)
  vi.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (query: any) => {
    const { sql, parameters } = query
    if (sql.includes('pg_try_advisory_xact_lock')) {
      return { rows: [{ locked: sql.includes('.message') ? options.lock !== false : true }] }
    }
    if (sql.includes('email_index_discovery_page')) {
      expect(sql.indexOf('c.admission IS NOT NULL')).toBeLessThan(sql.indexOf('ORDER BY m.id LIMIT'))
      expect(sql).toContain("m.gate_state='done'")
      expect(sql).toContain('m.gate_processed_at IS NOT NULL')
      if (options.history) {
        expect(sql).toContain('still_withheld AS MATERIALIZED')
        expect(sql).toContain('unwithheld_mail AS MATERIALIZED')
        expect(sql).toContain('pending_mail AS MATERIALIZED')
        expect(sql.indexOf('public.email_index_withheld')).toBeLessThan(sql.indexOf('ORDER BY m.id LIMIT'))
        expect(sql).toContain('w.source_revision IS NOT DISTINCT FROM m.email_index_source_revision')
        expect(sql).toContain('w.registered=(ref.object_id IS NOT NULL)')
        expect(sql).toContain("ref.object_type='email_message' AND ref.deleted_at IS NULL")
        expect(sql.indexOf('FROM still_withheld')).toBeLessThan(sql.indexOf('pending_mail AS MATERIALIZED'))
        expect(sql.indexOf('c.admission IS NOT NULL')).toBeLessThan(sql.indexOf('SELECT m.id, m.direction FROM pending_mail'))
      } else {
        expect(sql).toContain('AND NOT COALESCE((SELECT true FROM public.email_index_withheld w')
        expect(sql.indexOf('public.email_index_withheld')).toBeLessThan(sql.indexOf('ORDER BY m.id LIMIT'))
        expect(sql).toContain('w.source_revision IS NOT DISTINCT FROM m.email_index_source_revision')
        expect(sql).toContain('w.registered=EXISTS')
      }
      expect(parameters).toContain('rules-identity')
      return { rows: mails }
    }
    if (sql.includes('SELECT next_retry_at')) return { rows: [] }
    if (sql.includes('INSERT INTO public.email_index_withheld')) {
      withheld.push([...parameters])
      return { rows: [] }
    }
    if (sql.includes('DELETE FROM public.email_index_withheld')) {
      forgotten.push(parameters[1])
      return { rows: [] }
    }
    if (sql.includes('INSERT INTO public.email_index_classification')) {
      writes.push([...parameters])
      return { rows: [{ email_message_id: parameters[1] }] }
    }
    if (sql.includes('email_index_sources')) {
      expect(sql).toContain('policy.no_ai_usage')
      expect(sql).toContain('m.user_id=')
      expect(sql).toContain("'private','confidential'")
      return { rows: mails.filter(({ id }) => parameters.includes(id)) }
    }
    if (sql.includes('WITH company_domain AS')) {
      expect(sql).toContain('email_inbound_relationship_v1')
      expect(sql).toContain('email_message_correspondent_v1')
      expect(sql).toContain('attendee.email_norm')
      expect(sql).not.toMatch(/previous\.thread_id=[^\s]*\s+OR \(/)
      expect(sql).not.toContain('lower(btrim(attendee.email))')
      return { rows: [{ ...relationship, ...options.relationship }] }
    }
    throw new Error('Unexpected SQL')
  })
  const run = (judge = vi.fn(async () => pitch)) =>
    runWithDatabaseTenantContext({ ...scope, isPlatformAdmin: false, tenantRole: 'worker' }, () =>
      sweepEmailIndexInTransaction(db as any, scope, new Date('2026-11-01'), { newOnly: !options.history, judge }))
  return { writes, withheld, forgotten, run, destroy: () => db.destroy() }
}

describe('inbound verdict sweeper', () => {
  it('filters withheld history before admission and pagination', async () => {
    const fixture = sweepFixture([], { history: true })
    try {
      expect(await fixture.run()).toMatchObject({ scanned: 0, nextCursor: null })
    } finally { await fixture.destroy() }
  })

  it('uses deterministic stage one and two before calling Jev', async () => {
    const fixture = sweepFixture([
      source('hidden', { sender_hidden: true }),
      source('answered', { answered: true, bulk_band: true }),
      source('known'),
    ], { relationship: { sender_contact: true } })
    const judge = vi.fn(async () => pitch)
    try {
      expect(await fixture.run(judge)).toMatchObject({ classified: 3, failed: 0 })
      expect(judge).not.toHaveBeenCalled()
      expect(fixture.writes).toEqual([
        expect.arrayContaining(['noise', 'sender_hidden', 1]),
        expect.arrayContaining(['relevant', 'answered', 1]),
        expect.arrayContaining(['relevant', 'sender_contact', 2]),
      ])
    } finally { await fixture.destroy() }
  })

  it('remembers a pitch with typed fields and calls Jev once per undecided mail', async () => {
    const fixture = sweepFixture([source('one'), source('two')])
    const judge = vi.fn(async () => pitch)
    try {
      expect(await fixture.run(judge)).toMatchObject({ classified: 2, failed: 0 })
      expect(judge).toHaveBeenCalledTimes(2)
      expect(fixture.writes).toHaveLength(2)
      expect(fixture.writes.every(parameters => [
        'unclear', 'vendor_pitch', 'offer', 'owner_would_pay', 0.65, 3,
      ].every(value => parameters.includes(value)))).toBe(true)
    } finally { await fixture.destroy() }
  })

  it('asks Jev about machine mail and admits only a certain payment', async () => {
    const machine = { bulk_band: true, machine_judgment_allowed: true }
    const fixture = sweepFixture([source('invoice', machine), source('pitch', machine),
      source('list', { ...machine, distribution_list: true }), source('spam folder', { bulk_band: true, machine_judgment_allowed: false })])
    const judge = vi.fn(async (_scope: unknown, mail: EmailIndexSource): Promise<IndexVerdict> => mail.id === 'invoice'
      ? { ...pitch, kind: 'payment_or_invoice', deal_direction: 'no_deal', reason: 'payment_or_invoice', confidence: 0.73 } : pitch)
    try {
      expect(await fixture.run(judge as any)).toMatchObject({ classified: 4, failed: 0 })
      expect(judge.mock.calls.map(([, mail]) => mail.id).sort()).toEqual(['invoice', 'pitch'])
      const written = (id: string) => fixture.writes.find((parameters) => parameters.includes(id))
      expect(written('invoice')).toEqual(expect.arrayContaining(['relevant', 'payment_or_invoice', 0.73, 3]))
      for (const id of ['pitch', 'list', 'spam folder']) expect(written(id)).toEqual(expect.arrayContaining(['noise', 'bulk_band', 1]))
      expect(written('pitch')).not.toContain('offer')
      expect(written('pitch')!.join()).toContain('"machine_judgment":{"kind":"vendor_pitch","confidence":0.65')
    } finally { await fixture.destroy() }
  })

  it('uses policy for unregistered mail and blocks stale results if access changes', async () => {
    const fixture = sweepFixture([source('unregistered', { object_ref_id: null })])
    const judge = vi.fn(async () => {
      policy.unregistered.mockResolvedValue(false)
      return pitch
    })
    try {
      expect(await fixture.run(judge)).toMatchObject({ classified: 0, withheld: 1 })
      expect(judge).toHaveBeenCalledTimes(1)
      expect(fixture.writes).toHaveLength(0)
    } finally { await fixture.destroy() }
  })

  it('makes no request for a denied source or a source held by the immediate writer', async () => {
    const judge = vi.fn(async () => pitch)
    const locked = sweepFixture([source('locked')], { lock: false })
    const denied = sweepFixture([source('denied')])
    policy.read.mockResolvedValue({ admitted: false })
    try {
      expect(await locked.run(judge)).toMatchObject({ withheld: 1 })
      expect(await denied.run(judge)).toMatchObject({ withheld: 1 })
      expect(judge).not.toHaveBeenCalled()
    } finally {
      await denied.destroy()
      await locked.destroy()
    }
  })

  it('remembers each admission refusal with its inputs and forgets it once the mail is classified', async () => {
    const fixture = sweepFixture([source('excluded'), source('unregistered', { object_ref_id: null })])
    policy.read.mockResolvedValue({ admitted: false, decision: { reason: 'default_exclude' } })
    policy.unregistered.mockResolvedValue(false)
    try {
      expect(await fixture.run()).toMatchObject({ classified: 0, withheld: 2 })
      expect(fixture.withheld).toEqual(expect.arrayContaining([
        ['tenant', 'excluded', 'default_exclude', 'rules-identity', true, 'excluded'],
        ['tenant', 'unregistered', 'not_registered', 'rules-identity', false, 'unregistered'],
      ]))
      expect(fixture.forgotten).toEqual([])
      policy.read.mockResolvedValue({ admitted: true })
      policy.unregistered.mockResolvedValue(true)
      expect(await fixture.run()).toMatchObject({ classified: 2 })
      expect(fixture.forgotten.sort()).toEqual(['excluded', 'unregistered'])
      expect(fixture.withheld).toHaveLength(2)
    } finally { await fixture.destroy() }
  })

  it('records sent mail the same way, and no row for a refusal outside the two reasons', async () => {
    const sent = { ...source('sent'), direction: 'outbound', verdict_source_registered: false }
    const hardBlocked = source('blocked')
    const fixture = sweepFixture([sent, hardBlocked])
    policy.read.mockResolvedValue({ admitted: false, decision: { reason: 'hard_block' } })
    try {
      expect(await fixture.run()).toMatchObject({ classified: 0, withheld: 2 })
      expect(fixture.withheld).toEqual([['tenant', 'sent', 'not_registered', 'rules-identity', false, 'sent']])
    } finally { await fixture.destroy() }
  })

  it('stores the existing billing retry while letting deterministic rules finish', async () => {
    const fixture = sweepFixture([source('billing'), source('ambiguous'), source('answered', { answered: true })])
    const judge = vi.fn(async () => {
      throw Object.assign(new Error('Billing refusal'), { httpStatus: 402 })
    })
    try {
      expect(await fixture.run(judge)).toMatchObject({ failed: 1, deferred: 1, classified: 1, nextCursor: null })
      expect(judge).toHaveBeenCalledTimes(1)
      expect(fixture.writes[0]).toEqual(expect.arrayContaining([EMAIL_INDEX_BILLING_ERROR, 900]))
      expect(fixture.writes[1]).toEqual(expect.arrayContaining(['relevant', 'answered']))
    } finally { await fixture.destroy() }
  })
})
