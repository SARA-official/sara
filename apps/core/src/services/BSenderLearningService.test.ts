import { describe, expect, it } from 'vitest'
import {
  Kysely,
  DummyDriver,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../config/database'
import {
  BSenderLearningService,
  countSenderSignals,
  ownerSenderWakeText,
  senderSignalQuery,
  type SenderSignal,
} from './BSenderLearningService'

const scope = {
  tenantId: '81d00000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
}
const sender = 'test@example.invalid'
const since = new Date('2026-10-24T00:00:00Z')
function signal(kind: string, direction: -1 | 0 | 1, id = kind): SenderSignal {
  return { id, sender, kind, direction }
}
function database(signals: SenderSignal[] = [], previous: Array<Record<string, unknown>> = []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (q: CompiledQuery) => {
        queries.push(q)
        if (q.sql.includes('/* b_sender_signals_v2 */')) return { rows: signals }
        if (q.sql.startsWith('select "id" from "hats"')) return { rows: [{ id: 'hat' }] }
        if (q.sql.startsWith('select "version"')) return { rows: previous }
        if (q.sql.startsWith('select * from "feed_learning_profile"')) return { rows: previous }
        if (q.sql.startsWith('select "created_by_user_id"'))
          return { rows: previous.filter((p) => p.status === 'active') }
        if (q.sql.startsWith('insert into')) {
          const columns = q.sql
            .slice(q.sql.indexOf('(') + 1, q.sql.indexOf(')'))
            .split(', ')
            .map((c) => c.replaceAll('"', ''))
          return {
            rows: [
              { id: 'profile', ...Object.fromEntries(columns.map((c, i) => [c, q.parameters[i]])) },
            ],
          }
        }
        return { rows: [] }
      },
      streamQuery: () => {
        throw new Error('Unused')
      },
    }) as any
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries, service: new BSenderLearningService(db) }
}

describe('1.75 / Teilplan B S2 sender learning', () => {
  it('thumbs down contributes a negative signal (not the learning-event mirror)', () => {
    const { db } = database()
    const query = senderSignalQuery(scope, since).compile(db)
    expect(query.sql).toContain("WHEN 'thumbs_down' THEN -1")
    expect(query.sql).toContain("e.event_family<>'feed_feedback'")
    expect(countSenderSignals([signal('feed_thumbs_down', -1)]).email[sender].negative).toBe(1)
  })
  it('confirmed active sender blocks contribute negatively, including standing older blocks', () => {
    const { db } = database()
    const query = senderSignalQuery(scope, since).compile(db)
    expect(query.sql).toMatch(
      /'sender_block',-1[\s\S]*?p\.created_by=.*?AND p\.is_active AND p\.action='deny'/
    )
    expect(countSenderSignals([signal('sender_block', -1)]).email[sender].negative).toBe(1)
  })
  it('an owner reply is positive, matched to the sender as recipient in the same account and thread', () => {
    const { db } = database()
    const query = senderSignalQuery(scope, since).compile(db)
    expect(query.sql).toContain("m.from_email_norm,'owner_reply',1")
    expect(query.sql).toContain('m.source_account_id=r.source_account_id')
    expect(query.sql).toContain('r.to_emails_norm ? m.from_email_norm')
    expect(countSenderSignals([signal('owner_reply', 1)]).email[sender].positive).toBe(1)
  })
  it('info resolved is positive; dismissal is negative', () => {
    const { db } = database()
    expect(senderSignalQuery(scope, since).compile(db).sql).toContain(
      'CASE WHEN n.resolved_at IS NOT NULL THEN 1 ELSE -1 END'
    )
    const result = countSenderSignals([signal('info_done', 1), signal('info_dismissed', -1)]).email[
      sender
    ]
    expect(result).toMatchObject({ positive: 1, negative: 1 })
  })
  it('fewer than three signals never produces a weight; three signals use the specified formula', () => {
    expect(countSenderSignals([signal('a', 1), signal('b', -1)]).email[sender]).not.toHaveProperty(
      'weight'
    )
    expect(
      countSenderSignals([signal('a', 1), signal('b', 1), signal('c', -1)]).email[sender].weight
    ).toBe(1.2)
  })
  it('deduplicates source mirrors, aggregates domains and clamps weights to 0.2–2.0', () => {
    const negative = Array.from({ length: 10 }, (_, i) => signal('a', -1, `${i}`))
    const result = countSenderSignals([
      ...negative,
      ...negative,
      { ...signal('a', 1), sender: 'other@example.invalid' },
    ])
    expect(result.email[sender]).toMatchObject({ negative: 10, weight: 0.2 })
    expect(result.domain['example.invalid']).toMatchObject({
      positive: 1,
      negative: 10,
      weight: 0.2,
    })
    expect(
      countSenderSignals(negative.map((s) => ({ ...s, direction: 1 }))).email[sender].weight
    ).toBe(2)
  })
  it('notes and snoozes are neutral; no free text becomes an instruction', () => {
    expect(
      countSenderSignals([signal('feed_note', 0), signal('feed_snoozed', 0)]).email[sender]
    ).toMatchObject({ positive: 0, negative: 0, neutral: 2 })
    expect(ownerSenderWakeText({})).toBe('')
    expect(ownerSenderWakeText({ owner_signals: '1 positive', sender_weight: 1.2 })).toBe(
      'Owner signals for this sender: 1 positive; weight 1.2.'
    )
  })
  it('all sources bind tenant and actor, including same-tenant users, and own-mail admission disallows grants', () => {
    const { db } = database()
    const query = senderSignalQuery(scope, since).compile(db)
    for (const column of [
      'm.user_id',
      'c.user_id',
      'c.actor_user_id',
      'p.created_by',
      's.reviewed_by',
      'n.user_id',
      's.user_id',
      'f.user_id',
      'f.updated_by_user_id',
      'e.actor_user_id',
    ])
      expect(query.sql).toContain(`${column}=`)
    expect(query.parameters.filter((p) => p === scope.tenantId).length).toBeGreaterThanOrEqual(9)
    expect(query.parameters.filter((p) => p === scope.userId).length).toBeGreaterThanOrEqual(11)
    expect(query.sql).not.toContain('mailbox_read_grants')
    expect(query.sql).toContain('o.no_ai_usage')
  })
  it('creates version 1 draft under 20 signals even when activation was requested', async () => {
    const { service, queries } = database([signal('a', 1)])
    const profile = await service.retrain(scope, 'hat', true)
    expect(profile).toMatchObject({
      profile_type: 'b_sender_weight',
      version: 1,
      status: 'draft',
      source_event_count: 1,
      created_by_user_id: scope.userId,
    })
    expect(queries.some((q) => q.sql.startsWith('update'))).toBe(false)
  })
  it('activates at 20 signals and advances the existing version; keeps feed_ranking untouched', async () => {
    const signals = Array.from({ length: 20 }, (_, i) => signal('owner_reply', 1, `${i}`))
    const { service, queries } = database(signals, [
      { version: 3, created_by_user_id: scope.userId, status: 'active' },
    ])
    expect(await service.retrain(scope, 'hat', true)).toMatchObject({
      version: 4,
      status: 'active',
    })
    for (const q of queries.filter((q) => q.sql.includes('feed_learning_profile')))
      expect(q.parameters).toContain('b_sender_weight')
  })
  it('refuses explicit activation below 20 signals or of another user profile', async () => {
    const low = database(
      [],
      [{ id: 'profile', source_event_count: 19, created_by_user_id: scope.userId }]
    )
    await expect(low.service.activate(scope, 'hat', 'profile')).rejects.toThrow('At least 20')
    const absent = database()
    await expect(absent.service.activate(scope, 'hat', 'foreign-profile')).rejects.toThrow(
      'not found'
    )
    const lookup = absent.queries.find((q) => q.sql.startsWith('select *'))!
    expect(lookup.parameters).toContain(scope.userId)
    expect(lookup.parameters).toContain(scope.tenantId)
    expect(absent.queries.some((q) => q.sql.startsWith('update'))).toBe(false)
  })
  it('cannot replace another user active profile in the existing shared hat slot', async () => {
    const signals = Array.from({ length: 20 }, (_, i) => signal('owner_reply', 1, `${i}`))
    const { service, queries } = database(signals, [
      { version: 1, created_by_user_id: 'other-user', status: 'active' },
    ])
    await expect(service.retrain(scope, 'hat', true)).rejects.toThrow('another user')
    expect(queries.some((q) => q.sql.startsWith('insert') || q.sql.startsWith('update'))).toBe(
      false
    )
  })
})
