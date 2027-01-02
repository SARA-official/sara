import { deliveredMailKey } from '../read-adapters/EmailReadCursor'
import { createHash } from 'node:crypto'
import {
  type CompiledQuery,
  type Dialect,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { sql } from 'kysely'
import { RequestConnectionProvider, withDatabaseConnectionScope } from '../../config/database-connection-scope'
import { ScopedQueryExecutor, withDatabaseTransactionReservations } from '../../config/database-query-access'
import type { Database } from '../../config/database'
import { ChatReadAdapter } from '../read-adapters/ChatReadAdapter'
import {
  encodeReadCursor,
  encodeReadOffsetCursor,
  readCursorBinding,
  READ_CURSOR_TTL_MS,
} from '../read-adapters/ReadAdapter'
import {
  CHAT_READ_LIMITS,
  TEST_MATERIAL_NOTE,
  ChatReadGatewayService,
  chatThreadNotFoundMessage,
  decodeChatTranscriptContinuation,
  encodeChatTranscriptContinuation,
  parseChatThreadRecordRef,
  parseChatTranscriptRecordRef,
} from './ChatReadGatewayService'
import { chatQuestionWordsAsOr, PreparedRetrievalBranchProvider } from './RetrievalGatewayService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const OWNER = '10000000-0000-4000-8000-000000000001'
const OTHER_OWNER = '10000000-0000-4000-8000-000000000002'
const THREAD = '33333333-3333-4333-8333-333333333333'
const OTHER_THREAD = '44444444-4444-4444-8444-444444444444'
const MESSAGE = '55555555-5555-4555-8555-555555555555'
const SENDER_CUTOFF_KEY = 'chat.sender_required_after'
const DELEGATE_SPEAKER_NOTE = "Test message an agent sent on the owner's behalf under the owner's login; not said by the owner."

/**
 * A Kysely over a driver that records every statement and answers from a queue.
 *
 * The same harness the email and contact gateways' tests use, for the same reason: the interesting
 * assertions here are about the SQL that was issued — specifically about a predicate that MUST be
 * present on every statement — and a mock that only returns rows cannot see it.
 */
function recordingDb(responses: Array<{ rows: unknown[] }> = [], senderCutoff?: string) {
  const queries: CompiledQuery[] = []
  const queue = [...responses]
  const transactions: unknown[] = []
  const driver = new DummyDriver()
  driver.beginTransaction = async (...settings: unknown[]) => { transactions.push(settings[1]) }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('set_config')) return { rows: [] }
        if (query.parameters.includes(SENDER_CUTOFF_KEY)) {
          return { rows: senderCutoff ? [{ value: senderCutoff }] : [] }
        }
        return queue.shift() ?? { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by chat reads')
      },
    }) as never

  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
    transactions,
  }
}

/** Head, page and census describe one revision: one server-enforced read-only snapshot, no lock. */
const ONE_SNAPSHOT = [{ isolationLevel: 'repeatable read', accessMode: 'read only' }]

function threadRow(
  input: {
    id?: string
    title?: string | null
    context_type?: string | null
    transcript_revision?: string
  } = {}
) {
  return {
    id: input.id ?? THREAD,
    title: input.title === undefined ? 'Angebot Wirtschaftsverband' : input.title,
    created_at: new Date('2026-08-20T09:00:00.000Z'),
    updated_at: new Date('2026-08-27T09:00:00.000Z'),
    current_mode: 'standard',
    is_archived: false,
    context_type: input.context_type === undefined ? 'none' : input.context_type,
    context_id: null,
    transcript_revision: input.transcript_revision ?? '1',
  }
}

function messageRow(input: { id?: string; role?: string; content?: string; minute?: number }) {
  return {
    id: input.id ?? MESSAGE,
    role: input.role ?? 'user',
    content: input.content ?? 'Was haben wir gestern besprochen?',
    created_at: new Date(`2026-08-27T09:0${input.minute ?? 0}:00.000Z`),
  }
}

function censusRow(input: {
  conversation?: number
  system?: number
  superseded?: number
  chrome?: number
}) {
  return {
    conversation_count: String(input.conversation ?? 1),
    system_count: String(input.system ?? 0),
    superseded_count: String(input.superseded ?? 0),
    runtime_chrome_count: String(input.chrome ?? 0),
  }
}

function exactContentToken(input: {
  messageId?: string
  content: string
  offset: number
  revision?: string
  now?: number
}) {
  const messageId = input.messageId ?? MESSAGE
  const hash = createHash('sha256').update(input.content, 'utf8').digest('hex')
  const inner = encodeReadOffsetCursor({
    scope: { tenantId: TENANT, actorId: OWNER },
    adapter: 'chat',
    shape: 'chat.transcript.message-content',
    revision: input.revision ?? '1',
    binding: readCursorBinding({
      kind: 'message-content',
      threadId: THREAD,
      messageId,
      contentHash: hash,
    }),
    position: { offset: 0, character: input.offset },
    now: input.now,
  })
  return `m1.${messageId}.${hash}.${inner}`
}

function threadStatements(queries: CompiledQuery[]): CompiledQuery[] {
  return queries.filter((query) => query.sql.includes('public.chat_threads'))
}

function messageStatements(queries: CompiledQuery[]): CompiledQuery[] {
  return queries.filter((query) =>
    query.sql.includes('public.chat_messages') && !query.sql.includes('public.chat_threads'))
}

describe('parseChatThreadRecordRef', () => {
  it('resolves a configured Chat link to the same reference and rejects ambiguous or foreign hosts', () => {
    vi.stubEnv('PUBLIC_URL', 'https://demo.hosted-sara.example')
    vi.stubEnv('APP_PUBLIC_URL', '')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
    vi.stubEnv('CORS_ORIGIN', 'https://demo.hosted-sara.example')
    try {
      expect(parseChatThreadRecordRef(`https://demo.hosted-sara.example/chat?conversation=${THREAD.toUpperCase()}`)).toBe(THREAD)
      const link = `https://demo.hosted-sara.example/chat?conversation=${THREAD}`
      expect(parseChatTranscriptRecordRef(link)).toEqual({ threadId: THREAD })
      expect(parseChatTranscriptRecordRef(`${link}&message=${MESSAGE}`)).toEqual({ threadId: THREAD, messageId: MESSAGE })
      for (const invalid of ['', 'not-a-uuid', `${MESSAGE}&message=${MESSAGE}`])
        expect(() => parseChatTranscriptRecordRef(`${link}&message=${invalid}`)).toThrow(/record_ref/u)
      expect(() => parseChatTranscriptRecordRef(`https://example.com/chat?conversation=${THREAD}&message=${MESSAGE}`)).toThrow(/record_ref/u)
      for (const url of [`https://example.com/chat?conversation=${THREAD}`,
        `https://demo.hosted-sara.example/chat?conversation=${THREAD}&conversation=${THREAD}`,
        'https://demo.hosted-sara.example/chat?conversation=not-a-uuid'])
        expect(() => parseChatThreadRecordRef(url)).toThrow(/record_ref/u)
    } finally { vi.unstubAllEnvs() }
  })

  it('accepts the reference form this domain emits, and a bare uuid', () => {
    expect(parseChatThreadRecordRef(`chat_thread:${THREAD}`)).toBe(THREAD)
    expect(parseChatThreadRecordRef(THREAD)).toBe(THREAD)
    expect(parseChatThreadRecordRef(`chat_thread:${THREAD.toUpperCase()}`)).toBe(THREAD)
  })

  it('refuses a reference that would silently resolve to nothing', () => {
    expect(() => parseChatThreadRecordRef('chat_thread:not-a-uuid')).toThrow(/record_ref/u)
    expect(() => parseChatThreadRecordRef(`person:${THREAD}`)).toThrow(/record_ref/u)
    expect(() => parseChatThreadRecordRef('')).toThrow(/record_ref/u)
  })
})

describe('chat transcript continuation tokens', () => {
  it('round-trips the conversation it was minted on together with the keyset position', () => {
    // The source is PostgreSQL int8: this value must remain an exact decimal string beyond JS's
    // safe integer range rather than being parsed through Number.
    const revision = '9223372036854775807'
    const token = encodeChatTranscriptContinuation({
      tenantId: TENANT,
      actorId: OWNER,
      threadId: THREAD,
      revision,
      createdAt: '2026-08-27T09:00:00.000Z',
      messageId: MESSAGE,
    })

    expect(
      decodeChatTranscriptContinuation(token, {
        tenantId: TENANT,
        actorId: OWNER,
        threadId: THREAD,
        revision,
      })
    ).toEqual({
      threadId: THREAD,
      after: { createdAt: '2026-08-27T09:00:00.000Z', messageId: MESSAGE },
    })
  })

  it('recognizes old unsigned tokens as a typed restart after authorization', () => {
    const oldToken = Buffer.from(
      JSON.stringify({ v: 2, thread: THREAD, message: MESSAGE, hash: 'a'.repeat(64), offset: 1 })
    ).toString('base64url')
    expect(() =>
      decodeChatTranscriptContinuation(oldToken, {
        tenantId: TENANT,
        actorId: OWNER,
        threadId: THREAD,
        revision: '1',
      })
    ).toThrow(/older unauthenticated chat transcript token/u)
  })

  it('refuses malformed or unissued tokens rather than guessing at them', () => {
    for (const token of [
      'plain-text',
      Buffer.from('not json').toString('base64url'),
      Buffer.from(JSON.stringify({ v: 2, thread: THREAD })).toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 1, thread: 'nope', after_at: '2026-08-27', after_id: MESSAGE })
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 1, thread: THREAD, after_at: 'not-a-date', after_id: MESSAGE })
      ).toString('base64url'),
    ]) {
      expect(() =>
        decodeChatTranscriptContinuation(token, {
          tenantId: TENANT,
          actorId: OWNER,
          threadId: THREAD,
          revision: '1',
        })
      ).toThrow()
    }
  })
})

describe('chat transcript continuation verification after current authorization', () => {
  it('rejects altered, foreign-scope, and other-thread keysets before any message query', async () => {
    const context = {
      tenantId: TENANT,
      actorId: OWNER,
      threadId: THREAD,
      revision: '1',
      createdAt: '2026-08-27T09:00:00.000Z',
      messageId: MESSAGE,
    }
    const issued = encodeChatTranscriptContinuation(context)
    const [version, body, signature] = issued.split('.')
    const editedBody = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as {
      p: { at: string }
    }
    editedBody.p.at = '2099-12-31T00:00:00.000Z'
    const altered = `${version}.${Buffer.from(JSON.stringify(editedBody)).toString('base64url')}.${signature}`
    const foreignTenant = encodeChatTranscriptContinuation({
      ...context,
      tenantId: '00000000-0000-4000-8000-000000000002',
    })
    const foreignActor = encodeChatTranscriptContinuation({ ...context, actorId: OTHER_OWNER })
    const otherThread = encodeChatTranscriptContinuation({ ...context, threadId: OTHER_THREAD })

    for (const [token, reason] of [
      [altered, 'unverified'],
      [foreignTenant, 'unverified'],
      [foreignActor, 'unverified'],
      [otherThread, 'query_mismatch'],
    ] as const) {
      const { db, queries } = recordingDb([{ rows: [threadRow()] }])
      try {
        await expect(
          new ChatReadGatewayService(db).transcript({
            tenantId: TENANT,
            ownerUserId: OWNER,
            threadId: THREAD,
            continuationToken: token,
          })
        ).rejects.toMatchObject({ name: 'ReadCursorStaleError', reason })
        expect(threadStatements(queries)).toHaveLength(1)
        expect(messageStatements(queries)).toHaveLength(0)
      } finally {
        await db.destroy()
      }
    }
  })

  it('continues the transcript and unchanged long text after an append while disclosing possible earlier edits', async () => {
    const input = { tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD }
    const token = encodeChatTranscriptContinuation({ tenantId: TENANT, actorId: OWNER, threadId: THREAD,
      revision: '1', messageId: MESSAGE, createdAt: '2026-08-27T09:00:00.000Z' })
    const original = 'y'.repeat(12_010)
    const appended = messageRow({ id: '55555555-5555-4555-8555-555555555556', minute: 1 })
    const head = { rows: [threadRow({ transcript_revision: '2' })] }
    const { db, queries } = recordingDb([head, { rows: [appended] }, { rows: [] }, { rows: [censusRow({ conversation: 2 })] },
      head, { rows: [messageRow({ content: original })] }, { rows: [] }, { rows: [censusRow({ conversation: 2 })] }])
    try {
      const gateway = new ChatReadGatewayService(db)
      const rest = await gateway.transcript({ ...input, continuationToken: token })
      expect(messageStatements(queries)[0]!.parameters).toContain(MESSAGE)
      expect(rest.threads[0]!.messages.map(row => row.ref)).toEqual(['chat_message:' + appended.id])
      expect(rest.coverage).toMatchObject({ negative_claims_allowed: false, predicate_exhausted: false })
      const chunk = await gateway.transcript({ ...input, continuationToken: exactContentToken({ content: original, offset: 12_000 }) })
      expect(chunk.threads[0]!.messages[0]!.content).toBe(original.slice(12_000))
      for (const page of [rest, chunk]) expect(page.limitations.join(' ')).toMatch(/changed since the earlier page.*added, edited or removed.*from the start/)
    } finally { await db.destroy() }
  })

  it('continues an old keyset after current authorization', async () => {
    vi.useFakeTimers()
    try {
      const issuedAt = Date.UTC(2026, 7, 27, 9)
      vi.setSystemTime(issuedAt)
      const token = encodeChatTranscriptContinuation({
        tenantId: TENANT,
        actorId: OWNER,
        threadId: THREAD,
        revision: '1',
        createdAt: '2026-08-27T09:00:00.000Z',
        messageId: MESSAGE,
      })
      vi.setSystemTime(issuedAt + READ_CURSOR_TTL_MS)
      const { db, queries } = recordingDb([{ rows: [threadRow()] }, { rows: [messageRow({})] }, { rows: [censusRow({ conversation: 1 })] }])
      try {
        const result = await new ChatReadGatewayService(db).transcript({
          tenantId: TENANT,
          ownerUserId: OWNER,
          threadId: THREAD,
          continuationToken: token,
        })
        expect(result.status).toBe('success')
        expect(messageStatements(queries)[0]!.parameters).toContain(MESSAGE)
      } finally {
        await db.destroy()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ChatReadGatewayService statement hygiene', () => {
  it('sets the configured statement budget and the custom plan mode before it reads anything', async () => {
    const { db, queries } = recordingDb()
    vi.stubEnv('CHAT_READ_STATEMENT_TIMEOUT_MS', '12000')

    try {
      await new ChatReadGatewayService(db).threadRecency({ tenantId: TENANT, ownerUserId: OWNER })
      const settings = queries.find((query) => query.sql.includes('set_config'))
      expect(settings, 'no transaction settings statement was issued').toBeDefined()
      expect(settings!.parameters).toContain('12000')
      expect(settings!.sql).toContain('force_custom_plan')
      // First, or the plan it fixes has already been chosen for the statement that matters.
      expect(queries.indexOf(settings!)).toBe(0)
    } finally {
      await db.destroy()
      vi.unstubAllEnvs()
    }
  })

  /**
   * The pinned privacy property, at the level where it is actually enforced.
   *
   * `chat_messages` has no tenant column and no owner column. The tenant AND the actor gate both
   * live on `chat_threads`, and three distinct owners share the measured tenant — so a
   * `chat_threads` statement without `owner_user_id` reads another person's private conversations
   * and returns them looking exactly like the requesting user's own.
   */
  it('gates every chat_threads statement on tenant AND owner AND private visibility', async () => {
    const { db, queries } = recordingDb([
      { rows: [{scanned: 1, remaining: 1}] },
      { rows: [{ ...threadRow(), message_count: 6 }] },
      { rows: [threadRow({})] },
      { rows: [messageRow({})] },
      { rows: [] }, // Knowledge dispositions.
      { rows: [censusRow({})] },
    ])

    try {
      const gateway = new ChatReadGatewayService(db)
      await gateway.threadRecency({ tenantId: TENANT, ownerUserId: OWNER })
      await gateway.transcript({ tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD })

      // Recency census and page + transcript head + (since 1.88) the knowledge-disposition statement, whose
      // chat_threads reference is a subject gate inside an EXISTS, written without spaces.
      const statements = threadStatements(queries)
      expect(statements.length).toBe(4)
      const dispositionStatements = statements.filter((statement) => statement.sql.includes("'atomic_unit:'"))
      expect(dispositionStatements).toHaveLength(1)
      for (const statement of dispositionStatements) {
        expect(statement.sql).toContain('t.tenant_id=subject.tenant_id')
        expect(statement.sql).toContain('t.owner_user_id=')
        expect(statement.sql).toContain("t.visibility='private'")
        expect(statement.parameters).toEqual(expect.arrayContaining([TENANT, OWNER]))
      }
      for (const statement of statements.filter((entry) => !dispositionStatements.includes(entry))) {
        expect(statement.sql).toContain('t.tenant_id =')
        expect(statement.sql).toContain('t.owner_user_id =')
        // An allow-list, not a deny-list: all 674 threads measured are private, and a value nobody
        // has designed for must fail closed rather than be served by default.
        expect(statement.sql).toContain('t.visibility =')
        expect(statement.sql).not.toContain('<>')
        expect(statement.parameters).toEqual(expect.arrayContaining([TENANT, OWNER, 'private']))
      }
    } finally {
      await db.destroy()
    }
  })

  it('counts only actor-gated messages and loads details only for the gated page', async () => {
    const { db, queries } = recordingDb([
      { rows: [{scanned: 1, remaining: 1}] },
      { rows: [{ ...threadRow(), message_count: 6 }] },
    ])

    try {
      await new ChatReadGatewayService(db).threadRecency({ tenantId: TENANT, ownerUserId: OWNER })
      const [census, details] = threadStatements(queries)
      expect(queries.indexOf(census!)).toBeLessThan(queries.indexOf(details!))
      expect(census!.sql).toContain('JOIN allowed ON allowed.id = m.thread_id')
      expect(census!.sql).not.toContain('has_delegate_message')
      expect(details!.sql).toContain('ORDER BY t.order_at DESC, t.id DESC LIMIT')
      expect(details!.sql).toContain('m.thread_id=t.id')
      expect(details!.sql).toContain('has_delegate_message')
      expect(details!.parameters.at(-1)).toBe(1)
      for (const statement of [census!, details!]) {
        expect(statement.sql).toContain('"proactive_thread_bindings" AS MATERIALIZED')
        expect(statement.sql).toContain('from "proactive_thread_bindings" binding')
        expect(statement.sql).toContain('m.ai_context_enabled')
        expect(statement.sql).toContain('withheld.no_ai_usage')
        expect(statement.sql).toContain('withheld.deleted_at IS NOT NULL')
        expect(statement.sql).toContain('withheld.owner_user_id IS DISTINCT FROM')
      }
    } finally {
      await db.destroy()
    }
  })

  /**
   * `reasoning_content` is the model's scratchpad rather than something anyone said, and
   * `used_snippets`/`sources` are tool bookkeeping. None of the three is selected by any statement,
   * so no projection downstream can leak them by forgetting to drop one.
   */
  it('never selects reasoning, tool bookkeeping, or a whole row', async () => {
    const { db, queries } = recordingDb([
      { rows: [threadRow({})] },
      { rows: [messageRow({})] },
      { rows: [censusRow({})] },
    ])

    try {
      await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })
      for (const statement of queries) {
        expect(statement.sql).not.toContain('reasoning_content')
        expect(statement.sql).not.toContain('used_snippets')
        expect(statement.sql).not.toContain('m.sources')
        expect(statement.sql).not.toContain('agent_status')
        expect(statement.sql).not.toContain('select *')
        expect(statement.sql).not.toContain('SELECT *')
      }
    } finally {
      await db.destroy()
    }
  })

  it('reads conversation rows by allow-list on all three exclusion axes', async () => {
    const { db, queries } = recordingDb([
      { rows: [threadRow({})] },
      { rows: [messageRow({})] },
      { rows: [censusRow({})] },
    ])

    try {
      await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })
      const page = messageStatements(queries).find((query) => query.sql.includes('ORDER BY'))!

      expect(page.sql).toContain('m.role = ANY(')
      expect(page.sql).toContain('m.superseded_by_message_id IS NULL')
      expect(page.sql).toContain("m.semantic_type = 'plain'")
      expect(page.sql).toContain('ORDER BY m.created_at ASC, m.id ASC')
      expect(page.parameters).toEqual(expect.arrayContaining(['user', 'assistant']))
      expect(page.parameters).not.toContain('system')
    } finally {
      await db.destroy()
    }
  })
})

describe('chat transcript continuation consumer boundary', () => {
  it('restarts an unsigned future keyset before it can report an empty 90-message conversation complete', async () => {
    const legacyFuturePosition = Buffer.from(
      JSON.stringify({
        v: 1,
        thread: THREAD,
        after_at: '2099-12-31T00:00:00.000Z',
        after_id: MESSAGE,
      }),
      'utf8'
    ).toString('base64url')
    // This was the observed false-completion case: a real thread, no rows after an attacker-chosen
    // future position, and a census that still sees 90 conversation messages. Current authorization
    // must run before the legacy-token refusal, while no message query can run after that refusal.
    const { db, queries } = recordingDb([
      { rows: [threadRow()] },
      { rows: [] },
      { rows: [censusRow({ conversation: 90 })] },
    ])

    try {
      await expect(
        new ChatReadAdapter(new ChatReadGatewayService(db)).read({
          domain: 'chat',
          tenantId: TENANT,
          userId: OWNER,
          answerContract: 'list',
          readMode: 'transcript',
          recordRef: `chat_thread:${THREAD}`,
          count: 20,
          continuationToken: legacyFuturePosition,
        })
      ).rejects.toMatchObject({
        name: 'ReadCursorStaleError',
        code: 'stale_cursor',
        reason: 'legacy',
        message: expect.stringMatching(
          /omit continuation_token and re-read the conversation from the beginning/u
        ),
      })
      expect(threadStatements(queries)).toHaveLength(1)
      expect(messageStatements(queries)).toHaveLength(0)
    } finally {
      await db.destroy()
    }
  })
})

describe('ChatReadGatewayService.threadRecency', () => {
  it('explains an older list without a start time in plain words and keeps its place', async () => {
    const continuationToken = encodeReadCursor({
      scope: { tenantId: TENANT, actorId: OWNER }, adapter: 'chat', shape: 'chat.thread_recency',
      binding: readCursorBinding([null, null, false]), position: { at: '2026-08-27T09:00:00Z', id: THREAD },
    })
    const { db, queries } = recordingDb([{ rows: [{ scanned: 1, remaining: 1 }] },
      { rows: [{ ...threadRow({ id: OTHER_THREAD }), message_count: 2 }] }])
    try {
      const result = await new ChatReadGatewayService(db).threadRecency({ tenantId: TENANT, ownerUserId: OWNER, continuationToken })
      expect(result.threads.map(row => row.ref)).toEqual(['chat_thread:' + OTHER_THREAD])
      expect(threadStatements(queries)[0]!.parameters).toContain(THREAD)
      expect(result.limitations.join(' ')).toContain('We don’t know when this list began. You may miss conversations updated since then. Repeat the read without page next')
      expect(result.limitations.join(' ')).not.toMatch(/position|cursor|moved ahead/i)
    } finally { await db.destroy() }
  })

  it('rides the owner index verbatim, newest activity first, with no scan ceiling', async () => {
    const { db, queries } = recordingDb([{ rows: [] }])

    try {
      await new ChatReadGatewayService(db).threadRecency({ tenantId: TENANT, ownerUserId: OWNER })
      const scan = threadStatements(queries)[0]!

      // (tenant_id, owner_user_id, updated_at DESC) is the gate and the order in one index.
      expect(scan.sql).toContain('count(*)::int AS scanned')
      expect(scan.sql).not.toContain('array_agg')
      // 44442ad5eb: the scan no longer stops at a ceiling. It reads the whole authorized remaining
      // population (qualifying count exact) and every further conversation is reached through the
      // authenticated keyset continuation, so nothing is cut off silently.
      expect(scan.sql).not.toContain('LIMIT')
      expect(scan.parameters).not.toContain(CHAT_READ_LIMITS.MAX_CHAT_THREAD_SCAN)
      // No separate message or detail statement runs for the empty population.
      expect(threadStatements(queries)).toHaveLength(1)
      expect(messageStatements(queries)).toHaveLength(0)
    } finally {
      await db.destroy()
    }
  })

  it('filters both the authorized census and page by literal title before paging', async () => {
    const { db, queries } = recordingDb([{ rows: [{ scanned: 1, remaining: 1 }] }, { rows: [{ ...threadRow(), message_count: 2 }] }])
    try {
      await new ChatReadGatewayService(db).threadRecency({ tenantId: TENANT, ownerUserId: OWNER, title: '100%_ok' })
      const statements = threadStatements(queries)
      expect(statements).toHaveLength(2)
      for (const statement of statements) {
        expect(statement.sql).toContain('strpos(lower(t.title), lower(')
        expect(statement.parameters).toEqual(expect.arrayContaining([TENANT, OWNER, '100%_ok']))
        expect(statement.sql).toContain('t.owner_user_id =')
      }
    } finally { await db.destroy() }
  })

  it('excludes archived conversations by default and says so', async () => {
    const { db, queries } = recordingDb([{ rows: [] }])

    try {
      const result = await new ChatReadGatewayService(db).threadRecency({
        tenantId: TENANT,
        ownerUserId: OWNER,
      })
      expect(threadStatements(queries)[0]!.sql).toContain('t.is_archived = false')
      expect(result.limitations.some((line) => line.includes('Archived conversations'))).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('includes archived conversations on request, and then stops claiming it excluded them', async () => {
    const { db, queries } = recordingDb([
      { rows: [{ scanned: 1, remaining: 1 }] },
      { rows: [{ ...threadRow(), message_count: 2, is_archived: true }] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).threadRecency({
        tenantId: TENANT,
        ownerUserId: OWNER,
        includeArchived: true,
      })
      expect(threadStatements(queries)[0]!.sql).not.toContain('t.is_archived = false')
      expect(threadStatements(queries)[1]!.sql).toContain('t.is_archived,')
      expect(result.threads[0]!.is_archived).toBe(true)
      expect(result.limitations.some((line) => line.includes('Archived conversations'))).toBe(false)
    } finally {
      await db.destroy()
    }
  })

  it('applies each time bound only when it was supplied', async () => {
    const { db, queries } = recordingDb([{ rows: [] }, { rows: [] }])

    try {
      const gateway = new ChatReadGatewayService(db)
      await gateway.threadRecency({
        tenantId: TENANT,
        ownerUserId: OWNER,
        since: '2026-08-27T00:00:00.000Z',
      })
      await gateway.threadRecency({ tenantId: TENANT, ownerUserId: OWNER })

      const [withSince, without] = threadStatements(queries)
      expect(withSince!.sql).toContain('t.updated_at >=')
      expect(withSince!.sql).not.toContain('t.updated_at <=')
      expect(withSince!.parameters).toContain('2026-08-27T00:00:00.000Z')
      expect(without!.sql).not.toContain('t.updated_at >=')
    } finally {
      await db.destroy()
    }
  })

  /**
   * Measured on the owner tenant: 304 of 456 threads hold two or fewer messages, and the most
   * recently updated ones are agent test probes. Padding the list with them is not a list of
   * conversations. Skipping them silently is worse — so the count is reported, and the line points
   * at the way to reach one anyway.
   */
  it('skips conversations with too little conversation in them, and discloses how many', async () => {
    const { db } = recordingDb([
      { rows: [{ scanned: 3, remaining: 1 }] },
      { rows: [{ ...threadRow(), message_count: 8 }] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).threadRecency({
        tenantId: TENANT,
        ownerUserId: OWNER,
      })

      expect(result.threads).toHaveLength(1)
      expect(result.threads[0]!.message_count).toBe(8)
      expect(result.skipped_short_thread_count).toBe(2)
      // examined_count is the qualifying population since 44442ad5eb; the 2 skipped short
      // conversations are disclosed separately above and in the limitation below.
      expect(result.coverage.examined_count).toBe(1)
      expect(result.coverage.returned_count).toBe(1)
      expect(
        result.limitations.some(
          (line) => line.includes('2 of the 3') && line.includes('chat_thread:<uuid>')
        )
      ).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('reports the qualifying population rather than the returned window', async () => {
    const { db } = recordingDb([
      { rows: [{ scanned: 2, remaining: 2 }] },
      { rows: [{ ...threadRow(), message_count: 8 }] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).threadRecency({
        tenantId: TENANT,
        ownerUserId: OWNER,
        count: 1,
      })

      expect(result.threads).toHaveLength(1)
      expect(result.coverage.has_more).toBe(true)
      // The scan ended well inside its ceiling, so an empty result would have been honest.
      expect(result.coverage.predicate_exhausted).toBe(true)
      expect(result.coverage.negative_claims_allowed).toBe(true)
      expect(result.limitations.some((line) => line.includes('2 conversations remain in this read'))).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('has no scan ceiling: a population of the old ceiling size stays reachable through a continuation', async () => {
    const rows = Array.from({ length: CHAT_READ_LIMITS.MAX_CHAT_THREAD_SCAN }, (_, index) =>
      threadRow({ id: `${String(index).padStart(8, '0')}-1111-4111-8111-111111111111` })
    )
    const { db } = recordingDb([
      { rows: [{ scanned: rows.length, remaining: rows.length }] },
      { rows: rows.slice(0, 3).map(row => ({ ...row, message_count: 4 })) },
    ])

    try {
      const result = await new ChatReadGatewayService(db).threadRecency({
        tenantId: TENANT,
        ownerUserId: OWNER,
        count: 3,
      })

      // 44442ad5eb replaced the 500-row ceiling by an authenticated keyset continuation: the whole
      // population was read, the page is disclosed as partial and the rest is one token away.
      expect(result.threads).toHaveLength(3)
      expect(result.coverage.has_more).toBe(true)
      expect(result.coverage.examined_count).toBe(CHAT_READ_LIMITS.MAX_CHAT_THREAD_SCAN)
      expect(result.continuation_token).toEqual(expect.any(String))
      expect(
        result.limitations.some(
          (line) =>
            line.includes(`${CHAT_READ_LIMITS.MAX_CHAT_THREAD_SCAN} conversations remain in this read`) &&
            line.includes('continuation_token')
        )
      ).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('projects an allow-list, bounds the title, and drops an empty context block', async () => {
    const { db } = recordingDb([
      { rows: [{ scanned: 2, remaining: 2 }] },
      { rows: [
        { ...threadRow({ title: 'x'.repeat(400) }), message_count: 4 },
        { ...threadRow({ id: OTHER_THREAD, context_type: 'company' }), message_count: 4 },
      ] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).threadRecency({
        tenantId: TENANT,
        ownerUserId: OWNER,
      })

      expect(Object.keys(result.threads[0]!).sort()).toEqual([
        'context',
        'created_at',
        'current_mode',
        'is_archived',
        'message_count',
        'ref',
        'title',
        'updated_at',
      ])
      expect(result.threads[0]!.ref).toBe(`chat_thread:${THREAD}`)
      expect(result.threads[0]!.title!.length).toBe(
        CHAT_READ_LIMITS.MAX_THREAD_TITLE_CHARS + CHAT_READ_LIMITS.TRUNCATION_MARK.length
      )
      // 'none' and NULL are the same fact, and 447 of 456 threads carry one of them.
      expect(result.threads[0]!.context).toBeNull()
      expect(result.threads[1]!.context).toEqual({ type: 'company', id: null })
    } finally {
      await db.destroy()
    }
  })
})

describe('ChatReadGatewayService.transcript', () => {
  it('passes TEST thread and message markers through the adapter, including archived transcripts', async () => {
    const { db } = recordingDb([
      { rows: [{ ...threadRow({ title: 'TEST\tchat read' }), is_archived: true }] },
      { rows: [messageRow({}), messageRow({ id: OTHER_THREAD, role: 'assistant', content: 'a'.repeat(12_001) })] },
      { rows: [] }, // Knowledge dispositions.
      { rows: [censusRow({ conversation: 2 })] },
    ])
    try {
      const read = new ChatReadAdapter(new ChatReadGatewayService(db))
      const result = await read.read({ domain: 'chat', readMode: 'transcript', answerContract: 'list',
        tenantId: TENANT, userId: OWNER, recordRef: `chat_thread:${THREAD}`, count: 1 })
      const fields = { test_material: true, test_material_note: TEST_MATERIAL_NOTE }
      expect(result.records[0]).toMatchObject({
        ...fields, is_archived: true, messages_returned: 2,
        messages: [{ ...fields, role: 'user' }, { ...fields, role: 'assistant', speaker: 'sara', truncated: true }],
      })
      expect(result.meta.limitations).toEqual(expect.arrayContaining([
        expect.stringContaining('Records with test_material=true'),
      ]))
    } finally {
      await db.destroy()
    }
  })

  it('marks a delegated message and its thread, including when the message is read by exact reference', async () => {
    const thread = { ...threadRow({ title: 'Acceptance chat' }), has_delegate_message: true }
    const message = { ...messageRow({}), message_params: { sender: { class: 'owner_delegate' } } }
    const ownerMessage = { ...messageRow({ id: OTHER_THREAD }), message_params: { sender: { class: 'owner' } } }
    const delegated = { speaker: 'owner_delegate', speaker_note: DELEGATE_SPEAKER_NOTE }
    const { db, queries } = recordingDb([
      { rows: [thread] }, { rows: [message, ownerMessage] }, { rows: [] }, { rows: [censusRow({ conversation: 2 })] },
      { rows: [thread] }, { rows: [message] }, { rows: [] }, { rows: [censusRow({ conversation: 2 })] },
    ])
    try {
      const gateway = new ChatReadGatewayService(db)
      const input = { tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD }
      const page = await gateway.transcript(input)
      const exact = await gateway.transcript({ ...input, messageId: MESSAGE })
      const fields = { test_material: true, test_material_note: TEST_MATERIAL_NOTE }
      expect(page.threads[0]).toMatchObject({ ...fields, messages_returned: 2 })
      expect(page.threads[0]!.messages[0]).toMatchObject({ ...fields, ...delegated })
      expect(page.threads[0]!.messages[1]).toHaveProperty('speaker', 'owner')
      expect(page.threads[0]!.messages[1]).not.toHaveProperty('test_material')
      expect(exact.threads[0]).toMatchObject({ ...fields, messages: [{ ...fields, ...delegated, complete: true }] })
      expect(queries.filter(query => query.parameters.includes(SENDER_CUTOFF_KEY))).toHaveLength(2)
      const threadProjections = threadStatements(queries).filter(query => query.sql.includes('AS has_delegate_message'))
      expect(threadProjections).toHaveLength(2)
      for (const { sql } of threadProjections) {
        expect(sql).toContain('t.tenant_id =')
        expect(sql).toContain('t.owner_user_id =')
        expect(sql).toContain('delegate.thread_id = t.id')
        expect(sql).toContain('withheld.tenant_id = t.tenant_id')
        expect(sql).toContain('withheld.no_ai_usage')
      }
      for (const query of messageStatements(queries).filter(query => query.sql.includes('SELECT m.id'))) {
        expect(query.sql).toContain("jsonb_build_object('sender', m.message_params->'sender', 'origin', m.message_params->'origin') AS message_params")
      }
    } finally {
      await db.destroy()
    }
  })

  it('names a guest as the guest and keeps only the agent test message as test material', async () => {
    const guest = { ...messageRow({}), message_params: { sender: { class: 'owner_delegate', role: 'Alex', guest: OTHER_THREAD } } }
    const test = { ...messageRow({ id: OTHER_THREAD, minute: 1 }), message_params: { sender: { class: 'owner_delegate', role: 'lane' } } }
    const { db, queries } = recordingDb([
      { rows: [{ ...threadRow(), has_delegate_message: false }] }, { rows: [guest, test] }, { rows: [] },
      { rows: [censusRow({ conversation: 2 })] },
    ])
    try {
      const { threads } = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD,
      })
      const [fromGuest, fromTest] = threads[0]!.messages
      expect(fromGuest).toMatchObject({ speaker: 'owner_delegate',
        speaker_note: 'Message from the guest Alex; not said by the owner.' })
      expect(fromGuest).not.toHaveProperty('test_material')
      expect(fromTest).toMatchObject({ speaker: 'owner_delegate', speaker_note: DELEGATE_SPEAKER_NOTE, test_material: true })
      expect(threadStatements(queries).find(query => query.sql.includes('AS has_delegate_message'))!.sql)
        .toContain("delegate.message_params->'sender'->>'guest' IS NULL")
    } finally {
      await db.destroy()
    }
  })

  it('uses the server cutoff and legacy origin for messages without a stored sender', async () => {
    const { db, queries } = recordingDb([
      { rows: [threadRow()] },
      { rows: [
        messageRow({ minute: 0 }),
        { ...messageRow({ id: OTHER_THREAD, minute: 1 }), message_params: { origin: 'lane_test' } },
        messageRow({ id: '66666666-6666-4666-8666-666666666666', minute: 2 }),
      ] },
      { rows: [] }, // Knowledge dispositions.
      { rows: [censusRow({ conversation: 3 })] },
    ], '2026-08-27T09:00:30.000Z')
    try {
      const { threads } = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD,
      })
      expect(threads[0]!.messages).toMatchObject([
        { role: 'user', speaker: 'owner' },
        { role: 'user', speaker: 'owner_delegate', speaker_note: DELEGATE_SPEAKER_NOTE },
        { role: 'user', speaker: 'machine', speaker_note: 'System message; not said by the owner.' },
      ])
      expect(queries.filter(query => query.parameters.includes(SENDER_CUTOFF_KEY))).toHaveLength(1)
    } finally {
      await db.destroy()
    }
  })

  it('omits test markers for an owner message in a normal conversation', async () => {
    const { db } = recordingDb([
      { rows: [{ ...threadRow({ title: 'TESTing the title prefix' }), has_delegate_message: false }] },
      { rows: [{ ...messageRow({}), message_params: { sender: { class: 'owner' }, origin: 'lane_test' } }] },
      { rows: [] }, // Knowledge dispositions.
      { rows: [censusRow({})] },
    ])
    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD,
      })
      expect(result.threads[0]).not.toHaveProperty('test_material')
      expect(result.threads[0]!.messages[0]).not.toHaveProperty('test_material')
      expect(result.limitations).toEqual([expect.stringContaining("Only speaker=owner is the owner's own statement")])
    } finally {
      await db.destroy()
    }
  })

  it('counts the whole filtered transcript under one revision without reading a page', async () => {
    const revision = '9223372036854775807'
    const { db, queries, transactions } = recordingDb([
      { rows: [threadRow({ transcript_revision: revision })] },
      { rows: [censusRow({ conversation: 47, system: 2, superseded: 3, chrome: 4 })] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
        aggregateOnly: true,
      })
      const head = threadStatements(queries)[0]!
      const census = messageStatements(queries).find((query) =>
        query.sql.includes('AS conversation_count')
      )!

      expect(result.executed_shape).toBe('chat.transcript_count')
      expect(head.sql).toContain('t.tenant_id =')
      expect(head.sql).toContain('t.owner_user_id =')
      expect(head.sql).toContain('t.visibility =')
      expect(head.sql).toContain('t.id =')
      expect(head.sql).toContain('transcript_revision::text AS transcript_revision')
      expect(transactions).toEqual(ONE_SNAPSHOT)
      expect(head.parameters).toEqual(expect.arrayContaining([TENANT, OWNER, THREAD, 'private']))
      expect(queries.indexOf(head)).toBeLessThan(queries.indexOf(census))
      expect(census.sql).toContain('count(*) FILTER')
      expect(census.sql).toContain('m.role = ANY(')
      expect(census.sql).toContain('m.superseded_by_message_id IS NULL')
      expect(census.sql).toContain("m.semantic_type = 'plain'")
      expect(census.parameters).toEqual(expect.arrayContaining([THREAD, 'user', 'assistant']))
      expect(
        messageStatements(queries).filter((query) => query.sql.includes('SELECT m.id'))
      ).toEqual([])

      expect(result.status).toBe('success')
      expect(result.conversation_message_count).toBe(47)
      expect(result.threads[0]).toMatchObject({
        message_count: 47,
        messages: [],
        messages_returned: 0,
        source_page: {
          schema: 'sara.chat.transcript-page.v1',
          source_revision: revision,
        },
      })
      expect(result.coverage).toEqual({
        returned_count: 1,
        requested_count: 1,
        has_more: false,
        predicate_exhausted: true,
        negative_claims_allowed: true,
        examined_count: 1,
      })
      expect(result.continuation_token).toBeNull()
      expect(result.retrieval).toMatchObject({ page_size: 0, excerpt_chars: 0 })
    } finally {
      await db.destroy()
    }
  })

  it('keeps a zero-message transcript count authoritative and refuses hidden threads alike', async () => {
    const empty = recordingDb([{ rows: [threadRow()] }, { rows: [censusRow({ conversation: 0 })] }])
    const denied = recordingDb([{ rows: [] }])

    try {
      const count = await new ChatReadGatewayService(empty.db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
        aggregateOnly: true,
      })
      const notFound = await new ChatReadGatewayService(denied.db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: OTHER_THREAD,
        aggregateOnly: true,
      })

      expect(count.status).toBe('success')
      expect(count.conversation_message_count).toBe(0)
      expect(count.coverage.predicate_exhausted).toBe(true)
      expect(count.threads).toHaveLength(1)
      expect(count.threads[0]!.message_count).toBe(0)
      expect(count.coverage).toMatchObject({ returned_count: 1, examined_count: 1 })
      expect(notFound.executed_shape).toBe('chat.transcript_count')
      expect(notFound.status).toBe('not_found')
      expect(notFound.limitations).toEqual([
        chatThreadNotFoundMessage(`chat_thread:${OTHER_THREAD}`),
      ])
      expect(messageStatements(denied.queries)).toHaveLength(0)
    } finally {
      await empty.db.destroy()
      await denied.db.destroy()
    }
  })

  it('rejects a continuation token rather than turning a transcript page into an aggregate', async () => {
    const { db, queries } = recordingDb()
    try {
      await expect(
        new ChatReadGatewayService(db).transcript({
          tenantId: TENANT,
          ownerUserId: OWNER,
          threadId: THREAD,
          aggregateOnly: true,
          continuationToken: 'opaque-token',
        })
      ).rejects.toThrow(/whole-conversation count read/u)
      expect(threadStatements(queries)).toHaveLength(0)
      expect(messageStatements(queries)).toHaveLength(0)
    } finally {
      await db.destroy()
    }
  })

  it('returns the conversation head with its messages, oldest first', async () => {
    const { db } = recordingDb([
      { rows: [threadRow({})] },
      {
        rows: [
          messageRow({ id: MESSAGE, role: 'user', content: 'Frage', minute: 0 }),
          messageRow({
            id: '66666666-6666-4666-8666-666666666666',
            role: 'assistant',
            content: 'Antwort',
            minute: 1,
          }),
        ],
      },
      { rows: [] }, // Knowledge dispositions.
      { rows: [censusRow({ conversation: 2 })] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })

      expect(result.status).toBe('success')
      expect(result.threads).toHaveLength(1)
      expect(result.threads[0]!.messages).toEqual([
        {
          ref: `chat_message:${MESSAGE}`,
          role: 'user',
          speaker: 'owner',
          content: 'Frage',
          created_at: '2026-08-27T09:00:00.000Z',
        },
        {
          ref: 'chat_message:66666666-6666-4666-8666-666666666666',
          role: 'assistant',
          speaker: 'sara',
          content: 'Antwort',
          created_at: '2026-08-27T09:01:00.000Z',
        },
      ])
      expect(result.threads[0]!.messages_returned).toBe(2)
      expect(result.conversation_message_count).toBe(2)
      expect(result.continuation_token).toBeNull()
      expect(result.coverage.has_more).toBe(false)
    } finally {
      await db.destroy()
    }
  })

  /**
   * The longest single message measured on the owner tenant is 93,890 characters, and two 75-KB
   * read results took a whole turn down with a provider HTTP 400. The cap is load-bearing, and a
   * cut that is not marked is a quote that reads as complete.
   */
  it('excerpts a long message, marks the cut, and states the full length', async () => {
    const long = 'a'.repeat(93_890)
    const { db } = recordingDb([
      { rows: [threadRow({})] },
      { rows: [messageRow({ content: long })] },
      { rows: [censusRow({ conversation: 1 })] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })
      const message = result.threads[0]!.messages[0]!

      expect(message.content.length).toBe(
        CHAT_READ_LIMITS.MAX_MESSAGE_EXCERPT_CHARS + CHAT_READ_LIMITS.TRUNCATION_MARK.length
      )
      expect(message.content.endsWith(CHAT_READ_LIMITS.TRUNCATION_MARK)).toBe(true)
      expect(message.truncated).toBe(true)
      expect(message.content_chars).toBe(93_890)
      expect(message.ref).toBe(`chat_message:${MESSAGE}`)
      expect(message.content_token).toEqual(expect.any(String))
      expect(result.limitations.some((line) => line.includes('shown as excerpts'))).toBe(true)
      // An excerpt withholds the rest of the message; the page may not claim to be exhausted.
      expect(result.coverage).toMatchObject({
        returned_count: 1, examined_count: 1, has_more: false,
        predicate_exhausted: false, negative_claims_allowed: false,
      })
      // The whole page, worst case, stays far inside the budget that a 75-KB result blew.
      expect(JSON.stringify(result.threads).length).toBeLessThan(2_000)
    } finally {
      await db.destroy()
    }
  })

  it('counts every returned message while one excerpt keeps the page from being exhausted', async () => {
    const long = 'b'.repeat(12_001)
    const { db } = recordingDb([
      { rows: [threadRow({})] },
      { rows: [messageRow({ content: long }), messageRow({
        id: '66666666-6666-4666-8666-666666666666', role: 'assistant', content: 'Antwort', minute: 1,
      })] },
      { rows: [censusRow({ conversation: 2 })] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })
      expect(result.threads[0]!.messages).toHaveLength(2)
      // returned_count and examined_count share the unit the broker reports as omitted_count.
      expect(result.coverage).toMatchObject({
        returned_count: 2, examined_count: 2, has_more: false,
        predicate_exhausted: false, negative_claims_allowed: false,
      })
    } finally {
      await db.destroy()
    }
  })

  it('delivers every original of the page that fits the result, and one that is longer than a chunk as a marked excerpt', async () => {
    const owner = messageRow({ content: 'f'.repeat(400) })
    const delegate = { ...messageRow({ id: OTHER_THREAD, role: 'assistant', minute: 1 }), message_params: null }
    const page = async (content: string, more = false) => {
      const fill = more ? Array.from({ length: CHAT_READ_LIMITS.MAX_TRANSCRIPT_MESSAGES - 1 }, (_, i) =>
        messageRow({ id: String(i).padStart(8, '0') + '-1111-4111-8111-111111111111', content: 'k' })) : []
      const { db } = recordingDb([{ rows: [threadRow({ title: 'TEST pages' })] },
        { rows: [owner, { ...delegate, content }, ...fill] }, { rows: [] }, { rows: [censusRow({ conversation: 2 })] }])
      try {
        return await new ChatReadGatewayService(db).transcript({ tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD })
      } finally { await db.destroy() }
    }
    const whole = await page('g'.repeat(11_600))
    expect(whole.threads[0]!.messages.map(message => message.content.length)).toEqual([400, 11_600])
    expect(whole.retrieval.excerpt_chars).toBe(0)
    expect(whole.coverage).toMatchObject({ has_more: false, predicate_exhausted: true, negative_claims_allowed: true })
    expect(whole.limitations.some(line => line.includes('shown as excerpts'))).toBe(false)
    for (const message of whole.threads[0]!.messages) {
      expect(message).not.toHaveProperty('truncated')
      expect(message).not.toHaveProperty('content_token')
      expect(message).toMatchObject({ test_material: true, test_material_note: TEST_MATERIAL_NOTE })
    }

    const cut = await page('g'.repeat(12_001))
    expect(cut.threads[0]!.messages[0]).toMatchObject({ content: 'f'.repeat(400) })
    expect(cut.threads[0]!.messages[0]).not.toHaveProperty('content_token')
    expect(cut.threads[0]!.messages[1]!.content.endsWith(CHAT_READ_LIMITS.TRUNCATION_MARK)).toBe(true)
    expect(cut.threads[0]!.messages[1]).toMatchObject({ truncated: true, content_token: expect.any(String) })
    expect(cut.retrieval.excerpt_chars).toBe(300)
    expect(cut.coverage).toMatchObject({ predicate_exhausted: false, negative_claims_allowed: false })

    // A page delivered in full is still only a page while later messages follow.
    const first = await page('g'.repeat(1000), true)
    expect(first.threads[0]!.messages.every(message => !('truncated' in message))).toBe(true)
    expect(first.continuation_token).toEqual(expect.any(String))
    expect(first.coverage).toMatchObject({ has_more: true, predicate_exhausted: false, negative_claims_allowed: false })
  })

  it('fills the page oldest first up to the bytes of one result, never beyond', async () => {
    // Two bytes a character: the limit is about bytes, not characters.
    const rows = Array.from({ length: 12 }, (_, n) => messageRow({ id: String(n).padStart(8, '0') + '-1111-4111-8111-111111111111', content: 'ä'.repeat(4_000), minute: n }))
    const { db } = recordingDb([{ rows: [threadRow({})] }, { rows }, { rows: [censusRow({ conversation: 12 })] }])
    try {
      const result = await new ChatReadGatewayService(db).transcript({ tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD })
      const messages = result.threads[0]!.messages, whole = messages.filter(message => !message.truncated)
      expect(messages).toHaveLength(12)
      expect(whole).toEqual(messages.slice(0, 5))
      expect(whole.every(message => message.content.length === 4_000)).toBe(true)
      expect(messages.slice(5).every(message => message.content_token)).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(65_536 - 8_192)
      expect(result.limitations.join(' ')).toContain('7 of the 12 messages on this page')
    } finally { await db.destroy() }
  })

  it('counts the details of a proactive answer to its original and delivers them only with it', async () => {
    const question = messageRow({ content: 'Und?' })
    const page = async (content: string, details: string) => {
      const { db, queries } = recordingDb([{ rows: [threadRow({})] },
        { rows: [question, { ...messageRow({ id: OTHER_THREAD, role: 'assistant', content, minute: 1 }), reply_details: details }] },
        { rows: [] }, { rows: [censusRow({ conversation: 2 })] }])
      try {
        return { queries, result: await new ChatReadGatewayService(db).transcript({ tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD }) }
      } finally { await db.destroy() }
    }
    // 1,000 characters of the answer and 11,000 of its details fill one chunk exactly.
    const { result: whole, queries } = await page('p'.repeat(1_000), 'd'.repeat(11_000))
    expect(whole.threads[0]!.messages[1]).toMatchObject({ content: 'p'.repeat(1_000), details: 'd'.repeat(11_000) })
    expect(whole.threads[0]!.messages[0]).not.toHaveProperty('details')
    expect(whole.coverage).toMatchObject({ predicate_exhausted: true })
    // The page binds details to a proactive wake in this workspace and thread, like the exact read.
    const scan = messageStatements(queries)[0]!
    expect(scan.sql).toContain('AS reply_details')
    expect(scan.sql).toContain("wake.message_key = 'chat.runtime.proactiveWake'")
    expect(scan.sql).toContain('turn.thread_id = m.thread_id')

    // One character more: the answer is an excerpt again and leads to its exact original with the details.
    const { result: cut } = await page('p'.repeat(1_000), 'd'.repeat(11_001))
    expect(cut.threads[0]!.messages[1]).toMatchObject({ truncated: true, content_token: expect.any(String) })
    expect(cut.threads[0]!.messages[1]).not.toHaveProperty('details')
    expect(cut.coverage).toMatchObject({ predicate_exhausted: false, negative_claims_allowed: false })

    // A short answer needs its details as well, otherwise nothing would show them.
    const { result: short } = await page('Ja.', 'Weil es so vereinbart ist.')
    expect(short.threads[0]!.messages[1]).toMatchObject({ content: 'Ja.', details: 'Weil es so vereinbart ist.' })
  })

  it('continues a position issued with the former smaller chunk without a gap or an overlap', async () => {
    const original = Array.from({ length: 3000 }, (_, i) => String(i % 10)).join('')
    const { db } = recordingDb([{ rows: [threadRow({})] }, { rows: [messageRow({ content: original })] },
      { rows: [] }, { rows: [censusRow({})] }])
    try {
      const rest = await new ChatReadGatewayService(db).transcript({ tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD,
        continuationToken: exactContentToken({ content: original, offset: 1200 }) })
      expect(rest.threads[0]!.messages[0]).toMatchObject({ chunk_start: 1200, chunk_end: 3000, complete: true,
        content: original.slice(1200) })
      expect(rest.continuation_token).toBeNull()
    } finally { await db.destroy() }
  })

  it('recovers every character of a selected historical message in bounded exact chunks', async () => {
    const original = `${'A'.repeat(11_999)}😀${'B'.repeat(13_000)}Ω${'C'.repeat(4000)}`
    const row = messageRow({ content: original })
    const responses = [
      { rows: [threadRow({})] },
      { rows: [row] },
      { rows: [] }, // Knowledge dispositions.
      { rows: [censusRow({})] },
      ...Array.from({ length: 4 }, () => [
        { rows: [threadRow({})] },
        { rows: [row] },
        { rows: [] }, // Knowledge dispositions.
        { rows: [censusRow({})] },
      ]).flat(),
    ]
    const { db, queries } = recordingDb(responses)
    try {
      const gateway = new ChatReadGatewayService(db)
      const page = await gateway.transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })
      const excerpt = page.threads[0]!.messages[0]!
      expect(excerpt.ref).toBe(`chat_message:${MESSAGE}`)
      expect(excerpt.content).toHaveLength(300 + CHAT_READ_LIMITS.TRUNCATION_MARK.length)
      expect(excerpt.content_token).toEqual(expect.any(String))
      let token: string | null = excerpt.content_token!
      let recovered = ''
      const chunks: string[] = []
      while (token) {
        const decoded = decodeChatTranscriptContinuation(token, {
          tenantId: TENANT,
          actorId: OWNER,
          threadId: THREAD,
          revision: '1',
        })
        expect(decoded.threadId).toBe(THREAD)
        expect('message' in decoded).toBe(true)
        const result = await gateway.transcript({
          tenantId: TENANT,
          ownerUserId: OWNER,
          threadId: THREAD,
          continuationToken: token,
        })
        const part = result.threads[0]!.messages[0]!
        expect(result.threads[0]!.read_scope).toBe('message')
        expect(result.coverage.scope).toBe('message')
        expect(result.coverage.negative_claims_allowed).toBe(false)
        expect(result.coverage.examined_count).toBe(1)
        expect(result.retrieval).toMatchObject({
          page_size: 1,
          excerpt_chars: 0,
          chunk_chars: 12_000,
        })
        expect(part.chunk_start).toBe(recovered.length)
        expect(part.chunk_end).toBe(recovered.length + part.content.length)
        expect(part.content.length).toBeLessThanOrEqual(12_000)
        expect(part.content_chars).toBe(original.length)
        expect(part.complete).toBe(!result.coverage.has_more)
        chunks.push(part.content)
        recovered += part.content
        token = result.continuation_token
      }
      expect(chunks.length).toBeGreaterThanOrEqual(3)
      expect(recovered).toBe(original)
      await expect(
        gateway.transcript({
          tenantId: TENANT,
          ownerUserId: OWNER,
          threadId: THREAD,
          continuationToken: exactContentToken({ content: original, offset: 12_000 }),
        })
      ).rejects.toThrow(/inside a character/u)
      const exactStatements = messageStatements(queries).filter((query) =>
        query.sql.includes('m.id =')
      )
      expect(exactStatements).toHaveLength(chunks.length + 1)
      for (const query of exactStatements) {
        expect(query.sql).toContain('m.ai_context_enabled = true')
        expect(query.sql).toContain('m.superseded_by_message_id IS NULL')
        expect(query.parameters).toContain(MESSAGE)
      }
    } finally {
      await db.destroy()
    }
  })

  it('starts paging an exact original by reference under the existing owner and NoAI gates', async () => {
    const original = 'x'.repeat(11_999) + '😀' + 'last words'
    const pageRows = [
      { rows: [threadRow({})] },
      { rows: [messageRow({ content: original })] },
      { rows: [] }, // Knowledge dispositions.
    ]
    const { db, queries } = recordingDb([...pageRows, ...pageRows, { rows: [] }])
    try {
      const read = new ChatReadAdapter(new ChatReadGatewayService(db))
      const input = {
        domain: 'chat' as const, answerContract: 'fact' as const, readMode: 'transcript' as const,
        recordRef: `chat_thread:${THREAD}/chat_message:${MESSAGE}`,
        tenantId: TENANT, userId: OWNER, count: 1,
      }
      const first = await read.read(input)
      const token = first.meta.continuation.token!
      const second = await read.read({ ...input, continuationToken: token })
      const firstMessages = first.records[0]!.messages as Array<{ content: string; complete: boolean }>
      const lastMessages = second.records[0]!.messages as Array<{ content: string; complete: boolean }>
      expect(first.records[0]!.message_count).toBeNull()
      expect(second.records[0]!.message_count).toBeNull()
      expect(queries.some(q => q.sql.includes('AS conversation_count'))).toBe(false)
      expect(firstMessages[0]!.complete).toBe(false)
      expect(lastMessages[0]!.complete).toBe(true)
      expect(firstMessages[0]!.content + lastMessages[0]!.content).toBe(original)
      expect(second.meta.continuation.token).toBeNull()
      await expect(read.read({ ...input, userId: OTHER_OWNER })).rejects.toMatchObject({ code: 'not_found' })
      expect(messageStatements(queries)).toHaveLength(2)
      for (const statement of messageStatements(queries)) {
        expect(statement.sql).toContain('m.ai_context_enabled = true')
        expect(statement.sql).toContain('withheld.no_ai_usage')
        expect(statement.parameters).toContain(MESSAGE)
      }
    } finally {
      await db.destroy()
    }
  })

  it('emits a content-free page identity bound to exact revision and chunk range, not token time', async () => {
    const original = 'source page identity '.repeat(100)
    const now = Date.now()
    const readChunk = async (revision: string, offset: number, tokenNow: number) => {
      const { db } = recordingDb([
        { rows: [threadRow({ transcript_revision: revision })] },
        { rows: [messageRow({ content: original })] },
        { rows: [censusRow({})] },
      ])
      try {
        const result = await new ChatReadGatewayService(db).transcript({
          tenantId: TENANT,
          ownerUserId: OWNER,
          threadId: THREAD,
          continuationToken: exactContentToken({
            content: original,
            offset,
            revision,
            now: tokenNow,
          }),
        })
        return result.threads[0]!.source_page
      } finally {
        await db.destroy()
      }
    }

    const first = await readChunk('9007199254740993', 0, now)
    const samePageDifferentToken = await readChunk('9007199254740993', 0, now + 1)
    const nextChunk = await readChunk('9007199254740993', 1200, now + 2)
    const changedRevision = await readChunk('9007199254740994', 0, now + 3)

    expect(first).toMatchObject({
      schema: 'sara.chat.transcript-page.v1',
      source_revision: '9007199254740993',
      ref: expect.stringMatching(/^chat_transcript_page:[a-f0-9]{64}$/u),
    })
    expect(samePageDifferentToken.ref).toBe(first.ref)
    expect(nextChunk.ref).not.toBe(first.ref)
    expect(changedRevision.ref).not.toBe(first.ref)
    expect(JSON.stringify(first)).not.toContain(original)
    expect(JSON.stringify(first)).not.toContain('content_token')
  })

  it('authorizes before parsing cursors and rejects changed message content', async () => {
    const original = 'x'.repeat(12_500)
    const initialDb = recordingDb([
      { rows: [threadRow({})] },
      { rows: [messageRow({ content: original })] },
      { rows: [censusRow({})] },
    ])
    let selectedToken: string | null = null
    try {
      const page = await new ChatReadGatewayService(initialDb.db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })
      selectedToken = page.threads[0]!.messages[0]!.content_token!
    } finally {
      await initialDb.db.destroy()
    }
    const denied = recordingDb([{ rows: [] }])
    try {
      const result = await new ChatReadGatewayService(denied.db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: OTHER_THREAD,
        continuationToken: 'malformed-private-cursor',
      })
      expect(result.status).toBe('not_found')
      expect(messageStatements(denied.queries)).toHaveLength(0)
    } finally {
      await denied.db.destroy()
    }
    const malformedAuthorized = recordingDb([{ rows: [threadRow({})] }])
    try {
      await expect(
        new ChatReadGatewayService(malformedAuthorized.db).transcript({
          tenantId: TENANT,
          ownerUserId: OWNER,
          threadId: THREAD,
          continuationToken: 'malformed-private-cursor',
        })
      ).rejects.toMatchObject({ name: 'ReadCursorStaleError', reason: 'malformed' })
      expect(threadStatements(malformedAuthorized.queries)[0]!.sql).toContain(
        'transcript_revision::text AS transcript_revision'
      )
      expect(malformedAuthorized.transactions).toEqual(ONE_SNAPSHOT)
      expect(messageStatements(malformedAuthorized.queries)).toHaveLength(0)
    } finally {
      await malformedAuthorized.db.destroy()
    }
    const missingSelectedMessage = recordingDb([
      { rows: [threadRow({})] },
      { rows: [] },
      { rows: [censusRow({})] },
    ])
    try {
      const result = await new ChatReadGatewayService(missingSelectedMessage.db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
        continuationToken: selectedToken,
      })
      expect(result.status).toBe('not_found')
      expect(messageStatements(missingSelectedMessage.queries)[0]!.sql).toContain('m.id =')
    } finally {
      await missingSelectedMessage.db.destroy()
    }
    const changedRevision = recordingDb([{ rows: [threadRow({ transcript_revision: '2' })] },
      { rows: [messageRow({ content: original + ' edited' })] }])
    try {
      await expect(
        new ChatReadGatewayService(changedRevision.db).transcript({
          tenantId: TENANT,
          ownerUserId: OWNER,
          threadId: THREAD,
          continuationToken: selectedToken,
        })
      ).rejects.toMatchObject({ name: 'ReadCursorStaleError', reason: 'revision_changed' })
      expect(messageStatements(changedRevision.queries)[0]!.parameters).toContain(MESSAGE)
    } finally {
      await changedRevision.db.destroy()
    }
  })

  it('uses the visible transcript page for memory dispositions, never its lookahead row', async () => {
    const rows = Array.from({ length: CHAT_READ_LIMITS.MAX_TRANSCRIPT_MESSAGES + 1 }, (_, index) =>
      messageRow({ id: String(index).padStart(8, '0') + '-1111-4111-8111-111111111111' }))
    const page = rows.slice(0, -1), last = rows.at(-1)!
    const note = { source_message_ref: 'chat_message:' + last.id, state: 'retracted', unit_ref: 'atomic_unit:test',
      replacement_unit_ref: null, subject_ref: 'user:' + OWNER }
    const { db, queries } = recordingDb([
      { rows: [threadRow()] }, { rows }, { rows: [] }, { rows: [censusRow({ conversation: rows.length })] },
      { rows: [threadRow()] }, { rows: [last] }, { rows: [note] }, { rows: [censusRow({ conversation: rows.length })] },
    ])
    try {
      const gateway = new ChatReadGatewayService(db)
      const input = { tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD }
      const first = await gateway.transcript(input)
      expect(first.threads[0]!.messages.map(m => m.ref)).toEqual(page.map(m => 'chat_message:' + m.id))
      expect(first.threads[0]!.knowledge_disposition).toEqual([])
      expect(first.coverage.has_more).toBe(true)
      const second = await gateway.transcript({ ...input, continuationToken: first.continuation_token! })
      expect(second.threads[0]!.messages.map(m => m.ref)).toEqual([note.source_message_ref])
      expect(second.threads[0]!.knowledge_disposition).toEqual([note])
      expect(second.coverage.has_more).toBe(false)
      const queriesForNotes = queries.filter(q => q.sql.includes("'atomic_unit:'"))
      expect(queriesForNotes.map(q => q.parameters.find(Array.isArray))).toEqual([page.map(m => m.id), [last.id]])
    } finally { await db.destroy() }
  })

  it.each([false, true])('filters disabled, NoAI and deleted sources in a plain transcript and its census (aggregate=%s)', async aggregateOnly => {
    const { db, queries } = recordingDb([{ rows: [threadRow()] },
      ...(!aggregateOnly ? [{ rows: [messageRow({})] }, { rows: [] }] : []), { rows: [censusRow({})] }])
    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD, aggregateOnly,
      })
      expect(result.threads[0]!.messages).toHaveLength(aggregateOnly ? 0 : 1)
      const scans = messageStatements(queries)
      expect(scans).toHaveLength(aggregateOnly ? 1 : 2)
      for (const q of scans) {
        expect(q.sql).toContain('m.ai_context_enabled = true')
        expect(q.sql).toContain('withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL')
        expect(q.sql).toContain("withheld.object_type = 'chat_message' AND withheld.object_id = m.id")
        expect(q.sql).toContain("withheld.object_type = 'chat_thread' AND withheld.object_id = m.thread_id")
        expect(q.parameters).toContain(TENANT)
      }
    } finally { await db.destroy() }
  })

  it('pages a long conversation by keyset and hands back a token bound to it', async () => {
    const rows = Array.from({ length: CHAT_READ_LIMITS.MAX_TRANSCRIPT_MESSAGES + 1 }, (_, index) =>
      messageRow({
        id: `${String(index).padStart(8, '0')}-1111-4111-8111-111111111111`,
        minute: index % 10,
      })
    )
    const { db, queries } = recordingDb([
      { rows: [threadRow({})] },
      { rows },
      { rows: [] }, // Knowledge dispositions.
      { rows: [censusRow({ conversation: 90 })] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })

      // One row past the page, so has_more is a fact rather than a guess from a full window.
      expect(messageStatements(queries)[0]!.parameters).toContain(
        CHAT_READ_LIMITS.MAX_TRANSCRIPT_MESSAGES + 1
      )
      expect(result.threads[0]!.messages).toHaveLength(CHAT_READ_LIMITS.MAX_TRANSCRIPT_MESSAGES)
      expect(result.coverage.has_more).toBe(true)
      expect(result.coverage.predicate_exhausted).toBe(false)
      expect(result.continuation_token).toBeTruthy()
      expect(
        decodeChatTranscriptContinuation(result.continuation_token!, {
          tenantId: TENANT,
          actorId: OWNER,
          threadId: THREAD,
          revision: '1',
        }).threadId
      ).toBe(THREAD)
      expect(
        result.limitations.some(
          (line) => line.includes('90 exchanged messages') && line.includes('continuation_token')
        )
      ).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('continues from a keyset position instead of re-reading from the start', async () => {
    const { db, queries } = recordingDb([
      { rows: [threadRow({})] },
      { rows: [messageRow({})] },
      { rows: [censusRow({ conversation: 40 })] },
    ])

    try {
      const continuationToken = encodeChatTranscriptContinuation({
        tenantId: TENANT,
        actorId: OWNER,
        threadId: THREAD,
        revision: '1',
        createdAt: '2026-08-27T09:00:00.000Z',
        messageId: MESSAGE,
      })
      await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
        continuationToken,
      })
      const page = messageStatements(queries)[0]!

      expect(page.sql).toContain('(m.created_at, m.id) >')
      expect(page.parameters).toEqual(expect.arrayContaining(['2026-08-27T09:00:00.000Z', MESSAGE]))
    } finally {
      await db.destroy()
    }
  })

  it('discloses what the conversation allow-list left out, by reason', async () => {
    const { db } = recordingDb([
      { rows: [threadRow({})] },
      { rows: [messageRow({})] },
      { rows: [] }, // Knowledge dispositions.
      { rows: [censusRow({ conversation: 1, system: 4, superseded: 3, chrome: 2 })] },
    ])

    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: THREAD,
      })

      expect(result.excluded).toEqual({ system: 4, superseded: 3, runtime_chrome: 2 })
      expect(
        result.limitations.some(
          (line) =>
            line.includes('9 further rows') &&
            line.includes('4 system messages') &&
            line.includes('3 superseded edits') &&
            line.includes('2 runtime notices')
        )
      ).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  /**
   * The privacy gate at the gateway. A thread the gate did not clear never reaches a message
   * statement at all — its messages are never selected and then filtered, they are never selected.
   */
  it('runs no message statement for a conversation the gate did not clear', async () => {
    const { db, queries } = recordingDb([{ rows: [] }])

    try {
      const result = await new ChatReadGatewayService(db).transcript({
        tenantId: TENANT,
        ownerUserId: OWNER,
        threadId: OTHER_THREAD,
      })

      expect(result.status).toBe('not_found')
      expect(result.threads).toHaveLength(0)
      expect(messageStatements(queries)).toHaveLength(0)
      expect(result.limitations).toEqual([chatThreadNotFoundMessage(`chat_thread:${OTHER_THREAD}`)])
      // Nothing in the sentence separates "somebody else's" from "no such thing".
      expect(result.limitations[0]).not.toMatch(/another|other user|belongs|owner|permission/iu)
    } finally {
      await db.destroy()
    }
  })
})


describe('source title metadata', () => {
  it('binds retirement metadata into the owning message proof without reopening the retired value', async () => {
    const retired = { source_message_ref: `chat_message:${MESSAGE}`, unit_ref: 'atomic_unit:retired',
      state: 'retracted', replacement_unit_ref: null, subject_ref: `chat_thread:${THREAD}` }
    const headers = { id: MESSAGE, thread_title: 'Fictional topic', role: 'user',
      created_at: new Date('2026-11-02T09:00:00Z'), content: 'Historical statement.' }
    const { db, queries } = recordingDb([{ rows: [headers] }, { rows: [retired] },
      { rows: [headers] }, { rows: [{ ...retired, state: 'superseded', replacement_unit_ref: 'atomic_unit:replacement' }] }])
    const gateway = new ChatReadGatewayService(db)
    const input = { tenantId: TENANT, userId: OWNER, recordRefs: [`chat_message:${MESSAGE}`], includeContentHash: true }
    const first = await gateway.readSourceTitleMetadata(input)
    const second = await gateway.readSourceTitleMetadata(input)
    expect(first[0].content_hash).toBe(second[0].content_hash)
    expect(first[0].disposition_hash).not.toBe(second[0].disposition_hash)
    expect(first[0]).not.toHaveProperty('content')
    expect(first[0]).not.toHaveProperty('knowledge_disposition')
    const retirement = queries.find(query => query.sql.includes('source_message_ref'))!
    expect(retirement.parameters).toContain(TENANT)
    expect(retirement.parameters).toContain(OWNER)
    expect(retirement.parameters).toContainEqual([MESSAGE])
    expect(retirement.sql).toContain('source_ref.deleted_at IS NULL AND NOT source_ref.no_ai_usage')
    expect(retirement.sql).toContain('t.owner_user_id')
    expect(retirement.sql).not.toMatch(/unit\.(?:value|content)/u)
    await db.destroy()
  })
  it('optionally proves exact content without returning it, including assistant observations', async () => {
    const content = 'Fictional source observation.'
    const { db } = recordingDb([{ rows: [{ id: MESSAGE, thread_title: 'Fictional topic', role: 'assistant',
      created_at: new Date('2026-11-02T09:00:00Z'), content }] }])
    const rows = await new ChatReadGatewayService(db).readSourceTitleMetadata({
      tenantId: TENANT, userId: OWNER, recordRefs: [`chat_message:${MESSAGE}`], includeContentHash: true,
    })
    expect(rows[0]).toMatchObject({ role: 'assistant', content_hash: createHash('sha256').update(content).digest('hex') })
    expect(rows[0]).not.toHaveProperty('content')
  })
  it('freshly reads exact chat headers with the canonical private-owner and conversation guards', async () => {
    const { db, queries } = recordingDb([{ rows: [{ id: MESSAGE, thread_title: 'Notarvertrag', role: 'assistant', created_at: new Date('2026-10-24T07:00:00Z') }] }])
    const rows = await new ChatReadGatewayService(db).readSourceTitleMetadata({ tenantId: TENANT, userId: OWNER, recordRefs: [`chat_message:${MESSAGE}`] })
    expect(rows).toEqual([{ ref: `chat_message:${MESSAGE}`, thread_title: 'Notarvertrag', role: 'assistant', created_at: '2026-10-24T07:00:00.000Z' }])
    const q = queries.find(query => query.sql.includes('AS thread_title'))!
    expect(q.sql).toContain('t.tenant_id')
    expect(q.sql).toContain('t.owner_user_id')
    expect(q.sql).toContain('t.visibility')
    expect(q.sql).toContain('m.superseded_by_message_id IS NULL')
    expect(q.sql).toContain('m.ai_context_enabled=true')
    expect(q.sql).toContain("m.semantic_type='plain'")
    expect(q.sql).toContain('withheld.no_ai_usage')
    expect(q.sql).toContain('withheld.deleted_at IS NOT NULL')
    expect(q.parameters).toContain(TENANT)
    expect(q.parameters).toContain(OWNER)
    expect(q.parameters).toContain('private')
    expect(q.parameters).toContain(MESSAGE)
    expect(q.sql.split('FROM')[0]).not.toMatch(/m.content|reasoning|result_json|message_params/)
  })
  it('returns no title when the current authorized read has no matching message', async () => {
    const { db } = recordingDb([{ rows: [] }])
    expect(await new ChatReadGatewayService(db).readSourceTitleMetadata({ tenantId: TENANT, userId: OWNER, recordRefs: [`chat_message:${MESSAGE}`] })).toEqual([])
  })
})

describe('ChatReadGatewayService.topicSearch semantic budget', () => {
  let clock = Date.parse('2030-01-01T00:00:00Z')
  const messageRow = {
    ...threadRow(), message_id: MESSAGE, role: 'user', content: 'Merk dir: Zorana Quellenfeld nutzt Brevo.',
    message_created_at: new Date('2026-10-25T01:00:00.000Z'), message_count: 2, word_score: 0.4,
    semantic_score: null, matching_chunk: null, generation: null, ranking_score: 1 / 61,
  }
  function rankingStub(semanticAvailable: boolean) {
    clock += 10 * 60_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const calls: Array<{ semantic?: boolean }> = []
    vi.spyOn(PreparedRetrievalBranchProvider.prototype, 'prepareChatQuestionRanking').mockImplementation(async input => ({
      // A second word nobody wrote: no conversation holds all, so these paging cases page as the ranking does.
      words: { terms: [input.question, 'Drachenfels'], all: true }, semanticCandidateLimit: 300, embeddingMs: input.semantic === false ? 0 : 1, semanticAvailable: input.semantic !== false && semanticAvailable, limitations: [], rankingIdentity: input.semantic === false ? 'words' : 'vector',
      query: (eligible: (predicate: unknown) => unknown, options: { semantic?: boolean } = {}) => {
        calls.push(options)
        return sql`SELECT * FROM (${eligible(sql`true`)}) e, (SELECT ${options.semantic === false ? 'WORDS_ONLY' : 'SEMANTIC'} AS marker) m` as never
      },
    }) as never)
    return calls
  }
  function topicDb(timeout = true, wordRows = [messageRow], onWords?: () => void, scoped = false, testRows: typeof messageRow[] = []) {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.parameters.includes('SEMANTIC')) {
          clock += 200
          if (!timeout) return { rows: [{ ...messageRow, semantic_score: 0.8 }] }
          throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
        }
        if (query.parameters.includes('WORDS_ONLY')) { clock += 800; onWords?.(); return { rows: wordRows } }
        // The originals and thread facts of the page, read after the ranking in the same snapshot.
        if (query.sql.includes('per_thread')) return { rows: [messageRow, ...wordRows] }
        if (query.sql.includes('t.id=ANY(')) return { rows: testRows }
        return { rows: [] }
      },
      streamQuery: async function* () { throw new Error('no streaming') },
    }) as never
    const dialect: Dialect = {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    }
    const root = new Kysely<Database>({ dialect })
    const db = scoped ? new Kysely<Database>({ config: { dialect }, dialect, driver,
      executor: new ScopedQueryExecutor(root.getExecutor().withConnectionProvider(
        new RequestConnectionProvider(root.getExecutor()))),
    }) : root
    return { db, queries, driver }
  }

  it('checks a test answer only when its conversation reaches the page and removes it from the remaining count', async () => {
    rankingStub(false)
    const rows = ['A', 'B', 'C', 'TEST one', 'TEST two'].map((title, index) => ({
      ...messageRow, title, id: '00000000-0000-4000-8000-00000000000' + index,
      message_id: '10000000-0000-4000-8000-00000000000' + index, review_answer: index === 3,
    }))
    const { db } = topicDb(false, rows, undefined, false, rows.slice(3))
    const evidence = await import('../../ai-employees/canonical/start/previousEvidence')
    const withheld = vi.spyOn(evidence, 'withheldHistoryAnswers').mockResolvedValue(new Map([[rows[3]!.message_id, []]]))
    try {
      const result = await new ChatReadGatewayService(db).topicSearch({ tenantId: TENANT, ownerUserId: OWNER, question: 'Brevo', count: 2 })
      expect(result.threads.map(thread => thread.title)).toEqual(['A', 'B'])
      expect(withheld).not.toHaveBeenCalled()
      expect(result.coverage.omitted_count).toBe(3)
      expect(result.limitations.join(' ')).toContain('2 of the 3 remaining conversations are test material.')
      expect(result.limitations.join(' ')).toContain('Not all of their earlier answers are checked yet')
      const next = await new ChatReadGatewayService(db).topicSearch({ tenantId: TENANT, ownerUserId: OWNER, question: 'Brevo',
        count: 2, continuationToken: result.continuation_token! })
      expect(withheld).toHaveBeenCalledOnce()
      expect(next.threads.map(thread => thread.title)).toEqual(['C', 'TEST two'])
      expect(next.coverage.omitted_count).toBe(0)
    } finally { withheld.mockRestore(); vi.restoreAllMocks(); await db.destroy() }
  })

  it('marks topic hits from TEST threads and delegated messages without changing coverage or order', async () => {
    rankingStub(false)
    const delegateThread = '11111111-1111-4111-8111-111111111111'
    const delegateMessage = '55555555-5555-4555-8555-555555555556'
    const ownerMessage = '55555555-5555-4555-8555-555555555557'
    const rows = [
      messageRow,
      { ...messageRow, id: delegateThread, message_id: delegateMessage },
      { ...messageRow, id: OTHER_THREAD, message_id: ownerMessage },
    ]
    const baseline = topicDb(false, rows)
    const marked = topicDb(false, [
      { ...rows[0]!, title: 'TEST search', is_archived: true },
      { ...rows[1]!, has_delegate_message: true, message_params: { sender: { class: 'owner_delegate' } } },
      rows[2]!,
    ])
    const input = { tenantId: TENANT, ownerUserId: OWNER, question: 'Brevo' }
    try {
      const before = await new ChatReadGatewayService(baseline.db).topicSearch(input)
      const after = await new ChatReadGatewayService(marked.db).topicSearch(input)
      expect(after.coverage).toEqual(before.coverage)
      expect(after.threads.map(thread => thread.ref)).toEqual(before.threads.map(thread => thread.ref))
      expect(after.threads).toHaveLength(3)
      const fields = { test_material: true, matched_test_material: true, test_material_note: TEST_MATERIAL_NOTE }
      expect(after.threads[0]).toMatchObject({ ...fields, is_archived: true })
      expect(after.threads[1]).toMatchObject({
        ...fields, matched_speaker: 'owner_delegate', matched_speaker_note: DELEGATE_SPEAKER_NOTE,
      })
      expect(after.threads[2]).not.toHaveProperty('matched_test_material')
      expect(after.limitations.filter(line => line.includes('Records with test_material=true'))).toHaveLength(1)
      expect(after.limitations).toContainEqual(expect.stringContaining("Only speaker=owner is the owner's own statement"))
    } finally {
      vi.restoreAllMocks()
      await baseline.db.destroy()
      await marked.db.destroy()
    }
  })

  it('goes on behind the conversations already delivered when a new message changed the ranking', async () => {
    rankingStub(false)
    const thread = (index: number) => ({ ...messageRow, id: `11111111-1111-4111-8111-11111111111${index}`, message_id: `55555555-5555-4555-8555-55555555556${index}` })
    const input = { tenantId: TENANT, ownerUserId: OWNER, question: 'Brevo', count: 2 }
    const before = topicDb(false, [thread(1), thread(2), thread(3)]), after = topicDb(false, [thread(4), thread(1), thread(3)])
    try {
      const first = await new ChatReadGatewayService(before.db).topicSearch(input)
      expect(first.threads.map(row => row.ref)).toEqual([1, 2].map(index => `chat_thread:${thread(index).id}`))
      const next = { ...input, continuationToken: first.continuation_token! }
      await expect(new ChatReadGatewayService(after.db).topicSearch(next)).rejects.toMatchObject({ reason: 'revision_changed' })
      const second = await new ChatReadGatewayService(after.db).topicSearch({ ...next, deliveredChats: new Set(first.threads.map(deliveredMailKey)) })
      expect(second.threads.map(row => row.ref)).toEqual([4, 3].map(index => `chat_thread:${thread(index).id}`))
      expect(second.coverage).toMatchObject({ returned_count: 2, has_more: false })
      expect(second.limitations.slice(0, 2)).toEqual([
        'New or changed since the earlier page: 1 matching conversation ranks before conversations already shown. It comes first here.',
        '1 conversation shown earlier no longer matches or can no longer be read.'])
      // A token for another question stays refused, whatever was delivered.
      await expect(new ChatReadGatewayService(after.db).topicSearch({ ...next, question: 'Release', deliveredChats: new Set(['x']) })).rejects.toMatchObject({ reason: 'query_mismatch' })
    } finally {
      vi.restoreAllMocks()
      await before.db.destroy()
      await after.db.destroy()
    }
  })

  it('answers by words after a semantic timeout and tries the meaning search again on the next question', async () => {
    const calls = rankingStub(true)
    const { db, queries } = topicDb()
    const result = await new ChatReadGatewayService(db).topicSearch({
      tenantId: TENANT, ownerUserId: OWNER, question: 'Welches Mail-Tool nutzt Zorana Quellenfeld?',
    })
    // The word search runs once, after the meaning search, and answers from its own snapshot.
    expect(calls).toEqual([{ semantic: true }, { semantic: false }])
    expect(result.threads).toHaveLength(1)
    expect(result.threads[0]?.matching_excerpt).toContain('Brevo')
    expect(result.limitations.join(' ')).toContain('did not finish inside its time budget')
    expect(result.stage_timings.semantic_timed_out).toBe(1)
    expect(result.stage_timings.semantic_used).toBe(0)
    expect(result.stage_timings).toMatchObject({ degraded: 1, word_ms: 800, semantic_ms: 200 })
    const again = await new ChatReadGatewayService(db).topicSearch({ tenantId: TENANT, ownerUserId: OWNER, question: 'Welches Mail-Tool nutzt Zorana Quellenfeld?' })
    // No lock: the interrupted attempt has loaded its pages, so the next one starts warm.
    expect(calls.slice(2)).toEqual([{ semantic: true }, { semantic: false }])
    expect(again.stage_timings).toMatchObject({ degraded: 1, semantic_used: 0, semantic_timed_out: 1 })
    await new ChatReadGatewayService(db).topicSearch({ tenantId: TENANT, ownerUserId: OTHER_OWNER, question: 'Welches Mail-Tool nutzt Zorana Quellenfeld?' })
    expect(calls.slice(-2)).toEqual([{ semantic: true }, { semantic: false }])
    // The ranking gets what is left of the read budget.
    const timeoutSetting = queries.find(q => q.sql.includes('hnsw.ef_search'))
    expect(Number(timeoutSetting?.parameters[0])).toBeGreaterThan(9_000)
    expect(Number(timeoutSetting?.parameters[0])).toBeLessThanOrEqual(10_000)
    clock += 5 * 60_000
    await new ChatReadGatewayService(db).topicSearch({ tenantId: TENANT, ownerUserId: OWNER, question: 'Welches Mail-Tool nutzt Zorana Quellenfeld?' })
    expect(calls.slice(-2)).toEqual([{ semantic: true }, { semantic: false }])
    vi.restoreAllMocks()
  })

  it('keeps a continuation in the word search that issued it when the meaning search works again', async () => {
    rankingStub(true)
    const { db } = topicDb(true, [messageRow, { ...messageRow, id: OTHER_THREAD,
      message_id: '55555555-5555-4555-8555-555555555556' }])
    const input = { tenantId: TENANT, ownerUserId: OWNER, question: 'Brevo', count: 1 }
    const first = await new ChatReadGatewayService(db).topicSearch(input)
    expect(first.coverage).toMatchObject({ has_more: true, examined_count: 2 })
    const healthy = topicDb(false, [messageRow, { ...messageRow, id: OTHER_THREAD,
      message_id: '55555555-5555-4555-8555-555555555556' }])
    const second = await new ChatReadGatewayService(healthy.db).topicSearch({ ...input,
      continuationToken: first.continuation_token! })
    expect(second.threads[0]?.ref).toBe(`chat_thread:${OTHER_THREAD}`)
    expect(second.limitations.join(' ')).toContain('continues the word search of the previous page')
    expect(second.coverage).toMatchObject({ has_more: false, examined_count: 2 })
    vi.restoreAllMocks()
  })

  it('serves every oversized topic result through continuation without silent truncation', async () => {
    rankingStub(false)
    const rows = Array.from({ length: 100 }, (_, i) => ({
      ...messageRow,
      id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      message_id: `20000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      content: 'Brevo ' + 'x'.repeat(1200),
      title: (i < 10 ? 'Topic ' : 'TEST topic ') + 'x'.repeat(500),
    }))
    const { db } = topicDb(false, rows, undefined, false, rows.slice(10))
    const input = { tenantId: TENANT, ownerUserId: OWNER, question: 'Brevo', count: 100 }
    const refs: string[] = []
    let token: string | null = null
    let first: Awaited<ReturnType<ChatReadGatewayService['topicSearch']>> | null = null
    for (let page = 0; page < 100; page++) {
      const result = await new ChatReadGatewayService(db).topicSearch({ ...input, ...(token ? { continuationToken: token } : {}) })
      first ??= result
      expect(result.coverage.examined_count).toBe(100)
      expect(result.threads.length).toBeGreaterThan(0)
      refs.push(...result.threads.map(thread => thread.ref))
      const remaining = rows.slice(refs.length)
      const tests = remaining.filter(row => row.title.startsWith('TEST ')).length
      const notice = result.limitations.find(line => line.includes('remaining conversations are test material'))
      if (tests) expect(notice).toContain(`${tests} of the ${remaining.length} remaining`)
      else expect(notice).toBeUndefined()
      token = result.continuation_token
      if (!token) break
    }
    expect(first?.coverage.has_more).toBe(true)
    expect(first?.coverage.returned_count).toBeLessThan(100)
    expect(new Set(refs).size).toBe(100)
    expect(token).toBeNull()
    vi.restoreAllMocks()
  })

  it('delivers 30 long threads in budget-complete pages with 40 matched-message refs each', async () => {
    rankingStub(false)
    const threads = 30
    const refsPerThread = 40
    const rows = Array.from({ length: threads }, (_, i) => Array.from({ length: refsPerThread }, (_, j) => ({
      ...messageRow,
      id: `30000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      message_id: `40000000-0000-4000-8000-${String(i * refsPerThread + j + 1).padStart(12, '0')}`,
      title: `Thread ${i + 1}`,
      content: 'Brevo ' + 'x'.repeat(350),
      message_count: refsPerThread,
    }))).flat()
    const { db } = topicDb(false, rows)
    const input = { tenantId: TENANT, ownerUserId: OWNER, question: 'Brevo', count: threads }
    const refs: string[] = []
    const matchedRefs: string[] = []
    const pageSizes: number[] = []
    const deliveredThreads: Array<Record<string, unknown>> = []
    let token: string | null = null
    let first: Awaited<ReturnType<ChatReadGatewayService['topicSearch']>> | null = null
    for (let page = 0; page < threads; page++) {
      const result = await new ChatReadGatewayService(db).topicSearch({ ...input, ...(token ? { continuationToken: token } : {}) })
      first ??= result
      const pageBytes = Buffer.byteLength(JSON.stringify(result), 'utf8')
      pageSizes.push(pageBytes)
      expect(pageBytes).toBeLessThanOrEqual(65_536)
      expect(result.coverage.examined_count).toBe(threads)
      expect(result.coverage.requested_count).toBe(threads)
      expect(result.coverage.returned_count).toBe(result.threads.length)
      expect(result.coverage.has_more).toBe(result.continuation_token !== null)
      expect(result.threads.length).toBeGreaterThan(0)
      deliveredThreads.push(...result.threads.map(thread => thread as unknown as Record<string, unknown>))
      refs.push(...result.threads.map(thread => thread.ref))
      matchedRefs.push(...result.threads.flatMap(thread => thread.matched_message_refs))
      token = result.continuation_token
      if (!token) break
    }
    expect(first?.coverage.has_more).toBe(true)
    expect(first?.coverage.returned_count).toBeLessThan(threads)
    expect(refs).toHaveLength(threads)
    expect(new Set(refs).size).toBe(threads)
    expect(matchedRefs).toHaveLength(threads * refsPerThread)
    expect(new Set(matchedRefs).size).toBe(threads * refsPerThread)
    expect(token).toBeNull()
    expect(refs).toEqual(Array.from({ length: threads }, (_, i) => `chat_thread:30000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`))
    expect(Math.max(...pageSizes)).toBeLessThanOrEqual(65_536)
    const totalThreadBytes = Buffer.byteLength(JSON.stringify(deliveredThreads), 'utf8')
    expect(totalThreadBytes).toBeGreaterThan(65_536)
    vi.restoreAllMocks()
  })

  it('ranks once: the meaning search answers with the word hits, and no word search runs beside it', async () => {
    const calls = rankingStub(true)
    const { db } = topicDb(false)
    const result = await new ChatReadGatewayService(db).topicSearch({
      tenantId: TENANT, ownerUserId: OWNER, question: 'Welches Mail-Tool nutzt Zorana Quellenfeld?',
    })
    expect(calls).toEqual([{ semantic: true }])
    expect(result.limitations.join(' ')).not.toContain('did not finish inside its time budget')
    expect(result.stage_timings.semantic_timed_out).toBe(0)
    expect(result.stage_timings.semantic_used).toBe(1)
    expect(result.stage_timings.degraded).toBe(0)
    expect(result.limitations.join(' ')).toContain('best 300 source chunks')
    expect(result.limitations.join(' ')).toContain('not all conversations')
    vi.restoreAllMocks()
  })

  it.each(['words', 'semantic', 'recency'] as const)('leaves the write slot of the turn free while a slow %s scan runs', async stage => {
    let started!: () => void, finish!: () => void
    const scanning = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { finish = resolve })
    if (stage !== 'recency') rankingStub(stage === 'semantic')
    const { db, driver } = topicDb(false, [messageRow], undefined, true)
    const connect = driver.acquireConnection.bind(driver)
    driver.acquireConnection = async () => {
      const connection = await connect()
      return { ...connection, executeQuery: async (query: CompiledQuery) => {
        const slow = stage === 'words' ? query.parameters.includes('WORDS_ONLY')
          : stage === 'semantic' ? query.parameters.includes('SEMANTIC') : query.sql.includes('public.chat_threads')
        if (slow) { started(); await held }
        return connection.executeQuery(query)
      } } as never
    }
    // The runtime handle declares a reservation from the access mode, so the test must use the same wrapper.
    const runtime = withDatabaseTransactionReservations(db)
    const service = new ChatReadGatewayService(runtime)
    try {
      await withDatabaseConnectionScope(async () => {
        const scan = stage === 'recency' ? service.threadRecency({ tenantId: TENANT, ownerUserId: OWNER } as never)
          : service.topicSearch({ tenantId: TENANT, ownerUserId: OWNER, question: 'Brevo' })
        await scanning
        // An undeclared transaction needs the single write slot, like the turn's own bookkeeping.
        const second = runtime.transaction().execute(trx => sql`SELECT 1`.execute(trx)).then(() => 'done')
        const outcome = await Promise.race([second, new Promise(resolve => setTimeout(() => resolve('waiting'), 1000))])
        finish()
        await Promise.all([scan, second])
        expect(outcome).toBe('done')
      }, { maxConnectionsPerProvider: 4 })
    } finally {
      finish()
      vi.restoreAllMocks()
      await db.destroy()
    }
  })

  it.each(['deadline', 'caller'] as const)('leaves no transaction open when preparation never settles and %s aborts', async kind => {
    rankingStub(true)
    const original = vi.mocked(PreparedRetrievalBranchProvider.prototype.prepareChatQuestionRanking).getMockImplementation()!
    const deadline = new AbortController(), caller = new AbortController()
    const reason = new DOMException('test stopped', kind === 'deadline' ? 'TimeoutError' : 'AbortError')
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    let finishPreparation!: (value: Awaited<ReturnType<typeof original>>) => void
    vi.mocked(PreparedRetrievalBranchProvider.prototype.prepareChatQuestionRanking).mockImplementation(async input => {
      if (input.semantic === false) return original(input)
      setImmediate(() => (kind === 'deadline' ? deadline : caller).abort(reason))
      return new Promise(resolve => { finishPreparation = resolve })
    })
    const { db, driver, queries } = topicDb(false, [messageRow], undefined, true)
    let open = 0, committed = 0
    driver.beginTransaction = async () => { open += 1 }
    driver.commitTransaction = async () => { open -= 1; committed += 1 }
    driver.rollbackTransaction = async () => { open -= 1 }
    try {
      const request = withDatabaseConnectionScope(() => new ChatReadGatewayService(db).topicSearch({
        tenantId: TENANT, ownerUserId: OWNER, question: 'remember', signal: caller.signal,
      }))
      if (kind === 'caller') await expect(request).rejects.toBe(reason)
      else {
        const result = await request
        expect(result.stage_timings).toMatchObject({ semantic_used: 0, semantic_timed_out: 1, degraded: 1 })
        expect(result.limitations.join(' ')).toContain('did not finish inside its time budget')
        expect(result.threads).toHaveLength(1)
      }
      expect(open).toBe(0)
      // After the deadline one word read answers. A caller that stopped gets none.
      expect(committed).toBe(kind === 'deadline' ? 1 : 0)
      expect(queries.some(q => q.parameters.includes('SEMANTIC'))).toBe(false)
    } finally {
      finishPreparation(await original({ tenantId: TENANT, userId: OWNER, question: 'remember' }))
      await db.destroy()
      vi.restoreAllMocks()
    }
  })

  it('re-raises a non-timeout failure of the semantic stage instead of hiding it', async () => {
    rankingStub(true)
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => {
        if (query.parameters.includes('SEMANTIC')) throw Object.assign(new Error('boom'), { code: '22P02' })
        return { rows: [] }
      },
      streamQuery: async function* () { throw new Error('no streaming') },
    }) as never
    const db = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } })
    await expect(new ChatReadGatewayService(db).topicSearch({ tenantId: TENANT, ownerUserId: OWNER, question: 'x y z' }))
      .rejects.toThrow('boom')
    vi.restoreAllMocks()
  })
})

describe('chatQuestionWordsAsOr', () => {
  it('keeps a remembered name at the end of a long question searchable', () => {
    const question = 'Bitte finde den früheren kurzen archivierten Chat mit unserer Vereinbarung über das Mailtool für Zorana Quellenfeld'
    expect(chatQuestionWordsAsOr(question)).toContain('zorana or quellenfeld')
  })
  it('turns a question into an OR of its significant words so a short remembered fact can match', () => {
    expect(chatQuestionWordsAsOr('Welches Mail-Tool nutzt Lea Probst?')).toBe('welches or mail or tool or nutzt or lea or probst')
  })
  it('drops short words and duplicates and keeps the question when nothing usable remains', () => {
    expect(chatQuestionWordsAsOr('Es so so?')).toBe('Es so so?')
    expect(chatQuestionWordsAsOr('Brevo und brevo')).toBe('brevo or und')
  })
})


describe('durable server transcript positions', () => {
  it('rechecks the current owner and locked revision after a long pause before reading the next page', async () => {
    const input = { tenantId: TENANT, ownerUserId: OWNER, threadId: THREAD }
    const rows = Array.from({ length: CHAT_READ_LIMITS.MAX_TRANSCRIPT_MESSAGES + 1 }, (_, index) =>
      messageRow({ id: `${String(index).padStart(8, '0')}-1111-4111-8111-111111111111`, minute: index % 10 }))
    const firstDb = recordingDb([{ rows: [threadRow()] }, { rows }, { rows: [censusRow({ conversation: rows.length })] }])
    const first = await new ChatReadGatewayService(firstDb.db).transcript(input, { kind: 'durable_source_page' })
    expect(first.server_checkpoint).toBeTruthy()
    const checkpoint = first.server_checkpoint!
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(Date.now() + READ_CURSOR_TTL_MS * 48))
      expect(decodeChatTranscriptContinuation(first.continuation_token!, {
        tenantId: TENANT, actorId: OWNER, threadId: THREAD, revision: '2',
      })).toMatchObject({ changedSince: '1', after: { messageId: (checkpoint.position as { id: string }).id } })
      const next = recordingDb([{ rows: [threadRow()] }, { rows: [messageRow({ id: '99999999-1111-4111-8111-111111111111' })] }, { rows: [censusRow({ conversation: rows.length })] }])
      const result = await new ChatReadGatewayService(next.db).transcript(input, { kind: 'durable_source_page', resume: checkpoint })
      expect(result.status).toBe('success')
      expect(messageStatements(next.queries)[0]!.parameters).toContain((checkpoint.position as { id: string }).id)
      const changed = recordingDb([{ rows: [threadRow({ transcript_revision: '2' })] }])
      await expect(new ChatReadGatewayService(changed.db).transcript(input, { kind: 'durable_source_page', resume: checkpoint }))
        .rejects.toMatchObject({ reason: 'revision_changed' })
      expect(messageStatements(changed.queries)).toHaveLength(0)
      const foreign = recordingDb([{ rows: [] }])
      expect(await new ChatReadGatewayService(foreign.db).transcript({ ...input, ownerUserId: OTHER_OWNER }, { kind: 'durable_source_page', resume: checkpoint }))
        .toMatchObject({ status: 'not_found' })
      expect(messageStatements(foreign.queries)).toHaveLength(0)
      await Promise.all([next.db.destroy(), changed.db.destroy(), foreign.db.destroy()])
    } finally { vi.useRealTimers(); await firstDb.db.destroy() }
  })
})
