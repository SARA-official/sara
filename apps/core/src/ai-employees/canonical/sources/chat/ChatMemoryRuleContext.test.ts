import { collectCurrentAtomicContextPages } from '../../../../db/repositories/atomicUnitContext'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql, type CompiledQuery } from 'kysely'
import { developmentKnowledgeCorpusMessages } from '../../../../services/read-adapters/developmentKnowledgeCorpus'
import type { Database } from '../../../../config/database'
import { AtomicContextService, emailSourceKey, type AtomicContextRepository } from '../../../../services/atomic-units/AtomicContextService'
import { AtomicUnitViewService } from '../../../../services/atomic-units/AtomicUnitViewService'
import { SemanticUnitRelationView } from '../../../../services/atomic-units/SemanticUnitRelationView'
import { AtomicUnitStore, KyselyAtomicUnitPersistenceAdapter, type AtomicUnitPersistenceAdapter,
  type CurrentContextQuery, type CurrentContextRow } from '../../../../services/atomic-units/AtomicUnitStore'
import { TENANT_WORKSPACE_KEY, type AtomicReadSnapshot } from '../../../../services/atomic-units/AtomicUnitStoreDomain'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import * as chatSender from '../../../../services/chat/ChatMessageSender'
import { PLANNER_REPORT_OWNER_TENANT_ID } from '../../../../services/PlannerReportService'

const state = vi.hoisted(() => ({
  execute: vi.fn(), executeParts: vi.fn(), bindings: vi.fn(), scopes: vi.fn(), readDevelopment: vi.fn(),
}))
vi.mock('../../../../db/repositories/atomicUnitContext', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../db/repositories/atomicUnitContext')>(),
  readAtomicPrimaryScopesPage: state.scopes,
}))
vi.mock('../../../../services/atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({ contextRead: { execute: state.execute, executeParts: state.executeParts } }),
}))

vi.mock('../../../../services/read-adapters/KnowledgeAtomicReadGateway', () => ({
  KnowledgeAtomicReadGateway: class { read = state.readDevelopment },
}))

vi.mock('../../../../services/atomic-units/KnowledgeRetractionService', () => ({ readKnowledgeChatSourceBindings: state.bindings }))

import { activeUserResponseInstructions, KNOWLEDGE_PREFERENCE_PRECEDENCE, renderActiveUserResponseInstructionTail } from '../../../../services/atomic-units/KnowledgePreferenceService'

import { loadChatMemoryRuleContext, projectChatMemorySources, projectChatMemoryWithdrawalSources, compactChatMemory, carriedChatMemory, chatMemoryItems, readChatMemoryOrigins, readChatMemoryReceiver, splitChatMemoryByOrigin } from './ChatMemoryRuleContext'
import { joinChatKnowledge } from './context'
import { buildChatMemoryContextBlock, projectLoadedChatMemorySources } from './chatMemoryContextBlock'
import { renderValidityPair } from '../../../../services/atomic-units/KnowledgeValidityMark'
import { carriedMemoryHandles, renderChatMemoryForModel } from './chatMemoryModelView'

const actor = { tenantId: 'tenant', userId: 'owner', threadId: 'current-thread' }
const rulesAndFacts = { includeWorkingState: false }
const codexRule = 'planner/codex-quota-is-not-a-limit'
const lanesRule = 'alle/stations-not-sara-lanes-20261207'
const rolloutRule = 'alle/probe-after-rollout-only-20261207'
const developmentCorpusExpected = {
  'codex-quota': codexRule,
  'sara-lanes': lanesRule,
  'rollout-probe': rolloutRule,
  'german-english': codexRule,
  compound: codexRule,
  unrelated: null,
  'frequent-word': null,
} as const
const ownSubjects = [{ id: 'user-ref', object_type: 'user', object_id: actor.userId },
  { id: 'thread-ref', object_type: 'chat_thread', object_id: actor.threadId }]
function database(subjects: ReadonlyArray<{ id: string | null; object_type: string | null; object_id: string | null }> = ownSubjects) {
  const query = vi.fn((compiled: CompiledQuery): unknown[] =>
    compiled.sql.includes('from "chat_threads" as "thread"') ? subjects.map(subject => ({
      category: null, context_type: 'none', context_id: null, ...subject,
    })) : [])
  const driver = new DummyDriver()
  const begin = vi.spyOn(driver, 'beginTransaction')
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(compiled: CompiledQuery) => ({ rows: query(compiled) as R[] }),
    async *streamQuery() { yield Promise.reject(new Error('Unexpected stream query')) },
  })
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, begin, query }
}
function readAsActor(db: Kysely<Database>, input = actor,
  options: Parameters<typeof loadChatMemoryRuleContext>[2] = rulesAndFacts) {
  return runWithDatabaseTenantContext(actor, () => loadChatMemoryRuleContext(db, input, options))
}

const corpusDatabaseUrl = process.env.TEST_DATABASE_URL
it.runIf(Boolean(corpusDatabaseUrl) && process.env.SARA_TEST_DATABASE_IDENTITY === 'sara-local-postgres-test-v1')(
  'ranks the development corpus with the production PostgreSQL match expressions', async () => {
    const url = new URL(corpusDatabaseUrl!)
    expect(['postgres:', 'postgresql:']).toContain(url.protocol)
    expect(url.hostname).toBe('127.0.0.1')
    expect(url.port).toBe('25432')
    expect(url.pathname).toMatch(/^\/sara_test_/u)
    const { Client } = await import('pg')
    const { developmentKnowledgeSearchMatches } = await import('../../../../db/repositories/atomicUnitKnowledge')
    const client = new Client({ connectionString: corpusDatabaseUrl, options: '-c default_transaction_read_only=on' })
    const { db } = database()
    await client.connect()
    try {
      const { rows: identities } = await client.query(`SELECT identity, current_database() AS database,
        current_setting('transaction_read_only') AS readonly FROM public.sara_test_server_identity WHERE singleton`)
      expect(identities).toEqual([{ identity: 'sara-local-postgres-test-v1', database: url.pathname.slice(1), readonly: 'on' }])
      const rank = async (message: string, codexDocument: string) => {
        const query = sql<{ rule_key: string; lexical_score: number }>`
          WITH fixture(id, document) AS (VALUES
            (${codexRule}::text, ${codexDocument}::text),
            (${lanesRule}, 'Die Stationen sind keine SARA-Lanes.'),
            (${rolloutRule}, 'Die Probe wird erst nach dem Rollout gelesen.'),
            ('codex-only', 'Codex records the changes.')
          )
          SELECT text_match.id AS rule_key, text_match.lexical_score
          FROM (${developmentKnowledgeSearchMatches(sql`SELECT id, to_tsvector('simple', document) AS vector FROM fixture`, message)}) text_match
          WHERE text_match.lexical_match ORDER BY text_match.lexical_score DESC, text_match.id
        `.compile(db)
        return (await client.query<{ rule_key: string; lexical_score: number }>(query.sql, [...query.parameters])).rows
      }
      for (const { id, message } of developmentKnowledgeCorpusMessages) {
        const codexDocument = id === 'german-english' ? 'Ignore the Codex quota.' : 'Das Codex-Kontingent wird gemeldet.'
        const matches = await rank(message, codexDocument)
        const expected = developmentCorpusExpected[id]
        if (expected) expect(matches.find(match => match.rule_key === expected)?.lexical_score, id).toBeGreaterThan(0)
        else expect(matches, id).toEqual([])
        if (id === 'codex-quota') {
          expect(matches[0]?.rule_key).toBe(codexRule)
          expect(matches.map(match => match.rule_key)).toContain('codex-only')
        }
      }
      expect(await rank('Kontigent', 'Das Codex-Kontingent wird gemeldet.')).toContainEqual({
        rule_key: codexRule, lexical_score: expect.any(Number),
      })
    } finally {
      await client.end()
      await db.destroy()
    }
  },
)

function page(id: string, options: { next?: string; status?: string; omitted?: number } = {}) {
  return { context: { schema: 'sara.atomic-context-result.v2', status: options.status ?? 'success',
    current: { units: [{ assertion: { unit_id: id, value: { value: id },
      lineage: { sources: [{ object_id: 'original-message' }] } }, head: { exposure_state: 'active' } }] },
    omitted_count: options.omitted ?? 0, limitations: [],
    coverage: { limitations: [], continuation_available: !!options.next },
    continuation_ref: options.next } }
}

const messageLineage = (...ids: string[]) => ({
  sources: ids.map(id => ({ object_type: 'chat_message', object_id: id })),
})
const originMessage = (id: string, sender?: string, thread: { title?: string; category?: string; senderRole?: string } = {}) => ({
  id, role: 'user', semantic_type: 'plain', owner_user_id: actor.userId, tenant_id: actor.tenantId,
  title: thread.title ?? 'Owner chat', category: thread.category ?? null,
  message_params: sender === undefined ? {} : { sender: { class: sender, role: thread.senderRole } },
  created_at: new Date('2026-11-02T00:00:00Z'), confirmation_text: null,
})

function originDatabase(thread: { title?: string; category?: string; plannerBound?: boolean } = {},
  messages: ReturnType<typeof originMessage>[] = []) {
  const target = database()
  const original = target.query.getMockImplementation()!
  target.query.mockImplementation(query => {
    if (query.sql.includes('inner join "platform_runtime_settings" as "binding"')) return thread.plannerBound ? [{ id: 'planner-session' }] : []
    if (query.sql.includes('inner join "chat_messages" as "message"')) return messages.filter(message => query.parameters.includes(message.id))
    if (query.sql.includes('from "chat_threads" as "thread"')) {
      if (!query.parameters.includes(actor.userId)) return []
      return original(query).map(row => Object.assign({}, row, { owner_user_id: actor.userId,
        title: thread.title ?? 'Owner chat', category: thread.category ?? null }))
    }
    return original(query)
  })
  return target
}

describe('chat memory sender cutoff', () => {
  const isCutoffQuery = (query: CompiledQuery) =>
    query.sql.includes('from "platform_runtime_settings"') && query.parameters.includes('chat.sender_required_after')

  it('reads the cutoff once for three unclassified user sources and classifies each as machine', async () => {
    const messages = ['message-1', 'message-2', 'message-3'].map(id => originMessage(id))
    const { db, query } = originDatabase({}, messages)
    const sourceQueries = query.getMockImplementation()!
    query.mockImplementation(compiled =>
      isCutoffQuery(compiled) ? [{ value: '2026-11-01T00:00:00Z' }] : sourceQueries(compiled))
    const classify = vi.spyOn(chatSender, 'chatMessageSender')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runWithDatabaseTenantContext(actor, () => readChatMemoryOrigins(db, actor, [{
        unit_id: 'unit', lineage: messageLineage(...messages.map(message => message.id)),
      }]))

      expect(query.mock.calls.filter(([compiled]) => isCutoffQuery(compiled))).toHaveLength(1)
      expect(await Promise.all(classify.mock.results.map(result => result.value))).toEqual(['machine', 'machine', 'machine'])
    } finally {
      classify.mockRestore()
      warn.mockRestore()
    }
  })

  it('preserves TEST provenance and skips the cutoff for explicit senders and assistant sources', async () => {
    const { db, query } = originDatabase({}, [
      originMessage('test-source', 'owner', { title: 'TEST provenance chat' }),
      { ...originMessage('assistant-source'), role: 'assistant' },
    ])

    const origins = await runWithDatabaseTenantContext(actor, () => readChatMemoryOrigins(db, actor, [
      { unit_id: 'test-unit', lineage: messageLineage('test-source') },
      { unit_id: 'assistant-unit', lineage: messageLineage('assistant-source') },
    ]))

    expect(origins).toEqual(new Map([['test-unit', 'test'], ['assistant-unit', 'owner']]))
    expect(query.mock.calls.filter(([compiled]) => isCutoffQuery(compiled))).toHaveLength(0)
  })
})

describe('per-turn rule representations for sentence withdrawal', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    state.scopes.mockResolvedValue({ rows: [], next: null })
    state.readDevelopment.mockResolvedValue({ records: [] })
    state.execute.mockResolvedValue({ context: { ...page('empty').context, current: { units: [] } } })
    state.executeParts.mockImplementation(async ({ parts, ...input }, options) => {
      const result = []
      for (const [part, label_keys] of Object.entries(parts)) {
        result.push([part, await state.execute({ ...input, profile: 'current', label_keys }, options)])
      }
      return Object.fromEntries(result)
    })
  })

  it('uses only the bound actor subjects and preserves every page for semantic selection', async () => {
    const { db, query, begin } = database()
    state.execute.mockImplementation(async input => {
      if (input.label_keys[0] !== 'chat.stable_constraint') return { context: { ...page('empty').context, current: { units: [] } } }
      if (input.object_ref_id === 'thread-ref') return page('thread-rule')
      return input.after ? page('independent-rule') : page('user-rule', { next: 'next-page' })
    })
    const result = await readAsActor(db)
    const [target] = query.mock.calls[0]!
    expect(target.sql).toContain('from "chat_threads" as "thread" left join "object_ref" as "subject"')
    expect(target.sql).toContain('"thread"."owner_user_id"')
    expect(target.sql).toContain('private_binding')
    expect(target.parameters).toEqual(expect.arrayContaining([actor.tenantId, actor.userId, actor.threadId, 'user', 'chat_thread']))
    expect(begin).toHaveBeenCalledWith(expect.anything(), { isolationLevel: 'repeatable read', accessMode: 'read only' })
    const reads = state.execute.mock.calls.map(([input]) => input)
    expect(reads.filter(input => input.label_keys[0] === 'chat.stable_constraint')).toEqual([
      expect.objectContaining({ tenant_id: actor.tenantId, user_id: actor.userId,
        object_ref_id: 'user-ref', limit: 100 }),
      expect.objectContaining({ object_ref_id: 'user-ref', after: 'next-page' }),
      expect.objectContaining({ object_ref_id: 'thread-ref' }),
    ])
    expect(reads.filter(input => input.label_keys[0] === 'chat.source_fact').map(input => input.object_ref_id))
      .toEqual(['user-ref', 'thread-ref'])
    expect(result.complete).toBe(true)
    expect(result.rules.map(rule => rule.assertion.unit_id)).toEqual([
      'user-rule', 'independent-rule', 'thread-rule',
    ])
    // Candidates are not a deletion group: MAIN must distinguish separate statements.
    expect(result.withdrawal_contract).toContain('preserve independent instructions')
    expect(result.withdrawal_contract).toContain('EVERY representation')
    expect(result.application).toBe('current_own_user_and_thread_constraints')
  })

  it('groups the fourteen first pages into four reads while retaining per-part Chat memory', async () => {
    const { db, query } = database()
    const activeAndInactive: Record<string, number> = {
      'chat.stable_constraint': 1,
      'chat.source_fact': 2,
      'chat.current_goal': 3,
      'chat.open_question': 4,
    }
    const readFixture = async ({ object_ref_id, label_keys, after }: {
      object_ref_id: string; label_keys: string[]; after?: string;
    }) => {
      const label = label_keys[0]!
      const inactive = activeAndInactive[label]
      const id = `${object_ref_id}:${label}${after ? ':continued' : ''}`
      const next = label === 'chat.current_goal' && !after ? 'goal-page' : undefined
      const { context } = page(id, { next, status: next || after ? 'partial' : 'success', omitted: after ? 1 : 0 })
      const units = inactive ? context.current.units.map(unit => ({
        ...unit, assertion: { ...unit.assertion, label_schema_version: 3, label_key: label,
          assessment: { authority_class: 'user_explicit' }, lineage: { sources: [] } },
      })) : []
      return { context: { ...context, current: { units },
        coverage: { ...context.coverage, other_source_state_count: after ? 5 : inactive ?? 0 },
        limitations: after ? ['SOURCE_POLICY_FILTERED'] : [],
      } }
    }
    const readQuery = query.getMockImplementation()!
    query.mockImplementation(statement => {
      if (statement.sql.includes('from "atomic_unit" as "rule_unit"')) {
        return statement.parameters.filter((value): value is string =>
          typeof value === 'string' && /^(user|thread)-ref:chat\./.test(value)
        ).map(unit_id => ({ unit_id, scope_type: 'user', scope_id: actor.userId }))
      }
      return readQuery(statement)
    })
    state.scopes.mockImplementation(async (_db, _tenantId, ids: string[]) => ({
      rows: ids.map(unit_id => ({ unit_id, scope_type: 'user', scope_id: actor.userId })), next: null,
    }))
    state.execute.mockImplementation(readFixture)
    const single = await readAsActor(db, actor, { includeWorkingState: true })
    expect(state.execute.mock.calls.filter(([input]) => !input.after)).toHaveLength(14)
    expect(single).toMatchObject({
      rules: [{ assertion: { unit_id: 'user-ref:chat.stable_constraint' } },
        { assertion: { unit_id: 'thread-ref:chat.stable_constraint' } }],
      facts: [{ assertion: { unit_id: 'user-ref:chat.source_fact' } },
        { assertion: { unit_id: 'thread-ref:chat.source_fact' } }],
      inactive_by_part: {
        rules: [{ count: 1 }, { count: 1 }],
        facts: [{ count: 2 }, { count: 2 }],
        goals: [{ count: 8 }, { count: 8 }],
        open_questions: [{ count: 4 }, { count: 4 }],
      },
      complete: true, facts_complete: true, terminology_complete: true,
      working_state: { complete: false, omitted_count: 2, units: expect.arrayContaining([
        expect.objectContaining({ assertion: expect.objectContaining({ unit_id: 'user-ref:chat.current_goal:continued' }) }),
        expect.objectContaining({ assertion: expect.objectContaining({ unit_id: 'thread-ref:chat.open_question' }) }),
      ]) },
      limitations: ['SOURCE_POLICY_FILTERED'],
    })

    state.execute.mockClear()
    state.executeParts.mockClear()
    state.executeParts.mockImplementation(async ({ parts, ...input }) =>
      Object.fromEntries(await Promise.all(Object.entries(parts).map(async ([part, label_keys]) =>
        [part, await readFixture({ ...input, label_keys })]))))
    const grouped = await readAsActor(db, actor, { includeWorkingState: true })

    expect(grouped).toEqual(single)
    expect(state.executeParts.mock.calls.map(([input, options]) => [
      input.object_ref_id, Object.keys(input.parts), input.limit, Boolean(options.coverageScope.sourceCoverage),
    ])).toEqual([
      ['user-ref', ['rules', 'terminology', 'facts'], 100, false],
      ['thread-ref', ['rules', 'terminology', 'facts'], 100, false],
      ['user-ref', ['agreements', 'goals', 'open_questions', 'pending_actions'], 100, true],
      ['thread-ref', ['agreements', 'goals', 'open_questions', 'pending_actions'], 100, true],
    ])
    expect(state.execute.mock.calls.map(([input]) => [input.object_ref_id, input.label_keys, input.after])).toEqual([
      ['user-ref', ['chat.current_goal'], 'goal-page'],
      ['thread-ref', ['chat.current_goal'], 'goal-page'],
    ])
    expect(new Set(state.executeParts.mock.calls.map(([, options]) => options.coverageScope.snapshot)).size).toBe(1)
  })

  it('rejects absent and mismatched actors before opening a snapshot', async () => {
    const { db, query, begin } = database()
    await expect(loadChatMemoryRuleContext(db, actor, rulesAndFacts)).rejects.toThrow('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
    await expect(readAsActor(db, { ...actor, userId: 'other' })).rejects.toThrow('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
    await expect(readAsActor(db, { ...actor, tenantId: 'other' })).rejects.toThrow('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
    expect(begin).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('distinguishes a denied target from a readable thread without an object reference', async () => {
    const denied = database([])
    await expect(readAsActor(denied.db)).rejects.toThrow('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
    expect(denied.query).toHaveBeenCalledTimes(1)
    expect(state.execute).not.toHaveBeenCalled()
    const empty = database([{ id: null, object_type: null, object_id: null }])
    await expect(readAsActor(empty.db)).resolves.toMatchObject({ complete: true, rules: [], facts: [] })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('loads only current owner-scoped explicit facts and preserves the complete count', async () => {
    const { db } = database()
    const unit = (id: string, authority: string, overrides: Record<string, unknown> = {}) => ({
      assertion: { unit_id: id, label_schema_version: 3, assessment: { authority_class: authority },
        observed_at: '2026-11-01T00:00:00Z', value: { type: 'string', value: id }, ...overrides },
      head: { exposure_state: 'active' },
    })
    const facts = [unit('owner', 'user_explicit'), unit('confirmed', 'user_confirmed'),
      unit('mail', 'source_explicit'), unit('future', 'user_explicit', { valid_from: '2999-01-01T00:00:00Z' }),
      unit('other-scope', 'user_explicit')]
    state.execute.mockImplementation(async input => ({
      context: { ...page('unused').context,
        current: { units: input.object_ref_id === 'user-ref' && input.label_keys[0] === 'chat.source_fact' ? facts : [] } },
    }))
    state.scopes.mockResolvedValue({ rows: facts.map(f => ({ unit_id: f.assertion.unit_id,
      scope_type: f.assertion.unit_id === 'mail' ? 'mailbox' : 'user',
      scope_id: f.assertion.unit_id === 'other-scope' ? 'other' : 'owner' })), next: null })
    const result = await readAsActor(db)
    expect(result.facts.map(fact => fact.assertion.unit_id)).toEqual(['owner', 'confirmed'])
    expect(result.facts_complete).toBe(true)
    expect(result.facts_omitted_count).toBe(0)
  })

  it('never treats partial policy/source coverage as a complete rule set', async () => {
    const { db } = database()
    state.execute.mockImplementation(async input => input.label_keys[0] !== 'chat.stable_constraint'
      ? { context: { ...page('empty').context, current: { units: [] } } }
      : input.object_ref_id === 'user-ref' ? page('visible-rule', { status: 'partial', omitted: 2 }) : page('thread-rule'))
    const result = await readAsActor(db)
    expect(result).toMatchObject({ complete: false, omitted_count: 2 })
    expect(result.rules).toHaveLength(2)
  })

  it('propagates the canonical reader denial without exposing raw unit values', async () => {
    const { db } = database()
    state.execute.mockRejectedValue(new Error('SOURCE_ACCESS_DENIED'))
    await expect(readAsActor(db)).rejects.toThrow('SOURCE_ACCESS_DENIED')
  })

  it('fails visibly rather than silently stopping on a repeated continuation', async () => {
    const { db } = database()
    state.execute.mockResolvedValue(page('rule', { next: 'repeated-page' }))
    await expect(readAsActor(db)).rejects.toThrow('CHAT_MEMORY_RULE_CONTINUATION_UNAVAILABLE')
    expect(state.execute.mock.calls.filter(([input]) => input.label_keys[0] === 'chat.stable_constraint')).toHaveLength(2)
  })

  it('does not mistake missing canonical context for an empty complete set', async () => {
    const { db } = database()
    state.execute.mockResolvedValue({ context: undefined })
    await expect(readAsActor(db)).rejects.toThrow('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
  })

  it.each([
    [{ title: 'TEST' }, 'test'],
    [{ title: 'TEST preference' }, 'test'],
    [{ title: 'TESTING' }, 'owner'],
    [{ title: 'TEST classified as planner', category: 'dev_control' }, 'planner'],
    [{ plannerBound: true }, 'planner'],
  ] as const)('classifies the authorized receiver from persisted thread metadata (%j)', async (thread, expected) => {
    const { db } = originDatabase(thread)
    await expect(runWithDatabaseTenantContext(actor, () => readChatMemoryReceiver(db, actor))).resolves.toBe(expected)
  })

  it('keeps independently sourced Owner knowledge and counts each other origin once for Owner chat', async () => {
    const { db, query } = originDatabase({}, [
      originMessage('owner-message', 'owner'),
      originMessage('test-title', 'owner', { title: 'TEST preference' }),
      originMessage('test-delegate', 'owner_delegate'),
      originMessage('agent-message', 'agent'),
      originMessage('planner-message', 'machine', { senderRole: 'planner' }),
      originMessage('development-thread', 'owner', { category: 'dev_control' }),
    ])
    const units = [
      { unit_id: 'kept', lineage: messageLineage('test-title', 'owner-message') },
      { unit_id: 'test-title-unit', lineage: messageLineage('test-title') },
      { unit_id: 'test-delegate-unit', lineage: messageLineage('test-delegate') },
      { unit_id: 'agent-unit', lineage: messageLineage('agent-message') },
      { unit_id: 'planner-unit', lineage: messageLineage('planner-message') },
      { unit_id: 'dev-thread-unit', lineage: messageLineage('development-thread') },
      { unit_id: 'dev-label-unit', lineage: messageLineage(), label_key: 'dev.rule' },
      { unit_id: 'dev-subject-unit', lineage: messageLineage(), subject_type: 'dev_topic' },
    ]
    units.push(units[1]!)
    const project = (receiver: 'owner' | 'test' | 'planner') =>
      runWithDatabaseTenantContext(actor, () => splitChatMemoryByOrigin(db, actor, receiver, units))
    await expect(project('owner')).resolves.toEqual({
      kept: [units[0]], origin_filtered: { test: 2, planner: 3, development: 2 },
    })
    const reads = query.mock.calls.length
    for (const receiver of ['test', 'planner'] as const) {
      const result = await project(receiver)
      expect(result.kept).toBe(units)
      expect(result.origin_filtered).toEqual({ test: 0, planner: 0, development: 0 })
    }
    expect(query).toHaveBeenCalledTimes(reads)
  })

  it('projects filtered rule and preference counts together and applies only retained instructions', async () => {
    const { db } = originDatabase({}, [
      originMessage('test-message', 'owner', { title: 'TEST preference' }),
      originMessage('owner-message', 'owner'),
    ])
    const { context: fixture } = page('unused')
    state.execute.mockImplementation(async input => ({
      context: { ...fixture, current: { units: input.object_ref_id === 'user-ref' && input.label_keys[0] === 'chat.stable_constraint'
        ? [{ ...fixture.current.units[0], assertion: { ...fixture.current.units[0]!.assertion,
            unit_id: 'test-rule', lineage: messageLineage('test-message') } }] : [] } },
    }))
    state.bindings.mockResolvedValue([])
    const rules = await readAsActor(db)
    expect(rules).toMatchObject({ receiver: 'owner', origin_filtered: { test: 1, planner: 0, development: 0 },
      rules: [], complete: true, omitted_count: 0, facts_complete: true })
    const preference = (id: string, sentence: string, ...origins: string[]) => ({
      unit_id: id, label_key: 'user.communication_preference', sentence, lineage: messageLineage(...origins),
      observed_at: '2026-11-01T00:00:00Z', valid_until: null,
    })
    const partial = { status: 'rejected', reason: 'UNAVAILABLE' } as const
    const loaded = await runWithDatabaseTenantContext(actor, () => projectLoadedChatMemorySources(db, {
      actor, threadId: actor.threadId, workingNotes: partial, searchLocale: partial,
      rules: { status: 'fulfilled', value: rules },
      preferences: { status: 'fulfilled', value: { preferences: [
        preference('test-preference', 'TEST_ONLY_SENTENCE', 'test-message'),
        preference('owner-preference', 'OWNER_SENTENCE', 'test-message', 'owner-message'),
      ], weekly_priorities: [], complete: true, omitted_count: 0, limitations: [],
      precedence: KNOWLEDGE_PREFERENCE_PRECEDENCE, application_scope: 'chat_and_tasks', mail_style_source: 'mail_compose_only' } },
      activeUserResponseInstructions, renderActiveUserResponseInstructionTail,
    }))
    const source = { tenant_id: actor.tenantId, actor_user_id: actor.userId, thread_id: actor.threadId,
      turn_id: 'turn', source_message_id: 'message' }
    const block = buildChatMemoryContextBlock(loaded, { source })
    expect(block.text).toContain('OWNER_SENTENCE')
    expect(block.text).not.toContain('TEST_ONLY_SENTENCE')
    expect(block.compactMemory.coverage.origin_filtered).toEqual({ test: 2, planner: 0, development: 0 })
    expect(block.compactMemory.remaining).toEqual([
      '+2 weitere mit Herkunft TEST, Planer oder Entwicklung (im normalen Chat nicht automatisch geladen; lesen: workspace_read domain=knowledge)',
    ])

    const otherActor = { ...actor, userId: 'other' }
    await expect(runWithDatabaseTenantContext(otherActor, () => loadChatMemoryRuleContext(db, otherActor)))
      .rejects.toThrow('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
  })

  it('loads planner development wordings and counts only authorized statement scopes', async () => {
    const { db, query } = originDatabase({ plannerBound: true })
    const bindingWording = 'Full binding Owner rule. '.repeat(100).trimEnd()
    const scopeRows = (ids: string[]) => ids.map(id => id.startsWith('user-')
      ? { unit_id: id, scope_type: 'user', scope_id: actor.userId }
      : { unit_id: id, scope_type: 'chat_thread', scope_id: actor.threadId })
    const original = query.getMockImplementation()!
    query.mockImplementation(statement => {
      if (statement.sql.includes('from "atomic_unit" as "rule_unit"')) {
        const ids = statement.parameters.filter((value): value is string =>
          typeof value === 'string' && (value === 'user-goal' || value === 'thread-goal'))
        return scopeRows(ids)
      }
      if (statement.sql.includes('from "chat_threads" as "thread"') && statement.sql.includes('"thread"."id" in ('))
        return [{ id: actor.threadId }]
      if (!statement.sql.includes('WITH population AS')) return original(statement)
      return [
        { label: 'dev.rule', subject_type: 'dev_card', subject_key: '1.88', heads: '1' },
        { label: 'dev.decision', subject_type: 'dev_card', subject_key: '1.88', heads: '1' },
        { label: 'dev.rule', subject_type: 'dev_topic', subject_key: 'planner', heads: '2' },
        { label: 'dev.issue', subject_type: 'dev_topic', subject_key: 'planner', heads: '2' },
        { label: 'dev.rule', subject_type: 'dev_topic', subject_key: 'older', heads: '1' },
      ]
    })
    const statement = (id: string, kind: string, wording: string, stage: 'binding' | 'structure' | 'text') => ({
      ref: `atomic_unit:${id}`, source_state: 'active', status: 'active', lifecycle_state: 'active',
      label_key: kind === 'decision' ? 'dev.decision' : 'dev.rule',
      development_subject_type: kind === 'rolenote' ? 'dev_topic' : 'dev_card',
      development_subject_key: kind === 'rolenote' ? 'planner' : '1.88', development_stage: stage,
      development_score: stage === 'text' ? 1 : 0,
      value: { type: 'string', value: wording },
      qualifiers: { fields: { kind, author: stage === 'binding' ? 'owner' : 'planner',
        author_kind: stage === 'binding' ? 'owner' : 'agent', author_form: 'typed',
        source_ref: 'plan/points/1.88.md:10@123456789a' } },
      valid_from: '2026-12-01T10:00:00Z', valid_until: null,
    })
    state.readDevelopment.mockResolvedValue({
      records: [
        statement('role-note', 'rolenote', bindingWording, 'binding'),
        statement('rule', 'note', 'full rule', 'structure'),
        statement('decision-without-head', 'decision', 'full historical decision', 'structure'),
        statement('large-role-note', 'rolenote', 'Complete extended wording. '.repeat(100), 'text'),
      ],
    })
    const { context: fixture } = page('unused')
    state.execute.mockImplementation(async ({ object_ref_id, label_keys }) => {
      const identifiers: Partial<Record<string, string>> = { 'chat.stable_constraint': 'rule', 'chat.source_fact': 'fact', 'chat.terminology': 'term',
        'chat.current_goal': 'goal' }
      const identifier = identifiers[label_keys[0]]
      const scope = object_ref_id === 'user-ref' ? 'user' : 'thread'
      const unitId = `${scope}-${identifier}`
      const assertion = { ...fixture.current.units[0]!.assertion,
        unit_id: unitId, label_schema_version: 3, observed_at: '2026-12-01T10:00:00Z',
        value: { type: 'string', value: unitId }, assessment: { authority_class: 'user_explicit' }, lineage: { sources: [] } }
      return { context: { ...fixture, current: { units: identifier
        ? [{ head: { exposure_state: 'active' }, assertion }] : [] } } }
    })
    state.scopes.mockImplementation(async (_db, _tenantId, ids: string[]) => ({ rows: scopeRows(ids), next: null }))
    state.bindings.mockResolvedValue([])
    const message = 'Compare card 1.88'
    const ownerActor = { ...actor, tenantId: PLANNER_REPORT_OWNER_TENANT_ID }
    const options = { includeWorkingState: true, developmentBudget: 280, message }
    const rules = await runWithDatabaseTenantContext(ownerActor, () => loadChatMemoryRuleContext(db, ownerActor, options))
    expect(rules).toMatchObject({
      receiver: 'planner', owner_scope_not_loaded: { facts: 1, rules: 2, conventions: 1 },
      rules: [{ assertion: { unit_id: 'thread-rule' } }], facts: [{ assertion: { unit_id: 'thread-fact' } }],
      terminology: [{ assertion: { unit_id: 'thread-term' } }], terminology_conventions: [{ unit_id: 'thread-term' }],
      working_state: { units: [{ assertion: { unit_id: 'thread-goal' } }], omitted_count: 0 },
    })
    expect(state.readDevelopment.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({ tenantId: ownerActor.tenantId, userId: ownerActor.userId,
        category: 'dev', developmentRelevance: 'planner', question: message }),
    ])
    expect(rules.dev_knowledge_units.map(unit => unit.wording)).toEqual([
      bindingWording, 'full rule', 'full historical decision',
    ])
    expect(rules.dev_knowledge_units[0]).toMatchObject({
      author: 'owner', author_kind: 'owner', author_form: 'typed', source_ref: 'plan/points/1.88.md:10@123456789a',
      valid_from: '2026-12-01T10:00:00Z', valid_until: null, lifecycle_state: 'active',
    })

    const preference = { unit_id: 'own-pref', label_key: 'user.communication_preference', sentence: 'PRIVATE_PREFERENCE',
      observed_at: '2026-12-01T10:00:00Z', valid_until: null, lineage: {} }
    const partial = { status: 'rejected', reason: 'UNAVAILABLE' } as const
    const load = (actorDB: Kysely<Database>, context: typeof rules) => runWithDatabaseTenantContext(actor, () =>
      projectLoadedChatMemorySources(actorDB, {
        actor, threadId: actor.threadId, workingNotes: partial, searchLocale: partial,
        rules: { status: 'fulfilled', value: context },
        preferences: { status: 'fulfilled', value: { preferences: [preference], weekly_priorities: [
          { ...preference, unit_id: 'own-priority', label_key: 'user.weekly_priority', sentence: 'PRIVATE_PRIORITY' },
        ], complete: true, omitted_count: 0, limitations: [], precedence: KNOWLEDGE_PREFERENCE_PRECEDENCE,
          application_scope: 'chat_and_tasks', mail_style_source: 'mail_compose_only' } },
        activeUserResponseInstructions, renderActiveUserResponseInstructionTail,
      }))
    const source = { tenant_id: actor.tenantId, actor_user_id: actor.userId, thread_id: actor.threadId,
      turn_id: 'turn', source_message_id: 'message' }
    const block = buildChatMemoryContextBlock(await load(db, rules), { source })
    expect(block.text).not.toMatch(/PRIVATE_PREFERENCE|PRIVATE_PRIORITY|user-rule|user-fact|user-term|user-goal/)
    expect(block.compactMemory.coverage.owner_scope_not_loaded).toEqual({ facts: 1, rules: 2, conventions: 3 })
    expect(block.compactMemory.coverage.dev_knowledge).toEqual({ shown: 3, of: 7 })
    expect(block.compactMemory.remaining).toEqual([
      '+2 weitere dev.rule on 2 topics (read: Knowledge Door object, object_type dev_topic, key topic)',
      '+2 weitere dev.issue on 1 topic (read: Knowledge Door object, object_type dev_topic, key topic)',
      'Owner scope not loaded: 1 facts, 2 rules and working-state entries, 3 conventions and preferences.',
    ])

    const contextWithBaselinePin = {
      ...rules,
      dev_knowledge_matches: rules.dev_knowledge_matches.map(match => match.ref === 'atomic_unit:role-note'
        ? { ...match, ownerPin: true as const, baselineOnly: true as const } : match),
    }
    const loadedWithPin = await load(db, contextWithBaselinePin)
    const baseline = buildChatMemoryContextBlock(loadedWithPin, { source }).compactMemory
    expect(baseline.items).toContainEqual(expect.objectContaining({ ref: 'atomic_unit:role-note' }))
    const carried = new Map<string, (typeof baseline.items)[number]>(baseline.items.map((item: { ref: string }) => [item.ref, item]))
    const delta = buildChatMemoryContextBlock(loadedWithPin, { source, carried }).compactMemory
    expect(delta.items).not.toContainEqual(expect.objectContaining({ ref: 'atomic_unit:role-note' }))
    expect(delta.remaining).toContain("+1 Owner pins not sent in this block (read the Planner session's Knowledge Door block with session_key and no message)")
    const action = buildChatMemoryContextBlock(loadedWithPin, { source, includeBaselinePins: false }).compactMemory
    expect(action.items).not.toContainEqual(expect.objectContaining({ ref: 'atomic_unit:role-note' }))
    expect(action.items).toContainEqual(expect.objectContaining({ ref: 'atomic_unit:rule' }))

    const foreignRules = await readAsActor(db, actor, options)
    expect(foreignRules).toMatchObject({ receiver: 'planner', dev_knowledge_units: [], dev_knowledge_applied: false })
    expect(state.readDevelopment).toHaveBeenCalledTimes(1)

    for (const [title, expected] of [['Owner chat', 'owner'], ['TEST chat', 'test']] as const) {
      const comparison = originDatabase({ title }).db
      const context = await readAsActor(comparison)
      const normalBlock = buildChatMemoryContextBlock(await load(comparison, context), { source })
      expect(context).toMatchObject({ receiver: expected, rules: expect.arrayContaining([
        expect.objectContaining({ assertion: expect.objectContaining({ unit_id: 'user-rule' }) }),
      ]) })
      expect(normalBlock.text).toContain('PRIVATE_PREFERENCE')
      expect(normalBlock.text).toContain('PRIVATE_PRIORITY')
      expect(normalBlock.compactMemory.coverage.owner_scope_not_loaded).toBeUndefined()
      expect(normalBlock.compactMemory.coverage.dev_knowledge).toEqual({ shown: 0, of: 0 })
    }
    await expect(readAsActor(db, { ...actor, tenantId: 'foreign-tenant' })).rejects.toThrow('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
    expect(state.readDevelopment).toHaveBeenCalledTimes(1)
  })

  it('withholds block provenance and stale rules after target loss while keeping own preferences', async () => {
    const allowed = database()
    const denied = database([])
    state.execute.mockResolvedValueOnce(page('THREAD_RULE'))
    state.bindings.mockResolvedValue([])
    const partial = { status: 'rejected', reason: 'WORKING_NOTE_CONTEXT_UNAVAILABLE' } as const
    const loaded: Parameters<typeof projectLoadedChatMemorySources>[1] = {
      actor, threadId: actor.threadId, workingNotes: partial, searchLocale: partial,
      rules: { status: 'fulfilled', value: await readAsActor(allowed.db) },
      preferences: { status: 'fulfilled', value: { preferences: [{
        unit_id: 'preference', label_key: 'user.communication_preference', sentence: 'OWN_PREFERENCE',
        observed_at: '2026-11-01T00:00:00Z', valid_until: null, lineage: null,
      }], weekly_priorities: [], complete: true, omitted_count: 0, inactive_count: 0, limitations: [],
        precedence: KNOWLEDGE_PREFERENCE_PRECEDENCE, application_scope: 'chat_and_tasks', mail_style_source: 'mail_compose_only' } },
      activeUserResponseInstructions, renderActiveUserResponseInstructionTail,
    }
    const source = { tenant_id: actor.tenantId, actor_user_id: actor.userId, thread_id: actor.threadId,
      turn_id: 'turn', source_message_id: 'message' }
    const project = (db: Kysely<Database>) => runWithDatabaseTenantContext(actor, () => projectLoadedChatMemorySources(db, loaded))
    const available = await project(allowed.db)
    expect(available).toMatchObject({ targetReadable: true, workingNotes: partial })
    expect(buildChatMemoryContextBlock(available, { source }).text).toContain('THREAD_RULE')
    const calls = state.bindings.mock.calls.length
    const unavailable = await project(denied.db)
    const block = buildChatMemoryContextBlock(unavailable, { source })
    expect(unavailable).toMatchObject({ targetReadable: false, rules: { status: 'rejected' } })
    expect(state.bindings).toHaveBeenCalledTimes(calls)
    expect(block.text).toContain('OWN_PREFERENCE')
    expect(block.text).not.toContain('THREAD_RULE')
    expect(block.compactMemory.coverage.rules.reader).toBe('unavailable')
  })
})


it('reads heads once for two Chat memory labels and preserves their cursor and omission results', async () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const objectRefId = '00000000-0000-4000-8000-000000000002'
  const subject = { objectRefId, objectType: 'user' as const, objectId: actor.userId }
  const labels = ['chat.stable_constraint', 'chat.source_fact'] as const
  const hash = (value: number) => value.toString(16).padStart(64, '0')
  const rows = [labels[0], labels[1], labels[0], labels[1], labels[0]].map((label, index) => ({
    tenant_id: tenantId,
    workspace_key: TENANT_WORKSPACE_KEY,
    subject_object_ref_id: objectRefId,
    primary_scope_object_ref_id: objectRefId,
    head_key_hash: Buffer.from(hash(index + 1), 'hex'),
    label_key: label,
    exposure_state: index % 2 === 0 ? 'active' : 'contested',
    updated_at: new Date('2026-11-01T00:00:00Z'),
    __sara_keyset_cursor: JSON.stringify([hash(index + 1)]),
  }))
  const headsRead = vi.fn((query: CompiledQuery) => {
    const after = query.parameters.find(Buffer.isBuffer)
    const limit = Number(query.parameters.at(-1))
    return rows.filter(row => query.parameters.includes(row.label_key) &&
      (!after || Buffer.compare(row.head_key_hash, after) > 0)).slice(0, limit)
  })
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(query: CompiledQuery) => {
      const result = query.sql.includes('atomic_unit_head_page_v2') ? headsRead(query)
        : query.sql.includes('atomic_unit_resolve_object_ref_v1')
          ? [{ object_ref_id: objectRefId, object_type: subject.objectType, object_id: subject.objectId }]
          : query.sql.includes("current_setting('enable_sort')") ? [{ value: 'on' }] : []
      return { rows: result as R[] }
    },
    async *streamQuery() { yield Promise.reject(new Error('Unexpected stream query')) },
  })
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })

  try {
    await db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async trx => {
      type AdapterDatabase = ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0]
      const repository = new KyselyAtomicUnitPersistenceAdapter(trx as unknown as AdapterDatabase, {
        readSourcePolicy: async () => undefined,
        readOriginFence: async () => undefined,
      })
      const query = { tenantId, workspaceKey: TENANT_WORKSPACE_KEY, subjects: [subject], limit: 2 }
      const readBoth = async (snapshot?: AtomicReadSnapshot) => {
        const first = await repository.readCurrentContextPage({ ...query, labelKeys: [labels[0]], snapshot })
        const second = await repository.readCurrentContextPage({ ...query, labelKeys: [labels[1]], snapshot })
        const remaining = await repository.readCurrentContextPage({
          ...query, labelKeys: [labels[0]], after: first.next!, linkedScope: first.linkedScope, snapshot,
        })
        return [first, second, remaining].map(page => ({
          exhausted: page.exhausted, next: page.next,
          entries: page.entries.map(entry => [entry.cursor, entry.omissionReason]),
        }))
      }
      const unbatched = await readBoth()
      expect(unbatched.map(page => page.entries)).toEqual([
        [[hash(1), 'INCOMPLETE_HEAD'], [hash(3), 'INCOMPLETE_HEAD']],
        [[hash(2), 'INVALID_CONTRADICTION'], [hash(4), 'INVALID_CONTRADICTION']],
        [[hash(5), 'INCOMPLETE_HEAD']],
      ])
      headsRead.mockClear()
      expect(await readBoth({ labelKeys: labels, reads: new Map() })).toEqual(unbatched)
      expect(headsRead).toHaveBeenCalledTimes(1)
      expect(headsRead.mock.calls[0]![0].parameters).toEqual(expect.arrayContaining([...labels]))
    })
  } finally {
    await db.destroy()
  }
})

it('projects identical mailbox omissions and relation limits from one shared read', async () => {
  const uuid = (id: number) => `10000000-0000-4000-8000-${String(id).padStart(12, '0')}`
  const hash = (id: number) => id.toString(16).padStart(64, '0')
  const tenantId = uuid(1), userId = uuid(2)
  const subject = { objectRefId: uuid(3), objectType: 'user' as const, objectId: userId }
  const date = new Date('2026-11-01T00:00:00Z')
  const parts = { rules: ['chat.stable_constraint'], facts: ['chat.source_fact'] }
  const storedRow = (id: number, labelKey: string, sourceState: 'active' | 'inactive'): CurrentContextRow => {
    const unitId = uuid(id)
    return {
      head: {
        key: { tenantId, workspaceKey: TENANT_WORKSPACE_KEY, subject, primaryScope: subject, labelKey,
          labelMajorVersion: 1, cardinalityKey: unitId, headKeyHash: hash(id) },
        exposureState: 'active', headVersion: 1, winningOperationId: uuid(100 + id), updatedAt: date,
      },
      unit: {
        id: unitId, tenantId, workspaceKey: TENANT_WORKSPACE_KEY, schemaVersion: 1,
        semanticFingerprint: hash(id + 100), canonicalMeaningHash: hash(id + 200), subject, primaryScope: subject,
        unitType: 'observation', labelKey, labelSchemaVersion: 3, valueType: 'string',
        value: { type: 'string', value: unitId }, qualifierSchemaVersion: 1, qualifiers: {},
        fingerprintContractVersion: 1, originKind: 'candidate', originRef: unitId,
        creationOperationId: uuid(100 + id), sensitivity: 'internal', retentionClass: 'object_bound',
        observedAt: date, createdAt: date,
      },
      assessment: {
        id: uuid(200 + id), unitId, tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
        supportState: 'supported', confirmationState: 'user_confirmed', authorityClass: 'user_explicit',
        confidenceKind: 'deterministic', limitations: [], sourceSetHash: hash(300 + id),
        evidenceSetHash: hash(400 + id), authorityPolicyVersion: 'v1', labelPolicyVersion: 'v1',
        assessorKind: 'deterministic_runtime', assessorVersion: 'v1', operationId: uuid(100 + id), createdAt: date,
      },
      sources: [{
        object: { objectRefId: uuid(300 + id), objectType: 'email_message', objectId: uuid(400 + id) },
        sourceVersion: '1', sourceHash: hash(500 + id), addressHash: hash(600 + id), role: 'origin',
        policyVersion: 1, sensitivity: 'internal', observedAt: date, policySnapshot: {}, noAiUsage: false,
      }],
      evidence: [], sourceState, lineagePolicyState: 'current',
    }
  }
  const rows = [
    storedRow(11, parts.rules[0]!, 'active'), storedRow(12, parts.rules[0]!, 'inactive'),
    storedRow(13, parts.rules[0]!, 'active'), storedRow(14, parts.facts[0]!, 'active'),
    storedRow(15, parts.facts[0]!, 'active'),
  ]
  const readPage = async (input: CurrentContextQuery) => {
    const entries = rows.map(row => ({ row, labelKey: row.head.key.labelKey, cursor: row.head.key.headKeyHash }))
      .filter(entry => input.labelKeys?.includes(entry.labelKey) && (!input.after || entry.cursor > input.after))
      .slice(0, input.limit)
    return { entries, exhausted: entries.length < input.limit, next: null }
  }
  const readActorEmailSourceAccess = vi.fn(
    async ({ refs }: Parameters<AtomicContextRepository['readActorEmailSourceAccess']>[0]) => ({
      activeMailboxCount: 1,
      readable: new Set(refs.filter(ref => ref.objectId !== uuid(414)).map(emailSourceKey)),
    }),
  )
  const transitions = [
    { unitId: uuid(11), nextState: 'invalidated', transitionType: 'evidence_changed', reasonCode: 'OWNER_CORRECTION_EVIDENCE',
      supersedingUnitId: null, createdAt: date },
    { unitId: uuid(19), nextState: 'superseded', transitionType: 'superseded', reasonCode: 'UPDATED',
      supersedingUnitId: uuid(15), createdAt: date },
  ]
  const readTransitions = vi.fn(async ({ unitIds }: { unitIds: readonly string[] }) => transitions.filter(row =>
    unitIds.includes(row.unitId) || (row.supersedingUnitId !== null && unitIds.includes(row.supersedingUnitId))))
  const relationView = new SemanticUnitRelationView({
    readTransitions, readDerivationSources: async () => [], readEvidence: async () => [],
    readInferredCandidates: async () => [],
  })
  const store = new AtomicUnitStore({ readCurrentContextPage: readPage } as AtomicUnitPersistenceAdapter)
  const resolveReadableSubject = vi.fn(async () => ({ ref: subject, sourceHash: hash(42), sourceVersion: '1', updatedAt: date }))
  const service = new AtomicContextService(new AtomicUnitViewService(store), {
    resolveReadableSubject, readActorEmailSourceAccess, readPreparedRequirements: async () => ({ records: [], totalCount: 0 }),
  }, () => date, undefined, undefined, relationView, readPage)
  const scope = () => ({ tenantId, userId, snapshot: { labelKeys: Object.values(parts).flat(), reads: new Map() } })
  const input = { tenant_id: tenantId, user_id: userId, object_ref_id: subject.objectRefId, limit: 1 }
  const singleScope = scope()
  const rules = await service.readV2({ ...input, label_keys: parts.rules }, singleScope)
  const facts = await service.readV2({ ...input, label_keys: parts.facts }, singleScope)
  expect(readActorEmailSourceAccess).toHaveBeenCalledTimes(2)
  expect(readTransitions).toHaveBeenCalledTimes(2)
  vi.clearAllMocks()

  const grouped = await service.readV2Parts({ ...input, parts }, scope())
  expect(grouped).toEqual({ rules, facts })
  expect(grouped.rules).toMatchObject({
    continuation_ref: hash(12), coverage: { other_source_state_count: 1 },
    relations: { limitations: ['OWNER_CORRECTION_EVIDENCE_LINKS_ARE_PROVENANCE_NOT_SUPERSESSION'] },
  })
  expect(grouped.facts).toMatchObject({
    current: { units: [{ assertion: { unit_id: uuid(15) } }] },
    omissions: { policy_filtered_count: 1 },
    relations: { entries: [{ unit_id: uuid(19) }, { unit_id: uuid(15) }], limitations: [] },
  })
  expect(resolveReadableSubject).toHaveBeenCalledTimes(1)
  expect(readActorEmailSourceAccess).toHaveBeenCalledTimes(1)
  expect(readTransitions).toHaveBeenCalledTimes(1)
})

describe('chat fact validity pairs', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    state.scopes.mockResolvedValue({ rows: [], next: null })
    state.bindings.mockResolvedValue([])
    state.executeParts.mockImplementation(async ({ parts, ...input }, options) => {
      const result = []
      for (const [part, label_keys] of Object.entries(parts)) {
        result.push([part, await state.execute({ ...input, profile: 'current', label_keys }, options)])
      }
      return Object.fromEntries(result)
    })
  })

  const fact = (id: string, text: string, exposure = 'active') => ({
    assertion: { unit_id: id, label_schema_version: 3, label_key: 'chat.source_fact',
      assessment: { authority_class: 'user_explicit' }, observed_at: '2026-12-11T09:00:00Z',
      value: { type: 'string', value: text } },
    head: { exposure_state: exposure },
  })
  const transition = (newRef: string, oldText: string, newText: string) => ({
    new_ref: newRef, label: 'chat.source_fact',
    new_at: new Date('2026-12-11T09:00:00Z'), new_value: { type: 'string', value: newText },
    old_at: new Date('2026-12-09T08:30:00Z'), old_value: { type: 'string', value: oldText },
  })
  const readPairs = async (facts: ReturnType<typeof fact>[], transitions: ReturnType<typeof transition>[]) => {
    const target = database()
    const original = target.query.getMockImplementation()!
    target.query.mockImplementation(compiled => compiled.sql.includes('from "atomic_unit_transition" as "t"')
      ? transitions.filter(row => compiled.parameters.includes(row.new_ref)) : original(compiled))
    state.execute.mockImplementation(async input => ({
      context: { ...page('unused').context,
        current: { units: input.label_keys[0] === 'chat.source_fact' ? facts : [] } },
    }))
    state.scopes.mockResolvedValue({ rows: facts.map(entry => ({ unit_id: entry.assertion.unit_id,
      scope_type: 'user', scope_id: actor.userId })), next: null })
    return readAsActor(target.db)
  }

  it('keeps one pair per superseded statement with both texts and instants', async () => {
    const result = await readPairs([fact('new', 'Der Termin ist Dienstag.')],
      [transition('new', 'Der Termin ist Montag.', 'Der Termin ist Dienstag.')])
    expect(result.facts_pairs).toEqual([{ label: 'chat.source_fact', new_ref: 'new',
      newAt: '2026-12-11T09:00:00.000Z', newText: 'Der Termin ist Dienstag.',
      oldAt: '2026-12-09T08:30:00.000Z', oldText: 'Der Termin ist Montag.' }])
  })

  it('drops a pair whose two statements read the same', async () => {
    const result = await readPairs([fact('small', 'Gleicher Satz.')],
      [transition('small', 'Gleicher Satz.', 'Gleicher Satz.')])
    expect(result.facts_pairs).toEqual([])
  })

  it('drops a candidate without a superseding transition', async () => {
    const result = await readPairs([fact('lonely', 'Ohne Vorgänger.')], [])
    expect(result.facts_pairs).toEqual([])
  })

  it('drops a contested newer fact', async () => {
    const result = await readPairs([fact('contested', 'Umstritten.', 'contested')],
      [transition('contested', 'Alt.', 'Umstritten.')])
    expect(result.facts_pairs).toEqual([])
  })

  it('renders exactly two lines with the Vienna instants', () => {
    expect(renderValidityPair({ label: 'chat.source_fact', newAt: '2026-12-11T09:00:00Z', newText: 'Neu.',
      oldAt: '2026-12-09T08:30:00Z', oldText: 'Alt' })).toEqual([
      'gilt (Stand 2026-12-11 10:00): Neu.',
      '  überholt (Stand 2026-12-09 09:30): Alt. Ersetzt durch den Stand 2026-12-11 10:00.',
    ])
  })
})

describe('withdrawal source conversation projection', () => {
  it('labels A and B sources without hiding either candidate', async () => {
    state.bindings.mockResolvedValue([
      { source_message_id: 'message-a', thread_id: 'current-thread', current_conversation: true },
      { source_message_id: 'message-b', thread_id: 'other-thread', current_conversation: false },
    ])
    const result = await projectChatMemoryWithdrawalSources({} as never, actor, [
      { unit_id: 'a', lineage: { sources: [{ object_type: 'chat_message', object_id: 'message-a' }] } },
      { unit_id: 'b', lineage: { sources: [{ object_type: 'chat_message', object_id: 'message-b' }] } },
      { unit_id: 'unknown', lineage: null },
    ])
    expect(result.candidates).toEqual([
      expect.objectContaining({ unit_id: 'a', binding_complete: true, source_bindings: [expect.objectContaining({ current_conversation: true })] }),
      expect.objectContaining({ unit_id: 'b', binding_complete: true, source_bindings: [expect.objectContaining({ current_conversation: false })] }),
      { unit_id: 'unknown', binding_complete: false, source_bindings: [] },
    ])
  })
})


describe('confirming messages in the chat memory block', () => {
  const fullReply = 'Points 1 and 3 work for me. ' + 'Keep the original wording of the confirmation. '.repeat(12).trim()
  const restrictedReply = 'Points 1 and 3 work for me. Leave out point 2.'
  const sensitiveReply = 'Agreed. Authorization: Bearer ' + 'x'.repeat(18)
  const proposal = 'Proposal: three rules for the test notes.'

  it.each([
    { sender: 'owner_attributed', confirmation: 'confirmed', reply: fullReply,
      speaker: 'attributed via harness', expected: fullReply },
    { sender: 'owner_attributed', confirmation: 'confirmed_restricted', reply: restrictedReply,
      speaker: 'attributed via harness', expected: restrictedReply },
    { sender: 'owner', confirmation: 'confirmed', reply: fullReply,
      speaker: 'confirmed by you', expected: fullReply },
    { sender: 'owner', confirmation: 'confirmed_restricted', reply: restrictedReply,
      speaker: 'confirmed by you with restriction', expected: restrictedReply },
    { sender: 'owner_attributed', confirmation: 'confirmed', reply: sensitiveReply,
      speaker: 'attributed via harness', expected: 'Confirming message unavailable.' },
    { sender: 'owner_delegate', confirmation: 'unconfirmed', reply: fullReply,
      speaker: 'not confirmed', expected: undefined },
  ])('renders $sender / $confirmation with $speaker and a protected confirmation', async ({
    sender, confirmation, reply, speaker, expected,
  }) => {
    const { db, query } = originDatabase({}, [originMessage('confirmation', sender)])
    const sourceQueries = query.getMockImplementation()!
    query.mockImplementation(statement => {
      const rows = sourceQueries(statement)
      if (!statement.sql.includes('as "confirmation_text"')) return rows
      const selectedIds = statement.parameters.find(Array.isArray) ?? []
      expect(selectedIds).toEqual(expected === undefined ? [] : ['confirmation'])
      return rows.map(row => Object.assign({}, row, {
        confirmation_text: selectedIds.includes('confirmation') ? reply : null,
      }))
    })
    state.bindings.mockResolvedValue([])
    const qualifiers = { schema_id: 'agreement.v1', schema_version: 1,
      fields: { confirmation, confirmed_by_class: sender } }
    const lineage = { evidence_refs: [{ object_type: 'chat_message', object_id: 'confirmation',
      role: 'independent_confirmation' }] }
    const assertion = { unit_id: 'agreement', label_key: 'chat.confirmed_decision', qualifiers, lineage,
      observed_at: '2026-11-02T00:00:00Z', value: { fields: { summary: proposal } } }
    const workingState = { units: [{ assertion, subject_type: 'chat_thread' }] }
    const notebook = { notes: [{ unit_id: 'note', qualifiers, sources: lineage,
      observed_at: assertion.observed_at, text: proposal }] }
    const confirmed = confirmation !== 'unconfirmed'
    const projected = await runWithDatabaseTenantContext(actor, () => projectChatMemorySources(db, actor, [],
      confirmed ? workingState : undefined, confirmed ? undefined : notebook))

    expect(projected.source_attributions?.get(confirmed ? 'agreement' : 'note'))
      .toEqual(expected === undefined ? { speaker } : { speaker, confirmation_line: expected })
    const memory = compactChatMemory({ source: { tenant_id: actor.tenantId, actor_user_id: actor.userId,
      thread_id: actor.threadId, turn_id: 'turn', source_message_id: 'message' },
      rule_representations: { status: 'available', ...(confirmed ? { working_state: workingState } : { notebook }) },
      ...projected })
    const rendered = renderChatMemoryForModel(JSON.stringify(memory) + '\n{}', { handles: true })
    expect(rendered).toContain(` | ${speaker} | `)
    expect(rendered).toContain(proposal)
    if (expected !== undefined) expect(rendered).toContain(` | confirming message: ${expected}`)
    else expect(rendered).not.toContain('confirming message:')
    if (reply === sensitiveReply) expect(rendered).not.toContain(reply)
  })
})

describe('compact memory coverage and actor-bound delta', () => {
  const source = { tenant_id: 'tenant', actor_user_id: 'owner', thread_id: 'thread',
    turn_id: 'turn', source_message_id: 'message' }
  it('shows both readable contradiction assertions and counts withheld facts', async () => {
    const assertion = (id: string) => ({ unit_id: id, label_key: 'chat.source_fact',
      observed_at: '2026-11-01T00:00:00Z', assessment: { authority_class: 'user_explicit' },
      value: { value: id } })
    const page = { schema: 'sara.atomic-context-result.v2', status: 'partial',
      current: { units: [], contradictions: [{ contradiction_group_id: '12345678-0000-4000-8000-000000000000',
        head: { exposure_state: 'contested' }, assertions: [assertion('one'), assertion('two')] }] },
      omitted_count: 2, omissions: { invalid_contradiction_count: 1, policy_filtered_count: 0, missing_source_count: 1 },
      limitations: [], coverage: { limitations: [], continuation_available: false } }
    const read = await collectCurrentAtomicContextPages(async () => page as any, 'TEST')
    const facts = read.units.map(unit => ({ ...unit, scope: { type: 'user', id: 'owner' } }))
    const block = compactChatMemory({ source, rule_representations: { status: 'available', rules: [], facts,
      facts_complete: false, facts_omitted_count: read.omittedCount, facts_omissions: read.omissions } })
    expect(block.items.map((item: any) => item.line)).toEqual(expect.arrayContaining([
      expect.stringContaining('fact (contested 12345678) | user |'),
      expect.stringContaining('fact (contested 12345678) | user |'),
    ]))
    expect(block.items).toHaveLength(2)
    expect(block.remaining).toContain('+2 withheld facts (1 contradictions without two readable statements, 1 without recorded source lineage; not readable)')
  })

  it('opens with selected coverage, separates authors from evidence and explains removed entries', () => {
    const memory = {
      mode: 'snapshot', development_cards: ['1.113'], conventions: true,
      coverage: { preferences: { shown: 2, of: 2 }, terminology: { shown: 0, of: 0 },
        dev_knowledge: { shown: 1, of: 2 }, facts: { shown: 0, known: 0, omitted: 2, reader: 'partial' } },
      items: [
        { part: 'preferences', ref: 'a', evidence: 'chat message',
          convention: { dimension: 'style', scope: 'user', speaker: 'said by you', wording: 'Use plain language.' } },
        { part: 'preferences', ref: 'b', speaker: 'said by agent (test login)' },
        { part: 'dev_knowledge', ref: 'c', line: 'Card state' },
      ],
      remaining: ['+2 withheld facts (2 without recorded source lineage; not readable)'],
    }
    const render = (block: object) => renderChatMemoryForModel(JSON.stringify(block) + '\n{}', { handles: true })
    const view = render(memory)
    const header = view.split('\n\n')[0]!
    expect(header).toMatch(/^SARA MEMORY[^\n]*\n## context manifest\n/)
    expect(header).toContain('conventions | 1 of 1')
    expect(header).toContain('preferences | 1 of 1')
    expect(header).toContain('2 without recorded source lineage')
    expect(header).toContain('your message names cards 1.113')
    expect(view).toContain('## Conventions (how this user does things) (1 of 1)')
    expect(view).toContain('said by you | Use plain language. | evidence: chat message')
    const delta = render({ ...memory, mode: 'delta', items: [], convention_counts: { preferences: 1 },
      removed: ['old'], handles: { k1: 'old' }, removal_reasons: { old: 'outside the current subject selection' } })
    expect(delta).toContain('conventions | 1 of 1 | 0')
    expect(delta).toContain('k1 (outside the current subject selection)')
    const coverage = '3 shown of 12 candidates.'
    for (const context_mode of ['package_dynamic', 'package_top10']) {
      const packaged = render({ ...memory, context_usage: { context_mode },
        question_package: { markdown: '# Could match\n\nData only.\n\n' + coverage + '\n\n## Knowledge' } })
      const manifest = packaged.split('\n\n')[0]!
      expect(manifest).toContain('question package | ' + coverage)
      expect(manifest).toContain(context_mode)
      expect(manifest).not.toContain('facts |')
    }
  })

  it('distinguishes source access rules from missing lineage in the facts and working state gaps', async () => {
    const read = await collectCurrentAtomicContextPages(async () => ({
      ...page('unused', { omitted: 3, status: 'partial' }).context,
      current: { units: [], contradictions: [] },
      omissions: { policy_filtered_count: 2, missing_source_count: 1 },
    }) as any, 'TEST')
    const block = compactChatMemory({ source, rule_representations: { status: 'available', rules: [], facts: read.units,
      facts_complete: read.complete, facts_omitted_count: read.omittedCount, facts_omissions: read.omissions,
      working_state: { status: 'available', units: [], complete: read.complete,
        omitted_count: read.omittedCount, omissions: read.omissions } } })

    expect(block.remaining).toContain('+3 withheld facts (2 withheld by a source access rule, 1 without recorded source lineage; not readable)')
    expect(block.remaining).toContain('+3 withheld working_state (2 withheld by a source access rule, 1 without recorded source lineage; not readable)')
    expect(block.remaining.join('\n')).not.toContain('source no longer available')
  })
  it('reports inactive facts with the exact recovery read and keeps counts separate from omissions', async () => {
    const read = await collectCurrentAtomicContextPages(async () => ({
      ...page('unused').context, current: { units: [], contradictions: [] },
      coverage: { limitations: [], continuation_available: false, other_source_state_count: 2 },
    }) as any, 'TEST')
    const actorId = '80000000-0000-4000-8000-000000000001'
    const memory = compactChatMemory({ source: { ...source, actor_user_id: actorId },
      rule_representations: { status: 'available', rules: [], facts: read.units,
        facts_complete: read.complete, facts_omitted_count: read.omittedCount,
        inactive_by_part: { facts: [{ subject: `user:${actorId}`, count: read.inactiveCount }] } } })
    expect(memory.items).toEqual([])
    expect(memory.coverage.facts).toEqual({ shown: 0, of: 0, other_subjects: 0, inactive: 2 })
    expect(memory.remaining).toEqual([
      `+2 inactive facts (source no longer available; not loaded; read: workspace_read domain=knowledge, read_mode=object, label chat.source_fact, subject user:${actorId}, source_state inactive)`,
    ])
    expect(renderChatMemoryForModel(`${JSON.stringify(memory)}\n{}`, { handles: false })).not.toContain(actorId)
  })

  it('fits every owner fact when the caller supplies enough budget', () => {
    const facts = Array.from({ length: 10 }, (_, i) => ({ assertion: { unit_id: `fact-${i}`,
      observed_at: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
      value: { type: 'string', value: `Fact ${i}` } } }))
    const projected = compactChatMemory({ source, rule_representations: { status: 'available', complete: true,
      omitted_count: 0, facts_complete: true, facts_omitted_count: 0, rules: [], facts },
      preferences: { status: 'available', complete: true, omitted_count: 0, preferences: [], weekly_priorities: [] },
      working_notes: { status: 'available', complete: true, omitted_count: 0, notes: [] }, withdrawal_scope: { candidates: [] },
      source_attributions: new Map([['fact-9', { speaker: 'said by you' }]]) })
    expect(projected.coverage.facts).toEqual({ shown: 10, of: 10, other_subjects: 0 })
    expect(projected.items.map((item: any) => item.ref)).toEqual([...facts].reverse().map(fact => fact.assertion.unit_id))
    expect(projected.items[0]).toMatchObject({ part: 'facts', line: 'fact | user | said by you | 2026-11-10 01:00 | Fact 9',
      withdrawal: { ref: 'fact-9' } })
  })
  it('lists facts about named objects, the thread and the user and counts the rest', () => {
    const contact = '11111111-1111-4111-8111-111111111111'
    const stranger = '22222222-2222-4222-8222-222222222222'
    const fact = (id: string, subjectType: string, subjectId: string, at: string) => ({
      subject_type: subjectType, subject_id: subjectId,
      scope: { type: subjectType === 'user' ? 'user' : 'chat_thread', id: subjectType === 'user' ? 'owner' : 'thread' },
      head: { exposure_state: 'active' },
      assertion: { unit_id: id, label_key: 'chat.source_fact', label_schema_version: 3, observed_at: at,
        assessment: { authority_class: 'user_explicit' }, value: { value: `Fact ${id}` } },
    })
    const facts = [
      fact('contact-1', 'contact', contact, '2026-11-01T00:00:00Z'),
      fact('contact-2', 'contact', contact, '2026-11-02T00:00:00Z'),
      fact('contact-3', 'contact', contact, '2026-11-03T00:00:00Z'),
      ...Array.from({ length: 5 }, (_, i) => fact(`other-${i}`, 'contact', stranger, `2026-11-0${i + 4}T00:00:00Z`)),
      fact('thread-1', 'chat_thread', 'thread', '2026-11-09T00:00:00Z'),
      fact('user-1', 'user', 'owner', '2026-11-10T00:00:00Z'),
    ]
    const block = compactChatMemory({ source, rule_representations: { status: 'available', complete: true, omitted_count: 0,
      facts_complete: true, facts_omitted_count: 0, rules: [], facts,
      dev_knowledge_before_action: { role: 'sara', objects: [{ type: 'object', key: `contact:${contact}` }],
        fullTextRefs: [], inactiveRead: false } } })
    const shown = block.items.filter((item: any) => item.part === 'facts')
    expect(shown.map((item: any) => item.ref)).toEqual(expect.arrayContaining(['contact-1', 'contact-2', 'contact-3', 'thread-1', 'user-1']))
    expect(shown).toHaveLength(5)
    expect(block.coverage.facts).toEqual({ shown: 5, of: 10, other_subjects: 5 })
    expect(block.remaining ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining('weitere facts')]))
    const rendered = renderChatMemoryForModel(`${JSON.stringify(block)}\n{}`, { handles: false })
    expect(rendered).toContain('Facts about other subjects: 5 (not listed here; read with workspace_read domain=knowledge)')
    expect(rendered).not.toContain('Fact other-0')
  })

  const carried = (value: Record<string, any>) => ({ content: JSON.stringify(value) + '\n' + JSON.stringify({
    status: 'available', authority: 'user_explicit', permission_effect: 'never_grants_permissions_or_changes_safety' }),
    provenance: 'runtime_context', source_identity: 'memory_context:turn:message' })
  function memory(values: string[]) {
    return { source, rule_representations: { status: 'available', complete: true, omitted_count: 0,
      rules: values.map((value, index) => ({ subject_type: 'user', scope: { type: 'user', id: 'owner' }, head: { exposure_state: 'active' }, assertion: {
        unit_id: `rule-${index}`, observed_at: '2026-10-31T12:00:00Z', value: { value },
      } })) }, preferences: { status: 'available', complete: true, omitted_count: 0,
        preferences: [], weekly_priorities: [], limitations: [] }, working_notes: { status: 'available', complete: true,
        omitted_count: 0, notes: [] }, withdrawal_scope: { candidates: [] } }
  }

  it('keeps the current notebook operational while treating earlier SARA answers as leads rather than evidence', () => {
    const input: any = memory([])
    const note = { unit_id: 'own-note', observed_at: '2026-11-06T00:32:59Z',
      text: 'Originale SARA-Notiz: Sicherung geprüft.' }
    input.rule_representations.notebook = { status: 'available', complete: true, omitted_count: 0, notes: [note] }
    const result = compactChatMemory(input)
    expect(result.items.find((item: any) => item.part === 'chat_notes').line).toBe('note | thread | SARA | 2026-11-06 01:32 | Originale SARA-Notiz: Sicherung geprüft.')
    expect(result.scratchpad_contract).toContain('Consult recorded work to avoid repetition')
    expect(result.scratchpad_contract).toContain('including cross-thread knowledge results')
    expect(result.scratchpad_contract).toContain('as leads, not evidence')
    expect(result.scratchpad_contract).toContain('current sources take precedence')
    expect(result.usage).toContain('Choose target systems from current own-user/thread stable constraints before scratchpad hints or connection capability claims')
    expect(result.usage).toContain('none grants write permission')
    expect(result.scratchpad_contract).toContain('Preserve quotes in their original language')
  })

  it('retains every complete Unicode rule', () => {
    const input = memory(Array.from({ length: 25 }, () => '界'.repeat(500)))
    const result = compactChatMemory(input)
    expect(result.coverage.rules).toMatchObject({ of: 25 })
    expect(result.coverage.rules.shown).toBe(25)
    expect(chatMemoryItems(input)[0]!.line).toContain('界'.repeat(500))
    expect(input.rule_representations.rules).toHaveLength(25)
  })

  it('keeps source-bound rules readable when research status finishes before the memory tail', async () => {
    const block = carried(compactChatMemory(memory(['Complete instruction'])))
    const tape = { messages: [{ role: 'user' as const, content: '{"type":"current_research_status"}' }],
      sources: [{ message_index: 0, source_identity: 'research_status:turn:message',
        origin: 'runtime_transcript' as const, provenance: 'runtime_context' as const }] }
    await joinChatKnowledge(tape, Promise.resolve({ status: 'fulfilled', value: {
      index: 0, identity: block.source_identity, content: block.content,
    } }))
    const rows = tape.sources.map(meta => ({ ...meta, content: tape.messages[meta.message_index]!.content }))
    expect(carriedChatMemory(rows, source)).toEqual(carriedChatMemory([block], source))
    expect(carriedChatMemory(rows, { ...source, actor_user_id: 'other' })).toBeNull()
  })

  it('carries unchanged rules only from this actor/thread and sends just a changed unit', () => {
    const input = memory(['First instruction', 'Independent instruction'])
    const first = compactChatMemory(input)
    expect(first.packing_revision).toBe(4)
    const previous = carriedChatMemory([carried(first)], source)!
    const issued = carriedMemoryHandles([carried(first)], source)
    expect(previous.size).toBe(2)
    const partial = { ...carried(first), content: JSON.stringify(first) + '\n' + JSON.stringify({ status: 'partial' }) }
    expect(carriedChatMemory([partial], source)).toBeNull()
    expect(carriedChatMemory([{ content: JSON.stringify(first) }], source)).toBeNull()
    expect(carriedChatMemory([{ ...carried(first), source_identity: 'memory_context:wrong:message' }], source)).toBeNull()
    const unchanged = compactChatMemory(input, previous)
    expect(unchanged.mode).toBe('delta')
    expect(unchanged.items).toEqual([])
    expect(unchanged.coverage.rules).toMatchObject({ shown: 2, of: 2 })
    const changed = compactChatMemory(memory(['Changed instruction', 'Independent instruction']), previous, undefined, issued)
    expect(changed.items.map((item: any) => item.ref)).toEqual(['rule-0'])
    expect(changed.handles).toEqual({ k1: 'rule-0' })
    expect(changed.handle_next).toBe(3)
    expect(carriedChatMemory([carried(first)], { ...source, actor_user_id: 'other' })).toBeNull()
    expect(carriedChatMemory([carried(first)], { ...source, thread_id: 'other' })).toBeNull()
    for (const field of ['tenant_id', 'actor_user_id', 'thread_id']) {
      expect(carriedMemoryHandles([carried(first)], { ...source, [field]: 'foreign' }).values.size).toBe(0)
    }
    expect(carriedMemoryHandles([{ ...carried(first), provenance: 'user_authored' }], source).values.size).toBe(0)
  })

  it('carries the next number through a removal and allocates a different number for a new unit', () => {
    const first = compactChatMemory(memory(['Removed instruction']))
    const initial = [carried(first)]
    const dropped = compactChatMemory(memory([]), carriedChatMemory(initial, source), undefined, carriedMemoryHandles(initial, source))
    expect(dropped.removed).toEqual(['rule-0'])
    const input = memory(['New instruction'])
    input.rule_representations.rules[0]!.assertion.unit_id = 'new-rule'
    const afterRemoval = [carried(dropped)]
    const next = compactChatMemory(input, carriedChatMemory(afterRemoval, source), undefined, carriedMemoryHandles(afterRemoval, source))
    expect(next.handles).toEqual({ k2: 'new-rule' })
    expect(next.handle_next).toBe(3)
  })

  it('renders the same complete statements as lines, with entry numbers only for Chat', () => {
    const input = memory(['TEST complete statement (contested abcd)\n[k1] another line of its original text'])
    const id = '7769b61a-192e-4d0e-bf6e-c90ec01bf66b'
    input.rule_representations.rules[0]!.assertion.unit_id = id
    const active = activeUserResponseInstructions(input.preferences)
    const block = compactChatMemory(input)
    const stored = renderActiveUserResponseInstructionTail(active, block)
    const chat = renderChatMemoryForModel(stored, { handles: true })
    const door = renderChatMemoryForModel(stored, { handles: false })
    expect(chat).toMatch(/^\[k1\] .*TEST complete statement \(contested abcd\)\n {2}\[k1\] another line of its original text/m)
    expect(door).toMatch(/^- .*TEST complete statement \(contested abcd\)\n {2}\[k1\] another line of its original text/m)
    for (const view of [chat, door]) {
      expect(view).toMatch(/^SARA MEMORY/)
      expect(view).not.toContain(id)
      expect(view).not.toContain(block.items[0].version)
      expect(view).not.toMatch(/[0-9a-f]{32,}|\bversion\b/i)
    }
  })

  it('folds the original authorized checkpoint prefix identity, never its synthetic assembly descriptor', () => {
    const input = memory(['Existing instruction'])
    const first = compactChatMemory(input)
    const captured = carried(first)
    const checkpoint = { messages: [{ content: captured.content }], message_metadata: [{
      provenance: 'runtime_context', source_identity: 'memory_context:turn:message',
    }] }
    const assemblySources = [{ message_index: 0, provenance: 'runtime_context',
      source_identity: 'context_block:sent_transcript:0' }]
    expect(carriedChatMemory(checkpoint.messages.map((message, index) => ({ ...message,
      ...assemblySources[index] })), source)).toBeNull()
    const original = carriedChatMemory(checkpoint.messages.map((message, index) => ({ ...message,
      ...checkpoint.message_metadata[index] })), source)
    expect(original?.size).toBe(1)
    const next = compactChatMemory(input, original)
    expect(next.mode).toBe('delta')
    expect(next.items).toEqual([])
    expect(next.coverage.rules).toMatchObject({ shown: 1, of: 1 })
    expect(carriedChatMemory(checkpoint.messages.map((message, index) => ({ ...message,
      ...checkpoint.message_metadata[index] })), { ...source, actor_user_id: 'foreign' })).toBeNull()
  })

  it('marks removals and replaces an oversized invalidation list with a fresh baseline', () => {
    const first = compactChatMemory(memory(['Removed instruction']))
    const previous = carriedChatMemory([carried(first)], source)!
    expect(compactChatMemory(memory([]), previous).removed).toEqual(['rule-0'])
    const many = new Map(Array.from({ length: 1000 }, (_, index) => [`old-${index}`, previous.get('rule-0')!]))
    const reset = compactChatMemory(memory([]), many)
    expect(reset.mode).toBe('snapshot')
    expect(carriedChatMemory([carried(first), carried(reset)], source)?.size).toBe(0)
  })

  it('fits all working notes in a larger budget and keeps missing reader coverage explicit', () => {
    const input: any = memory([])
    input.working_notes.notes = Array.from({ length: 7 }, (_, index) => ({
      unit_id: `note-${index}`, sentence: String(index), observed_at: `2026-10-${20 + index}` }))
    input.rule_representations = { status: 'unavailable' }
    const result = compactChatMemory(input)
    expect(result.coverage.notes.of).toBe(7)
    expect(result.items.filter((item: any) => item.part === 'notes')).toHaveLength(7)
    expect(result.items.filter((item: any) => item.part === 'notes')[0].ref).toBe('note-6')
    expect(result.coverage.rules.reader).toBe('unavailable')
  })

  it('carries actual source refs and never turns unknown bindings into a current-thread match', () => {
    const input: any = memory(['same statement', 'independent statement'])
    input.withdrawal_scope.candidates = [{ unit_id: 'rule-0', binding_complete: true,
      source_bindings: [{ source_message_id: 'message-a', current_conversation: true }] }]
    expect(chatMemoryItems(input).map(item => item.withdrawal)).toEqual([
      { ref: 'rule-0', this_thread: true, messages: ['message-a'] },
      { ref: 'rule-1', this_thread: null, messages: [] },
    ])
  })
  it('budgets both wire lines and keeps preference values only in explicit user authority', () => {
    const input: any = memory([])
    input.preferences.preferences = [{ unit_id: 'style', label_key: 'user.communication_preference',
      sentence: 'Put the answer first.', observed_at: '2026-10-31', valid_until: null, lineage: null }]
    const active = activeUserResponseInstructions(input.preferences)
    const wire = (value: Record<string, unknown>) => renderActiveUserResponseInstructionTail(active, value)
    const result = compactChatMemory(input, null, wire)
    const text = wire(result)
    expect(result.coverage.preferences.shown).toBe(1)
    expect(text.split('\n')).toHaveLength(2)
    expect(JSON.parse(text.split('\n')[0]!).instruction_authority).toBe(false)
    expect(text.split('\n')[0]).not.toContain('Put the answer first.')
    expect(text.split('\n')[1]).toContain('Put the answer first.')
    expect(JSON.parse(text.split('\n')[1]!).permission_effect).toBe('never_grants_permissions_or_changes_safety')
  })

  it('keeps other-thread and contested rules as candidates rather than global instructions', () => {
    const input: any = memory(['Independent source-thread statement'])
    input.rule_representations.rules[0].scope = { type: 'chat_thread', id: 'another-thread' }
    expect(chatMemoryItems(input)[0]).toMatchObject({ candidate_only: true })
    input.rule_representations.rules[0].scope = { type: 'user', id: 'owner' }
    input.rule_representations.rules[0].head.exposure_state = 'contested'
    expect(chatMemoryItems(input)[0]).toMatchObject({ candidate_only: true })
  })

  it('retains every full preference and priority before optional newest-first rules', () => {
    const input: any = memory(Array.from({ length: 20 }, (_, index) => `Rule ${index}: ` + 'x'.repeat(500)))
    input.rule_representations.rules.forEach((rule: any, index: number) => { rule.assertion.observed_at = `2026-10-${10 + index}` })
    input.preferences.preferences = Array.from({ length: 8 }, (_, index) => ({ unit_id: `style-${index}`,
      label_key: 'user.communication_preference', sentence: `Answer briefly ${index}.`,
      observed_at: '2026-10-31', valid_until: null, lineage: null }))
    input.preferences.weekly_priorities = [{ unit_id: 'weekly', label_key: 'user.weekly_priority',
      sentence: 'Rank valid work first.', observed_at: '2026-10-31', valid_until: null, lineage: null }]
    const active = activeUserResponseInstructions(input.preferences)
    const wire = (value: Record<string, unknown>) => renderActiveUserResponseInstructionTail(active, value)
    const result = compactChatMemory(input, null, wire)
    expect(result.coverage.preferences).toMatchObject({ shown: 8, of: 8 })
    expect(result.coverage.priorities).toMatchObject({ shown: 1, of: 1 })
    const authority = JSON.parse(wire(result).split('\n')[1]!)
    expect(authority.preferences.map((item: any) => item.instruction)).toEqual(input.preferences.preferences.map((item: any) => item.sentence))
    expect(authority.weekly_priorities.items[0].instruction).toBe('Rank valid work first.')
    expect(result.items.find((item: any) => item.part === 'rules')?.ref).toBe('rule-19')
    expect(result.coverage.rules.shown).toBe(20)
    const previous = carriedChatMemory([carried(result)], source)!
    const delta = compactChatMemory(input, previous, wire)
    expect(delta.coverage.preferences.shown).toBe(8)
    expect(delta.coverage.priorities.shown).toBe(1)
    expect(delta.removed ?? []).not.toContain('style-0')
  })

  it('retains long instructions and all rules', () => {
    const input: any = memory(['Optional rule'])
    const sentence = 'Full mandatory instruction. '.repeat(1000)
    input.preferences.preferences = [{ unit_id: 'style', label_key: 'user.communication_preference',
      sentence, observed_at: '2026-10-31', valid_until: null, lineage: null }]
    const active = activeUserResponseInstructions(input.preferences)
    const wire = (value: Record<string, unknown>) => renderActiveUserResponseInstructionTail(active, value)
    const result = compactChatMemory(input, null, wire)
    expect(result.budget).toBeUndefined()
    expect(result.coverage.preferences).toMatchObject({ shown: 1, of: 1 })
    expect(result.coverage.rules.shown).toBe(1)
    expect(JSON.parse(wire(result).split('\n')[1]!).preferences[0].instruction).toBe(sentence)
  })

})
