import type { ChatReadMode } from './chatReadForms'
import type { DeliveredMail } from './EmailReadCursor'
import {
  chatThreadNotFoundMessage,
  parseChatTranscriptRecordRef,
  type ChatThreadRecencyInput,
  type ChatThreadRecencyResult,
  type ChatActivityMessageWindow,
  type ChatTranscriptInput,
  type ChatTranscriptResult,
  type ChatTopicSearchInput,
  type ChatTopicSearchResult,
  type ChatMemoryReceiptReadInput,
  type ChatMemoryReceiptReadResult,
} from '../retrieval/ChatReadGatewayService'
import type { AnswerContract } from './answerability'
import {
  buildReadAdapterResult,
  type ServerReadPage, type ServerReadCheckpoint,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterMeta,
  type ReadAdapterResult,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'
import { CURRENT_CHAT_NOT_READ, chatInContext } from '../../ai-employees/canonical/start/liveInput'

export const CHAT_READ_DOMAIN = 'chat'

export type { ChatReadMode } from './chatReadForms'

export interface ChatWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: typeof CHAT_READ_DOMAIN
  readMode: ChatReadMode
  /** A conversation, a message anchor, or an exact message within a conversation. */
  recordRef?: string
  /** Runtime-owned thread binding for memory receipts. */
  receiptThreadId?: string | null
  /** thread_recency and topic_search filter thread `updated_at`; both bounds optional. */
  dateRange?: { from?: string; to?: string }
  /** Server-owned bounds for an Activity wake's thread list and transcript pages. */
  activityMessageWindow?: ChatActivityMessageWindow
  /** Recency excludes archived chats by default; topic_search includes them by default. */
  includeArchived?: boolean
  /** topic_search: natural question for semantic ranking and optional model-selected word alternatives. */
  question?: string
  topicTerms?: string[]
  title?: string
  /** Opaque continuation issued for the same read. */
  continuationToken?: string
  /** Server-only: the conversations the broker already delivered in this list or search. */
  deliveredChats?: DeliveredMail
}

/**
 * The canonical chat reader, as a port.
 *
 * `ChatReadGatewayService` satisfies this structurally. The adapter selects a shape, enforces the
 * per-mode field partition, and packages the result; it runs no query of its own.
 */
export interface ChatCanonicalReadGateway {
  threadRecency(input: ChatThreadRecencyInput, serverPage?: ServerReadPage): Promise<ChatThreadRecencyResult>
  transcript(input: ChatTranscriptInput, serverPage?: ServerReadPage): Promise<ChatTranscriptResult>
  topicSearch(input: ChatTopicSearchInput): Promise<ChatTopicSearchResult>
  memoryReceipt?(input: ChatMemoryReceiptReadInput): Promise<ChatMemoryReceiptReadResult | null>
}

/**
 * Contracts the recency list cannot serve, and the shape that discloses each refusal.
 *
 * Split by reason, because the reasons differ and the trace should say which one applied.
 * `relationship`, `explain` and `research` are all one gap: interpretive work over chat needs
 * cross-thread topic search, and no such shape has been reviewed here. Answering them from the
 * recency list would put "the conversations you had most recently" where "the conversations about
 * X" was asked — a dimension mismatch dressed as an answer, which is the exact defect class this
 * facade exists to stop. Aggregate is supported only on a transcript addressed by record_ref;
 * thread recency remains unserved because a bounded scan is not a count.
 */
const UNSERVED_SHAPES: Partial<Record<AnswerContract, string>> = {
  relationship: 'chat.topic_search_unavailable',
  explain: 'chat.topic_search_unavailable',
  research: 'chat.topic_search_unavailable',
}

const UNSERVED_LIMITATIONS: Readonly<Record<string, string>> = Object.freeze({
  'chat.topic_search_unavailable':
    'This read mode did not search chat content. Use read_mode=topic_search with the question and optional topic_terms to find conversations, then read the chosen chat_thread:<uuid> with read_mode=transcript. Do not report this unserved read as "we never discussed that".',
  'chat.aggregate_unavailable':
    "No exact count of thread-recency results or topic matches is available, so this read did not count those results. For one conversation's exact visible-message count, use answer_contract=aggregate with read_mode=transcript and record_ref=chat_thread:<uuid>. Do not state a thread or topic count.",
})

/**
 * What this domain never serves, said on every chat read regardless of shape or outcome.
 *
 * Unconditional because each line is a property of the surface, not of the result: a caveat that
 * only appears when it happens to bite is a caveat the model learns to expect the absence of.
 */
const CHAT_READ_LIMITATIONS: readonly string[] = Object.freeze([
  'Chat reads are filtered to conversations this user owns. A conversation belonging to somebody else in this workspace is not readable here, and it is reported exactly the same way as one that does not exist.',
  "Conversation content only: the assistant's internal reasoning, its tool calls, and any tool payloads are never read by this shape. System messages, superseded edits and runtime notices are not conversation and are excluded.",
])

function authority(): ReadAdapterAuthority {
  return {
    entity: 'chat_thread',
    source_of_truth: 'canonical-chat-read-gateway',
    tenant_scoped: true,
    read_path: 'canonical_domain_service',
  }
}

function invalid(message: string): never {
  throw new ReadAdapterRequestError('invalid_request', message)
}

/**
 * Contract plus read mode to executed shape. Deterministic, and it never re-routes.
 *
 * A contract this domain cannot serve returns the disclosing shape rather than the nearest shape
 * that happens to run.
 */
export function selectChatReadShape(input: {
  answerContract: AnswerContract
  readMode: ChatReadMode
}): string {
  if (input.answerContract === 'aggregate') {
    return input.readMode === 'transcript' ? 'chat.transcript_count' : 'chat.aggregate_unavailable'
  }

  if (input.readMode === 'topic_search') return 'chat.topic_search'
  // One conversation named by its reference is the same page for every other contract: summarising it is reading it.
  if (input.readMode === 'transcript') return 'chat.transcript'

  const unserved = UNSERVED_SHAPES[input.answerContract]
  if (unserved) return unserved
  return `chat.${input.readMode}`
}

/**
 * The user's own chat history as a read domain, over one canonical chat reader.
 *
 * Two rules carry this adapter, and both are about the same thing. First, the requesting user is
 * passed to every gateway call as `ownerUserId` and there is no code path that omits it: three
 * distinct owners share the measured tenant, so a tenant-only read would return another person's
 * private conversations. Second, a reference this user cannot read raises `not_found` with the
 * SAME sentence an unknown reference raises — the gateway owns that sentence and both call sites
 * take it from there, because two spellings of "no" are an existence oracle over private chat.
 */
export class ChatReadAdapter implements ReadAdapter<
  ChatWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = CHAT_READ_DOMAIN

  constructor(private readonly gateway: ChatCanonicalReadGateway,
    private readonly summary?: (input: Parameters<typeof import('./chatRunSummary').chatRunSummary>[1]) =>
      ReturnType<typeof import('./chatRunSummary').chatRunSummary>,
    /** The chat that stands in the caller's context as a whole. No read returns it again. */
    private readonly inContext: () => string | undefined = chatInContext) {}

  private refuseCurrent(thread: string | undefined) {
    if (thread && thread.toLowerCase() === this.inContext()?.toLowerCase()) invalid(CURRENT_CHAT_NOT_READ)
  }

  async read(input: ChatWorkspaceReadInput, serverPage?: ServerReadPage): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (serverPage && (input.continuationToken || input.readMode === 'topic_search' || input.answerContract === 'aggregate')) invalid('Server Chat continuation requires a page read without a public token.')
    // Conditional requiredness cannot be expressed inside a discriminated-union member, so it is
    // enforced here and names the exact field. A field belonging to the other read mode fails the
    // same way rather than being accepted and ignored: silent acceptance of a filter nobody applies
    // is the defect class this facade replaced.
    if (input.title !== undefined && input.readMode !== 'thread_recency' && input.readMode !== 'topic_search')
      invalid('Filter titles with {"domain":"chat","read_mode":"thread_recency","answer_contract":"list","title":"meeting"}.')
    switch (input.readMode) {
      case 'run_summary': {
        if (!input.recordRef || input.dateRange || input.topicTerms || input.includeArchived !== undefined ||
            input.continuationToken || !['fact', 'list'].includes(input.answerContract))
          invalid('Use run_summary with a completed answer path and fact or list.')
        let target: ReturnType<typeof parseChatTranscriptRecordRef>
        try { target = parseChatTranscriptRecordRef(input.recordRef) } catch { invalid('Use the exact message path of a completed answer.') }
        if (!target.threadId || !target.messageId) invalid('Use an answer path, not a conversation heading.')
        this.refuseCurrent(target.threadId)
        const result = await this.summary?.({ tenantId: input.tenantId, userId: input.userId,
          threadId: target.threadId, messageId: target.messageId })
        if (!result) throw new ReadAdapterRequestError('not_found', 'No authorized measurement is available for this answer.')
        return buildReadAdapterResult({
          records: [result.record], sourceRefs: result.refs, examinedCount: 1, hasMore: false,
          predicateExhausted: true, negativeClaimsAllowed: false, authority: authority(), queryShape: 'chat.run_summary',
          answerContract: input.answerContract, limitations: ['One completed run only. Data equivalence and relative speed are unverified.'],
          continuation: { supported: false, token: null },
        })
      }
      case 'memory_receipt':
        return this.memoryReceipt(input)
      case 'topic_search':
        if (input.recordRef) invalid('Chat topic_search does not take record_ref; use transcript for one conversation.')
        if (!input.question?.trim()) invalid('Chat topic_search requires question for domain-local meaning search.')
        break
      case 'thread_recency':
        if (input.recordRef) {
          invalid(
            'workspace_read chat read_mode=thread_recency does not take record_ref. Use read_mode=transcript to read one conversation by reference.'
          )
        }
        break
      case 'transcript':
        if (!input.recordRef) {
          invalid(
            'workspace_read chat read_mode=transcript requires record_ref (chat_thread:<uuid> or chat_message:<uuid>).'
          )
        }
        if (input.dateRange) {
          invalid(
            'workspace_read chat read_mode=transcript reads one conversation whole; date_range is not applied to it. Use read_mode=thread_recency to narrow conversations by time.'
          )
        }
        if (input.includeArchived !== undefined) {
          invalid(
            'workspace_read chat read_mode=transcript is addressed by record_ref alone; include_archived is not applied to it. An archived conversation is readable by its reference.'
          )
        }
        if (input.answerContract === 'aggregate' && input.continuationToken) {
          invalid(
            'workspace_read chat answer_contract=aggregate reads the whole conversation count and does not take continuation_token.'
          )
        }
        break
      default:
        invalid("workspace_read chat read_mode must be 'thread_recency', 'transcript', 'topic_search', 'run_summary' or 'memory_receipt'.")
    }
    if (input.readMode !== 'topic_search' && input.topicTerms !== undefined)
      invalid('Chat topic_terms is only applied by read_mode=topic_search.')

    const shape = selectChatReadShape({
      answerContract: input.answerContract,
      readMode: input.readMode,
    })
    if (shape in UNSERVED_LIMITATIONS) return this.unservedRead(input, shape)

    if (input.readMode === 'transcript') return this.transcript(input, serverPage)
    if (input.readMode === 'topic_search') return this.topicSearch(input)
    return this.threadRecency(input, serverPage)
  }

  private async memoryReceipt(input: ChatWorkspaceReadInput): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const jobId = /^memory_receipt:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(input.recordRef ?? '')?.[1]
    if (!jobId || !['list', 'fact'].includes(input.answerContract) || input.dateRange || input.includeArchived !== undefined ||
        input.question || input.topicTerms) {
      invalid('Chat memory_receipt uses the record_ref from the memory block and answer_contract=list or fact. For later pages supply the issued continuation_token.')
    }
    const page = input.receiptThreadId ? await this.gateway.memoryReceipt?.({ tenantId: input.tenantId,
      userId: input.userId, threadId: input.receiptThreadId, jobId, continuationToken: input.continuationToken }) : null
    if (!page) throw new ReadAdapterRequestError('not_found', 'The memory receipt could not be read.')
    return buildReadAdapterResult({
      records: page.records,
      sourceRefs: [],
      examinedCount: page.total,
      hasMore: page.nextToken !== null,
      predicateExhausted: page.nextToken === null,
      negativeClaimsAllowed: false,
      authority: { ...authority(), entity: 'memory_receipt', source_of_truth: 'chat-memory-pass-receipt' },
      queryShape: 'chat.memory_receipt',
      answerContract: input.answerContract,
      continuation: { supported: true, token: page.nextToken },
      limitations: [
        'These are historical outcomes of the selected memory pass. They do not establish which entries are currently active.',
        'If a result has value_fragment=true, join the value fragments for that entry in character_offset order.',
      ],
    })
  }

  private async topicSearch(input: ChatWorkspaceReadInput): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const result = await this.gateway.topicSearch({ tenantId: input.tenantId,ownerUserId: input.userId,
      inContext: this.inContext(),
      title: input.title, question: input.question!,topicTerms: input.topicTerms,count: input.count,
      continuationToken: input.continuationToken,since: input.dateRange?.from,until: input.dateRange?.to,
      deliveredChats: input.deliveredChats,includeArchived: input.includeArchived,signal: input.signal })
    const page = this.envelope({ input: input.answerContract === 'list' ? {...input,answerContract:'research'} : input,
      executedShape: result.executed_shape,records: result.threads,sourceRefs: result.threads.map(row=>row.ref),
      coverage: result.coverage,limitations: result.limitations,
      continuation: {supported:true,token:result.continuation_token},stageTimings: result.stage_timings })
    // The best matches come first and every page checks the sources of its answers. So the rest is read when it is asked
    // for with page next, not in advance.
    if (result.continuation_token) page.meta.response_full = true
    return page
  }

  private async threadRecency(
    input: ChatWorkspaceReadInput, serverPage?: ServerReadPage
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const result = await this.gateway.threadRecency({
      inContext: this.inContext(),
      deliveredChats: input.deliveredChats,
      tenantId: input.tenantId,
      // The actor gate. Not optional, not derived, and not widened to the tenant anywhere below.
      ownerUserId: input.userId,
      count: input.count,
      continuationToken: input.continuationToken,
      title: input.title,
      since: input.dateRange?.from,
      until: input.dateRange?.to,
      ...(input.activityMessageWindow ? { activityMessageWindow: input.activityMessageWindow } : {}),
      includeArchived: input.includeArchived,
      signal: input.signal,
    }, serverPage)

    return this.envelope({
      input,
      ...(serverPage ? {serverCheckpoint:result.server_checkpoint ?? null} : {}),
      executedShape: result.executed_shape,
      records: result.threads as unknown as Array<Record<string, unknown>>,
      sourceRefs: result.threads.map((thread) => thread.ref),
      coverage: result.coverage,
      limitations: result.limitations,
      continuation: { supported: true, token: result.continuation_token },
      stageTimings: result.stage_timings,
    })
  }

  private async transcript(
    input: ChatWorkspaceReadInput, serverPage?: ServerReadPage
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let ref: ReturnType<typeof parseChatTranscriptRecordRef>
    try {
      ref = parseChatTranscriptRecordRef(input.recordRef!)
    } catch (error) {
      invalid(
        `workspace_read chat read_mode=transcript: ${error instanceof Error ? error.message : 'record_ref is not a usable conversation reference.'}`
      )
    }
    if (ref.anchorMessageId && input.answerContract === 'aggregate')
      invalid('An exact conversation count requires a chat_thread reference.')
    if (ref.messageId && (input.answerContract === 'aggregate' || serverPage)) {
      invalid('An exact message uses answer_contract=fact or list and the returned continuation_token for subsequent pages.')
    }

    this.refuseCurrent(ref.threadId)
    const result = await this.gateway.transcript({
      tenantId: input.tenantId,
      ownerUserId: input.userId,
      ...ref,
      aggregateOnly: input.answerContract === 'aggregate',
      ...(input.activityMessageWindow ? { activityMessageWindow: input.activityMessageWindow } : {}),
      ...(input.continuationToken === undefined ? {} : { continuationToken: input.continuationToken }),
      signal: input.signal,
    }, serverPage)

    if (result.status === 'not_found') {
      // One error, one sentence, for both "no such conversation" and "not this user's". A reference
      // that names nothing is not an empty read either: reporting it as one is how "we never
      // discussed that" gets said about a conversation that is simply not readable here.
      throw new ReadAdapterRequestError(
        'not_found',
        chatThreadNotFoundMessage(result.retrieval.thread_ref)
      )
    }

    // A message path alone names its chat only after the read.
    this.refuseCurrent(result.threads[0]?.ref.slice('chat_thread:'.length))

    return this.envelope({
      input,
      ...(serverPage ? {serverCheckpoint:result.server_checkpoint ?? null} : {}),
      executedShape: result.executed_shape,
      records: result.threads as unknown as Array<Record<string, unknown>>,
      sourceRefs: [...result.threads.map(thread => thread.ref),
        ...(ref.anchorMessageId ? [`chat_message:${ref.anchorMessageId}`] : [])],
      coverage: result.coverage,
      limitations: result.limitations,
      // Transcript reads support continuation even when this page is exhausted; the token and
      // coverage independently describe whether there is another page to request. An aggregate
      // count has no message page to continue.
      continuation: {
        supported: result.executed_shape === 'chat.transcript',
        token: result.continuation_token,
      },
      stageTimings: result.stage_timings,
    })
  }

  /** A read that ran nothing, because no reviewed shape can serve the contract. */
  private unservedRead(
    input: ChatWorkspaceReadInput,
    executedShape: string
  ): ReadAdapterResult<Record<string, unknown>> {
    return this.envelope({
      input,
      executedShape,
      records: [],
      sourceRefs: [],
      coverage: {
        returned_count: 0,
        requested_count: input.count,
        has_more: false,
        predicate_exhausted: false,
        negative_claims_allowed: false,
        examined_count: 0,
      },
      limitations: [UNSERVED_LIMITATIONS[executedShape]!],
      continuation: { supported: false, token: null },
    })
  }

  private envelope(input: {
    input: ChatWorkspaceReadInput
    executedShape: string
    records: Array<Record<string, unknown>>
    sourceRefs: string[]
    coverage: {
      returned_count: number
      requested_count: number
      has_more: boolean
      predicate_exhausted: boolean
      negative_claims_allowed: boolean
      examined_count: number
      shown_before?: number
      omitted_count?: number
    }
    limitations: string[]
    continuation: ReadAdapterMeta['continuation']
    /** Absent for a shape that ran nothing, which is not the same as a shape that was fast. */
    stageTimings?: ReadAdapterMeta['stage_timings']
    serverCheckpoint?: ServerReadCheckpoint | null
  }): ReadAdapterResult<Record<string, unknown>> {
    const page = buildReadAdapterResult({
      records: input.records,
      sourceRefs: input.sourceRefs,
      examinedCount: input.coverage.examined_count,
      hasMore: input.coverage.has_more,
      predicateExhausted: input.coverage.predicate_exhausted,
      negativeClaimsAllowed: input.coverage.negative_claims_allowed,
      limitations: [...input.limitations, ...CHAT_READ_LIMITATIONS],
      authority: authority(),
      queryShape: input.executedShape,
      answerContract: input.input.answerContract,
      // Chat resolves no identity: the conversations ARE the records and the actor is the session's
      // own user, never a name this read had to match. A resolution block here would be theatre.
      resolution: null,
      continuation: input.continuation,
      stageTimings: input.stageTimings,
    })
    // The gateway counts a transcript page in messages, while its records are the page's threads.
    // Keep that declared count so examined/returned/omitted share one unit.
    page.meta.coverage.returned_count = input.coverage.returned_count
    if (input.coverage.shown_before !== undefined) page.meta.coverage.shown_before = input.coverage.shown_before
    if (input.coverage.omitted_count !== undefined) page.meta.coverage.omitted_count = input.coverage.omitted_count
    if (input.executedShape === 'chat.thread_recency' || input.executedShape === 'chat.topic_search') {
      const { from, to } = input.input.dateRange ?? {}
      const title = input.input.title ? { title: input.input.title } : {}
      page.meta.predicate_facts = { requested: { ...input.input.dateRange, ...title }, unserved_fields: [],
        executed: { ...title, time_field: input.input.activityMessageWindow ? 'message' : 'thread_update',
          from_inclusive: from ?? null, to_exclusive: to ?? null,
          include_archived: input.input.includeArchived ?? input.executedShape === 'chat.topic_search' } }
    }
    if (input.serverCheckpoint !== undefined) page.meta.server_checkpoint = input.serverCheckpoint
    return page
  }
}
