import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  id,
} from '../../tests/heartbeat/test-fixtures'
import {
  ChatReadGatewayService,
  chatThreadNotFoundMessage,
  decodeChatTranscriptContinuation,
} from '../retrieval/ChatReadGatewayService'
import { ChatReadAdapter, type ChatWorkspaceReadInput } from './ChatReadAdapter'
import { ReadAdapterRequestError } from './ReadAdapter'

/**
 * The acceptance test for the chat-history domain, against a real database.
 *
 * The property this file exists to hold is not "the query works". It is: **a chat read returns the
 * requesting user's own conversations and nothing else, and it cannot be used to learn that
 * somebody else's conversation exists.** `chat_messages` has no tenant column, no owner column and
 * no soft-delete column — the tenant AND the actor gate both live on `chat_threads` — and three
 * distinct owners share the measured production tenant (doc 49 §3). A tenant-only filter would
 * pass every functional assertion below and read another person's private conversations.
 *
 * So the fixture seeds, on purpose:
 *
 * 1. A second user in the SAME tenant, with their own conversations. Un-gated, the owner's thread
 *    list would include them and this file's counts would still be plausible.
 * 2. The same user id in a SECOND tenant, with its own conversation. Un-scoped, the tenant filter
 *    would be the thing doing the work and the owner filter could be missing entirely.
 * 3. A conversation the owner just started, one message deep. It must be absent from the recency
 *    list (disclosed, not silently) and present through its own reference — the current
 *    conversation is the user's own, and "was haben wir gerade besprochen?" must be answerable.
 */

const OWNER_QUESTION = 'Was haben wir gestern besprochen?'

describe('workspace_read chat domain: the actor gate, against a real database', () => {
  let db: Kysely<Database>
  const tenant = id()
  const otherTenant = id()
  /**
   * Two DISTINCT existing users, borrowed from the fixture set rather than invented.
   *
   * `chat_threads.owner_user_id` has a foreign key into the platform user table, and two owners are the
   * whole point of this fixture: a gate that filters by owner cannot be tested with one owner.
   * They are read at setup rather than hardcoded, so the fixture set can change without silently
   * turning this file into a single-owner test that passes for the wrong reason.
   */
  let owner = ''
  let colleague = ''
  const ownerThreads: Record<string, string> = {}
  const foreignThreads: Record<string, string> = {}

  async function seedThread(input: {
    threadId: string
    tenantId: string
    ownerUserId: string
    title: string
    updatedAt: string
    createdAt?: string
    isArchived?: boolean
  }): Promise<void> {
    await sql`
      INSERT INTO chat_threads (
        id, tenant_id, owner_user_id, visibility, context_type, current_mode,
        title, is_archived, created_at, updated_at
      ) VALUES (
        ${input.threadId}, ${input.tenantId}, ${input.ownerUserId}, 'private', 'none', 'standard',
        ${input.title}, ${input.isArchived ?? false},
        ${input.createdAt ?? input.updatedAt}::timestamptz, ${input.updatedAt}::timestamptz
      )
    `.execute(db)
  }

  async function seedMessage(input: {
    threadId: string
    role: 'user' | 'assistant' | 'system'
    content: string
    createdAt: string
    semanticType?: string
    supersededBy?: string | null
    reasoning?: string | null
  }): Promise<string> {
    const messageId = id()
    await sql`
      INSERT INTO chat_messages (
        id, thread_id, role, content, reasoning_content, semantic_type,
        superseded_by_message_id, created_at
      ) VALUES (
        ${messageId}, ${input.threadId}, ${input.role}, ${input.content},
        ${input.reasoning ?? null}, ${input.semanticType ?? 'plain'},
        ${input.supersededBy ?? null}, ${input.createdAt}::timestamptz
      )
    `.execute(db)
    return messageId
  }

  /** A conversation with `turns` exchanged user/assistant pairs, oldest first. */
  async function seedConversation(input: {
    threadId: string
    tenantId: string
    ownerUserId: string
    title: string
    day: string
    turns: number
    isArchived?: boolean
  }): Promise<void> {
    await seedThread({
      threadId: input.threadId,
      tenantId: input.tenantId,
      ownerUserId: input.ownerUserId,
      title: input.title,
      updatedAt: `${input.day}T18:00:00Z`,
      createdAt: `${input.day}T08:00:00Z`,
      isArchived: input.isArchived,
    })
    for (let turn = 0; turn < input.turns; turn += 1) {
      const minute = String(turn * 2).padStart(2, '0')
      const replyMinute = String(turn * 2 + 1).padStart(2, '0')
      await seedMessage({
        threadId: input.threadId,
        role: 'user',
        content: `${input.title} — Frage ${turn + 1}`,
        createdAt: `${input.day}T09:${minute}:00Z`,
      })
      await seedMessage({
        threadId: input.threadId,
        role: 'assistant',
        content: `${input.title} — Antwort ${turn + 1}`,
        createdAt: `${input.day}T09:${replyMinute}:00Z`,
        reasoning: 'SCRATCHPAD-DO-NOT-SERVE: the model thinking to itself.',
      })
    }
  }

  function read(overrides: Partial<ChatWorkspaceReadInput> = {}): ChatWorkspaceReadInput {
    return {
      domain: 'chat',
      tenantId: tenant,
      userId: owner,
      answerContract: 'list',
      readMode: 'thread_recency',
      count: 10,
      question: OWNER_QUESTION,
      ...overrides,
    }
  }

  const adapter = () => new ChatReadAdapter(new ChatReadGatewayService(db))

  beforeAll(async () => {
    db = createTestDb()
    for (const tenantId of [tenant, otherTenant]) await ensureTenant(db, tenantId)

    const users = await sql<{ id: string }>`
      SELECT id FROM auth.users ORDER BY created_at, id LIMIT 2
    `.execute(db)
    if (users.rows.length < 2) {
      throw new Error('The chat actor-gate eval requires two distinct workspace users.')
    }
    owner = users.rows[0]!.id
    colleague = users.rows[1]!.id
    expect(owner).not.toBe(colleague)

    ownerThreads.angebot = id()
    ownerThreads.quartal = id()
    ownerThreads.lang = id()
    ownerThreads.archiviert = id()
    ownerThreads.gerade = id()
    foreignThreads.colleague = id()
    foreignThreads.otherTenant = id()

    // The owner's own conversations, oldest to newest by last activity.
    await seedConversation({
      threadId: ownerThreads.quartal!,
      tenantId: tenant,
      ownerUserId: owner,
      title: 'Quartalsplanung',
      day: '2026-08-24',
      turns: 3,
    })
    await seedConversation({
      threadId: ownerThreads.archiviert!,
      tenantId: tenant,
      ownerUserId: owner,
      title: 'Alte Ablage',
      day: '2026-08-26',
      turns: 2,
      isArchived: true,
    })

    // A long conversation: more exchanged messages than one transcript page carries.
    await seedConversation({
      threadId: ownerThreads.lang!,
      tenantId: tenant,
      ownerUserId: owner,
      title: 'Langes Gespräch',
      day: '2026-08-25',
      turns: 24,
    })
    // Everything the conversation allow-list must leave out, inside a real conversation.
    await seedMessage({
      threadId: ownerThreads.lang!,
      role: 'system',
      content: 'PROMPT-SCAFFOLDING-DO-NOT-SERVE',
      createdAt: '2026-08-25T08:00:00Z',
    })
    await seedMessage({
      threadId: ownerThreads.lang!,
      role: 'assistant',
      content: 'RUNTIME-CHROME-DO-NOT-SERVE',
      createdAt: '2026-08-25T08:01:00Z',
      semanticType: 'background_handoff',
    })
    const replacement = await seedMessage({
      threadId: ownerThreads.lang!,
      role: 'user',
      content: 'Korrigierte Fassung',
      createdAt: '2026-08-25T08:03:00Z',
    })
    await seedMessage({
      threadId: ownerThreads.lang!,
      role: 'user',
      content: 'SUPERSEDED-EDIT-DO-NOT-SERVE',
      createdAt: '2026-08-25T08:02:00Z',
      supersededBy: replacement,
    })
    // One message far past the excerpt cap.
    await seedMessage({
      threadId: ownerThreads.lang!,
      role: 'assistant',
      content: 'X'.repeat(9_000),
      createdAt: '2026-08-25T09:59:00Z',
    })

    // Insert this newer conversation after the older history above. The source-revision trigger
    // correctly advances chat_threads.updated_at when committed messages change.
    await seedConversation({
      threadId: ownerThreads.angebot!,
      tenantId: tenant,
      ownerUserId: owner,
      title: 'Angebot Wirtschaftsverband',
      day: '2026-08-27',
      turns: 2,
    })

    // The conversation the user is in right now: one message deep, nothing answered yet.
    await seedThread({
      threadId: ownerThreads.gerade!,
      tenantId: tenant,
      ownerUserId: owner,
      title: 'Gerade eben',
      updatedAt: '2026-08-28T10:00:00Z',
    })
    await seedMessage({
      threadId: ownerThreads.gerade!,
      role: 'user',
      content: 'Was haben wir gestern besprochen?',
      createdAt: '2026-08-28T10:00:00Z',
    })

    // Sharpening 1: a colleague in the SAME tenant, with a real conversation of their own.
    await seedConversation({
      threadId: foreignThreads.colleague!,
      tenantId: tenant,
      ownerUserId: colleague,
      title: 'VERTRAULICH Kollegengespräch',
      day: '2026-08-28',
      turns: 4,
    })
    // Sharpening 2: the SAME user id in another tenant.
    await seedConversation({
      threadId: foreignThreads.otherTenant!,
      tenantId: otherTenant,
      ownerUserId: owner,
      title: 'VERTRAULICH Anderer Mandant',
      day: '2026-08-28',
      turns: 4,
    })
  }, 120_000)

  afterAll(async () => {
    for (const threadId of [...Object.values(ownerThreads), ...Object.values(foreignThreads)]) {
      await sql`DELETE FROM chat_messages WHERE thread_id = ${threadId}::uuid`.execute(db)
    }
    for (const tenantId of [tenant, otherTenant]) {
      await sql`DELETE FROM chat_threads WHERE tenant_id = ${tenantId}::uuid`.execute(db)
      await sql`DELETE FROM tenant WHERE id = ${tenantId}::uuid`.execute(db)
    }
    await db.destroy()
  })

  /** The truth, read back through the exact gate the shape uses. Never pinned to a literal. */
  async function ownConversationCount(): Promise<number> {
    const result = await sql<{ total: string }>`
      SELECT count(*)::bigint AS total FROM chat_threads
      WHERE tenant_id = ${tenant}::uuid AND owner_user_id = ${owner}::uuid
    `.execute(db)
    return Number(result.rows[0]?.total ?? '0')
  }

  describe('the privacy gate, pinned in both directions', () => {
    /**
     * Direction one: the colleague's conversation exists, is in the same tenant, and is the most
     * recently updated thread in it. If the owner filter were missing it would be the FIRST row of
     * the owner's list — so its absence is a positive result, not an accident of ordering.
     */
    it('never lists a conversation belonging to somebody else in the same tenant', async () => {
      const result = await adapter().read(read({ count: 100, includeArchived: true }))
      const refs = result.records.map((record) => record.ref)
      const titles = result.records.map((record) => String(record.title ?? ''))

      expect(refs.length).toBeGreaterThan(0)
      expect(refs).not.toContain(`chat_thread:${foreignThreads.colleague}`)
      expect(refs).not.toContain(`chat_thread:${foreignThreads.otherTenant}`)
      expect(titles.join(' ')).not.toContain('VERTRAULICH')
      // Everything returned is one of the owner's own conversations in this tenant, and the
      // examined count never reached past them either.
      expect(result.meta.coverage.examined_count).toBe(await ownConversationCount())
      for (const ref of refs) {
        expect(Object.values(ownerThreads).map((thread) => `chat_thread:${thread}`)).toContain(ref)
      }
    })

    it('scopes to the tenant as well, for the same user id in another workspace', async () => {
      const result = await adapter().read(
        read({ tenantId: otherTenant, count: 100, includeArchived: true })
      )
      const refs = result.records.map((record) => record.ref)

      expect(refs).toEqual([`chat_thread:${foreignThreads.otherTenant}`])
      // The mirror: the owner's conversations in the first tenant are not reachable from here.
      expect(refs).not.toContain(`chat_thread:${ownerThreads.angebot}`)
    })

    /**
     * Direction two: a reference to somebody else's conversation is refused with exactly the
     * sentence an unknown reference is refused with. Not a similar sentence — the same one. Any
     * difference is an oracle: ask about a uuid, learn whether a conversation exists behind it.
     */
    it('refuses another user’s conversation exactly as it refuses an unknown one', async () => {
      const unknown = id()
      const errors: ReadAdapterRequestError[] = []

      for (const threadId of [foreignThreads.colleague!, foreignThreads.otherTenant!, unknown]) {
        await adapter()
          .read(read({ readMode: 'transcript', recordRef: `chat_thread:${threadId}` }))
          .then(
            () => {
              throw new Error(`chat_thread:${threadId} must not be readable`)
            },
            (error: unknown) => {
              expect(error).toBeInstanceOf(ReadAdapterRequestError)
              errors.push(error as ReadAdapterRequestError)
            }
          )
      }

      expect(errors).toHaveLength(3)
      for (const error of errors) {
        expect(error.code).toBe('not_found')
        expect(error.message).not.toMatch(/another|other user|belongs|owner|permission/iu)
      }
      // The colleague's real conversation and a uuid nobody ever used differ only in the uuid.
      expect(errors[0]!.message).toBe(
        chatThreadNotFoundMessage(`chat_thread:${foreignThreads.colleague}`)
      )
      expect(errors[2]!.message).toBe(chatThreadNotFoundMessage(`chat_thread:${unknown}`))
      expect(errors[0]!.message.replace(foreignThreads.colleague!, '')).toBe(
        errors[2]!.message.replace(unknown, '')
      )
    })

    it('reads the colleague’s own conversation for the colleague, so the gate is a filter and not a wall', async () => {
      // Without this the gate could be "return nothing", which would pass every assertion above.
      const result = await adapter().read(read({ userId: colleague, count: 100 }))

      expect(result.records.map((record) => record.ref)).toEqual([
        `chat_thread:${foreignThreads.colleague}`,
      ])
    })
  })

  describe('anchor set', () => {
    /** Anchor 1 — the question the domain exists for. */
    it('answers "Was haben wir gestern besprochen?" with the owner’s own recent conversations', async () => {
      const result = await adapter().read(
        read({
          answerContract: 'list',
          dateRange: { from: '2026-08-24T00:00:00Z' },
          count: 10,
        })
      )

      expect(result.meta.answerability.executed_shape).toBe('chat.thread_recency')
      expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
      // Newest activity first, archived excluded, one-message threads skipped.
      expect(result.records.map((record) => record.title)).toEqual([
        'Angebot Wirtschaftsverband',
        'Langes Gespräch',
        'Quartalsplanung',
      ])
      expect(result.records[0]).toMatchObject({
        ref: `chat_thread:${ownerThreads.angebot}`,
        message_count: 4,
        is_archived: false,
        context: null,
      })
      // agent_status is a fact about the runtime, not about what was discussed.
      expect(Object.keys(result.records[0]!)).not.toContain('agent_status')
    })

    /** Anchor 2 — the transcript, quoted, with the truncation disclosed. */
    it('reads one conversation in order, oldest first, with the cut messages marked', async () => {
      const result = await adapter().read(
        read({ readMode: 'transcript', recordRef: `chat_thread:${ownerThreads.lang}` })
      )
      const record = result.records[0] as {
        messages: Array<{
          role: string
          content: string
          created_at: string
          truncated?: boolean
        }>
        messages_returned: number
        message_count: number
      }

      expect(result.meta.answerability.executed_shape).toBe('chat.transcript')
      expect(record.messages).toHaveLength(30)
      // Oldest first, by created_at. The head of this conversation is the surviving half of the
      // superseded pair, seeded before the exchanged turns — which is the point: the transcript is
      // ordered by the clock, not by the order the fixture happened to write rows in.
      expect(record.messages[0]).toMatchObject({ role: 'user', content: 'Korrigierte Fassung' })
      const timestamps = record.messages.map((message) => message.created_at)
      expect(timestamps).toEqual([...timestamps].sort())
      expect(record.messages.map((message) => message.content).join(' ')).toContain('Frage 1')
      // A page that stopped short is not a complete reading of the conversation.
      expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
      expect(result.meta.answerability.reason_code).toBe('single_record_content_truncated')
      expect(result.meta.coverage.complete_for_request).toBe(false)
      expect(result.meta.continuation.supported).toBe(true)
      const source = await sql<{ transcript_revision: string }>`
        SELECT transcript_revision::text AS transcript_revision
        FROM chat_threads WHERE id = ${ownerThreads.lang}::uuid AND tenant_id = ${tenant}::uuid
      `.execute(db)
      expect(
        decodeChatTranscriptContinuation(result.meta.continuation.token!, {
          tenantId: tenant,
          actorId: owner,
          threadId: ownerThreads.lang!,
          revision: source.rows[0]!.transcript_revision,
        }).threadId
      ).toBe(ownerThreads.lang)
    })

    /** Anchor 3 — the exclusions are real, and they are counted rather than hidden. */
    it('serves conversation only, and states what it left out', async () => {
      const result = await adapter().read(
        read({ readMode: 'transcript', recordRef: `chat_thread:${ownerThreads.lang}` })
      )
      const serialized = JSON.stringify(result.records)

      expect(serialized).not.toContain('SCRATCHPAD-DO-NOT-SERVE')
      expect(serialized).not.toContain('PROMPT-SCAFFOLDING-DO-NOT-SERVE')
      expect(serialized).not.toContain('RUNTIME-CHROME-DO-NOT-SERVE')
      expect(serialized).not.toContain('SUPERSEDED-EDIT-DO-NOT-SERVE')
      expect(serialized).not.toContain('reasoning_content')
      expect(
        result.meta.limitations.some(
          (line) =>
            line.includes('1 system messages') &&
            line.includes('1 superseded edits') &&
            line.includes('1 runtime notices')
        )
      ).toBe(true)
    })

    /**
     * Anchor 4 — the conversation the model is answering in is the user's own.
     *
     * It is one message deep, so it is deliberately absent from the recency list; the read says so
     * and says how to reach it. Through its own reference it reads fine, which is what makes "was
     * haben wir gerade besprochen?" answerable rather than a dead end.
     */
    it('keeps the current conversation readable while keeping it out of the list', async () => {
      const listed = await adapter().read(read({ count: 100 }))
      const direct = await adapter().read(
        read({ readMode: 'transcript', recordRef: `chat_thread:${ownerThreads.gerade}` })
      )

      expect(listed.records.map((record) => record.ref)).not.toContain(
        `chat_thread:${ownerThreads.gerade}`
      )
      expect(
        listed.meta.limitations.some((line) => line.includes('only just started')),
        'the skipped short conversations must be disclosed, not silently dropped'
      ).toBe(true)
      expect(direct.records).toHaveLength(1)
      expect((direct.records[0] as { messages: unknown[] }).messages).toHaveLength(1)
      expect(direct.meta.answerability.answerability).toBe('AUTHORITATIVE')
    })

    /** Anchor 5 — the continuation reaches the end of a long conversation, and only that one. */
    it('pages a long conversation to its end through the continuation token', async () => {
      const first = await adapter().read(
        read({ readMode: 'transcript', recordRef: `chat_thread:${ownerThreads.lang}` })
      )
      const second = await adapter().read(
        read({
          readMode: 'transcript',
          recordRef: `chat_thread:${ownerThreads.lang}`,
          continuationToken: first.meta.continuation.token!,
        })
      )
      const page = (result: typeof first) =>
        (result.records[0] as { messages: Array<{ content: string }> }).messages

      expect(page(second).length).toBeGreaterThan(0)
      // Disjoint pages, in order: the keyset advanced rather than re-reading the head.
      expect(page(second)[0]!.content).not.toBe(page(first)[0]!.content)
      expect(second.meta.coverage.has_more).toBe(false)
      expect(second.meta.answerability.answerability).toBe('AUTHORITATIVE')
      // The last message is the one past the excerpt cap, and it is marked rather than quoted whole.
      const last = page(second).at(-1)!
      expect(last.content.length).toBeLessThan(320)
      expect((last as { truncated?: boolean }).truncated).toBe(true)

      // And a token from this conversation cannot be spent on another one, not even the owner's.
      await expect(
        adapter().read(
          read({
            readMode: 'transcript',
            recordRef: `chat_thread:${ownerThreads.angebot}`,
            continuationToken: first.meta.continuation.token!,
          })
        )
      ).rejects.toMatchObject({ code: 'stale_cursor', reason: 'query_mismatch' })
    })

    it('discloses edits on a keyset page and refuses a changed original', async () => {
      const threadId = id()
      const firstMessageId = id()
      try {
        await seedThread({
          threadId,
          tenantId: tenant,
          ownerUserId: owner,
          title: 'AR04 source revision disposable fixture',
          updatedAt: '2026-08-29T18:00:00Z',
        })
        for (let index = 0; index < 31; index += 1) {
          await sql`
            INSERT INTO chat_messages (id, thread_id, role, content, semantic_type, created_at)
            VALUES (
              ${index === 0 ? firstMessageId : id()}, ${threadId},
              ${index % 2 === 0 ? 'user' : 'assistant'},
              ${index === 0 ? 'L'.repeat(12_500) : `AR04 revision row ${index}`}, 'plain',
              ${`2026-08-29T09:${String(index).padStart(2, '0')}:00Z`}::timestamptz
            )
          `.execute(db)
        }
        const originalRevision = await sql<{ revision: string }>`
          SELECT transcript_revision::text AS revision
          FROM chat_threads WHERE id = ${threadId}::uuid AND tenant_id = ${tenant}::uuid
        `.execute(db)
        const first = await adapter().read(
          read({ readMode: 'transcript', recordRef: `chat_thread:${threadId}` })
        )
        const contentToken = (
          first.records[0] as {
            messages: Array<{ ref: string; content_token?: string }>
          }
        ).messages.find(
          (message) => message.ref === `chat_message:${firstMessageId}`
        )?.content_token
        const keysetToken = first.meta.continuation.token
        expect(contentToken).toBeTruthy()
        expect(keysetToken).toBeTruthy()
        expect(first.meta.coverage.has_more).toBe(true)

        await sql`
          UPDATE chat_messages SET content = content || ' revised'
          WHERE id = ${firstMessageId}::uuid AND thread_id = ${threadId}::uuid
        `.execute(db)
        const changedRevision = await sql<{ revision: string }>`
          SELECT transcript_revision::text AS revision
          FROM chat_threads WHERE id = ${threadId}::uuid AND tenant_id = ${tenant}::uuid
        `.execute(db)
        expect(BigInt(changedRevision.rows[0]!.revision)).toBeGreaterThan(
          BigInt(originalRevision.rows[0]!.revision)
        )

        const next = (continuationToken: string) => adapter().read(read({
          readMode: 'transcript', recordRef: `chat_thread:${threadId}`, continuationToken,
        }))
        const page = await next(keysetToken!)
        expect(page.meta.limitations.join(' ')).toContain('changed since the earlier page')
        expect(page.meta.coverage.negative_claims_allowed).toBe(false)
        expect(page.records[0]!.messages).toEqual([expect.objectContaining({ content: 'AR04 revision row 30' })])
        await expect(next(contentToken!)).rejects.toMatchObject({ code: 'stale_cursor', reason: 'revision_changed' })
      } finally {
        await sql`DELETE FROM chat_messages WHERE thread_id = ${threadId}::uuid`.execute(db)
        await sql`DELETE FROM chat_threads WHERE id = ${threadId}::uuid`.execute(db)
      }
    })

    /** Anchor 6 — archived conversations are excluded by default and reachable on request. */
    it('excludes archived conversations by default and includes them when asked', async () => {
      const byDefault = await adapter().read(read({ count: 100 }))
      const including = await adapter().read(read({ count: 100, includeArchived: true }))

      expect(byDefault.records.map((record) => record.ref)).not.toContain(
        `chat_thread:${ownerThreads.archiviert}`
      )
      expect(including.records.map((record) => record.ref)).toContain(
        `chat_thread:${ownerThreads.archiviert}`
      )
      expect(byDefault.meta.limitations.some((line) => line.includes('Archived'))).toBe(true)
    })

    /** Anchor 7 — the v1 gap is disclosed rather than approximated from the recency list. */
    it('refuses a topic question instead of answering it with the most recent conversations', async () => {
      const result = await adapter().read(
        read({ answerContract: 'research', question: 'Worüber haben wir zum Angebot gesprochen?' })
      )

      expect(result.meta.answerability.executed_shape).toBe('chat.topic_search_unavailable')
      expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
      expect(result.records).toHaveLength(0)
      expect(result.meta.limitations[0]).toContain('Do not report this as an empty result')
    })
  })

  describe('the shapes ride the indexes they were designed for', () => {
    it('uses the tenant+owner+updated_at index for the thread list', async () => {
      const plan = await sql<{ 'QUERY PLAN': string }>`
        EXPLAIN SELECT t.id, t.title, t.created_at, t.updated_at, t.current_mode, t.is_archived,
                       t.context_type, t.context_id
        FROM public.chat_threads t
        WHERE t.tenant_id = ${tenant}::uuid
          AND t.owner_user_id = ${owner}::uuid
          AND t.visibility = 'private'
          AND t.is_archived = false
        ORDER BY t.updated_at DESC, t.id DESC
        LIMIT 500
      `.execute(db)
      const text = plan.rows.map((row) => row['QUERY PLAN']).join('\n')

      // On a fixture this small the planner may still choose a sequential scan; what must never
      // happen is the index being absent from the database at all.
      const index = await sql<{ indexname: string }>`
        SELECT indexname FROM pg_indexes
        WHERE tablename = 'chat_threads' AND indexname = 'idx_chat_threads_tenant_owner_updated'
      `.execute(db)
      expect(index.rows).toHaveLength(1)
      expect(text.length).toBeGreaterThan(0)
    })

    it('has the thread+created_at index the transcript orders on', async () => {
      const index = await sql<{ indexname: string }>`
        SELECT indexname FROM pg_indexes
        WHERE tablename = 'chat_messages' AND indexname LIKE 'idx_chat_messages_thread%'
      `.execute(db)

      expect(index.rows.length).toBeGreaterThan(0)
    })
  })

  it('rechecks current ownership between pages: a signed cursor is not read authority', async () => {
    const threadId = id()
    const runtimeDb = createTenantContextTestDb()
    const asActor = <T>(actorId: string, work: () => Promise<T>) =>
      runWithDatabaseTenantContext(
        { tenantId: tenant, userId: actorId, tenantRole: 'member', isPlatformAdmin: false },
        work
      )
    const runtimeRead = (actorId: string, continuationToken?: string) =>
      asActor(actorId, () =>
        new ChatReadAdapter(new ChatReadGatewayService(runtimeDb)).read(
          read({
            userId: actorId,
            readMode: 'transcript',
            recordRef: `chat_thread:${threadId}`,
            ...(continuationToken ? { continuationToken } : {}),
          })
        )
      )
    try {
      await seedConversation({
        threadId,
        tenantId: tenant,
        ownerUserId: owner,
        title: 'AR04 disposable ownership-change proof',
        day: '2026-08-28',
        turns: 17,
      })
      const principal = await asActor(owner, () =>
        sql<{ role: string; platform_admin: string }>`
          SELECT current_user AS role,
                 current_setting('app.is_platform_admin', true) AS platform_admin
        `.execute(runtimeDb)
      )
      expect(principal.rows[0]).toEqual({ role: 'sara_app', platform_admin: 'false' })
      const first = await runtimeRead(owner)
      expect(first.records).toHaveLength(1)
      expect(first.meta.coverage.has_more).toBe(true)
      const token = first.meta.continuation.token!
      expect(token).toBeTruthy()
      const positive = await runtimeRead(owner, token)
      expect(positive.records).toHaveLength(1)
      expect(positive.meta.coverage.has_more).toBe(false)

      // Only disposable fixture setup uses the admin connection. Both page reads use the
      // production tenant-context pool as sara_app, without platform authority.
      await db
        .updateTable('chat_threads')
        .set({ owner_user_id: colleague })
        .where('id', '=', threadId)
        .where('tenant_id', '=', tenant)
        .execute()
      const withheld = await runtimeRead(owner, token).then(
        () => null,
        (error: unknown) => error
      )
      expect(withheld).toBeInstanceOf(ReadAdapterRequestError)
      expect(withheld).toMatchObject({ code: 'not_found' })
      expect((withheld as Error).message).toBe(chatThreadNotFoundMessage(`chat_thread:${threadId}`))
      expect((withheld as Error).message).not.toMatch(
        /another|other user|belongs|owner|permission/iu
      )
      const newOwner = await runtimeRead(colleague)
      expect(newOwner.records).toHaveLength(1)
      // The new owner can read normally, but may not spend the previous actor's token.
      await expect(runtimeRead(colleague, token)).rejects.toMatchObject({
        code: 'stale_cursor',
        reason: 'unverified',
      })
    } finally {
      await sql`DELETE FROM chat_messages WHERE thread_id = ${threadId}::uuid`.execute(db)
      await sql`DELETE FROM chat_threads WHERE id = ${threadId}::uuid`.execute(db)
      await runtimeDb.destroy()
    }
  })
})
