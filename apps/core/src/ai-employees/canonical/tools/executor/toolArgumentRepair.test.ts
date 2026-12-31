import { DummyDriver, Kysely, PostgresDialect } from 'kysely'
import { DEFAULT_PAGE_SIZE } from '../../../../db/paging'
import { sealReadCursor, readCursorBinding, openReadCursor } from '../../../../services/read-adapters/ReadAdapter'
import type { CanonicalAgentExecutorInput, Db } from './shared'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { normalizeToolArguments } from '../../../../ai-runtime/tools/ToolCallNormalizer'
import { issuedEmailContinuationArguments } from './toolArgumentRepair'

describe('deterministic tool input repair', () => {
  it('never invents or swaps the explicit knowledge_remember classification from prose', async () => {
    const { canonicalAgentToolSchemas } = await import('../schemas')
    const schema = canonicalAgentToolSchemas.knowledge_remember
    const missing = { statement: 'Wir arbeiten nie sonntags.', quote: 'Wir arbeiten nie sonntags.' }
    const mismatched = { ...missing, category: 'constraint', label_key: 'chat.source_fact' }
    for (const payload of [missing, mismatched]) {
      const normalized = normalizeToolArguments('knowledge_remember', payload, schema, [])
      expect(normalized).toEqual(payload)
      expect(schema.safeParse(normalized).success).toBe(false)
    }
  })
})

describe('5.46 issued email continuation authority', () => {
  const scope = { tenantId: 'tenant-owner', actorId: 'user-owner' }
  const original = { domain: 'email', answer_contract: 'list', question: 'Was ist bei Nora offen?',
    participants: [{ name: 'Nora', role: 'any' }], status_message: 'Lesen' }
  function fixture(result: unknown, token?: string, overrides: Partial<CanonicalAgentExecutorInput> = {}, rowArguments: unknown = original,
    earlierMatches = 0) {
    const issued = token ?? sealReadCursor({ scope, adapter: 'email', shape: 'email.byte_page',
      binding: readCursorBinding(original), position: { offset: 18 } })
    const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const dialect = new PostgresDialect({ pool: {} as never })
    const driver = new DummyDriver()
    // Only the last candidate is a structured issuance. Earlier hits merely quote the token.
    const candidates = Array.from({ length: earlierMatches + 1 }, (_, index) => {
      const id = 'step-' + String(index).padStart(6, '0')
      return { __repo_id: id, __sara_keyset_cursor: JSON.stringify([id]) }
    })
    const db = new Kysely({ dialect: { ...dialect, createAdapter: () => dialect.createAdapter(),
      createIntrospector: database => dialect.createIntrospector(database), createQueryCompiler: () => dialect.createQueryCompiler(),
      createDriver: () => ({ ...driver, init: () => driver.init(), destroy: () => driver.destroy(),
        acquireConnection: async () => ({ executeQuery: async (query: { sql: string; parameters: readonly unknown[] }) => {
          queries.push(query)
          if (query.sql.includes('__sara_keyset_cursor')) {
            const after = candidates.findIndex(row => query.parameters.includes(row.__repo_id))
            return { rows: candidates.slice(after + 1, after + 1 + Number(query.parameters.at(-1))) }
          }
          return { rows: candidates.filter(row => query.parameters.includes(row.__repo_id)).map(row => ({
            ...row, normalized_input_json: rowArguments, input_json: rowArguments,
            result_json: row !== candidates.at(-1) ? { text: issued } : typeof result === 'function' ? result(issued) : result,
          })) }
        }, streamQuery: async function* () {} }), releaseConnection: async () => {},
        beginTransaction: async () => {}, commitTransaction: async () => {}, rollbackTransaction: async () => {},
      }) } }) as Db
    // The session repository uses the supplied database only inside a transaction.
    Object.defineProperty(db, 'isTransaction', { value: true })
    const input = { tenantId: scope.tenantId, userId: scope.actorId, toolName: 'workspace_read',
      payload: { domain: 'email', email_cursor: issued, status_message: 'Weiter' },
      runtime: { readSurface: 'chat', runId: 'run-owner', sessionId: 'session-owner', chatThreadId: 'thread-owner' },
      ...overrides } as CanonicalAgentExecutorInput
    return { db, input, queries, token: issued }
  }
  const receipt = (token: string) => ({ tool_result: JSON.stringify({ schema: 'canonical_agent_tool_result_partial.v1',
    continuation: { supported: true, token }, coverage: { has_more: true } }) })
  it('uses the exact structured issued token with tenant/session/thread/actor checks and no history cap', async () => {
    const current = fixture(receipt, undefined, {}, original, DEFAULT_PAGE_SIZE)
    try {
      expect(await issuedEmailContinuationArguments(current.input, current.db)).toEqual({ token: current.token, arguments: [original] })
      expect(current.queries).toHaveLength(4)
      for (const query of current.queries) {
        expect(query.sql).toContain('requested_by_user_id')
        expect(query.sql).toContain('history_turn')
        if (!query.sql.includes('__sara_keyset_cursor')) expect(query.sql.toLowerCase()).not.toMatch(/\blimit\b/)
        for (const value of [scope.tenantId, scope.actorId, 'session-owner', 'thread-owner', current.token])
          expect(query.parameters).toContain(value)
      }
    } finally { await current.db.destroy() }
  })
  it('reuses the existing translator for a structured literal-query issuance before native continuation repair', async () => {
    const query = { operation: 'data.query', domain: 'email', entity: 'email',
      filter: [{ field: 'text', comparison: 'text', value: 'TEST literal' }], page: { size: 10 } }
    const native = { domain: 'email', answer_contract: 'list', topic_terms: ['TEST literal'], read_mode: 'list', count: 10 }
    const current = fixture((token: string) => ({ tool_result: JSON.stringify({
      read_adapter_meta: { continuation: { supported: true, token } } }) }), undefined, {}, query)
    try {
      const receipt = await issuedEmailContinuationArguments(current.input, current.db)
      expect(receipt).toEqual({ token: current.token, arguments: [native], literalQuery: true })
      const { workspaceReadSingleSchema } = await import('../schemas')
      const repairs: Array<{kind: string; detail: string}> = []
      const input = { ...native, email_cursor: current.token, question: 'Same user request as context' }
      expect(normalizeToolArguments('workspace_read', input, workspaceReadSingleSchema, repairs, [],
        { readOnly: true, issuedEmailContinuation: receipt })).toEqual({ ...native, email_cursor: current.token })
      expect(repairs.map(r => r.kind)).toEqual(['email_cursor_literal_query_context'])
    } finally { await current.db.destroy() }
  })
  it('does not treat an exact cursor string inside mail/source text as issuance', async () => {
    const current = fixture((token: string) => ({ tool_result: JSON.stringify({ result: { records: [{ text: token }] } }) }))
    try { expect(await issuedEmailContinuationArguments(current.input, current.db)).toBeUndefined() }
    finally { await current.db.destroy() }
  })
  it('accepts a retained email position only with the matching issued receipt, even two hours later', async () => {
    const token = sealReadCursor({ scope, adapter: 'email', shape: 'email.byte_page', binding: readCursorBinding(original),
      position: {}, now: Date.now() - 3_600_000 * 2 })
    for (const [result, expected] of [[receipt, { token, arguments: [original] }], [{ text: token }, undefined]] as const) {
      const current = fixture(result, token)
      try { expect(await issuedEmailContinuationArguments(current.input, current.db)).toEqual(expected) }
      finally { await current.db.destroy() }
    }
  })
  it.each(['tenant', 'actor', 'tampered'] as const)('rejects %s cursor before reading any receipt', async kind => {
    const token = sealReadCursor({ scope, adapter: 'email', shape: 'email.byte_page', binding: readCursorBinding(original),
      position: {} })
    const current = fixture(receipt, kind === 'tampered' ? token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A') : token,
      kind === 'tenant' ? { tenantId: 'foreign-tenant' } : kind === 'actor' ? { userId: 'foreign-actor' } : {})
    try {
      expect(await issuedEmailContinuationArguments(current.input, current.db)).toBeUndefined()
      expect(current.queries).toEqual([])
    } finally { await current.db.destroy() }
  })
  it('leaves explicit selector contradictions for the unchanged backend binding rejection', async () => {
    const current = fixture(receipt)
    try {
      const issuedEmailContinuation = await issuedEmailContinuationArguments(current.input, current.db)
      const schema = z.object({ domain: z.literal('email'), answer_contract: z.literal('list'), question: z.string(),
        participants: z.array(z.object({ name: z.string(), role: z.string() })), email_cursor: z.string().optional(),
        status_message: z.string() })
      const payload = normalizeToolArguments('workspace_read', { ...(current.input.payload as object), question: 'Changed question' },
        schema, [], [], { readOnly: true, issuedEmailContinuation }) as typeof original
      expect(payload.question).toBe('Changed question')
      expect(() => openReadCursor({ scope, adapter: 'email', shape: 'email.byte_page',
        binding: readCursorBinding(payload), token: current.token, field: 'email_cursor' })).toThrow(/different question/)
    } finally { await current.db.destroy() }
  })
})
