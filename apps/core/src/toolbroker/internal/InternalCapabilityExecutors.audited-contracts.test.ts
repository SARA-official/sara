import { describe, expect, it, vi } from 'vitest'

import {
  buildAtomicContextReadCapability,
  buildDocumentRetrievalCapability,
  buildPublicWebResearchCapability,
  buildTaskRetrievalCapability,
} from '../capabilities/InternalCapabilityCards'
import { ToolBrokerError } from '../errors/ToolBrokerError'
import type { TaskReadModelFilters } from '../../services/TaskReadModelService'
import type { ToolBrokerIntent } from '../types'
import {
  buildInternalReadResult,
  defaultToolBrokerInternalCapabilityExecutors,
  SaraAtomicContextReadInternalExecutor,
  resolveCanonicalAgentRecoveryThread,
  SaraPublicWebInternalExecutor,
  SaraTaskRetrievalInternalExecutor,
  SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
  type ToolBrokerInternalAtomicContextGateway,
} from './InternalCapabilityExecutors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const objectRefId = '33333333-3333-4333-8333-333333333333'

it('binds Atomic claim recovery to the authenticated run, tenant, requesting user and same chat thread', async () => {
  const predicates: Array<[string, unknown]> = []
  const query: any = {
    selectFrom: vi.fn(() => query),
    innerJoin: vi.fn(() => query),
    select: vi.fn(() => query),
    where: vi.fn((field: string, _op: string, value: unknown) => {
      predicates.push([field, value])
      return query
    }),
    whereRef: vi.fn((field: string, _op: string, value: unknown) => { predicates.push([field, value]); return query }),
    executeTakeFirst: vi.fn(async () => {
      const values = Object.fromEntries(predicates)
      return values['run.id'] === 'current-run' &&
        values['run.tenant_id'] === tenantId &&
        values['session.tenant_id'] === tenantId &&
        values['turn.tenant_id'] === tenantId &&
        values['turn.requested_by_user_id'] === userId
        ? { thread_id: 'thread-1', turn_thread_id: 'thread-1' }
        : undefined
    }),
  }
  const db = query as never
  const valid = { tenant_id: tenantId, user_id: userId, agent_session_run_id: 'current-run' }
  expect(await resolveCanonicalAgentRecoveryThread(db, valid)).toBe('thread-1')
  expect(query.innerJoin).toHaveBeenCalledWith(
    'agent_session as session',
    'session.id',
    'run.session_id'
  )
  expect(query.innerJoin).toHaveBeenCalledWith('chat_turn as turn', 'turn.id', 'run.chat_turn_id')
  expect(predicates).toEqual(
    expect.arrayContaining([
      ['session.session_type', 'chat'],
      ['session.source_entity_type', 'chat_thread'],
      ['turn.requested_by_user_id', userId],
      ['run.id', 'current-run'],
      ['request.ai_context_enabled', true],
      ['request.thread_id', 'turn.thread_id'],
    ])
  )
  const rawPredicates = query.where.mock.calls.flatMap(([field]: [unknown]) =>
    field && typeof field === 'object' && 'toOperationNode' in field
      ? [JSON.stringify((field as { toOperationNode: () => unknown }).toOperationNode())] : [])
  const roleGate = rawPredicates.find((value: string) => value.includes("request.role = 'user' OR"))!
  expect(roleGate).toBeDefined()
  // The existing B exception is a server-bound wake, never a client-supplied system role.
  for (const fence of ['proactive.wakeup', 'execution_principal', 'message_id', 'session_wake_cause', 'private_thread.owner_user_id'])
    expect(roleGate).toContain(fence)
  expect(rawPredicates.some((value: string) => value.includes('request.deleted_at IS NULL'))).toBe(true)
  predicates.length = 0
  expect(
    await resolveCanonicalAgentRecoveryThread(db, { ...valid, user_id: 'foreign-user' })
  ).toBeNull()
  predicates.length = 0
  expect(
    await resolveCanonicalAgentRecoveryThread(db, { ...valid, tenant_id: 'foreign-tenant' })
  ).toBeNull()
  predicates.length = 0
  expect(
    await resolveCanonicalAgentRecoveryThread(db, { ...valid, agent_session_run_id: 'foreign-run' })
  ).toBeNull()
  query.executeTakeFirst.mockResolvedValueOnce({
    thread_id: 'thread-1',
    turn_thread_id: 'other-thread',
  })
  predicates.length = 0
  expect(await resolveCanonicalAgentRecoveryThread(db, valid)).toBeNull()
})

function publicWebReadiness(pole: 'providers' | 'empty' | 'undetermined') {
  return pole === 'undetermined'
    ? {
        probe_id: 'public_web_search_provider_readiness' as const,
        label: 'Public Web Search' as const,
        probe_status: 'undetermined' as const,
        providers: null,
      }
    : {
        probe_id: 'public_web_search_provider_readiness' as const,
        label: 'Public Web Search' as const,
        probe_status: 'determined' as const,
        providers: pole === 'providers' ? (['brave'] as const) : [],
      }
}

function taskIntent(overrides: Partial<ToolBrokerIntent> = {}): ToolBrokerIntent {
  return {
    operation: 'read',
    capability_id: 'sara.task.retrieval',
    entity: 'task',
    mode: 'search',
    count: 10,
    coverage_goal: 'bounded',
    result_level: 'preview',
    sort: { semantic_field: 'created_at', direction: 'desc' },
    ...overrides,
  }
}

function publicWebIntent(mode: 'search' | 'page_read'): ToolBrokerIntent {
  return {
    operation: 'read',
    capability_id: 'sara.web.research',
    entity: 'web',
    mode,
    query: mode === 'search' ? 'current report' : undefined,
    url: mode === 'page_read' ? 'https://example.test/report' : undefined,
    count: 5,
    coverage_goal: 'bounded',
    result_level: 'preview',
  }
}

function publicPageResult(overrides: Record<string, unknown> = {}) {
  return {
    status: 'ok' as const,
    url: 'https://example.test/report',
    final_url: 'https://example.test/report',
    content_type: 'text/html',
    title: 'Current report',
    text: 'current public report range',
    metadata: {
      fetched_at: '2026-09-09T07:00:00.000Z',
      content_length_bytes: 27,
      text_length_chars: 27,
      extraction_method: 'http_html' as const,
    },
    links: [],
    warnings: [],
    ...overrides,
  }
}

describe('audited internal Tool Broker executor contracts', () => {
  it.each([undefined, { status: 'todo' }] as const)(
    'mechanically defaults a missing task page to page 1 for filters=%j',
    async (filters) => {
      const list = vi.fn(async (_input: TaskReadModelFilters) => ({
        items: [],
        page_info: {
          page: 1,
          page_size: 10,
          total: 0,
          total_pages: 0,
          has_next_page: false,
          has_previous_page: false,
        },
        status_totals: {
          backlog: 0,
          todo: 0,
          in_progress: 0,
          review: 0,
          done: 0,
          cancelled: 0,
        },
        task_scope: {
          query_applied: false,
          query_match_count: 0,
          structural_scope_count: 0,
        },
      }))
      const executor = new SaraTaskRetrievalInternalExecutor({ list })
      const intent = executor.validateIntent(taskIntent({ filters }))

      expect(intent.filters).toMatchObject({ page: 1 })
      await executor.execute({
        tenantId,
        requestedBy: userId,
        intent,
        traceId: 'trace-task',
        signal: new AbortController().signal,
      })
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ tenantId, page: 1 }))
    }
  )

  it('allows complete requested-window coverage for a UTC-inclusive task created_at date_range', async () => {
    const from = '2026-08-01T08:00:00.000Z'
    const to = '2026-08-02T08:00:00.000Z'
    const list = vi.fn(async () => ({
      items: [],
      page_info: {
        page: 1,
        page_size: 10,
        total: 0,
        total_pages: 0,
        has_next_page: false,
        has_previous_page: false,
      },
      status_totals: {
        backlog: 0,
        todo: 0,
        in_progress: 0,
        review: 0,
        done: 0,
        cancelled: 0,
      },
      task_scope: {
        query_applied: false,
        query_match_count: 0,
        structural_scope_count: 0,
      },
    }))
    const executor = new SaraTaskRetrievalInternalExecutor({ list })
    const intent = executor.validateIntent(taskIntent({ date_range: { from, to } }))
    const execution = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent,
      traceId: 'trace-task-date-range',
      signal: new AbortController().signal,
    })

    expect(intent.date_range).toEqual({ from, to })
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        createdAtRange: { from: new Date(from), to: new Date(to) },
      })
    )
    expect(execution.task_scope?.date_range).toEqual({
      field: 'created_at',
      from,
      to,
      timezone: 'UTC',
      bounds: 'inclusive',
    })
    expect(
      buildInternalReadResult({
        intent,
        execution,
        traceId: 'trace-task-date-range',
        adapter: { id: 'sara.task-read-model', version: '1.0.0' },
        resource: executor.resource,
      })
    ).toMatchObject({
      task_scope: {
        date_range: {
          field: 'created_at',
          from,
          to,
          timezone: 'UTC',
          bounds: 'inclusive',
        },
      },
      coverage: {
        status: 'complete_for_request',
        scope: 'requested_window',
        completeness: 'complete_for_request',
        negative_claims_allowed: true,
      },
    })
  })

  it('does not claim complete coverage for tasks with an unbounded created_at scope', async () => {
    const list = vi.fn(async () => ({
      items: [],
      page_info: {
        page: 1,
        page_size: 10,
        total: 0,
        total_pages: 0,
        has_next_page: false,
        has_previous_page: false,
      },
      status_totals: {
        backlog: 0,
        todo: 0,
        in_progress: 0,
        review: 0,
        done: 0,
        cancelled: 0,
      },
      task_scope: {
        query_applied: false,
        query_match_count: 0,
        structural_scope_count: 0,
      },
    }))
    const executor = new SaraTaskRetrievalInternalExecutor({ list })
    const intent = executor.validateIntent(taskIntent({ filters: { page: 1 } }))
    const execution = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent,
      traceId: 'trace-task-unbounded-date-scope',
      signal: new AbortController().signal,
    })

    // Keep page completion for the actual unfiltered list request, but do not expose it as
    // complete_for_request coverage without finite temporal bounds.
    expect(execution.complete_for_request).toBe(true)
    const result = buildInternalReadResult({
      intent,
      execution,
      traceId: 'trace-task-unbounded-date-scope',
      adapter: { id: 'sara.task-read-model', version: '1.0.0' },
      resource: executor.resource,
    })

    expect(result).toMatchObject({
      status: 'partial',
      task_scope: {
        date_range: {
          field: 'created_at',
          from: null,
          to: null,
          timezone: 'UTC',
          bounds: 'inclusive',
        },
      },
      coverage: {
        status: 'partial',
        scope: 'search_scope',
        completeness: 'partial',
        negative_claims_allowed: false,
      },
    })
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: 'PARTIAL_RESULT',
        message: expect.stringContaining('unbounded created_at scope'),
      })
    )
  })

  it('rejects an inverted task date_range instead of silently reading unfiltered', () => {
    const executor = new SaraTaskRetrievalInternalExecutor({
      list: vi.fn(),
    })

    expect(() =>
      executor.validateIntent(
        taskIntent({
          date_range: {
            from: '2026-08-02T00:00:00.000Z',
            to: '2026-08-01T00:00:00.000Z',
          },
        })
      )
    ).toThrowError(expect.objectContaining({ field: 'date_range' }))
  })

  it('rejects date-only task bounds that could silently exclude most of the UTC end day', () => {
    const executor = new SaraTaskRetrievalInternalExecutor({
      list: vi.fn(),
    })

    expect(() =>
      executor.validateIntent(taskIntent({ date_range: { to: '2026-10-03' } }))
    ).toThrowError(expect.objectContaining({ field: 'date_range.to' }))
  })

  it('does not license a workspace-empty claim when a literal query has no matches', async () => {
    const list = vi.fn(async () => ({
      items: [],
      page_info: {
        page: 1,
        page_size: 100,
        total: 0,
        total_pages: 0,
        has_next_page: false,
        has_previous_page: false,
      },
      status_totals: {
        backlog: 0,
        todo: 0,
        in_progress: 0,
        review: 0,
        done: 0,
        cancelled: 0,
      },
      task_scope: {
        query_applied: true,
        query_match_count: 0,
        structural_scope_count: 64,
      },
    }))
    const executor = new SaraTaskRetrievalInternalExecutor({ list })
    const intent = executor.validateIntent(
      taskIntent({ query: 'alle Aufgaben', count: 100, filters: { page: 1 } })
    )
    const execution = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent,
      traceId: 'trace-task-literal-zero',
      signal: new AbortController().signal,
    })

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId, search: 'alle Aufgaben', page: 1, pageSize: 100 })
    )
    expect(execution).toMatchObject({
      complete_for_request: true,
      returned_count: 0,
      examined_count: 0,
      omitted_count: 0,
      has_more: false,
      negative_claims_allowed: false,
      task_scope: {
        query_applied: true,
        query_match_count: 0,
        structural_scope_count: 64,
      },
    })

    expect(
      buildInternalReadResult({
        intent,
        execution,
        traceId: 'trace-task-literal-zero',
        adapter: { id: 'sara.task-read-model', version: '1.0.0' },
        resource: executor.resource,
      })
    ).toMatchObject({
      page_info: { total: 0, has_next_page: false, has_previous_page: false },
      task_scope: {
        query_applied: true,
        query_match_count: 0,
        structural_scope_count: 64,
        date_range: {
          field: 'created_at',
          from: null,
          to: null,
          timezone: 'UTC',
          bounds: 'inclusive',
        },
      },
      coverage: {
        status: 'partial',
        scope: 'search_scope',
        completeness: 'partial',
        examined_count: 0,
        omitted_count: 0,
        has_more: false,
        negative_claims_allowed: false,
      },
    })
  })

  it.each([null, 0, -1, 1.5, '1'])(
    'keeps an explicit invalid task page typed as INVALID_ARGUMENT (%j)',
    (page) => {
      const executor = new SaraTaskRetrievalInternalExecutor({ list: vi.fn() })
      try {
        executor.validateIntent(taskIntent({ filters: { page } }))
        throw new Error('expected validation to fail')
      } catch (error) {
        expect(error).toBeInstanceOf(ToolBrokerError)
        expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', field: 'filters.page' })
      }
    }
  )

  it('rejects search from a page-read-only pinned web snapshot before provider execution', () => {
    const gateway = {
      resolveTenantPolicy: vi.fn(),
      getProviderReadiness: vi.fn(),
      search: vi.fn(),
      readPage: vi.fn(),
    }
    const executor = new SaraPublicWebInternalExecutor(gateway)
    const snapshot = {
      public_web: buildPublicWebResearchCapability({ readiness: publicWebReadiness('empty') }),
    }

    expect(executor.readAvailability(snapshot, publicWebIntent('search'))).toEqual({
      available: false,
      unavailable_reason: 'No tenant-scoped public search provider is currently available.',
    })
    expect(executor.readAvailability(snapshot, publicWebIntent('page_read'))).toEqual({
      available: true,
      unavailable_reason: null,
    })
    expect(gateway.search).not.toHaveBeenCalled()
    expect(gateway.readPage).not.toHaveBeenCalled()
  })

  it.each([
    [
      'undetermined',
      'PROVIDER_REQUEST_FAILED',
      'Public web search availability could not be verified.',
      true,
    ],
    ['empty', 'CONNECTOR_UNAVAILABLE', 'Public web search is unavailable.', false],
  ] as const)(
    'rechecks Broker search policy and credentials for %s readiness and makes zero provider requests',
    async (pole, code, message, retryable) => {
      const providerRequest = vi.fn()
      const gateway = {
        resolveTenantPolicy: vi.fn(async () => ({
          provider: 'auto' as const,
          source: 'product_default' as const,
        })),
        getProviderReadiness: vi.fn(async () => ({
          ...publicWebReadiness(pole),
          raw: 'credential key=raw-secret provider=brave internal_tool=connected_system_read',
        })),
        search: providerRequest,
        readPage: vi.fn(),
      }
      const executor = new SaraPublicWebInternalExecutor(gateway)

      const error = await executor
        .execute({
          tenantId,
          requestedBy: userId,
          intent: executor.validateIntent(publicWebIntent('search')),
          traceId: 'trace-web-readiness',
          signal: new AbortController().signal,
        })
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(ToolBrokerError)
      expect(error).toMatchObject({
        code,
        message,
        retryable,
        provider: null,
        safe_details: null,
      })
      expect(JSON.stringify(error)).not.toMatch(
        /raw-secret|credential|brave|connected_system_read|public_web_search_provider_readiness/i
      )
      expect(gateway.resolveTenantPolicy).toHaveBeenCalledWith(tenantId)
      expect(providerRequest).not.toHaveBeenCalled()
    }
  )

  it('rechecks a determined provider pole in order and preserves the effective tenant selection', async () => {
    const calls: string[] = []
    const gateway = {
      resolveTenantPolicy: vi.fn(async () => {
        calls.push('policy')
        return { provider: 'serper' as const, source: 'tenant_override' as const }
      }),
      getProviderReadiness: vi.fn(async () => {
        calls.push('readiness')
        return {
          probe_id: 'public_web_search_provider_readiness' as const,
          label: 'Public Web Search' as const,
          probe_status: 'determined' as const,
          providers: ['serper'] as const,
        }
      }),
      search: vi.fn(async (input: { provider?: string }) => {
        calls.push('search')
        return {
          results: [
            {
              title: 'Primary source',
              url: 'https://example.test/source',
              snippet: 'Verified excerpt',
              published: '2026-09-08T12:00:00.000Z',
            },
          ],
          provider: 'serper' as const,
        }
      }),
      readPage: vi.fn(),
    }
    const executor = new SaraPublicWebInternalExecutor(gateway)

    const execution = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent: executor.validateIntent(publicWebIntent('search')),
      traceId: 'trace-web-ready',
      signal: new AbortController().signal,
    })

    expect(calls).toEqual(['policy', 'readiness', 'search'])
    expect(gateway.search).toHaveBeenCalledWith(expect.objectContaining({ provider: 'serper' }), {
      tenantId,
      userId,
    })
    expect(execution.records).toEqual([
      expect.not.objectContaining({ provider: expect.anything() }),
    ])
    expect(JSON.stringify(execution)).not.toMatch(/serper|brave/i)
  })

  it('fails closed before Broker egress when the effective provider lacks tenant credentials', async () => {
    const providerRequest = vi.fn()
    const gateway = {
      resolveTenantPolicy: vi.fn(async () => ({
        provider: 'serper' as const,
        source: 'tenant_override' as const,
      })),
      getProviderReadiness: vi.fn(async () => publicWebReadiness('providers')),
      search: providerRequest,
      readPage: vi.fn(),
    }
    const executor = new SaraPublicWebInternalExecutor(gateway)

    const error = await executor
      .execute({
        tenantId,
        requestedBy: userId,
        intent: executor.validateIntent(publicWebIntent('search')),
        traceId: 'trace-web-provider-mismatch',
        signal: new AbortController().signal,
      })
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({
      code: 'CONNECTOR_UNAVAILABLE',
      message: 'Public web search is unavailable.',
      retryable: false,
    })
    expect(providerRequest).not.toHaveBeenCalled()
  })

  it('fails closed with a sanitized error when a legacy Broker gateway lacks the readiness hook', async () => {
    const providerRequest = vi.fn()
    const executor = new SaraPublicWebInternalExecutor({
      resolveTenantPolicy: vi.fn(async () => ({
        provider: 'auto' as const,
        source: 'product_default' as const,
      })),
      search: providerRequest,
      readPage: vi.fn(),
    } as any)

    const error = await executor
      .execute({
        tenantId,
        requestedBy: userId,
        intent: executor.validateIntent(publicWebIntent('search')),
        traceId: 'trace-web-missing-readiness-hook',
        signal: new AbortController().signal,
      })
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'Public web search failed.',
      retryable: true,
      provider: null,
      safe_details: null,
    })
    expect(JSON.stringify(error)).not.toMatch(/getProviderReadiness|public_web_search/i)
    expect(providerRequest).not.toHaveBeenCalled()
  })

  it('forwards native section selectors and exposes exact matches without claiming the unread page prefix', async () => {
    const section = { requested: '15.5.5', selected_occurrence: 2,
      matches: [{ occurrence: 1, from_char: 10, heading: '15.5.5 Not Found' },
        { occurrence: 2, from_char: 230000, heading: '15.5.5 Not Found' }] }
    const coverage = { content: 'page_text', unit: 'unicode_code_points', from_char: 230000,
      to_char: 240000, total_chars: 240000, total_chars_is_complete: true, has_more: false,
      complete: false, upstream_truncated: false, continuation_available: false }
    const readPage = vi.fn(async () => publicPageResult({ section, coverage, warnings: ['text_range:230000-240000-of-240000'] }))
    const executor = new SaraPublicWebInternalExecutor({ resolveTenantPolicy: vi.fn(), getProviderReadiness: vi.fn(), search: vi.fn(), readPage })
    const result = await executor.execute({ tenantId, requestedBy: userId,
      intent: executor.validateIntent({ ...publicWebIntent('page_read'), section: '15.5.5', section_occurrence: 2 }),
      traceId: 'trace-public-page-section', signal: new AbortController().signal })
    expect(readPage).toHaveBeenCalledWith(expect.objectContaining({ section: '15.5.5', section_occurrence: 2 }), { tenantId, userId })
    expect(result).toMatchObject({ status: 'partial', complete_for_request: false, has_more: false,
      records: [{ section, coverage }] })
    expect(result.limitations.join(' ')).toContain('no unread prefix is claimed as covered')
  })

  it('refuses section selectors for public search before any provider work', () => {
    const gateway = { resolveTenantPolicy: vi.fn(), getProviderReadiness: vi.fn(), search: vi.fn(), readPage: vi.fn() }
    const executor = new SaraPublicWebInternalExecutor(gateway)
    for (const selection of [{ section: '15.5.5' }, { section_occurrence: 2 }]) {
      expect(() => executor.validateIntent({ ...publicWebIntent('search'), ...selection })).toThrow(ToolBrokerError)
    }
    for (const call of Object.values(gateway)) expect(call).not.toHaveBeenCalled()
  })

  it('preserves the explicit section-not-found failure without a page prefix', async () => {
    const readPage = vi.fn(async () => ({ status: 'error' as const, url: 'https://example.test/report',
      final_url: 'https://example.test/report', error_code: 'SECTION_NOT_FOUND' as const,
      message: 'Section 99 was not found. No page prefix was substituted.', retryable: false, warnings: [] }))
    const executor = new SaraPublicWebInternalExecutor({ resolveTenantPolicy: vi.fn(), getProviderReadiness: vi.fn(), search: vi.fn(), readPage })
    const error = await executor.execute({ tenantId, requestedBy: userId,
      intent: executor.validateIntent({ ...publicWebIntent('page_read'), section: '99' }),
      traceId: 'trace-missing-page-section', signal: new AbortController().signal }).catch(value => value)
    expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', field: 'section', retryable: false,
      safe_details: { error_code: 'SECTION_NOT_FOUND' } })
    expect(error).not.toHaveProperty('records')
  })

  it('promotes and replays the exact public-page cursor through the Broker consumer', async () => {
    const cursor = 'opaque-public-page-continuation'
    const readPage = vi
      .fn()
      .mockResolvedValueOnce(
        publicPageResult({ text: 'first range', warnings: ['text_truncated'], cursor })
      )
      .mockResolvedValueOnce(
        publicPageResult({ text: 'next range', warnings: ['text_continuation'] })
      )
    const executor = new SaraPublicWebInternalExecutor({
      resolveTenantPolicy: vi.fn(),
      getProviderReadiness: vi.fn(),
      search: vi.fn(),
      readPage,
    })

    const first = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent: executor.validateIntent(publicWebIntent('page_read')),
      traceId: 'trace-public-page-first',
      signal: new AbortController().signal,
    })
    const second = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent: executor.validateIntent({ ...publicWebIntent('page_read'), cursor } as any),
      traceId: 'trace-public-page-second',
      signal: new AbortController().signal,
    })

    expect(first).toMatchObject({
      status: 'partial',
      complete_for_request: false,
      has_more: true,
      continuation: { supported: true, token: cursor },
    })
    expect(second).toMatchObject({
      status: 'partial',
      complete_for_request: false,
      has_more: false,
      records: [{ text: 'next range' }],
    })
    expect(second).not.toHaveProperty('continuation')
    expect(readPage).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor }), {
      tenantId,
      userId,
    })
  })

  it('keeps a complete public page successful and continuation-free', async () => {
    const executor = new SaraPublicWebInternalExecutor({
      resolveTenantPolicy: vi.fn(),
      getProviderReadiness: vi.fn(),
      search: vi.fn(),
      readPage: vi.fn(async () => publicPageResult()),
    })

    const result = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent: executor.validateIntent(publicWebIntent('page_read')),
      traceId: 'trace-public-page-complete',
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      status: 'success',
      complete_for_request: true,
      has_more: false,
    })
    expect(result).not.toHaveProperty('continuation')
  })

  it('keeps a source-only public-page truncation partial without fabricating a token', async () => {
    const readPage = vi.fn(async () => publicPageResult({ warnings: ['response_truncated'] }))
    const executor = new SaraPublicWebInternalExecutor({
      resolveTenantPolicy: vi.fn(),
      getProviderReadiness: vi.fn(),
      search: vi.fn(),
      readPage,
    })

    const result = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent: executor.validateIntent(publicWebIntent('page_read')),
      traceId: 'trace-public-page-source-truncated',
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      status: 'partial',
      complete_for_request: false,
      has_more: true,
    })
    expect(result).not.toHaveProperty('continuation')
  })

  it('delegates Atomic Context content and tenant/profile gates to the existing capability owner', async () => {
    const execute = vi.fn(async () => ({
      profile: 'decisions' as const,
      rollout_cell_id: 'atomic-context.decisions',
      context: {
        schema: 'sara.atomic-context-result.v1',
        status: 'success',
        subject_refs: [{ object_ref_id: objectRefId }],
        coverage: {
          status: 'complete',
          scanned_head_count: 2,
          continuation_available: false,
          limitations: [],
        },
        omitted_count: 0,
        continuation_ref: null,
        limitations: [],
      } as any,
    }))
    const gateway: ToolBrokerInternalAtomicContextGateway = { execute }
    const executor = new SaraAtomicContextReadInternalExecutor(async () => gateway)
    const intent = executor.validateIntent({
      operation: 'read',
      capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
      entity: 'object',
      mode: 'read',
      result_level: 'preview',
      object_ref_id: objectRefId,
      profile: 'decisions',
      count: 25,
    })

    const result = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent,
      traceId: 'trace-atomic',
      signal: new AbortController().signal,
    })

    expect(execute).toHaveBeenCalledWith(
      {
        tenant_id: tenantId,
        user_id: userId,
        object_ref_id: objectRefId,
        profile: 'decisions',
        cohort: 'control',
        limit: 25,
        after: undefined,
        events_after: undefined,
        label_keys: undefined,
      },
      { includeSemanticResolution: true }
    )
    expect(result).toMatchObject({
      status: 'success',
      complete_for_request: true,
      returned_count: 1,
      negative_claims_allowed: false,
      records: [{ profile: 'decisions', context: { schema: 'sara.atomic-context-result.v1' } }],
    })
    expect(result).not.toHaveProperty('continuation')
  })

  it('promotes and replays the exact Atomic Context continuation without changing complete reads', async () => {
    const continuationRef = 'a'.repeat(64)
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        profile: 'current',
        rollout_cell_id: 'atomic-context.current',
        context: {
          schema: 'sara.atomic-context-result.v1',
          status: 'partial',
          subject_refs: [{ object_ref_id: objectRefId }],
          coverage: {
            status: 'partial',
            scanned_head_count: 25,
            continuation_available: true,
            limitations: ['The bounded page has more verified facts.'],
          },
          omitted_count: 4,
          continuation_ref: continuationRef,
          limitations: [],
        },
      })
      .mockResolvedValueOnce({
        profile: 'current',
        rollout_cell_id: 'atomic-context.current',
        context: {
          schema: 'sara.atomic-context-result.v1',
          status: 'success',
          subject_refs: [{ object_ref_id: objectRefId }],
          coverage: {
            status: 'complete',
            scanned_head_count: 4,
            continuation_available: false,
            limitations: [],
          },
          omitted_count: 0,
          continuation_ref: null,
          limitations: [],
        },
      })
    const executor = new SaraAtomicContextReadInternalExecutor(async () => ({ execute }))
    const baseIntent = {
      operation: 'read',
      capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
      entity: 'object',
      mode: 'read',
      result_level: 'preview',
      object_ref_id: objectRefId,
      profile: 'current',
      count: 25,
    } satisfies ToolBrokerIntent

    const first = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent: executor.validateIntent(baseIntent),
      traceId: 'trace-atomic-first',
      signal: new AbortController().signal,
    })
    const second = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent: executor.validateIntent({ ...baseIntent, after: continuationRef }),
      traceId: 'trace-atomic-second',
      signal: new AbortController().signal,
    })

    expect(first).toMatchObject({
      status: 'partial',
      complete_for_request: false,
      has_more: true,
      continuation: { supported: true, token: continuationRef },
    })
    expect(execute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        tenant_id: tenantId,
        user_id: userId,
        object_ref_id: objectRefId,
        after: continuationRef,
      }),
      { includeSemanticResolution: true }
    )
    expect(second).toMatchObject({
      status: 'success',
      complete_for_request: true,
      has_more: false,
    })
    expect(second).not.toHaveProperty('continuation')
  })

  it('does not fabricate an Atomic Context token when the source only claims more', async () => {
    const executor = new SaraAtomicContextReadInternalExecutor(async () => ({
      execute: vi.fn(async () => ({
        profile: 'current',
        rollout_cell_id: 'atomic-context.current',
        context: {
          schema: 'sara.atomic-context-result.v1',
          status: 'partial',
          subject_refs: [{ object_ref_id: objectRefId }],
          coverage: {
            status: 'partial',
            scanned_head_count: 25,
            continuation_available: true,
            limitations: ['The source did not supply its claimed continuation.'],
          },
          omitted_count: 4,
          continuation_ref: null,
          limitations: [],
        },
      })),
    }))

    const result = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent: executor.validateIntent({
        operation: 'read',
        capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
        entity: 'object',
        mode: 'read',
        result_level: 'preview',
        object_ref_id: objectRefId,
        profile: 'current',
        count: 25,
      }),
      traceId: 'trace-atomic-missing-token',
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      status: 'partial',
      complete_for_request: false,
      has_more: true,
    })
    expect(result).not.toHaveProperty('continuation')
  })

  it('registers an executor for every core card advertised through connected_system_read', () => {
    const advertised = [
      buildAtomicContextReadCapability({ available: true, unavailableReason: null }),
      buildPublicWebResearchCapability({ readiness: publicWebReadiness('providers') }),
      buildTaskRetrievalCapability(),
      buildDocumentRetrievalCapability(),
    ]
      .filter((capability) => capability.available && capability.tool === 'connected_system_read')
      .map((capability) => capability.id)
      .sort()
    const executable = defaultToolBrokerInternalCapabilityExecutors({})
      .map((executor) => executor.capability_id)
      .filter((id) => advertised.includes(id as (typeof advertised)[number]))
      .sort()

    expect(executable).toEqual(advertised)
  })
})
