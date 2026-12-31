import outlook from '../../../__fixtures__/mail-thread-177/outlook.json'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import { EmailMessageSpeakerViewService } from '../../../EmailMessageSpeakerViewService'
import { segmentEmail } from '../../../EmailThreadSegmenter'
import { projectEmailSpeakerView } from '../../../EmailMessageSpeakerView'
import {
  WaitingAssessorService,
  WaitingAssessorStalePlanError,
  type ContactPlan,
} from '../WaitingAssessorService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'
const accountId = '00000000-0000-4000-8000-000000000003'
const threadId = '00000000-0000-4000-8000-000000000004'
const row = () => ({
  id: '00000000-0000-4000-8000-000000000005',
  thread_id: threadId,
  occurred_at: new Date('2026-03-02T09:00:00Z'),
  direction: 'inbound',
  subject: 'Projekt',
  body_text: 'Bitte senden Sie die Zahlen.',
  body_html: null,
  from_email_norm: 'ben@reply.invalid',
  from_name: 'Ben Example',
  is_auto_generated: false,
  headers: {},
  source_account_id: accountId,
  source_provider: 'microsoft',
  source_object_id: 'provider-message',
  in_reply_to: '<prior@work.invalid>',
  references: ['<prior@work.invalid>'],
  sent_at: new Date('2026-03-02T09:00:00Z'),
  received_at: null,
  ingested_at: null,
  speaker_allowed: true,
})
function database(rows: unknown[], storage = false) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return {
          rows: query.sql.includes('to_regclass')
            ? [{ ready: storage, run_table: true, rule_source: true }]
            : rows,
        }
      },
      streamQuery: async function* () {
        throw Error('unused')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}
const scope = {
  tenantId,
  principalId: userId,
  contactId: threadId,
  sourceKnown: true,
  accountIds: [accountId],
  addresses: ['ben@reply.invalid'],
}
afterEach(() => vi.restoreAllMocks())

describe('waiting current canonical source reads', () => {
  it('uses raw MIME source and scoped originals without requiring migrated storage or writing', async () => {
    const { db, queries } = database([row()])
    const load = vi
      .spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals')
      .mockResolvedValue({
        originals: [],
        addressRoles: new Map([['owner@work.invalid', 'own']]),
      })
    const stored = vi.spyOn(EmailMessageSpeakerViewService.prototype, 'readCurrent')
    const result = await (new WaitingAssessorService(db) as any).readMessages(db, scope, [threadId])
    expect(load).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        userId,
        sourceAccountId: accountId,
        sourceObjectId: 'provider-message',
        references: ['<prior@work.invalid>'],
      })
    )
    expect(stored).not.toHaveBeenCalled()
    expect(result[0].speakerSegments[0].author.email).toBe('ben@reply.invalid')
    expect(result[0].speakerUnavailable).toBe(false)
    const query = queries[0]
    expect(query.sql).not.toContain('body_clean_text')
    expect(query.sql).not.toContain('snippet')
    expect(query.sql).toContain('mr.no_ai_usage = TRUE')
    expect(query.sql).toContain("o.object_type='email_thread'")
    expect(query.parameters).toContain(tenantId)
    expect(query.parameters).toContain(userId)
    expect(query.parameters).toContain(accountId)
    expect(queries.every((q) => !/\b(?:insert|update|delete)\b/i.test(q.sql))).toBe(true)
  })

  it.each([{ speaker_allowed: false }, { body_html: null, body_text: null }])(
    'does not parse prohibited or missing raw source: %j',
    async (changes) => {
      const { db } = database([{ ...row(), ...changes }])
      const load = vi.spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals')
      const result = await (new WaitingAssessorService(db) as any).readMessages(db, scope, [
        threadId,
      ])
      expect(load).not.toHaveBeenCalled()
      expect(result[0].speakerUnavailable).toBe(true)
    }
  )

  it('reparses late originals and retains validated current stored segments when they agree', async () => {
    const addressRoles = new Map([['owner@work.invalid', 'own' as const]])
    const current = projectEmailSpeakerView(segmentEmail(outlook.input), { addressRoles })
    const stale = projectEmailSpeakerView(segmentEmail({ ...outlook.input, originals: [] }), {
      addressRoles,
    })
    const source = {
      ...row(),
      body_html: outlook.input.bodyHtml,
      body_text: null,
      from_email_norm: outlook.input.from.email,
    }
    const { db } = database([source], true)
    vi.spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals').mockResolvedValue({
      originals: outlook.input.originals,
      addressRoles,
    })
    const read = vi
      .spyOn(EmailMessageSpeakerViewService.prototype, 'readCurrent')
      .mockResolvedValue({
        ...stale,
        id: 'stale',
        email_message_id: source.id,
        source_hash: 'raw',
        segments: stale.segments.map((s) => ({ ...s, id: `old-${s.index}` })),
      })
    const service = new WaitingAssessorService(db) as any
    const first = await service.readMessages(db, scope, [threadId])
    expect(first[0].speakerSegments.filter((s: any) => s.kind === 'inline_reply')).toHaveLength(8)
    expect(first[0].speakerSegments.every((s: any) => !s.id)).toBe(true)
    read.mockResolvedValue({
      ...current,
      id: 'current',
      email_message_id: source.id,
      source_hash: 'raw',
      segments: current.segments.map((s) => ({ ...s, id: `retained-${s.index}` })),
    })
    const second = await service.readMessages(db, scope, [threadId])
    expect(second[0].speakerSegments[0].id).toBe('retained-0')
  })

  it('rejects a plan changed by current speaker evidence before any assessment write', async () => {
    const { db, queries } = database([])
    const service = new WaitingAssessorService(db)
    vi.spyOn(service, 'planContact').mockResolvedValue({ inputVersion: 'new' } as ContactPlan)
    const plan = {
      tenantId,
      principalId: userId,
      contactId: threadId,
      assessedAt: '2026-03-11T09:00:00Z',
      timeZone: 'Europe/Berlin',
      diagnostic: false,
      inputVersion: 'old',
    } as ContactPlan
    await expect(service.applyPlan(plan)).rejects.toBeInstanceOf(WaitingAssessorStalePlanError)
    expect(service.planContact).toHaveBeenCalledWith(tenantId, userId, threadId, {
      now: new Date(plan.assessedAt),
      timeZone: plan.timeZone,
    })
    expect(queries.every((q) => !/\b(?:insert|update|delete)\b/i.test(q.sql))).toBe(true)
  })
})
