import { describe, expect, it, vi } from 'vitest'

import {
  chatThreadNotFoundMessage,
  encodeChatTranscriptContinuation,
  type ChatReadStageTimings,
  type ChatThreadRecencyInput,
  type ChatThreadRecencyResult,
  type ChatTranscriptInput,
  type ChatTranscriptResult,
} from '../retrieval/ChatReadGatewayService'
import { ANSWER_CONTRACTS, type AnswerContract } from './answerability'
import {
  ChatReadAdapter,
  selectChatReadShape,
  type ChatCanonicalReadGateway,
  type ChatWorkspaceReadInput,
} from './ChatReadAdapter'
import { ReadAdapterRequestError } from './ReadAdapter'

const TENANT = '00000000-0000-4000-8000-000000000001'
/** The requesting user. Every assertion about the actor gate is about this value reaching the SQL. */
const USER = '10000000-0000-4000-8000-000000000001'
const OTHER_USER = '10000000-0000-4000-8000-000000000002'
const THREAD = '33333333-3333-4333-8333-333333333333'
const OTHER_THREAD = '44444444-4444-4444-8444-444444444444'
const MESSAGE = '55555555-5555-4555-8555-555555555555'

const TIMINGS: ChatReadStageTimings = {
  pool_wait_ms: 1,
  thread_scan_ms: 2,
  message_scan_ms: 3,
}

function threadPreview(index: number, messageCount = 6) {
  return {
    ref: `chat_thread:0000000${index}-1111-4111-8111-111111111111`,
    title: `Gespräch Nummer ${index}`,
    created_at: '2026-08-20T09:00:00.000Z',
    updated_at: '2026-08-27T09:00:00.000Z',
    current_mode: 'standard',
    is_archived: false,
    message_count: messageCount,
    context: null,
  }
}

function recencyResult(input: {
  threads?: ReturnType<typeof threadPreview>[]
  skipped?: number
  hasMore?: boolean
  exhausted?: boolean
  limitations?: string[]
}): ChatThreadRecencyResult {
  const threads = input.threads ?? [threadPreview(1)]
  const exhausted = input.exhausted ?? true
  return {
    schema: 'sara.read-gateway.chat.thread-recency.v1',
    executed_shape: 'chat.thread_recency',
    status: 'success',
    retrieval: {
      scan_ceiling: 500,
      min_conversation_messages: 2,
      include_archived: false,
      since: null,
      until: null,
    },
    threads,
    skipped_short_thread_count: input.skipped ?? 0,
    continuation_token: input.hasMore ? 'next-recency' : null,
    coverage: {
      returned_count: threads.length,
      requested_count: 10,
      has_more: input.hasMore ?? false,
      predicate_exhausted: exhausted,
      negative_claims_allowed: exhausted,
      examined_count: threads.length + (input.skipped ?? 0),
    },
    limitations: input.limitations ?? [],
    stage_timings: TIMINGS,
  }
}

function transcriptResult(input: {
  found?: boolean
  aggregateOnly?: boolean
  count?: number
  hasMore?: boolean
  token?: string | null
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>
  limitations?: string[]
}): ChatTranscriptResult {
  const found = input.found ?? true
  const messages = (input.messages ?? [{ role: 'user' as const, content: 'Was war gestern?' }]).map(
    (message, index) => ({
      ref: `chat_message:${MESSAGE}`,
      role: message.role,
      content: message.content,
      created_at: `2026-08-27T09:0${index}:00.000Z`,
    })
  )
  if (!found) {
    return {
      schema: 'sara.read-gateway.chat.transcript.v1',
      executed_shape: input.aggregateOnly ? 'chat.transcript_count' : 'chat.transcript',
      status: 'not_found',
      retrieval: {
        thread_ref: `chat_thread:${THREAD}`,
        page_size: input.aggregateOnly ? 0 : 30,
        excerpt_chars: input.aggregateOnly ? 0 : 300,
      },
      threads: [],
      excluded: { system: 0, superseded: 0, runtime_chrome: 0 },
      conversation_message_count: 0,
      continuation_token: null,
      coverage: {
        returned_count: 0,
        requested_count: 1,
        has_more: false,
        predicate_exhausted: true,
        negative_claims_allowed: true,
        examined_count: 0,
      },
      limitations: [chatThreadNotFoundMessage(`chat_thread:${THREAD}`)],
      stage_timings: TIMINGS,
    }
  }
  const hasMore = input.hasMore ?? false
  const count = input.count ?? messages.length
  return {
    schema: 'sara.read-gateway.chat.transcript.v1',
    executed_shape: input.aggregateOnly ? 'chat.transcript_count' : 'chat.transcript',
    status: 'success',
    retrieval: {
      thread_ref: `chat_thread:${THREAD}`,
      page_size: input.aggregateOnly ? 0 : 30,
      excerpt_chars: input.aggregateOnly ? 0 : 300,
    },
    threads: [
      {
        ...threadPreview(1, count),
        ref: `chat_thread:${THREAD}`,
        source_page: {
          schema: 'sara.chat.transcript-page.v1',
          ref: `chat_transcript_page:${'0'.repeat(64)}`,
          source_revision: '1',
        },
        messages: input.aggregateOnly ? [] : messages,
        messages_returned: input.aggregateOnly ? 0 : messages.length,
      },
    ],
    excluded: { system: 0, superseded: 0, runtime_chrome: 0 },
    conversation_message_count: count,
    continuation_token: input.aggregateOnly
      ? null
      : (input.token ??
        (hasMore
          ? encodeChatTranscriptContinuation({
              tenantId: TENANT,
              actorId: USER,
              threadId: THREAD,
              revision: '1',
              createdAt: '2026-08-27T09:00:00.000Z',
              messageId: MESSAGE,
            })
          : null)),
    coverage: {
      returned_count: 1,
      requested_count: 1,
      has_more: input.aggregateOnly ? false : hasMore,
      predicate_exhausted: input.aggregateOnly || !hasMore,
      negative_claims_allowed: input.aggregateOnly || !hasMore,
      examined_count: input.aggregateOnly ? 1 : messages.length,
    },
    limitations: input.limitations ?? [],
    stage_timings: TIMINGS,
  }
}

/**
 * The return type is inferred rather than declared, so the spies keep their argument types.
 * Widening them to `Mock<any[], unknown>` costs the `mock.calls[0][0].ownerUserId` assertions their
 * type — and those assertions are the privacy gate.
 */
function gatewayOf(overrides: Partial<ChatCanonicalReadGateway> = {}) {
  const recency = vi.fn(async (_input: ChatThreadRecencyInput) => recencyResult({}))
  const transcript = vi.fn(async (input: ChatTranscriptInput) =>
    transcriptResult({
      aggregateOnly: input.aggregateOnly,
      count: input.aggregateOnly ? 47 : undefined,
    })
  )
  const gateway: ChatCanonicalReadGateway = {
    threadRecency: overrides.threadRecency ?? recency,
    transcript: overrides.transcript ?? transcript,
  }
  return { gateway, recency, transcript }
}

function request(overrides: Partial<ChatWorkspaceReadInput> = {}): ChatWorkspaceReadInput {
  return {
    domain: 'chat',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'list',
    readMode: 'thread_recency',
    count: 10,
    ...overrides,
  }
}

describe('chat read: the actor gate is the design', () => {
  /**
   * The pinned privacy property, first direction: the requesting user reaches the gateway on every
   * shape, as the owner filter.
   *
   * `chat_messages` has no tenant column, no owner column and no soft-delete column: the tenant AND
   * the actor gate both live on `chat_threads`, and three distinct owners share the measured tenant.
   * An adapter that forgot to pass the user would read another person's private conversations and
   * every other assertion in this file would still pass.
   */
  it('passes the requesting user as the owner filter on the thread list', async () => {
    const { gateway, recency } = gatewayOf()
    await new ChatReadAdapter(gateway).read(request())

    expect(recency).toHaveBeenCalledTimes(1)
    expect(recency.mock.calls[0]![0]).toMatchObject({ tenantId: TENANT, ownerUserId: USER })
  })

  it('passes the requesting user as the owner filter on the transcript', async () => {
    const { gateway, transcript } = gatewayOf()
    await new ChatReadAdapter(gateway).read(
      request({ readMode: 'transcript', recordRef: `chat_thread:${THREAD}` })
    )

    expect(transcript).toHaveBeenCalledTimes(1)
    expect(transcript.mock.calls[0]![0]).toMatchObject({
      tenantId: TENANT,
      ownerUserId: USER,
      threadId: THREAD,
    })
  })

  /**
   * The other half of the same property, and the one a naive implementation gets wrong: the actor
   * is the session's user, never anything the caller can steer. There is no selector for it in the
   * adapter input, so this asserts the only thing that could still go wrong — that two different
   * requesting users produce two different owner filters, rather than one cached or hardcoded one.
   */
  it('never reads a second user through the first user’s request', async () => {
    const { gateway, recency } = gatewayOf()
    const adapter = new ChatReadAdapter(gateway)

    await adapter.read(request())
    await adapter.read(request({ userId: OTHER_USER }))

    expect(recency.mock.calls[0]![0].ownerUserId).toBe(USER)
    expect(recency.mock.calls[1]![0].ownerUserId).toBe(OTHER_USER)
  })

  /**
   * The privacy gate, second direction, and the reason it is stated as one sentence in one place:
   * "this conversation belongs to somebody else" and "this conversation does not exist" must be
   * indistinguishable from outside. Any difference — a different code, a different word, a
   * different limitations line — is an existence oracle over private conversations.
   *
   * Both cases arrive at the adapter identically, because the gateway's own gate refuses to return
   * a row it did not clear; the assertion is that the adapter does not re-introduce a difference.
   */
  it('answers another user’s conversation exactly as it answers an unknown one', async () => {
    const notFound = vi.fn(async (input: ChatTranscriptInput) =>
      transcriptResult({ found: false, aggregateOnly: input.aggregateOnly })
    )
    const adapter = new ChatReadAdapter(gatewayOf({ transcript: notFound }).gateway)

    const errors: ReadAdapterRequestError[] = []
    for (const ref of [`chat_thread:${THREAD}`, `chat_thread:${OTHER_THREAD}`]) {
      await expect(
        adapter.read(request({ readMode: 'transcript', recordRef: ref }))
      ).rejects.toBeInstanceOf(ReadAdapterRequestError)
      await adapter
        .read(request({ readMode: 'transcript', recordRef: ref }))
        .catch((error: ReadAdapterRequestError) => errors.push(error))
    }

    expect(errors).toHaveLength(2)
    expect(errors[0]!.code).toBe('not_found')
    expect(errors[1]!.code).toBe('not_found')
    // Character-identical, not merely similar.
    expect(errors[0]!.message).toBe(errors[1]!.message)
    expect(errors[0]!.message).toBe(chatThreadNotFoundMessage(`chat_thread:${THREAD}`))
    // And it says nothing about ownership, which would be the oracle in prose form.
    expect(errors[0]!.message).not.toMatch(/another|other user|belongs|owner|permission/iu)
  })

  it('keeps hidden and unknown references indistinguishable for aggregate transcript counts', async () => {
    const notFound = vi.fn(async (input: ChatTranscriptInput) =>
      transcriptResult({ found: false, aggregateOnly: input.aggregateOnly })
    )
    const adapter = new ChatReadAdapter(gatewayOf({ transcript: notFound }).gateway)
    const errors: ReadAdapterRequestError[] = []

    for (const ref of [`chat_thread:${THREAD}`, `chat_thread:${OTHER_THREAD}`]) {
      await adapter
        .read(
          request({
            answerContract: 'aggregate',
            readMode: 'transcript',
            recordRef: ref,
          })
        )
        .catch((error: ReadAdapterRequestError) => errors.push(error))
    }

    expect(notFound.mock.calls.map(([input]) => input.aggregateOnly)).toEqual([true, true])
    expect(errors).toHaveLength(2)
    expect(errors[0]!.code).toBe('not_found')
    expect(errors[1]!.code).toBe('not_found')
    expect(errors[0]!.message).toBe(errors[1]!.message)
    expect(errors[0]!.message).toBe(chatThreadNotFoundMessage(`chat_thread:${THREAD}`))
  })

  it('states the ownership filter on every chat read, whatever the shape found', async () => {
    const adapter = new ChatReadAdapter(gatewayOf().gateway)

    const recency = await adapter.read(request())
    const transcript = await adapter.read(
      request({ readMode: 'transcript', recordRef: `chat_thread:${THREAD}` })
    )
    const unserved = await adapter.read(request({ answerContract: 'research' }))

    for (const result of [recency, transcript, unserved]) {
      expect(
        result.meta.limitations.some((line) => line.includes('conversations this user owns'))
      ).toBe(true)
    }
  })
})

describe('chat read: what this domain never serves', () => {
  it('says on every read that reasoning and tool internals are not read', async () => {
    const adapter = new ChatReadAdapter(gatewayOf().gateway)
    const result = await adapter.read(request())

    expect(
      result.meta.limitations.some(
        (line) => line.includes('internal reasoning') && line.includes('tool payloads')
      )
    ).toBe(true)
  })

  /**
   * Cross-conversation topic search is the v1 gap, and it is disclosed rather than approximated.
   *
   * Answering "worüber haben wir über X gesprochen?" from the recency list would put "the
   * conversations you had most recently" where "the conversations about X" was asked — the same
   * dimension mismatch that answered an extremum from a rank pool, one domain over.
   */
  it('runs no query for an interpretive contract and says so in the first line', async () => {
    const { gateway, recency, transcript } = gatewayOf()
    const adapter = new ChatReadAdapter(gateway)

    for (const contract of ['research', 'explain', 'relationship'] as const) {
      const result = await adapter.read(request({ answerContract: contract }))
      expect(result.meta.answerability.executed_shape).toBe('chat.topic_search_unavailable')
      expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
      expect(result.meta.answerability.reason_code).toBe('no_shape_serves_contract')
      expect(result.meta.limitations[0]).toContain('Do not report this as an empty result')
      expect(result.meta.limitations[1]).toContain('did not search chat content')
      expect(result.meta.limitations[1]).toContain('read_mode=topic_search')
      expect(result.records).toHaveLength(0)
      // A shape that ran nothing reports no timings, rather than reporting zeros that read as fast.
      expect(result.meta.stage_timings).toBeUndefined()
    }
    expect(recency).not.toHaveBeenCalled()
    expect(transcript).not.toHaveBeenCalled()
  })

  it('refuses a recency count, rather than counting a bounded window', async () => {
    const { gateway, recency } = gatewayOf()
    const result = await new ChatReadAdapter(gateway).read(request({ answerContract: 'aggregate' }))

    expect(result.meta.answerability.executed_shape).toBe('chat.aggregate_unavailable')
    expect(result.meta.limitations[1]).toContain('No exact count of thread-recency results')
    expect(result.meta.limitations[1]).toContain('record_ref=chat_thread:<uuid>')
    expect(result.meta.limitations[1]).toContain('Do not state a thread or topic count')
    expect(recency).not.toHaveBeenCalled()
  })

  it('serves an aggregate transcript from its exact count without returning a message page', async () => {
    const { gateway, transcript } = gatewayOf()
    const result = await new ChatReadAdapter(gateway).read(
      request({
        answerContract: 'aggregate',
        readMode: 'transcript',
        recordRef: `chat_thread:${THREAD}`,
      })
    )
    const record = result.records[0] as { message_count: number; messages: unknown[] }

    expect(transcript.mock.calls[0]![0]).toMatchObject({
      tenantId: TENANT,
      ownerUserId: USER,
      threadId: THREAD,
      aggregateOnly: true,
    })
    expect(result.meta.answerability).toMatchObject({
      executed_shape: 'chat.transcript_count',
      answerability: 'AUTHORITATIVE',
      reason_code: 'true_count_over_filtered_set',
    })
    expect(result.meta.coverage).toMatchObject({
      has_more: false,
      predicate_exhausted: true,
      complete_for_request: true,
      examined_count: 1,
      returned_count: 1,
    })
    expect(record.message_count).toBe(47)
    expect(record.messages).toEqual([])
    expect(result.meta.continuation).toEqual({ supported: false, token: null })
  })

  it('rejects a transcript continuation token on a whole-conversation count', async () => {
    const { gateway, transcript } = gatewayOf()
    await expect(
      new ChatReadAdapter(gateway).read(
        request({
          answerContract: 'aggregate',
          readMode: 'transcript',
          recordRef: `chat_thread:${THREAD}`,
          continuationToken: 'opaque-token',
        })
      )
    ).rejects.toThrow(/whole conversation count.*does not take continuation_token/u)
    expect(transcript).not.toHaveBeenCalled()
  })

  it('keeps a zero-message aggregate as one complete count record', async () => {
    const transcript = vi.fn(async () => transcriptResult({ aggregateOnly: true, count: 0 }))
    const result = await new ChatReadAdapter(gatewayOf({ transcript }).gateway).read(
      request({
        answerContract: 'aggregate',
        readMode: 'transcript',
        recordRef: `chat_thread:${THREAD}`,
      })
    )

    expect(result.records).toHaveLength(1)
    expect((result.records[0] as { message_count: number }).message_count).toBe(0)
    expect(result.meta.coverage).toMatchObject({
      returned_count: 1,
      examined_count: 1,
      predicate_exhausted: true,
      complete_for_request: true,
    })
  })

  it('maps every answer contract to exactly one shape, with no unmapped fallthrough', () => {
    const shapes = new Map<AnswerContract, string[]>()
    for (const contract of ANSWER_CONTRACTS) {
      shapes.set(
        contract,
        (['thread_recency', 'transcript'] as const).map((readMode) =>
          selectChatReadShape({ answerContract: contract, readMode })
        )
      )
    }

    expect(shapes.get('fact')).toEqual(['chat.thread_recency', 'chat.transcript'])
    expect(shapes.get('list')).toEqual(['chat.thread_recency', 'chat.transcript'])
    expect(shapes.get('verify')).toEqual(['chat.thread_recency', 'chat.transcript'])
    for (const contract of ['research', 'explain', 'relationship'] as const) {
      // The recency list answers no topic. A conversation named by its reference is read as asked.
      expect(shapes.get(contract)).toEqual(['chat.topic_search_unavailable', 'chat.transcript'])
    }
    expect(shapes.get('aggregate')).toEqual(['chat.aggregate_unavailable', 'chat.transcript_count'])
  })
})

describe('chat read: the per-mode field partition is enforced, not ignored', () => {
  const adapter = () => new ChatReadAdapter(gatewayOf().gateway)

  it('refuses a transcript with no reference instead of listing something else', async () => {
    await expect(adapter().read(request({ readMode: 'transcript' }))).rejects.toThrow(
      /requires record_ref \(chat_thread:<uuid> or chat_message:<uuid>\)/u
    )
  })

  it('refuses a reference that is not a conversation reference', async () => {
    await expect(
      adapter().read(request({ readMode: 'transcript', recordRef: 'person:not-a-uuid' }))
    ).rejects.toThrow(/record_ref must be chat_thread:<uuid>/u)
  })

  it('accepts a bare uuid rather than failing on a technicality', async () => {
    const { gateway, transcript } = gatewayOf()
    await new ChatReadAdapter(gateway).read(request({ readMode: 'transcript', recordRef: THREAD }))

    expect(transcript.mock.calls[0]![0].threadId).toBe(THREAD)
  })

  it('refuses a list field on a transcript rather than accepting and dropping it', async () => {
    await expect(
      adapter().read(
        request({
          readMode: 'transcript',
          recordRef: `chat_thread:${THREAD}`,
          dateRange: { from: '2026-08-01T00:00:00.000Z' },
        })
      )
    ).rejects.toThrow(/date_range is not applied to it/u)

    await expect(
      adapter().read(
        request({
          readMode: 'transcript',
          recordRef: `chat_thread:${THREAD}`,
          includeArchived: true,
        })
      )
    ).rejects.toThrow(/include_archived is not applied to it/u)
  })

  it('refuses a transcript field on a list rather than accepting and dropping it', async () => {
    await expect(adapter().read(request({ recordRef: `chat_thread:${THREAD}` }))).rejects.toThrow(
      /does not take record_ref/u
    )
    const { gateway, recency } = gatewayOf()
    await new ChatReadAdapter(gateway).read(request({ continuationToken: 'next-recency' }))
    expect(recency.mock.calls[0]![0].continuationToken).toBe('next-recency')
  })

  it('applies both time bounds and the archive switch to the list', async () => {
    const { gateway, recency } = gatewayOf()
    await new ChatReadAdapter(gateway).read(
      request({
        dateRange: { from: '2026-08-27T00:00:00.000Z', to: '2026-08-28T00:00:00.000Z' },
        includeArchived: true,
        count: 25,
      })
    )

    expect(recency.mock.calls[0]![0]).toMatchObject({
      since: '2026-08-27T00:00:00.000Z',
      until: '2026-08-28T00:00:00.000Z',
      includeArchived: true,
      count: 25,
    })
  })
})

describe('chat read: opaque continuation reaches the authenticated gateway unchanged', () => {
  it('passes an issued keyset token unchanged with server-owned actor context', async () => {
    const { gateway, transcript } = gatewayOf()
    const token = encodeChatTranscriptContinuation({
      tenantId: TENANT,
      actorId: USER,
      threadId: THREAD,
      revision: '1',
      createdAt: '2026-08-27T09:00:00.000Z',
      messageId: MESSAGE,
    })

    await new ChatReadAdapter(gateway).read(
      request({
        readMode: 'transcript',
        recordRef: `chat_thread:${THREAD}`,
        continuationToken: token,
      })
    )

    expect(transcript.mock.calls[0]![0]).toMatchObject({
      tenantId: TENANT,
      ownerUserId: USER,
      threadId: THREAD,
      continuationToken: token,
    })
    expect(transcript.mock.calls[0]![0]).not.toHaveProperty('after')
    expect(transcript.mock.calls[0]![0]).not.toHaveProperty('message')
  })

  it('passes exact-content and old tokens through without parsing before current authorization', async () => {
    const { gateway, transcript } = gatewayOf()
    const token = 'opaque-old-or-malformed-token'
    await new ChatReadAdapter(gateway).read(
      request({
        readMode: 'transcript',
        recordRef: `chat_thread:${THREAD}`,
        continuationToken: token,
      })
    )
    expect(transcript.mock.calls[0]![0]).toMatchObject({
      tenantId: TENANT,
      ownerUserId: USER,
      threadId: THREAD,
      continuationToken: token,
    })

    const foreign = encodeChatTranscriptContinuation({
      tenantId: TENANT,
      actorId: USER,
      threadId: OTHER_THREAD,
      revision: '1',
      createdAt: '2026-08-27T09:00:00.000Z',
      messageId: MESSAGE,
    })
    await new ChatReadAdapter(gateway).read(
      request({
        readMode: 'transcript',
        recordRef: `chat_thread:${THREAD}`,
        continuationToken: foreign,
      })
    )
    expect(transcript).toHaveBeenCalledTimes(2)
    expect(transcript.mock.calls[1]![0].continuationToken).toBe(foreign)
  })

  it('supports transcript continuation and preserves page state', async () => {
    const withMore = vi.fn(async () => transcriptResult({ hasMore: true }))
    const complete = vi.fn(async () => transcriptResult({ hasMore: false }))

    const paged = await new ChatReadAdapter(gatewayOf({ transcript: withMore }).gateway).read(
      request({ readMode: 'transcript', recordRef: `chat_thread:${THREAD}` })
    )
    const whole = await new ChatReadAdapter(gatewayOf({ transcript: complete }).gateway).read(
      request({ readMode: 'transcript', recordRef: `chat_thread:${THREAD}` })
    )

    expect(paged.meta.continuation.supported).toBe(true)
    expect(paged.meta.continuation.token).toBeTruthy()
    expect(paged.meta.coverage.has_more).toBe(true)
    expect(whole.meta.continuation).toEqual({ supported: true, token: null })
    expect(whole.meta.coverage.has_more).toBe(false)
  })

  it('continues the list only when the gateway issues a position', async () => {
    const gateway = gatewayOf({ threadRecency: async () => recencyResult({ hasMore: true, exhausted: false }) }).gateway
    expect((await new ChatReadAdapter(gateway).read(request())).meta.continuation).toEqual({ supported: true, token: 'next-recency' })
    const result = await new ChatReadAdapter(gatewayOf().gateway).read(request())
    expect(result.meta.continuation).toEqual({ supported: true, token: null })
  })
})

describe('chat read: what the envelope claims about the answer', () => {
  it('settles a fact from the recency scan, which is ordered by the dimension asked about', async () => {
    const result = await new ChatReadAdapter(gatewayOf().gateway).read(
      request({ answerContract: 'fact', question: 'Wann haben wir zuletzt gesprochen?' })
    )

    expect(result.meta.answerability.executed_shape).toBe('chat.thread_recency')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.answerability.directive).toBeNull()
    expect(result.meta.coverage.complete_for_request).toBe(true)
  })

  /**
   * A transcript that stopped short is not a reading of the conversation.
   *
   * A direct lookup is normally its own population — one record, read whole. When the record's own
   * content did not fit, that stops being true, and the shared rule has to say so: otherwise the
   * first 30 messages of a 90-message conversation come back marked complete, and "we never agreed
   * on that" gets said about something agreed on message 61.
   */
  it('does not call a truncated transcript a complete reading of the conversation', async () => {
    const truncated = vi.fn(async () => transcriptResult({ hasMore: true }))
    const result = await new ChatReadAdapter(gatewayOf({ transcript: truncated }).gateway).read(
      request({ readMode: 'transcript', recordRef: `chat_thread:${THREAD}` })
    )

    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.answerability.reason_code).toBe('single_record_content_truncated')
    expect(result.meta.coverage.complete_for_request).toBe(false)
  })

  it('does call a whole transcript a whole one', async () => {
    const result = await new ChatReadAdapter(gatewayOf().gateway).read(
      request({ readMode: 'transcript', recordRef: `chat_thread:${THREAD}` })
    )

    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.coverage.complete_for_request).toBe(true)
  })

  it('keeps the gateway’s message count instead of the page’s single thread record', async () => {
    const page = transcriptResult({ messages: [
      { role: 'user', content: 'eins' }, { role: 'assistant', content: 'zwei' },
    ] })
    const transcript = vi.fn(async () => ({ ...page,
      coverage: { ...page.coverage, returned_count: 2, predicate_exhausted: false, negative_claims_allowed: false } }))
    const result = await new ChatReadAdapter(gatewayOf({ transcript }).gateway).read(
      request({ readMode: 'transcript', recordRef: `chat_thread:${THREAD}` })
    )

    // One record carries the page, two messages were delivered: examined/returned share a unit.
    expect(result.records).toHaveLength(1)
    expect(result.meta.coverage).toMatchObject({ returned_count: 2, examined_count: 2 })
    expect(result.meta.coverage.complete_for_request).toBe(false)
  })

  it('reports the conversation reference as the source and the timings as measured', async () => {
    const result = await new ChatReadAdapter(gatewayOf().gateway).read(request())

    expect(result.meta.source_refs).toEqual([threadPreview(1).ref])
    expect(result.meta.authority).toEqual({
      entity: 'chat_thread',
      source_of_truth: 'canonical-chat-read-gateway',
      tenant_scoped: true,
      read_path: 'canonical_domain_service',
    })
    expect(result.meta.stage_timings).toEqual(TIMINGS)
    // Chat resolves no identity: the conversations are the records and the actor is the session's
    // own user. A resolution block here would be theatre.
    expect(result.meta.answerability.resolution).toBeNull()
  })

  it('carries the gateway’s own disclosures through ahead of the standing ones', async () => {
    const chatty = vi.fn(async () =>
      recencyResult({ skipped: 12, limitations: ['12 conversations were skipped.'] })
    )
    const result = await new ChatReadAdapter(gatewayOf({ threadRecency: chatty }).gateway).read(
      request()
    )

    expect(result.meta.limitations[0]).toBe('12 conversations were skipped.')
    expect(result.meta.limitations).toHaveLength(3)
  })
})

describe('chat read: the pages of a topic search', () => {
  it('leaves the next page to page next, and hands over what earlier pages delivered', async () => {
    const topicSearch = vi.fn(async ({ continuationToken }: { continuationToken?: string }) => ({ executed_shape: 'chat.topic_search', threads: [{ ref: `chat_thread:${THREAD}` }],
      coverage: { returned_count: 1, requested_count: 10, has_more: !continuationToken, examined_count: 2, predicate_exhausted: false, negative_claims_allowed: false },
      continuation_token: continuationToken ? null : 'next', stage_timings: {}, limitations: [] }))
    const adapter = new ChatReadAdapter({ ...gatewayOf().gateway, topicSearch } as never)
    const search = { readMode: 'topic_search', answerContract: 'research', question: 'Brevo' } as const
    // This sign keeps the broker from reading on by itself.
    expect((await adapter.read(request(search))).meta.response_full).toBe(true)
    const deliveredChats = new Set(['key'])
    expect((await adapter.read(request({ ...search, continuationToken: 'next', deliveredChats }))).meta.response_full).toBeUndefined()
    expect(topicSearch.mock.calls[1]![0]).toMatchObject({ continuationToken: 'next', deliveredChats })
  })
})
