import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

const lookupEmailIntelligence = vi.hoisted(() => vi.fn())
const resolveTenantConnection = vi.hoisted(() => vi.fn())

vi.mock('../../../../db/connection', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../db/connection')>(),
  resolveTenantConnection,
}))

vi.mock('../../../../toolbroker/rollout/ToolBrokerRolloutService', () => ({
  ToolBrokerRolloutService: class ToolBrokerRolloutService {
    static forTurn() { return new ToolBrokerRolloutService() }
    assertExecutionAllowed = async () => ({ execution_allowed: true })
  },
}))

vi.mock('../../../../services/prepared-metadata/PreparedEmailIntelligenceService', () => ({
  PreparedEmailIntelligenceService: class PreparedEmailIntelligenceService {
    lookupMessage = lookupEmailIntelligence
  },
}))

import { executeCanonicalAgentEmailIntelligenceTool } from './emailIntelligenceTools'
import { executeCanonicalAgentEmailTool } from './emailTools'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../../../../services/DatabaseTenantContext'
import {
  mailboxOwnerPredicate,
  mailboxOwnerScopeLimitations,
  MailboxOwnerScopeError,
  resolveMailboxOwnerScope,
} from '../../../../services/MailIdentityService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const actingUserId = '22222222-2222-4222-8222-222222222222'
const ownedAccountId = '33333333-3333-4333-8333-333333333333'
const foreignAccountId = '44444444-4444-4444-8444-444444444444'

type Responder = (query: CompiledQuery) => unknown[]

/**
 * A real Kysely over a driver that records every compiled statement and answers from a responder,
 * so the tests assert on the SQL and parameters the tools actually send.
 */
function capturingDb(respond: Responder) {
  const statements: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      return { rows: respond(query) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by the email tools')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

const isMailboxLookup = (query: CompiledQuery) => query.sql.includes('SELECT ia.id')
const isMailRead = (query: CompiledQuery) => query.sql.includes('"email_message" as "em"')
const isThreadRead = (query: CompiledQuery) => query.sql.includes('"email_thread" as "et"')
const isMailLabelsRead = (query: CompiledQuery) =>
  query.sql.includes('SELECT m.id, m.folder_role')

// The same saved facts as the spam + drop fixture for the workspace_read label reader.
const classifiedMessage = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  folder_role: 'spam',
  gate_state: 'done',
  gate_decision: 'drop',
}
const expectedMailLabels = ['spam', 'drop']

function context(
  data: Record<string, unknown>,
  options: {
    contactRows?: unknown[]
    messageRows?: unknown[]
    threadRows?: unknown[]
    timeOutSearch?: boolean
    ownedAccountIds?: string[]
    userId?: string | null
    toolName?: string
  } = {}
) {
  const { db, statements } = capturingDb((query) => {
    if (query.sql.includes('set_config')) return []
    if (isMailboxLookup(query)) {
      return (options.ownedAccountIds ?? [ownedAccountId]).map((id) => ({ id }))
    }
    if (query.sql.includes('SELECT public.app_current_tenant_id() tenant')) {
      return [{
        tenant: tenantId,
        actor: options.userId === undefined ? actingUserId : options.userId,
        needle: String(query.parameters[0]).toLowerCase(),
      }]
    }
    if (query.sql.includes('"contact" as "p"')) return options.contactRows ?? []
    if (isThreadRead(query)) return options.threadRows ?? []
    if (isMailLabelsRead(query)) {
      const ids = query.parameters[1]
      return Array.isArray(ids) && ids.includes(classifiedMessage.id) ? [classifiedMessage] : []
    }
    if (isMailRead(query)) {
      if (options.timeOutSearch) {
        throw Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        })
      }
      return options.messageRows ?? []
    }
    return []
  })
  resolveTenantConnection.mockReturnValue(db)
  const ctx = {
    input: {
      tenantId,
      agentId: 'agent-1',
      userId: options.userId === undefined ? actingUserId : options.userId,
      toolName: options.toolName ?? 'email_message_search',
      payload: data,
    },
    db,
    parsed: { data },
  } as any
  return Object.assign(ctx, { statements })
}

const ownedThread = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  subject_norm: 'Owner thread',
  subject_canonical: 'Owner thread',
  last_message_at: new Date('2026-09-30T10:00:00.000Z'),
  message_count: 2,
  participant_count: 2,
  waiting_on: 'none',
  thread_status: 'active',
  first_message_id: classifiedMessage.id,
  last_message_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
}

describe('Owner-scoped email thread tools', () => {
  it('serves a paged thread only through the principal mailbox and discloses continuation', async () => {
    const ctx = context(
      { selector_type: 'thread_id', thread_id: ownedThread.id, page_size: 1 },
      {
        toolName: 'email_thread_lookup_one',
        threadRows: [ownedThread],
        messageRows: [
          {
            id: ownedThread.first_message_id,
            thread_id: ownedThread.id,
            from_name: 'Owner',
            from_email_norm: 'owner@example.test',
            subject: 'Owner thread',
            body_clean_text: 'x'.repeat(2_001),
            body_text: null,
            body_html: null,
            sent_at: new Date('2026-09-29T10:00:00.000Z'),
            received_at: null,
            ingested_at: new Date('2026-09-29T10:00:00.000Z'),
            __sara_keyset_cursor: JSON.stringify(['2026-09-29T10:00:00.000Z', classifiedMessage.id]),
          },
          {
            id: ownedThread.last_message_id,
            thread_id: ownedThread.id,
            from_name: 'Owner',
            from_email_norm: 'owner@example.test',
            subject: 'Owner thread',
            body_clean_text: 'Second message',
            body_text: null,
            body_html: null,
            sent_at: new Date('2026-09-30T10:00:00.000Z'),
            received_at: null,
            ingested_at: new Date('2026-09-30T10:00:00.000Z'),
          },
        ],
      }
    )
    const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)
    expect(result.thread.id).toBe(ownedThread.id)
    expect(result.thread).not.toHaveProperty('first_message_id')
    expect(result.thread).not.toHaveProperty('last_message_id')
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toMatchObject({
      body_truncated: true,
      full_body_tool: 'email_message_lookup_one',
      full_body_message_id: ownedThread.first_message_id,
      mail_labels: expectedMailLabels,
    })
    expect(ctx.statements.filter(isMailLabelsRead).map((query) => query.parameters)).toEqual([
      [tenantId, [classifiedMessage.id]],
    ])
    expect(result.page_info).toMatchObject({ has_more: true, returned_count: 1 })
    expect(result.page_info.next_cursor).toEqual(expect.any(String))
    const threadSql = ctx.statements.find(isThreadRead)!.sql
    const messageSql = ctx.statements.find(isMailRead)!.sql
    expect(threadSql).toContain('"et"."user_id"')
    expect(threadSql).toContain('"et"."source_account_id"')
    expect(threadSql).toContain('source_ref.no_ai_usage = true')
    expect(messageSql).toContain('"em"."user_id"')
    expect(messageSql).toContain('"em"."source_account_id"')
  })

  it('refuses a missing principal before any mailbox or thread query', async () => {
    const ctx = context(
      { selector_type: 'thread_id', thread_id: ownedThread.id },
      { toolName: 'email_thread_lookup_one', userId: null, threadRows: [ownedThread] }
    )
    const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)
    expect(result.error_code).toBe('POLICY_DENIED')
    expect(ctx.statements).toHaveLength(0)
  })

  it('reports an unreadable owner mailbox as insufficient without querying thread content', async () => {
    const ctx = context(
      { selector_type: 'thread_id', thread_id: ownedThread.id },
      { toolName: 'email_thread_lookup_one', ownedAccountIds: [], threadRows: [ownedThread] }
    )
    const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)
    expect(result).toMatchObject({
      status: 'insufficient',
      insufficient_reason: 'no_active_mailbox',
    })
    expect(ctx.statements.some(isThreadRead)).toBe(false)
    expect(ctx.statements.some(isMailRead)).toBe(false)
  })

  it('does not reveal whether a foreign thread id exists', async () => {
    const ctx = context(
      { selector_type: 'thread_id', thread_id: ownedThread.id },
      { toolName: 'email_thread_lookup_one', threadRows: [] }
    )
    const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)
    expect(result.error_code).toBe('NOT_FOUND')
    expect(result.message).toContain("acting user's own mailboxes")
    expect(ctx.statements.some(isMailLabelsRead)).toBe(false)
  })

  it.each([
    [
      'email_thread_lookup_many',
      { selector_type: 'thread_ids', thread_ids: [ownedThread.id], limit: 1 },
    ],
    ['email_thread_search_text', { text: 'Owner', limit: 1 }],
    ['email_thread_search', { query: 'Owner', limit: 1 }],
  ])('serves %s as a bounded, resumable owner-scoped search', async (toolName, data) => {
    const ctx = context(data, {
      toolName,
      threadRows: [ownedThread, { ...ownedThread, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }],
    })
    const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)
    expect(result.items).toHaveLength(1)
    expect(result.page_info.has_more).toBe(true)
    expect(result.page_info.next_cursor).toEqual(expect.any(String))
    expect(ctx.statements.find(isThreadRead)!.sql).toContain('"et"."user_id"')
  })

  it('keeps legacy email_thread_read behind the same principal scope', async () => {
    const ctx = context(
      { thread_id: ownedThread.id, page_size: 1 },
      { toolName: 'email_thread_read', threadRows: [ownedThread] }
    )
    const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)
    expect(result.thread.id).toBe(ownedThread.id)
    expect(result.page_info.has_more).toBe(false)
    expect(ctx.statements.find(isThreadRead)!.sql).toContain('"et"."user_id"')
  })
})

describe('Canonical email query fidelity', () => {
  it.each([
    ['participant_selectors_any', 1],
    ['participant_selectors_all', 3],
  ] as const)('keeps %s grouping while trying the indexed exact address before LOWER fallback', async (filter, groups) => {
    const emails = ['one@example.test', 'two@example.test', 'three@example.test']
    const ctx = context({
      query_text: 'Danke',
      must_all_terms: [],
      exclude_terms: [],
      filters: {
        [filter]: emails.map((email_address) => ({ selector_type: 'email_address', email_address })),
      },
      order_by: 'newest_first',
      return_format: 'page',
      limit: 10,
    })
    await executeCanonicalAgentEmailTool(ctx)
    const statement = ctx.statements.find(isMailRead)!
    const parts = statement.sql.split(/\n          (?=\(select )/)
    expect(parts).toHaveLength(2)
    // Both reads retain the exact participant semantics.
    for (const part of parts) {
      const query = { ...statement, sql: part }
      expect(query.sql.match(/CASE WHEN exists \(/g)).toHaveLength(groups)
      expect(query.sql.match(/THEN TRUE ELSE exists \(/g)).toHaveLength(groups)
      expect(query.sql.match(/from thread_participant as tp/g)).toHaveLength(groups * 2)
      expect(query.sql.match(/tp\.thread_id = em\.thread_id/g)).toHaveLength(groups * 2)
      expect(query.sql.match(/and lower\(tp\.email_norm\) in/g)).toHaveLength(groups * 2)
      const cases = [...query.sql.matchAll(/CASE WHEN exists \(([\s\S]*?)\) THEN TRUE ELSE exists \(([\s\S]*?)\) END/g)]
      expect(cases).toHaveLength(groups)
      cases.forEach(([, fast, fallback]) => {
        expect(fast).toMatch(/and tp\.email_norm in \(/)
        expect(fast).toMatch(/and lower\(tp\.email_norm\) in \(/)
        expect(fallback).not.toMatch(/and tp\.email_norm in \(/)
        expect(fallback).toMatch(/and lower\(tp\.email_norm\) in \(/)
      })
      if (filter === 'participant_selectors_any') {
        const exactList = cases[0][1].match(/and tp\.email_norm in \(([^)]+)\)/)![1]
        const indexes = [...exactList.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]))
        expect(indexes.map((index) => query.parameters[index - 1])).toEqual(emails)
      } else {
        expect(query.sql).toMatch(/\) END and CASE WHEN exists/)
      }
    }
  })

  it('retains contact-ID alternatives in the exact arm and the original participant fallback', async () => {
    const contactId = '55555555-5555-4555-8555-555555555555'
    const ctx = context({
      must_all_terms: [],
      exclude_terms: [],
      filters: { participant_selectors_any: [{ selector_type: 'contact_id', contact_id: contactId }] },
      order_by: 'newest_first',
      limit: 10,
    }, { contactRows: [{
      id: contactId, first_name: 'Ada', last_name: 'Example', nickname: null,
      contacts: { email: 'Ada@Example.Test' }, company_name: null,
    }] })
    await executeCanonicalAgentEmailTool(ctx)
    const query = ctx.statements.find(isMailRead)!
    expect(query.sql.match(/tp\.contact_id =/g)).toHaveLength(3)
    // Each stored link counts only when it really names the contact; the address alternative stays beside it.
    expect(query.sql.match(/\(tp\.contact_id = \$\d+ and \("tp"\."role" IN \('sender', 'from'\)/g)).toHaveLength(3)
    expect(query.sql).toMatch(/\) or tp\.email_norm in/)
    expect(query.sql.match(/\) or lower\(tp\.email_norm\) in/g)).toHaveLength(2)
    expect(query.parameters.filter((value) => value === contactId)).toHaveLength(3)
    expect(query.parameters.filter((value) => value === 'ada@example.test')).toHaveLength(3)
  })

  it('binds uncapped structured GIN candidates to the resolved mailbox scope without dropping exact filters', async () => {
    const ctx = context({
      query_text: 'Notar',
      must_all_terms: ['Grüße'],
      exclude_terms: ['draft'],
      filters: { has_attachment: true },
      order_by: 'newest_first',
      return_format: 'page',
      page_size: 10,
      limit: 10,
    })
    await executeCanonicalAgentEmailTool(ctx)

    const query = ctx.statements.find(isMailRead)!
    const candidateCall = query.sql.match(
      /public\.sara_email_structured_fts_candidates\(\s*\$(\d+)::uuid,\s*\$(\d+)::uuid,\s*ARRAY\[\$(\d+)\]::uuid\[\],\s*ARRAY\[\$(\d+), \$(\d+)\]::text\[\]\s*\)/
    )
    expect(query.sql).toContain("em.id = ANY(ARRAY(")
    expect(candidateCall).not.toBeNull()
    expect(candidateCall!.slice(1).map((index) => query.parameters[Number(index) - 1])).toEqual([
      tenantId,
      actingUserId,
      ownedAccountId,
      'Notar',
      'Grüße',
    ])
    expect(query.sql).toContain(
      "NOT (em.search_vector @@ websearch_to_tsquery('simple', public.unaccent("
    )
    expect(query.sql).toContain('"em"."has_attachments" =')
    expect(query.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
    expect(query.sql).toContain('"em"."source_account_id"')
    expect(query.sql).toContain('ts_rank_cd(em.search_vector')
    expect(query.sql).toContain(
      'order by coalesce(em.sent_at, em.received_at, em.ingested_at) desc, "em"."id" desc limit'
    )
    expect(query.parameters.at(-1)).toBe(11)
  })

  it.each(['newest_first', 'oldest_first'])(
    'keeps exclusion, scope and cursor before the %s ID-page limit and rechecks FTS outside',
    async (order_by) => {
      const cursor = Buffer.from(JSON.stringify({
        ts: '2026-09-24T10:00:00.000Z', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      })).toString('base64url')
      const ctx = context({
        query_text: 'contract', must_all_terms: ['invoice'], exclude_terms: ['draft'],
        filters: { has_attachment: true, direction: 'inbound' },
        order_by, cursor, return_format: 'page', page_size: 10,
      })
      await executeCanonicalAgentEmailTool(ctx)
      const query = ctx.statements.find(isMailRead)!
      const [ids, full] = query.sql.split(/\n          (?=\(select )/)
      expect(ids).toContain('WITH structured_fts_page AS MATERIALIZED')
      expect(ids).toContain('sara_email_structured_fts_candidates')
      expect(ids).not.toContain('ts_rank_cd')
      expect(ids.match(/search_vector @@/g)).toHaveLength(1)
      expect(full.match(/search_vector @@/g)).toHaveLength(3)
      expect(full).toContain('em.id IN (SELECT id FROM structured_fts_page)')
      expect(full).not.toContain('sara_email_structured_fts_candidates')
      for (const half of [ids, full]) {
        expect(half).toContain('NOT (em.search_vector @@')
        expect(half).toContain('"em"."has_attachments" =')
        expect(half).toContain('"em"."direction" =')
        expect(half).toContain('"em"."source_account_id" = ANY')
        expect(half).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
        expect(half).toContain(order_by === 'newest_first' ? 'em.id <' : 'em.id >')
        const size = half.match(/limit \$(\d+)/)!
        expect(query.parameters[Number(size[1]) - 1]).toBe(11)
      }
    }
  )

  it('keeps relevance ranking before its page limit', async () => {
    const ctx = context({
      query_text: 'contract', must_all_terms: [], exclude_terms: [], filters: {},
      order_by: 'relevance', return_format: 'page', page_size: 10,
    })
    await executeCanonicalAgentEmailTool(ctx)
    const query = ctx.statements.find(isMailRead)!
    expect(query.sql).not.toContain('structured_fts_page')
    expect(query.sql).toContain('sara_email_structured_fts_candidates')
    expect(query.sql).toContain('order by ts_rank_cd')
  })

  it('expands every stored contact email form for contact-based mail searches', async () => {
    const contactId = '55555555-5555-4555-8555-555555555555'
    const ctx = context({
      must_all_terms: [], exclude_terms: [],
      filters: { participant_selectors_any: [{ selector_type: 'contact_id', contact_id: contactId }] },
      order_by: 'newest_first', limit: 10,
    }, { contactRows: [{ id: contactId, first_name: 'Joerg', last_name: 'Example', nickname: null,
      contacts: { email: 'old@example.test', emails: [{ label: 'Primary', value: 'new@example.test' },
        { email: 'third@example.test' }, 'fourth@example.test'] }, companies: [] }] })
    await executeCanonicalAgentEmailTool(ctx)
    const query = ctx.statements.find(isMailRead)!
    for (const email of ['old@example.test', 'new@example.test', 'third@example.test', 'fourth@example.test']) {
      expect(query.parameters).toContain(email)
    }
    expect(query.parameters).toContain(contactId)
    expect(query.sql).toContain('tp.contact_id =')
  })

  it.each(['sender', 'recipient'])('keeps %s contact identity beside all addresses and AI authorization', async filter => {
    const contactId = '55555555-5555-4555-8555-555555555555'
    const ctx = context({ must_all_terms: [], exclude_terms: [],
      filters: { [filter]: { selector_type: 'contact_id', contact_id: contactId } },
      order_by: 'newest_first', limit: 1,
    }, { contactRows: [{ id: contactId, first_name: 'Joerg', last_name: 'Example', nickname: null,
      contacts: { emails: [{ value: 'old@example.test' }, { email: 'new@example.test' }] }, companies: [] }] })
    await executeCanonicalAgentEmailTool(ctx)
    const query = ctx.statements.find(isMailRead)!
    expect(query.parameters).toEqual(expect.arrayContaining([contactId, 'old@example.test', 'new@example.test']))
    expect(query.sql).toContain('public.email_contact_link')
    expect(query.sql).toContain(filter === 'sender' ? "sender_link.link_role = 'from'" : "recipient_link.link_role IN ('to', 'cc', 'bcc')")
    const lookup = ctx.statements.find(q => q.sql.includes('"contact" as "p"'))!
    expect(lookup.sql).toContain('contact_ref.no_ai_usage')
    expect(lookup.parameters).toContain(tenantId)
  })

  it('discloses relevance continuation as unsupported before executing a substitute query', async () => {
    const cursor = Buffer.from(
      JSON.stringify({ ts: '2026-09-24T10:00:00.000Z', id: 'message-1' })
    ).toString('base64url')

    const raw = await executeCanonicalAgentEmailTool(
      context({
        query_text: 'contract',
        must_all_terms: [],
        exclude_terms: [],
        filters: {},
        order_by: 'relevance',
        cursor,
        return_format: 'page',
        page_size: 10,
        limit: 10,
      })
    )

    const result = JSON.parse(raw!)
    expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(result.detected).toMatchObject({
      reason: 'unsupported_email_message_search_continuation',
      unsupported_query_dimensions: ['cursor_with_relevance_order'],
      effective: null,
    })
  })

  it('reports exact structured predicates as unserved when the primary query times out', async () => {
    const raw = await executeCanonicalAgentEmailTool(
      context(
        {
          query_text: 'contract',
          must_all_terms: ['renewal', 'signed'],
          exclude_terms: ['draft'],
          filters: { has_attachment: true },
          order_by: 'newest_first',
          return_format: 'page',
          page_size: 10,
          limit: 10,
        },
        { timeOutSearch: true }
      )
    )

    const result = JSON.parse(raw!)
    expect(result.detected).toMatchObject({
      reason: 'email_message_search_statement_timeout',
      fallback_attempted: false,
      fallback_executed: false,
      fallback_withheld_reason: 'structured_predicates_require_exact_query',
      predicate_fidelity: {
        requested: 'structured_email_search',
        effective: null,
        state: 'failed',
        unserved_reason: 'exact_query_timed_out',
      },
    })
  })

  it('does not start a fallback search when a chronological continuation times out', async () => {
    const cursor = Buffer.from(
      JSON.stringify({ ts: '2026-09-24T10:00:00.000Z', id: 'message-1' })
    ).toString('base64url')
    const raw = await executeCanonicalAgentEmailTool(
      context(
        {
          query_text: 'contract',
          must_all_terms: [],
          exclude_terms: [],
          filters: {},
          order_by: 'newest_first',
          cursor,
          return_format: 'page',
          page_size: 10,
          limit: 10,
        },
        { timeOutSearch: true }
      )
    )

    const result = JSON.parse(raw!)
    expect(result.detected).toMatchObject({
      fallback_attempted: false,
      fallback_executed: false,
      fallback_withheld_reason: 'continuation_requires_exact_query',
    })
  })

  it.each([
    ['sender', 'inbound'],
    ['recipient', 'outbound'],
  ] as const)(
    'returns the newest exact %s match instead of a relevance decoy',
    async (participantRole, direction) => {
      const selector = {
        selector_type: 'email_address' as const,
        email_address: 'person@example.test',
      }
      const raw = await executeCanonicalAgentEmailTool(
        context(
          {
            must_all_terms: [],
            exclude_terms: [],
            filters: { [participantRole]: selector, direction },
            order_by: 'newest_first',
            return_format: 'page',
            page_size: 1,
            limit: 1,
          },
          {
            messageRows: [
              {
                id: 'relevance-decoy',
                thread_id: 'thread-1',
                direction,
                from_name: 'Person',
                from_email_norm: 'person@example.test',
                subject: 'High relevance decoy',
                snippet: null,
                sent_at: new Date('2026-09-23T10:00:00.000Z'),
                received_at: null,
                ingested_at: new Date('2026-09-23T10:00:00.000Z'),
              },
              {
                id: 'newest-message',
                thread_id: 'thread-2',
                direction,
                from_name: 'Person',
                from_email_norm: 'person@example.test',
                subject: 'Newest exact match',
                snippet: null,
                sent_at: new Date('2026-09-24T10:00:00.000Z'),
                received_at: null,
                ingested_at: new Date('2026-09-24T10:00:00.000Z'),
              },
            ],
          }
        )
      )

      const result = JSON.parse(raw!)
      expect(result.items).toHaveLength(1)
      expect(result.items[0]).toMatchObject({ id: 'newest-message', subject: 'Newest exact match' })
      expect(result.page_info).toMatchObject({ order_by: 'newest_first', returned_count: 1 })
    }
  )

  it('refuses an ambiguous participant instead of dropping it from an AND search', async () => {
    const raw = await executeCanonicalAgentEmailTool(
      context(
        {
          must_all_terms: ['renewal', 'signed'],
          exclude_terms: [],
          filters: {
            participant_selectors_all: [
              { selector_type: 'name', first_name: 'Alex', last_name: 'Example' },
            ],
          },
          order_by: 'newest_first',
          return_format: 'page',
          page_size: 1,
          limit: 1,
        },
        {
          contactRows: [
            {
              id: 'contact-1',
              first_name: 'Alex',
              last_name: 'Example',
              nickname: null,
              contacts: { email: 'alex.one@example.test' },
              company_name: 'One',
            },
            {
              id: 'contact-2',
              first_name: 'Alex',
              last_name: 'Example',
              nickname: null,
              contacts: { email: 'alex.two@example.test' },
              company_name: 'Two',
            },
          ],
        }
      )
    )

    const result = JSON.parse(raw!)
    expect(result.error_code).toBe('AMBIGUOUS_MATCH')
    expect(result.detected).toMatchObject({ selector_type: 'name', match_count: 2 })
  })

  it('includes the canonical sender address alongside the display name on each result row', async () => {
    const raw = await executeCanonicalAgentEmailTool(
      context(
        {
          query_text: 'contract',
          must_all_terms: [],
          exclude_terms: [],
          filters: {},
          order_by: 'newest_first',
          return_format: 'page',
          page_size: 10,
          limit: 10,
        },
        {
          messageRows: [
            {
              id: 'message-1',
              thread_id: 'thread-1',
              direction: 'inbound',
              from_name: 'Ada Example',
              from_email_norm: 'ada@example.test',
              subject: 'Contract renewal',
              snippet: null,
              sent_at: new Date('2026-09-24T10:00:00.000Z'),
              received_at: null,
              ingested_at: new Date('2026-09-24T10:00:00.000Z'),
            },
          ],
        }
      )
    )

    const result = JSON.parse(raw!)
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      sender: 'Ada Example',
      sender_address: 'ada@example.test',
    })
  })

  it('accepts a follow-up filters.sender search built from a previously returned sender_address', async () => {
    const firstRaw = await executeCanonicalAgentEmailTool(
      context(
        {
          query_text: 'contract',
          must_all_terms: [],
          exclude_terms: [],
          filters: {},
          order_by: 'newest_first',
          return_format: 'page',
          page_size: 10,
          limit: 10,
        },
        {
          messageRows: [
            {
              id: 'message-1',
              thread_id: 'thread-1',
              direction: 'inbound',
              from_name: 'Ada Example',
              from_email_norm: 'ada@example.test',
              subject: 'Contract renewal',
              snippet: null,
              sent_at: new Date('2026-09-24T10:00:00.000Z'),
              received_at: null,
              ingested_at: new Date('2026-09-24T10:00:00.000Z'),
            },
          ],
        }
      )
    )

    const firstResult = JSON.parse(firstRaw!)
    const senderAddress = firstResult.items[0].sender_address
    expect(senderAddress).toBe('ada@example.test')

    const secondRaw = await executeCanonicalAgentEmailTool(
      context(
        {
          must_all_terms: [],
          exclude_terms: [],
          filters: {
            sender: { selector_type: 'email_address', email_address: senderAddress },
          },
          order_by: 'newest_first',
          return_format: 'page',
          page_size: 10,
          limit: 10,
        },
        {
          messageRows: [
            {
              id: 'message-1',
              thread_id: 'thread-1',
              direction: 'inbound',
              from_name: 'Ada Example',
              from_email_norm: 'ada@example.test',
              subject: 'Contract renewal',
              snippet: null,
              sent_at: new Date('2026-09-24T10:00:00.000Z'),
              received_at: null,
              ingested_at: new Date('2026-09-24T10:00:00.000Z'),
            },
          ],
        }
      )
    )

    const secondResult = JSON.parse(secondRaw!)
    expect(secondResult.error_code).toBeUndefined()
    expect(secondResult.items).toHaveLength(1)
    expect(secondResult.items[0]).toMatchObject({
      id: 'message-1',
      sender_address: 'ada@example.test',
    })
  })
})

// ProjectMem #1293: the email tools read the acting user's own mailboxes and nobody else's.
const OWNER_PREDICATE = /"em"\."source_account_id" = ANY\(ARRAY\[\$\d+\]::uuid\[\]\)/
const AI_USABLE_PREDICATE = /NOT EXISTS \(\s*SELECT 1 FROM public\.object_ref mr/

function expectOwnerScoped(query: CompiledQuery) {
  expect(query.sql).toMatch(OWNER_PREDICATE)
  expect(query.sql).toContain('readable_mailbox.user_id = "em"."user_id"')
  expect(query.sql).toContain('readable_mailbox.tenant_id = "em"."tenant_id"')
  expect(query.sql).toContain('FROM public.tenant_settings mailbox_read_setting')
  expect(query.sql).toMatch(AI_USABLE_PREDICATE)
  expect(query.parameters).toContain(actingUserId)
  expect(query.parameters).toContain(ownedAccountId)
}

const searchPayload = {
  query_text: 'contract',
  must_all_terms: [],
  exclude_terms: [],
  filters: {},
  order_by: 'newest_first',
  return_format: 'page',
  page_size: 10,
  limit: 10,
}

const messageRow = {
  id: 'message-1',
  thread_id: 'thread-1',
  direction: 'inbound',
  from_name: 'Ada Example',
  from_email_norm: 'ada@example.test',
  subject: 'Contract renewal',
  snippet: null,
  sent_at: new Date('2026-09-24T10:00:00.000Z'),
  received_at: null,
  ingested_at: new Date('2026-09-24T10:00:00.000Z'),
}

describe('Proactive wake email message search', () => {
  const foreignUserId = '55555555-5555-4555-8555-555555555555'
  const foreignTenantId = '66666666-6666-4666-8666-666666666666'
  const agentId = '77777777-7777-4777-8777-777777777777'
  const sessionId = '88888888-8888-4888-8888-888888888888'
  const threadId = '99999999-9999-4999-8999-999999999999'
  const turnId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const runId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  function wakeSearch(searchTenant: string, searchUser: string, verified = true) {
    const accountId = searchTenant === tenantId && searchUser === actingUserId
      ? ownedAccountId : foreignAccountId
    const { db, statements } = capturingDb((query) => {
      if (query.sql.includes('from "chat_turn" as "turn"')) return [{ id: turnId }]
      if (query.sql.includes('from "user_settings"')) {
        return [{ user_id: searchUser, value: { agent_id: agentId, session_id: sessionId, interval_minutes: null } }]
      }
      if (query.sql.includes('select "session"."id", "session"."agent_loop_version"')) {
        return [{ id: sessionId, agent_loop_version: 'canonical' }]
      }
      if (query.sql.includes('SELECT run.id FROM agent_session_run run')) {
        return verified ? [{ id: runId }] : []
      }
      if (isMailboxLookup(query)) {
        expect(query.parameters.slice(1, 3)).toEqual([searchTenant, searchUser])
        return [{ id: accountId }]
      }
      if (query.sql.includes('SELECT public.app_current_tenant_id() tenant')) {
        const context = getDatabaseTenantContext()
        return [{ tenant: context?.tenantId, actor: context?.userId, needle: 'contract' }]
      }
      if (query.sql.startsWith('WITH matched AS MATERIALIZED')) {
        expect(query.parameters).toEqual(expect.arrayContaining([searchTenant, searchUser, accountId]))
        if (query.sql.includes(' as "counts"')) {
          return [{ counts: { total: 0, word: 0, substring_only: 0, recipient: 0 } }]
        }
        return accountId === ownedAccountId ? [{
          ...messageRow,
          hit_kinds: ['word'],
          __counts: { total: 1, word: 1, substring_only: 0, recipient: 0 },
        }] : []
      }
      return []
    })
    const execute = (actor: string | null) => runWithDatabaseTenantContext({
      tenantId: searchTenant,
      userId: actor,
      canonicalAgentOperation: {
        tenantId: searchTenant, userId: searchUser, agentId, sessionId, threadId, turnId,
        runId, leaseOwner: 'test-worker', leaseGeneration: 1,
      },
    }, async () => {
      resolveTenantConnection.mockReturnValue(db)
      const result = await executeCanonicalAgentEmailTool({
        db, input: { tenantId: searchTenant, userId: searchUser, agentId, toolName: 'email_message_search', payload: searchPayload },
        parsed: { data: searchPayload },
      })
      expect(getDatabaseTenantContext()?.userId).toBe(actor)
      return JSON.parse(result!)
    })
    return { execute, statements }
  }

  it('finds the same mail as the owner search with an existing database actor', async () => {
    const wake = wakeSearch(tenantId, actingUserId)
    const chat = wakeSearch(tenantId, actingUserId)
    const wakeResult = await wake.execute(null)
    expect(wakeResult.items).toMatchObject([{ id: messageRow.id }])
    expect(wakeResult.items).toEqual((await chat.execute(actingUserId)).items)
    wake.statements.filter(isMailRead).forEach(expectOwnerScoped)
    expect(chat.statements.some(query => query.sql.includes('SELECT run.id FROM agent_session_run run'))).toBe(false)
  })

  it.each([
    ['another user', tenantId, foreignUserId],
    ['another tenant', foreignTenantId, actingUserId],
  ])('returns zero matches for the same query from %s', async (_label, searchTenant, searchUser) => {
    const result = await wakeSearch(searchTenant, searchUser).execute(null)
    expect(result.items).toEqual([])
    expect(result.search_hit_coverage.matched.total).toBe(0)
  })

  it('keeps the existing database actor check when the wake has no verified authority', async () => {
    const wake = wakeSearch(tenantId, actingUserId, false)
    await expect(wake.execute(null)).rejects.toThrow('Email search requires the verified tenant and mailbox actor')
    expect(wake.statements.some(isMailRead)).toBe(false)
  })
})

describe('email tools mailbox owner scope', () => {
  it('looks up the owned mailboxes in the read transaction and scopes the search to them', async () => {
    const ctx = context(searchPayload, {
      messageRows: [{
        ...messageRow,
        id: classifiedMessage.id,
        hit_kinds: ['word'],
        __counts: { total: 1, word: 1, substring_only: 0, recipient: 0 },
      }],
    })
    const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)

    const lookupIndex = ctx.statements.findIndex(isMailboxLookup)
    const readIndex = ctx.statements.findIndex(isMailRead)
    expect(lookupIndex).toBeGreaterThan(-1)
    expect(readIndex).toBeGreaterThan(lookupIndex)
    const lookup = ctx.statements[lookupIndex]
    expect(lookup.sql).toMatch(/"ia"\."user_id" = \$\d+::uuid/)
    expect(lookup.sql).toContain('"ia"."status" = \'active\'')
    expect(lookup.parameters).toEqual([
      'OAUTH_RECONNECT_REQUIRED',
      tenantId,
      actingUserId,
      'mailbox_read_grants',
      actingUserId,
      actingUserId,
      actingUserId,
      'OAUTH_RECONNECT_REQUIRED',
    ])
    const reads = ctx.statements.filter(isMailRead)
    expect(reads).toHaveLength(1)
    reads.forEach(expectOwnerScoped)
    expect(result.items).toMatchObject([{ id: classifiedMessage.id, mail_labels: expectedMailLabels }])
    expect(ctx.statements.filter(isMailLabelsRead).map((query) => query.parameters)).toEqual([
      [tenantId, [classifiedMessage.id]],
    ])
    expect(result.mailbox_scope).toMatchObject({
      kind: 'owner',
      outcome: 'scoped',
      active_mailbox_count: 1,
      effective_source_account_count: 1,
    })
  })

  it.each(['email_message_read', 'email_message_lookup_one'] as const)(
    '%s reads a message body only from the acting user own mailboxes',
    async (toolName) => {
      const payload =
        toolName === 'email_message_read'
          ? { message_id: classifiedMessage.id }
          : { selector_type: 'message_id', message_id: classifiedMessage.id }
      const ctx = context(payload, {
        toolName,
        messageRows: [{
          ...messageRow, id: classifiedMessage.id, body_clean_text: 'Body', to_addrs: [], cc_addrs: [],
        }],
      })
      const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)

      const reads = ctx.statements.filter(isMailRead)
      expect(reads).toHaveLength(1)
      reads.forEach(expectOwnerScoped)
      expect(result).toMatchObject({
        id: classifiedMessage.id, body_text: 'Body', mail_labels: expectedMailLabels,
      })
      expect(ctx.statements.filter(isMailLabelsRead).map((query) => query.parameters)).toEqual([
        [tenantId, [classifiedMessage.id]],
      ])
      expect(result.mailbox_scope).toMatchObject({ outcome: 'scoped' })
    }
  )

  it('answers a message in another user mailbox as not found, without saying it exists', async () => {
    // The owner predicate filters the foreign row out in SQL, so the driver returns nothing.
    const ctx = context(
      { message_id: '55555555-5555-4555-8555-555555555555' },
      { toolName: 'email_message_read', messageRows: [] }
    )
    const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)

    expect(result.error_code).toBe('NOT_FOUND')
    expect(result.message).toMatch(/acting user's own mailboxes/)
    expect(ctx.statements.some(isMailLabelsRead)).toBe(false)
    ctx.statements.filter(isMailRead).forEach(expectOwnerScoped)
  })

  it.each([
    ['email_message_search', searchPayload],
    ['email_message_read', { message_id: '55555555-5555-4555-8555-555555555555' }],
  ] as const)(
    '%s returns a typed insufficient result, and reads no mail, for a user without a mailbox',
    async (toolName, payload) => {
      const ctx = context(payload as Record<string, unknown>, {
        toolName,
        ownedAccountIds: [],
        messageRows: [messageRow],
      })
      const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)

      expect(ctx.statements.filter(isMailboxLookup)).toHaveLength(1)
      expect(ctx.statements.filter(isMailRead)).toHaveLength(0)
      expect(ctx.statements.some(isMailLabelsRead)).toBe(false)
      expect(result).toMatchObject({
        status: 'insufficient',
        insufficient_reason: 'no_active_mailbox',
        items: [],
        mailbox_scope: { outcome: 'no_active_mailbox', active_mailbox_count: 0 },
      })
      // Never a negative claim about the mail itself.
      expect(result.limitations.join(' ')).toContain('Das belegt nicht, dass es keine passenden Mails gibt.')
    }
  )

  it.each([
    ['email_message_search', searchPayload],
    ['email_message_search_text', { text: 'contract', direction: 'all', limit: 10 }],
    ['email_message_read', { message_id: '55555555-5555-4555-8555-555555555555' }],
  ] as const)(
    '%s refuses a run without an acting user before any SQL',
    async (toolName, payload) => {
      for (const userId of [null, '', 'not-a-uuid']) {
        const ctx = context(payload as Record<string, unknown>, {
          toolName,
          userId,
          messageRows: [messageRow],
        })
        const result = JSON.parse((await executeCanonicalAgentEmailTool(ctx))!)

        expect(result.error_code).toBe('POLICY_DENIED')
        // Visible, not silent: typed reason plus the instruction to tell the person.
        expect(result.detected).toMatchObject({ reason: 'no_acting_user', tool_name: toolName })
        expect(result.recovery).toMatchObject({ strategy: 'inform_the_human' })
        expect(result.message).toMatch(/not acting for any user/)
        expect(result.runtime_retryable).toBe(false)
        expect(result.planner_retryable).toBe(false)
        expect(ctx.statements).toHaveLength(0)
      }
    }
  )

  it('scopes every fallback statement after the exact search times out', async () => {
    const ctx = context(
      { text: 'contract renewal', direction: 'all', limit: 10 },
      { toolName: 'email_message_search_text', timeOutSearch: true }
    )
    await executeCanonicalAgentEmailTool(ctx)

    const reads = ctx.statements.filter(isMailRead)
    // The exact query and at least one fallback chunk each ran, and each under the owner scope,
    // each after its own mailbox lookup.
    expect(reads.length).toBeGreaterThan(1)
    reads.forEach(expectOwnerScoped)
    expect(
      reads.every((query) => !query.sql.includes('sara_email_structured_fts_candidates'))
    ).toBe(true)
    expect(ctx.statements.filter(isMailboxLookup)).toHaveLength(reads.length)
  })
})

describe('mailbox owner scope resolution', () => {
  it('intersects requested mailboxes with the owned ones and discloses the dropped ones', async () => {
    const { db } = capturingDb((query) =>
      isMailboxLookup(query) ? [{ id: ownedAccountId.toUpperCase() }] : []
    )

    const scope = await resolveMailboxOwnerScope(db, {
      tenantId,
      userId: actingUserId,
      requestedSourceAccountIds: [ownedAccountId, foreignAccountId],
    })
    expect(scope).toMatchObject({
      outcome: 'scoped',
      readable: true,
      sourceAccountIds: [ownedAccountId],
      droppedSourceAccountIds: [foreignAccountId],
    })
    expect(mailboxOwnerScopeLimitations(scope).join(' ')).toMatch(/1 angefragtes Postfach/)

    const foreignOnly = await resolveMailboxOwnerScope(db, {
      tenantId,
      userId: actingUserId,
      requestedSourceAccountIds: [foreignAccountId],
    })
    expect(foreignOnly).toMatchObject({
      outcome: 'requested_mailboxes_not_owned',
      readable: false,
      sourceAccountIds: [],
      droppedSourceAccountIds: [foreignAccountId],
    })
  })

  it('refuses a missing actor and never builds a predicate over no mailbox', async () => {
    const { db, statements } = capturingDb(() => [])

    await expect(
      resolveMailboxOwnerScope(db, { tenantId, userId: '' as string })
    ).rejects.toBeInstanceOf(MailboxOwnerScopeError)
    expect(statements).toHaveLength(0)

    const empty = await resolveMailboxOwnerScope(db, { tenantId, userId: actingUserId })
    expect(empty).toMatchObject({ outcome: 'no_active_mailbox', readable: false })
    expect(() => mailboxOwnerPredicate(empty, 'em')).toThrow(MailboxOwnerScopeError)
  })
})

describe('email intelligence mailbox owner scope', () => {
  const messageId = '55555555-5555-4555-8555-555555555555'

  it('derives signals only for a message in the acting user own mailboxes', async () => {
    lookupEmailIntelligence.mockReset().mockResolvedValue({ message_id: messageId })
    const owned = context(
      { message_id: messageId },
      { toolName: 'email_classification_read', messageRows: [{ id: messageId }] }
    )
    const ownedResult = JSON.parse((await executeCanonicalAgentEmailIntelligenceTool(owned))!)
    expect(ownedResult.email_intelligence).toMatchObject({ message_id: messageId })
    const gate = owned.statements.filter(isMailRead)
    expect(gate).toHaveLength(1)
    expect(gate[0].sql).toMatch(OWNER_PREDICATE)
    expect(gate[0].sql).toContain('"em"."deleted_at" is null')
    expect(gate[0].parameters).toEqual(
      expect.arrayContaining([tenantId, messageId, actingUserId, ownedAccountId])
    )

    lookupEmailIntelligence.mockClear()
    const foreign = context(
      { message_id: messageId },
      { toolName: 'email_classification_read', messageRows: [] }
    )
    const foreignResult = JSON.parse((await executeCanonicalAgentEmailIntelligenceTool(foreign))!)
    expect(foreignResult.error_code).toBe('NOT_FOUND')
    expect(lookupEmailIntelligence).not.toHaveBeenCalled()
  })

  it('is insufficient without a mailbox and refused without an actor, before any signal read', async () => {
    lookupEmailIntelligence.mockReset()
    const noMailbox = context(
      { message_id: messageId },
      {
        toolName: 'email_classification_read',
        ownedAccountIds: [],
        messageRows: [{ id: messageId }],
      }
    )
    const insufficient = JSON.parse((await executeCanonicalAgentEmailIntelligenceTool(noMailbox))!)
    expect(insufficient).toMatchObject({
      status: 'insufficient',
      insufficient_reason: 'no_active_mailbox',
    })
    expect(noMailbox.statements.filter(isMailRead)).toHaveLength(0)

    const anonymous = context(
      { message_id: messageId },
      { toolName: 'email_classification_read', userId: null }
    )
    const denied = JSON.parse((await executeCanonicalAgentEmailIntelligenceTool(anonymous))!)
    expect(denied.error_code).toBe('POLICY_DENIED')
    expect(anonymous.statements).toHaveLength(0)
    expect(lookupEmailIntelligence).not.toHaveBeenCalled()
  })
})


describe('Canonical mail search candidate joins', () => {
  it.each([
    ['email_message_search', { query_text: 'rechnung', must_all_terms: [], exclude_terms: [], filters: {}, page_size: 10 }],
    ['email_message_search_text', { text: 'rechnung', direction: 'all', limit: 10 }],
  ])('parenthesizes the candidate WITH relation for %s', async (toolName, payload) => {
    const { db, statements } = capturingDb((query) => {
      if (isMailboxLookup(query)) return [{ id: ownedAccountId }]
      if (query.sql.includes('public.app_current_tenant_id() tenant')) {
        return [{ tenant: tenantId, actor: actingUserId, needle: 'rechnung' }]
      }
      if (query.sql.startsWith('WITH matched AS MATERIALIZED')) {
        return [{ rows: [], counts: { total: 0, word: 0, substring_only: 0, recipient: 0 } }]
      }
      return []
    })
    const result = JSON.parse((await executeCanonicalAgentEmailTool({
      input: { tenantId, agentId: 'agent-1', userId: actingUserId, toolName, payload },
      db, parsed: { data: payload },
    } as any))!)
    const statement = statements.find((query) => query.sql.startsWith('WITH matched AS MATERIALIZED'))
    expect(statement).toBeDefined()
    expect(statement!.sql).toMatch(/inner join \(\s*WITH candidates AS MATERIALIZED/)
    expect(statement!.sql).toContain(') as "mail_search_candidate" on "mail_search_candidate"."id" = "em"."id"')
    expect(statement!.sql).not.toMatch(/inner join\s+WITH/i)
    expect(result.error).toBeUndefined()
    expect(result.search_hit_coverage.matched.total).toBe(0)
  })
})
