// Initialize the canonical executor owner before its circular Store dependency.
import './WorkPlannerService'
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

import { MailboxOwnerScopeError } from '../services/MailIdentityService'
import {
  KyselyEvidenceResearchExecutionKernel,
  selectEvidenceDocumentCandidateSeedTerms,
  shouldQueueEvidenceDocumentPreparation,
} from './EvidenceResearchExecutionKernel'

describe('evidence research document candidate seeding', () => {
  it('uses only model-selected mandatory terms when the exact filters require them', () => {
    expect(
      selectEvidenceDocumentCandidateSeedTerms({
        plannedTerms: ['ORMAVO', 'Alex Example', 'fixture394@example.invalid'],
        mandatoryTerms: ['ORMAVO'],
      })
    ).toEqual(['ORMAVO'])
  })

  it('retains all model-planned terms when no mandatory anchor exists', () => {
    expect(
      selectEvidenceDocumentCandidateSeedTerms({
        plannedTerms: ['railway', 'invoice'],
        mandatoryTerms: [],
      })
    ).toEqual(['railway', 'invoice'])
  })
})

describe('evidence research document preparation scheduling', () => {
  it.each(['missing', 'stale', 'failed_retryable', 'in_progress'] as const)(
    'creates an explicit preparation dependency for %s work',
    (state) => {
      expect(
        shouldQueueEvidenceDocumentPreparation({
          state,
          queuePreparation: true,
        })
      ).toBe(true)
    }
  )

  it('does not queue preparation when the research contract disables it', () => {
    expect(
      shouldQueueEvidenceDocumentPreparation({
        state: 'in_progress',
        queuePreparation: false,
      })
    ).toBe(false)
  })

  it.each(['ready_reusable', 'blocked_unsupported'] as const)(
    'does not requeue terminal %s preparation',
    (state) => {
      expect(
        shouldQueueEvidenceDocumentPreparation({
          state,
          queuePreparation: true,
        })
      ).toBe(false)
    }
  )
})

// ProjectMem #1293: every mail statement the kernel issues reads only the acting user's own
// active mailboxes, looked up in the statement's own transaction.
const tenantId = '11111111-1111-4111-8111-111111111111'
const actorUserId = '22222222-2222-4222-8222-222222222222'
const ownedAccountId = '33333333-3333-4333-8333-333333333333'
const foreignAccountId = '44444444-4444-4444-8444-444444444444'

function capturingKernel(
  options: { ownedAccountIds?: string[]; presentAccountIds?: string[]; queryError?: (query: CompiledQuery) => unknown; termCounts?: Record<string, number> } = {}
) {
  const statements: CompiledQuery[] = []
  const respond = (query: CompiledQuery): unknown[] => {
    if (query.sql.includes('unnest(') && query.sql.includes('"email_message" as "em"')) {
      return (options.presentAccountIds ?? options.ownedAccountIds ?? [ownedAccountId])
        .map(source_account_id => ({ source_account_id }))
    }
    if (query.sql.includes('public.integration_account')) {
      return (options.ownedAccountIds ?? [ownedAccountId]).map((id) => ({ id }))
    }
    if (query.sql.includes('from "integration_account"') && query.sql.includes('"provider" in')) {
      // Every mail identity in the tenant, the other user's included.
      return [ownedAccountId, foreignAccountId].map((id) => ({
        id,
        provider: 'google',
        account_email: `${id.slice(0, 4)}@example.test`,
        account_label: null,
        status: 'active',
        is_primary: false,
      }))
    }
    if (query.sql.includes('"em"."id" in') && query.parameters.includes('foreign-message')) {
      // Only the owned selected message passes the owner predicate.
      return [{ id: 'owned-message' }]
    }
    if (query.sql.includes('sara_email_sparse_candidate_page_lookup')) {
      return [{ message_id: 'message-1', sparse_score: 1 }]
    }
    if (query.sql.includes('sara_email_term_counts')) {
      return query.parameters.slice(3).map((term) => ({
        term,
        matches: options.termCounts?.[String(term)] ?? 3,
      }))
    }
    if (query.sql.includes('"email_message" as "em"')) {
      return [
        {
          id: 'message-1',
          source_account_id: ownedAccountId,
          sent_at: new Date('2026-09-24T10:00:00.000Z'),
          received_at: null,
          ingested_at: new Date('2026-09-24T10:00:00.000Z'),
          matches: 3,
        },
      ]
    }
    return []
  }
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      const error = options.queryError?.(query)
      if (error) throw error
      return { rows: respond(query) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by the kernel')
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
  return { kernel: new KyselyEvidenceResearchExecutionKernel(db), statements }
}

const readsMail = (query: CompiledQuery) =>
  /"email_message" as "(em|message)"|"email_attachment" as "attachment"|_candidate_page_lookup|sara_email_term_counts/.test(
    query.sql
  )
const isMailboxLookup = (query: CompiledQuery) => query.sql.includes('public.integration_account')

function ownerPredicate(alias: string) {
  return new RegExp(
    `\\("${alias}"\\."user_id" = \\$\\d+::uuid AND "${alias}"\\."source_account_id" = ANY\\(ARRAY\\[\\$\\d+\\]::uuid\\[\\]\\)\\)`
  )
}

function expectOwnerScoped(query: CompiledQuery, alias: string) {
  expect(query.sql).toMatch(ownerPredicate(alias))
  expect(query.parameters).toContain(actorUserId)
  expect(query.parameters).toContain(ownedAccountId)
  expect(query.parameters).not.toContain(foreignAccountId)
}

const request = { question: 'contract evidence', should_any_terms: ['contract'] } as any
const signal = new AbortController().signal
const workspacePartition = {
  partition_key: 'workspace',
  source_account_id: null,
  selected_only: false,
}

describe('batched evidence term cardinality', () => {
  it('passes every distinct term and only resolved owner mailboxes to one bounded definer call, preserving zero counts', async () => {
    const terms = ['contract', 'missing', 'Karl@example.test', 'Auftragsbestätigung']
    const { kernel, statements } = capturingKernel({ termCounts: { missing: 0 } })
    expect(await kernel.countTerms({ tenantId, actorUserId,
      request: { ...request, source_account_ids: [ownedAccountId, foreignAccountId] },
      terms: [' contract ', 'contract', ...terms.slice(1)], signal,
    })).toEqual(terms.map((term) => ({ term, matches: term === 'missing' ? 0 : 3 })))
    const reads = statements.filter(readsMail)
    expect(reads).toHaveLength(1)
    expect(reads[0]!.sql).toContain('public.sara_email_term_counts(')
    expect(reads[0]!.parameters).toEqual([tenantId, actorUserId, ownedAccountId, ...terms])
    expect(reads[0]!.parameters).not.toContain(foreignAccountId)
    expect(statements.filter(isMailboxLookup)).toHaveLength(1)
  })

  it('reports every offered count as unknown after one timeout, without one timeout per term', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const terms = Array.from({ length: 32 }, (_, index) => `term-${index}`)
      const { kernel, statements } = capturingKernel({ queryError: (query) =>
        query.sql.includes('sara_email_term_counts') ? { code: '57014' } : undefined })
      expect(await kernel.countTerms({ tenantId, actorUserId, request, terms, signal }))
        .toEqual(terms.map((term) => ({ term, matches: -1 })))
      expect(statements.filter(readsMail)).toHaveLength(1)
      expect(statements.filter((query) => query.sql.includes("set_config('statement_timeout'")))
        .toHaveLength(1)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally { warn.mockRestore() }
  })

  it('issues no count query without a readable mailbox or after deadline expiry', async () => {
    const terms = ['contract', 'missing']
    const denied = capturingKernel({ ownedAccountIds: [] })
    expect(await denied.kernel.countTerms({ tenantId, actorUserId, request, terms, signal })).toEqual([])
    expect(denied.statements.filter(readsMail)).toHaveLength(0)
    const expired = capturingKernel()
    expect(await expired.kernel.countTerms({ tenantId, actorUserId, request, terms, signal,
      deadline: { now: () => 2_000, slice_deadline_at_ms: 1_000 },
    })).toEqual(terms.map((term) => ({ term, matches: -1 })))
    expect(expired.statements).toHaveLength(0)
  })

  it('lets cancellation win over a completed batch instead of reporting counts or unknowns', async () => {
    const controller = new AbortController()
    const reason = new DOMException('Cancelled', 'AbortError')
    const { kernel } = capturingKernel({ queryError: (query) => {
      if (query.sql.includes('sara_email_term_counts')) controller.abort(reason)
    } })
    await expect(kernel.countTerms({ tenantId, actorUserId, request,
      terms: ['contract', 'missing'], signal: controller.signal,
    })).rejects.toBe(reason)
  })
})

describe('evidence research bounded statement diagnostics', () => {
  it.each([
    { code: '57014', message: 'private statement and parameters must not be logged' },
    { message: 'canceling statement due to statement timeout: private search text' },
  ])('labels a timeout without exposing SQL, values, or raw errors', async (error) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const { kernel, statements } = capturingKernel({
        queryError: (query) => (query.sql.includes('sara_email_term_counts') ? error : undefined),
      })
      const result = await kernel.countTerms({
        tenantId,
        actorUserId,
        request,
        terms: ['private search text'],
        deadline: { now: () => 1_000, slice_deadline_at_ms: 2_234 },
        signal,
      })
      expect(result).toEqual([{ term: 'private search text', matches: -1 }])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith('[evidence-research] bounded statement timed out', {
        event: 'evidence_research_statement_timeout',
        phase: 'email_discovery',
        query_label: 'email.term_count',
        configured_statement_timeout_ms: 5_000,
        statement_timeout_ms: 1_234,
      })
      const timeoutStatement = statements.find((query) =>
        query.sql.includes("set_config('statement_timeout'")
      )
      expect(timeoutStatement?.parameters).toEqual(['1234'])
      const logged = JSON.stringify(warn.mock.calls)
      for (const privateValue of [tenantId, actorUserId, 'private', 'count(*)', error.message]) {
        expect(logged).not.toContain(privateValue)
      }
    } finally {
      warn.mockRestore()
    }
  })

  it('does not relabel unrelated failures or successful statements as timeouts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const failure = new Error('unrelated query failure')
      const { kernel } = capturingKernel({
        queryError: (query) => (query.sql.includes('sara_email_term_counts') ? failure : undefined),
      })
      await expect(
        kernel.countTerms({ tenantId, actorUserId, request, terms: ['contract'], signal })
      ).rejects.toBe(failure)
      expect(
        await capturingKernel().kernel.countTerms({
          tenantId,
          actorUserId,
          request,
          terms: ['contract'],
          signal,
        })
      ).toEqual([{ term: 'contract', matches: 3 }])
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('evidence research kernel mailbox owner scope', () => {
  it('scopes the indexed candidate lookup and both candidate loads to the actor', async () => {
    const { kernel, statements } = capturingKernel()
    await kernel.discoverCandidates({
      tenantId,
      actorUserId,
      request,
      partition: workspacePartition,
      cursor: null,
      pageSize: 10,
      signal,
    })

    const sparse = statements.find((query) =>
      query.sql.includes('sara_email_sparse_candidate_page_lookup')
    )!
    // The lookup widens to every account on NULL or an empty array; it gets the owned ones.
    expect(sparse.sql).not.toMatch(/NULL::uuid\[\]/)
    expect(sparse.sql).toMatch(/ARRAY\[\$\d+\]::uuid\[\]/)
    expect(sparse.parameters).toContain(ownedAccountId)
    const loads = statements.filter((query) => query.sql.includes('"email_message" as "em"'))
    expect(loads).toHaveLength(2)
    loads.forEach((query) => expectOwnerScoped(query, 'em'))
    // One owned-mailbox lookup per mail statement, each inside that statement's transaction.
    expect(statements.filter(isMailboxLookup)).toHaveLength(statements.filter(readsMail).length)
  })

  it('never reads a partition whose mailbox belongs to another user', async () => {
    const { kernel, statements } = capturingKernel()
    await expect(
      kernel.discoverCandidates({
        tenantId,
        actorUserId,
        request,
        partition: {
          partition_key: `mailbox:${foreignAccountId}`,
          source_account_id: foreignAccountId,
          selected_only: false,
        },
        cursor: null,
        pageSize: 10,
        signal,
      })
    ).rejects.toBeInstanceOf(MailboxOwnerScopeError)
    expect(statements.filter(readsMail)).toHaveLength(0)
  })

  it('scopes the bounded scan, document-parent join, attachments and evaluation reads', async () => {
    const { kernel, statements } = capturingKernel()
    await kernel.discoverCandidates({
      tenantId,
      actorUserId,
      request,
      partition: workspacePartition,
      cursor: null,
      discoveryMode: 'bounded_scan',
      pageSize: 10,
      signal,
    })
    await kernel.discoverDocumentLinkedCandidates({
      tenantId,
      actorUserId,
      request,
      partition: { ...workspacePartition, selected_only: true, selected_message_ids: ['m-1'] },
      cursor: null,
      pageSize: 10,
      signal,
    })
    await kernel.discoverAttachments({
      tenantId,
      actorUserId,
      messageCandidates: [{ metadata: { message_id: 'message-1' } } as any],
      signal,
    })
    await kernel.evaluateCandidates({
      tenantId,
      actorUserId,
      runId: 'run-1',
      request,
      candidates: [
        {
          id: 'candidate-1',
          candidate_key: 'email:message-1',
          source_kind: 'email_message',
          source_ref: 'email_message:message-1',
          metadata: { message_id: 'message-1' },
        } as any,
      ],
      signal,
    })

    const emReads = statements.filter((query) => query.sql.includes('"email_message" as "em"'))
    expect(emReads.length).toBeGreaterThanOrEqual(3)
    emReads.forEach((query) => expectOwnerScoped(query, 'em'))
    const documentJoin = emReads.find((query) => query.sql.includes('"email_attachment"'))!
    expect(documentJoin.sql).toMatch(ownerPredicate('attachment'))
    const attachments = statements.find((query) =>
      query.sql.includes('from "email_attachment" as "attachment"')
    )!
    expectOwnerScoped(attachments, 'attachment')
    const evaluation = statements.find((query) =>
      query.sql.includes('"email_message" as "message"')
    )!
    expectOwnerScoped(evaluation, 'message')
    expect(evaluation.sql).toMatch(/mr\.no_ai_usage = TRUE/)
  })

  it('counts terms only in owned mailboxes and reports no cardinality without one', async () => {
    const scoped = capturingKernel()
    const counted = await scoped.kernel.countTerms({
      tenantId,
      actorUserId,
      request: { ...request, source_account_ids: [ownedAccountId, foreignAccountId] },
      terms: ['contract'],
      signal,
    })
    expect(counted).toEqual([{ term: 'contract', matches: 3 }])
    const count = scoped.statements.find((query) => query.sql.includes('sara_email_term_counts'))!
    expect(count.parameters).toEqual([tenantId, actorUserId, ownedAccountId, 'contract'])

    const none = capturingKernel({ ownedAccountIds: [] })
    expect(
      await none.kernel.countTerms({ tenantId, actorUserId, request, terms: ['contract'], signal })
    ).toEqual([])
    expect(none.statements.filter(readsMail)).toHaveLength(0)
  })

  it('derives workspace identity from the actor own accounts and outbound mail', async () => {
    const { kernel, statements } = capturingKernel()
    await kernel.workspaceIdentity({ tenantId, actorUserId, signal })

    const accounts = statements.find((query) => query.sql.includes('from "integration_account"'))!
    expect(accounts.sql).toMatch(/"user_id" = \$\d+/)
    expect(accounts.parameters).toContain(actorUserId)
    const outbound = statements.find((query) => query.sql.includes('"email_message" as "em"'))!
    expectOwnerScoped(outbound, 'em')
  })

  it.each([null, '', 'not-a-uuid'])(
    'refuses actor %j before issuing any statement',
    async (badActor) => {
      const { kernel, statements } = capturingKernel()
      const actor = badActor as unknown as string
      await expect(
        kernel.discoverCandidates({
          tenantId,
          actorUserId: actor,
          request,
          partition: workspacePartition,
          cursor: null,
          pageSize: 10,
          signal,
        })
      ).rejects.toBeInstanceOf(MailboxOwnerScopeError)
      await expect(
        kernel.evaluateCandidates({
          tenantId,
          actorUserId: actor,
          runId: 'run-1',
          request,
          candidates: [],
          signal,
        })
      ).rejects.toBeInstanceOf(MailboxOwnerScopeError)
      await expect(
        kernel.workspaceIdentity({ tenantId, actorUserId: actor, signal })
      ).rejects.toBeInstanceOf(MailboxOwnerScopeError)
      expect(statements).toHaveLength(0)
    }
  )

  it('scopes a run request to the actor mailboxes, dropping and disclosing a foreign one', async () => {
    const { kernel } = capturingKernel()
    const requested = await kernel.scopeRequestToActorMailboxes({
      tenantId,
      actorUserId,
      request: { ...request, source_account_ids: [ownedAccountId, foreignAccountId] },
    })
    expect(requested.request.source_account_ids).toEqual([ownedAccountId])
    expect(requested.mailboxScope.droppedSourceAccountIds).toEqual([foreignAccountId])
    expect(requested.limitation).toMatch(
      /1 requested source account\(s\) are not an active mailbox/
    )

    // Without a request, only the actor's mailboxes become partitions, with only their addresses.
    const workspace = await kernel.scopeRequestToActorMailboxes({ tenantId, actorUserId, request })
    expect(workspace.request.source_account_ids).toEqual([ownedAccountId])
    expect(workspace.request.account_emails).toEqual(['3333@example.test'])

    const none = await capturingKernel({ ownedAccountIds: [] }).kernel.scopeRequestToActorMailboxes(
      { tenantId, actorUserId, request }
    )
    expect(none.mailboxScope).toMatchObject({ outcome: 'no_active_mailbox', readable: false })
    expect(none.limitation).toMatch(/not evidence that no such mail exists/)
  })

  it('probes each covered account for a usable mail, keeping all accounts when presence is unknown', async () => {
    const { kernel, statements } = capturingKernel({ presentAccountIds: [] })
    const empty = await kernel.scopeRequestToActorMailboxes({ tenantId, actorUserId, request })
    expect(empty.request.source_account_ids).toEqual([])
    expect(empty.emptySourceAccountIds).toEqual([ownedAccountId])
    const presence = statements.find(query => query.sql.includes('unnest('))!
    expect(presence.sql).toContain('where exists')
    expect(presence.sql).toContain('"em"."source_account_id" = "account"."source_account_id"')
    expect(presence.sql).toContain('"em"."deleted_at" is null')
    expect(presence.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
    expect(presence.sql).not.toContain('distinct')
    expectOwnerScoped(presence, 'em')

    const unknown = await capturingKernel({ queryError: query =>
      query.sql.includes('unnest(') ? new Error('presence unavailable') : undefined,
    }).kernel.scopeRequestToActorMailboxes({ tenantId, actorUserId, request })
    expect(unknown.request.source_account_ids).toEqual([ownedAccountId])
    expect(unknown.emptySourceAccountIds).toEqual([])
    expect(unknown.limitation).toContain('all readable mailboxes remain in scope')
  })

  it('drops and discloses selected messages outside the actor mailboxes, and never widens', async () => {
    const { kernel, statements } = capturingKernel()
    const mixed = await kernel.scopeRequestToActorMailboxes({
      tenantId,
      actorUserId,
      request: { ...request, selected_message_ids: ['owned-message', 'foreign-message'] },
    })
    expect(mixed.request.selected_message_ids).toEqual(['owned-message'])
    expect(mixed.limitation).toMatch(/1 selected message\(s\) are not in the acting user/)
    const check = statements.find((query) => query.parameters.includes('foreign-message'))!
    expectOwnerScoped(check, 'em')

    const foreignOnly = await capturingKernel().kernel.scopeRequestToActorMailboxes({
      tenantId,
      actorUserId,
      request: { ...request, selected_message_ids: ['foreign-message', 'other-foreign'] },
    })
    // Not the actor's whole mailbox: nothing is readable, and the run says so.
    expect(foreignOnly.mailboxScope).toMatchObject({
      readable: false,
      outcome: 'requested_mailboxes_not_owned',
    })
    expect(foreignOnly.limitation).toMatch(/not evidence that no such mail exists/)
  })
})

describe('complete-source evaluation batches', () => {
  it('reads fifty distinct mails, preserving exact source citations and a partial-source resume', async () => {
    const candidates = Array.from({ length: 50 }, (_, index) => ({
      id: `candidate-${index}`, candidate_key: `email:message-${index}`,
      source_kind: 'email_message' as const, source_ref: `email_message:message-${index}`,
      partition_key: 'workspace', ordinal: index, metadata: { thread_id: `thread-${index}` },
    }))
    const messageDetail = vi.fn(async ({ messageRef, continuationToken }: any) => ({
      message: { body_preview: `Complete page for ${messageRef}:${continuationToken ?? 'start'}`,
        body_source: 'body_text', thread_ref: `email_thread:${messageRef}`, subject: 'Contract activity' },
      continuation_token: messageRef === candidates[17]!.source_ref && !continuationToken ? 'page-2' : null,
    }))
    const kernel = new KyselyEvidenceResearchExecutionKernel({} as any, { messageDetail } as any)
    const input = { tenantId, actorUserId, runId: 'research-run', request, candidates,
      completeSources: true, signal }
    const first = await kernel.evaluateCandidates(input)
    expect(first.source_reads).toHaveLength(18)
    expect(first.source_reads?.at(-1)).toMatchObject({ candidate_id: 'candidate-17', complete: false,
      next_source_cursor: 'page-2' })
    const resumed = await kernel.evaluateCandidates({ ...input, candidates: candidates.slice(17), sourceCursor: 'page-2' })
    expect(resumed.source_reads).toHaveLength(33)
    expect(resumed.source_reads?.every((receipt) => receipt.complete)).toBe(true)
    expect(messageDetail).toHaveBeenCalledTimes(51)
    expect(messageDetail.mock.calls.every(([call]) => call.tenantId === tenantId && call.userId === actorUserId)).toBe(true)
    expect(messageDetail.mock.calls[18]?.[0]).toMatchObject({ messageRef: candidates[17]!.source_ref, continuationToken: 'page-2' })
    expect(new Set([...first.source_reads!, ...resumed.source_reads!].filter((receipt) => receipt.complete)
      .map((receipt) => receipt.candidate_id)).size).toBe(50)
    for (const finding of [...first.findings, ...resumed.findings]) {
      expect(finding.source_refs).toEqual([candidates.find((candidate) => candidate.id === finding.candidate_id)!.source_ref])
    }
    expect(first.findings[17]?.finding_key).not.toBe(resumed.findings[0]?.finding_key)
  })
})
