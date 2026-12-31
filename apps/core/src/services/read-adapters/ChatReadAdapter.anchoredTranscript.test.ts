import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import {
  CHAT_READ_LIMITS,
  type ChatTranscriptMessage,
} from '../retrieval/ChatReadGatewayService'
import { createDefaultReadAdapterRegistry } from './ReadAdapterRegistry'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'
const threadId = '20000000-0000-4000-8000-000000000001'
const pageSize = CHAT_READ_LIMITS.MAX_TRANSCRIPT_MESSAGES
const halfPage = Math.floor(pageSize / 2)
const anchorIndex = pageSize + 3
const longMessageIndex = anchorIndex - 1
const longContent = 'Long test message. '.repeat(750)
const messages = Array.from({ length: anchorIndex + pageSize }, (_, index) => {
  const created_at = new Date(Date.UTC(2026, 11, 3, 10, index))
  return {
    id: `30000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    role: 'user',
    content: index === longMessageIndex ? longContent : `Test message ${index + 1}`,
    created_at,
    cursor_at: created_at.toISOString(),
  }
})
const refAt = (index: number) => `chat_message:${messages[index]!.id}`

function transcriptFixture() {
  const driver = new DummyDriver()
  const source = { revision: '1', withheldMessageId: null as string | null }
  const thread = {
    id: threadId, title: 'TEST 2.69 S22 transcript', is_archived: false, current_mode: 'standard',
    created_at: messages[0]!.created_at, updated_at: messages.at(-1)!.created_at,
    context_type: 'none', context_id: null,
  }
  driver.acquireConnection = async () => ({
    async executeQuery({ sql, parameters }: CompiledQuery) {
      if (sql.includes('t.transcript_revision::text AS transcript_revision')) {
        expect(parameters).toContain(tenantId)
        const ownsThread = parameters.includes(userId)
        return { rows: ownsThread ? [{ ...thread, transcript_revision: source.revision }] : [] }
      }
      if (sql.includes('SELECT m.id, m.role,')) {
        if (sql.includes('AND m.id =')) {
          expect(sql).toContain('withheld.no_ai_usage')
          return { rows: messages.filter(row => parameters.includes(row.id) && row.id !== source.withheldMessageId) }
        }
        const limit = parameters.at(-1) as number
        if (sql.includes('SELECT preceding.created_at')) {
          const anchor = messages.findIndex(row => parameters.includes(row.id))
          expect(anchor).toBeGreaterThanOrEqual(0)
          const precedingLimit = parameters.at(-2) as number
          const start = Math.max(0, anchor - precedingLimit + 1)
          return { rows: messages.slice(start, start + limit) }
        }
        expect(sql).toMatch(/\(m\.created_at, m\.id\) > /u)
        const after = parameters.at(-2)
        const position = messages.findIndex(row => row.id === after)
        expect(position).toBeGreaterThanOrEqual(0)
        expect(parameters.at(-3)).toBe(messages[position]!.cursor_at)
        return { rows: messages.slice(position + 1, position + 1 + limit) }
      }
      if (sql.includes('AS conversation_count')) return { rows: [{ conversation_count: messages.length }] }
      return { rows: [] }
    },
    async *streamQuery() {
      throw new Error('Transcript reads do not stream rows.')
    },
  } as Awaited<ReturnType<DummyDriver['acquireConnection']>>)
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, source }
}

describe('workspace_read anchored chat transcripts', () => {
  it.each(['fact', 'list'] as const)('continues a %s page with the same message anchor', async (answerContract) => {
    const { db, source } = transcriptFixture()
    try {
      const { chat } = createDefaultReadAdapterRegistry(db)
      const request = {
        domain: 'chat', readMode: 'transcript', recordRef: refAt(anchorIndex),
        tenantId, userId, answerContract, count: pageSize,
      } as const
      const first = await chat.read(request)
      const firstMessages = first.records[0]!.messages as ChatTranscriptMessage[]
      const start = anchorIndex - halfPage
      const next = start + pageSize
      expect(firstMessages.map(message => message.ref)).toEqual(messages.slice(start, next).map(row => `chat_message:${row.id}`))
      expect(first.meta.coverage).toMatchObject({ has_more: true, predicate_exhausted: false })
      const pageToken = first.meta.continuation.token!
      expect(pageToken).toBeTruthy()
      const second = await chat.read({ ...request, continuationToken: pageToken })
      expect((second.records[0]!.messages as ChatTranscriptMessage[]).map(message => message.ref))
        .toEqual(messages.slice(next).map(row => `chat_message:${row.id}`))
      expect(second.meta.coverage).toMatchObject({ has_more: false, negative_claims_allowed: false })
      expect(second.meta.continuation.token).toBeNull()

      // The Broker follows these message tokens automatically using the same anchor.
      const contentToken = firstMessages.find(message => message.ref === refAt(longMessageIndex))!.content_token!
      expect(contentToken).toBeTruthy()
      let recovered = ''
      let continuationToken: string | null = contentToken
      while (continuationToken) {
        const body = await chat.read({ ...request, continuationToken })
        const [message] = body.records[0]!.messages as ChatTranscriptMessage[]
        expect(message!.ref).toBe(refAt(longMessageIndex))
        expect(message!.chunk_start).toBe(recovered.length)
        expect(message!.content.length).toBeGreaterThan(0)
        recovered += message!.content
        continuationToken = body.meta.continuation.token
        if (continuationToken) expect(recovered.length).toBeLessThan(longContent.length)
      }
      expect(recovered).toBe(longContent)

      for (const token of [pageToken, contentToken]) {
        await expect(chat.read({ ...request, recordRef: refAt(anchorIndex + 1), continuationToken: token }))
          .rejects.toMatchObject({ code: 'stale_cursor', reason: 'query_mismatch' })
      }
      await expect(chat.read({
        ...request, userId: '10000000-0000-4000-8000-000000000002', continuationToken: pageToken,
      })).rejects.toMatchObject({ code: 'not_found' })
      source.withheldMessageId = messages[longMessageIndex]!.id
      await expect(chat.read({ ...request, continuationToken: contentToken })).rejects.toMatchObject({ code: 'not_found' })
      source.revision = '2'
      const resumed = await chat.read({ ...request, continuationToken: pageToken })
      expect(resumed.records).toEqual([expect.objectContaining({ messages: second.records[0]!.messages })])
      expect(resumed.meta.limitations.join(' ')).toContain('changed since the earlier page')
    } finally {
      await db.destroy()
    }
  })
})
