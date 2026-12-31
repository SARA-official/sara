import { beforeEach, describe, expect, it, vi } from 'vitest'

const providerReadiness = vi.hoisted(() => vi.fn())
const search = vi.hoisted(() => vi.fn())
const readPage = vi.hoisted(() => vi.fn())
const resolveSetup = vi.hoisted(() => vi.fn())
const getPosition = vi.hoisted(() => vi.fn())
const recordPage = vi.hoisted(() => vi.fn())

vi.mock('../../../../services/SearchService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../services/SearchService')>()),
  searchService: {
    getProviderReadiness: providerReadiness,
    search,
  },
}))

vi.mock('../../../../services/WebPageReadService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../services/WebPageReadService')>()),
  webPageReadService: { read: readPage },
}))

vi.mock('./companySetupReadContext', () => ({
  resolveCompanySetupTaskContext: resolveSetup,
}))

vi.mock('../../../../services/CompanySetupService', () => ({
  CompanySetupService: class CompanySetupService {
    getTrustedSourcePosition = getPosition
    recordTrustedSourcePage = recordPage
  },
}))

import { executeCanonicalAgentWebTool } from './webTools'

function context() {
  return {
    input: {
      toolName: 'web_search',
      tenantId: 'tenant-web',
      userId: 'user-web',
    },
    parsed: {
      data: {
        query: 'current public facts',
      },
    },
  } as any
}

beforeEach(() => {
  providerReadiness.mockReset()
  search.mockReset()
  readPage.mockReset()
  resolveSetup.mockReset().mockResolvedValue(null)
  getPosition.mockReset().mockResolvedValue({
    source: 'web',
    company_id: 'company-web',
    creator_user_id: 'user-web',
    lookback_start: '2025-01-01T00:00:00.000Z',
    input_cursor: null,
    email_contact_id: null,
  })
  recordPage.mockReset().mockResolvedValue({ input_cursor: null })
})

describe('native Task Public Web execution recheck', () => {
  it('returns a sanitized typed error and makes zero provider requests when readiness is undetermined', async () => {
    providerReadiness.mockResolvedValue({
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'undetermined',
      providers: null,
      raw: 'credential key=raw-secret provider=brave internal_tool=web_search',
    })

    const result = JSON.parse((await executeCanonicalAgentWebTool(context()))!)

    expect(result).toEqual({
      status: 'error',
      code: 'SEARCH_READINESS_UNDETERMINED',
      message: 'Public web search availability could not be verified.',
      retryable: true,
    })
    expect(JSON.stringify(result)).not.toMatch(
      /raw-secret|credential|brave|serper|web_search|public_web_search_provider_readiness/i
    )
    expect(search).not.toHaveBeenCalled()
  })

  it('keeps Page Search unavailable on a determined-empty recheck without touching a provider', async () => {
    providerReadiness.mockResolvedValue({
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'determined',
      providers: [],
    })

    const result = JSON.parse((await executeCanonicalAgentWebTool(context()))!)

    expect(result).toEqual({
      status: 'error',
      code: 'SEARCH_UNAVAILABLE',
      message: 'Public web search is unavailable.',
      retryable: false,
    })
    expect(search).not.toHaveBeenCalled()
  })

  it('preserves the native Task provider=auto contract after the policy and credential recheck', async () => {
    providerReadiness.mockResolvedValue({
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'determined',
      providers: ['brave'],
    })
    search.mockResolvedValue({ results: [], provider: 'brave' })

    const output = JSON.parse((await executeCanonicalAgentWebTool(context()))!)

    expect(search).toHaveBeenCalledWith(expect.objectContaining({ provider: 'auto' }), {
      tenantId: 'tenant-web',
      userId: 'user-web',
    })
    expect(output).not.toHaveProperty('provider')
    expect(JSON.stringify(output)).not.toContain('brave')
  })

  it('rejects a concrete provider absent from determined tenant credentials with zero egress', async () => {
    providerReadiness.mockResolvedValue({
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'determined',
      providers: ['serper'],
    })
    const ctx = context()
    ctx.parsed.data.provider = 'brave'

    const result = JSON.parse((await executeCanonicalAgentWebTool(ctx))!)

    expect(result).toMatchObject({ code: 'SEARCH_UNAVAILABLE', retryable: false })
    expect(search).not.toHaveBeenCalled()
  })

  it('passes the exact public-page cursor and caller binding through native web_page_read', async () => {
    const cursor = 'opaque-public-page-continuation'
    readPage
      .mockResolvedValueOnce({
        status: 'ok',
        final_url: 'https://example.test/report',
        title: 'Report',
        text: 'first range',
        warnings: ['text_truncated'],
        cursor,
      })
      .mockResolvedValueOnce({
        status: 'ok',
        final_url: 'https://example.test/report',
        title: 'Report',
        text: 'next range',
        warnings: ['text_continuation'],
      })
    const firstContext = {
      input: { toolName: 'web_page_read', tenantId: 'tenant-web', userId: 'user-web' },
      parsed: { data: { url: 'https://example.test/report', max_chars: 500 } },
    } as any

    const first = JSON.parse((await executeCanonicalAgentWebTool(firstContext))!)
    const second = JSON.parse(
      (await executeCanonicalAgentWebTool({
        ...firstContext,
        parsed: { data: { ...firstContext.parsed.data, cursor: first.cursor } },
      }))!
    )

    expect(first.cursor).toBe(cursor)
    expect(second.text).toBe('next range')
    expect(readPage).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor }), {
      tenantId: 'tenant-web',
      userId: 'user-web',
    })
  })

  it('does not invent a native cursor when a source only reports truncation', async () => {
    readPage.mockResolvedValue({
      status: 'ok',
      final_url: 'https://example.test/report',
      title: 'Report',
      text: 'bounded source text',
      warnings: ['response_truncated'],
    })
    const ctx = {
      input: { toolName: 'web_page_read', tenantId: 'tenant-web', userId: 'user-web' },
      parsed: { data: { url: 'https://example.test/report' } },
    } as any

    const result = JSON.parse((await executeCanonicalAgentWebTool(ctx))!)

    expect(result.warnings).toContain('response_truncated')
    expect(result).not.toHaveProperty('cursor')
  })

  it('preserves the exact web query and records only returned URLs as partial Setup evidence', async () => {
    const binding = {
      taskId: 'task-web',
      companyId: 'company-web',
      creatorUserId: 'user-web',
      sessionId: 'session-web',
      runId: 'run-web',
      actorContext: {
        traceId: 'step-web',
        actorType: 'ai_employee',
        actorId: 'agent-web',
        principalUserId: 'user-web',
        source: 'company_setup_agent_tool',
        tenantId: 'tenant-web',
      },
    }
    resolveSetup.mockResolvedValue(binding)
    providerReadiness.mockResolvedValue({ probe_status: 'determined', providers: ['brave'] })
    search.mockResolvedValue({
      results: [
        {
          title: 'Public source',
          url: 'https://example.test/company',
          snippet: 'Observed source result',
          published: null,
          search_scope: 'country',
          search_country: 'AT',
        },
      ],
      provider: 'brave',
      locale: { country: 'AT', language: 'de', ui_language: 'de', country_source: 'workspace', language_source: 'workspace' },
      search_passes: [{ scope: 'country', country: 'AT', language: 'de', ui_language: 'de', result_count: 1 }],
    })
    const ctx = {
      input: {
        toolName: 'web_search',
        tenantId: 'tenant-web',
        agentId: 'agent-web',
        userId: 'user-web',
        runtime: { sessionId: 'session-web', runId: 'run-web', stepId: 'step-web' },
      },
      parsed: { data: { query: 'exact model query' } },
      db: {},
    } as any

    const output = JSON.parse((await executeCanonicalAgentWebTool(ctx))!)

    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'exact model query' }), {
      tenantId: 'tenant-web',
      userId: 'user-web',
    })
    const request = search.mock.calls[0]![0]
    expect(request.country).toBeUndefined()
    expect(request.language).toBeUndefined()
    expect(output).toMatchObject({
      locale: { country: 'AT', language: 'de', country_source: 'workspace' },
      search_passes: [{ scope: 'country', country: 'AT', language: 'de' }],
      results: [{ search_scope: 'country', search_country: 'AT' }],
    })
    expect(output.effective_setup_scope).toMatchObject({
      company_id: 'company-web',
      principal_binding: 'company_setup_task_creator',
      query_preserved: 'exact model query',
    })
    expect(output.setup_source_observation).toMatchObject({
      returned_count: 1,
      coverage_quality: 'partial',
      citable_source_urls: ['https://example.test/company'],
    })
    expect(recordPage).toHaveBeenCalledWith(
      'tenant-web',
      'task-web',
      expect.objectContaining({
        source: 'web',
        page_item_count: 1,
        known_total: null,
        coverage_quality: 'partial',
        observed_source_refs: [{ url: 'https://example.test/company' }],
      }),
      binding.actorContext
    )
  })

  it('refuses a different Setup creator before public-web provider egress', async () => {
    resolveSetup.mockResolvedValue({
      taskId: 'task-web',
      companyId: 'company-web',
      creatorUserId: 'owner-web',
      sessionId: 'session-web',
      runId: 'run-web',
      actorContext: {},
    })
    const ctx = {
      input: {
        toolName: 'web_search',
        tenantId: 'tenant-web',
        agentId: 'agent-web',
        userId: 'user-web',
        runtime: { sessionId: 'session-web', runId: 'run-web' },
      },
      parsed: { data: { query: 'exact model query' } },
      db: {},
    } as any

    const result = JSON.parse((await executeCanonicalAgentWebTool(ctx))!)

    expect(result.error_code).toBe('POLICY_DENIED')
    expect(providerReadiness).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
    expect(getPosition).not.toHaveBeenCalled()
  })

  it('reads a Setup page continuation without binding it to a run position', async () => {
    resolveSetup.mockResolvedValue({
      taskId: 'task-web',
      companyId: 'company-web',
      creatorUserId: 'user-web',
      sessionId: 'session-web',
      runId: 'run-web',
      actorContext: {},
    })
    getPosition.mockResolvedValue({
      source: 'web',
      company_id: 'company-web',
      creator_user_id: 'user-web',
      lookback_start: null,
      input_cursor: null,
      email_contact_id: null,
    })
    readPage.mockResolvedValue({
      status: 'ok',
      url: 'https://example.test/page',
      final_url: 'https://example.test/page',
      title: 'Page',
      text: 'second range',
      warnings: ['text_continuation'],
    })
    const ctx = {
      input: {
        toolName: 'web_page_read',
        tenantId: 'tenant-web',
        agentId: 'agent-web',
        userId: 'user-web',
        runtime: { sessionId: 'session-web', runId: 'run-web' },
      },
      parsed: { data: { url: 'https://example.test/page', cursor: 'page-text-cursor' } },
      db: {},
    } as any

    const result = JSON.parse((await executeCanonicalAgentWebTool(ctx))!)

    expect(result.status).toBe('ok')
    expect(readPage).toHaveBeenCalledWith(
      { url: 'https://example.test/page', cursor: 'page-text-cursor', include_logo_candidates: true },
      { tenantId: 'tenant-web', userId: 'user-web' }
    )
    expect(recordPage).toHaveBeenCalledTimes(1)
  })

  it('refuses the page content when the Setup observation cannot be recorded', async () => {
    resolveSetup.mockResolvedValue({
      taskId: 'task-web',
      companyId: 'company-web',
      creatorUserId: 'user-web',
      sessionId: 'session-web',
      runId: 'run-web',
      actorContext: {},
    })
    readPage.mockResolvedValue({
      status: 'ok',
      url: 'https://example.test/page',
      final_url: 'https://example.test/page',
      title: 'Page',
      text: 'page text',
      warnings: [],
    })
    recordPage.mockRejectedValueOnce(
      Object.assign(new Error('frozen'), { code: 'COMPANY_SETUP_SOURCE_POSITION_STALE' })
    )
    const ctx = {
      input: {
        toolName: 'web_page_read',
        tenantId: 'tenant-web',
        agentId: 'agent-web',
        userId: 'user-web',
        runtime: { sessionId: 'session-web', runId: 'run-web' },
      },
      parsed: { data: { url: 'https://example.test/page' } },
      db: {},
    } as any

    const result = JSON.parse((await executeCanonicalAgentWebTool(ctx))!)

    expect(result.error_code).toBe('POLICY_DENIED')
    expect(result.text).toBeUndefined()
  })

  it('records a Setup page read as an append-only partial observation with its logo candidates', async () => {
    const binding = {
      taskId: 'task-web',
      companyId: 'company-web',
      creatorUserId: 'user-web',
      sessionId: 'session-web',
      runId: 'run-web',
      actorContext: { actorType: 'ai_employee', actorId: 'agent-web', principalUserId: 'user-web' },
    }
    resolveSetup.mockResolvedValue(binding)
    readPage.mockResolvedValue({
      status: 'ok',
      final_url: 'https://example.test/page',
      title: 'Page',
      text: 'bounded page text',
      warnings: ['text_truncated'],
      cursor: 'next-server-cursor',
      logo_candidates: ['https://example.test/logo.svg'],
    })
    const ctx = {
      input: {
        toolName: 'web_page_read',
        tenantId: 'tenant-web',
        agentId: 'agent-web',
        userId: 'user-web',
        runtime: { sessionId: 'session-web', runId: 'run-web' },
      },
      parsed: { data: { url: 'https://example.test/page' } },
      db: {},
    } as any

    const result = JSON.parse((await executeCanonicalAgentWebTool(ctx))!)

    expect(readPage).toHaveBeenCalledWith(
      { url: 'https://example.test/page', include_logo_candidates: true },
      {
        tenantId: 'tenant-web',
        userId: 'user-web',
      }
    )
    // The page's own text continuation stays with the model; it is not the run's position.
    expect(result.cursor).toBe('next-server-cursor')
    expect(result.logo_candidates).toEqual(['https://example.test/logo.svg'])
    expect(result.setup_source_observation).toMatchObject({
      coverage_quality: 'partial',
      citable_source_urls: ['https://example.test/page', 'https://example.test/logo.svg'],
    })
    expect(recordPage).toHaveBeenCalledWith(
      'tenant-web',
      'task-web',
      expect.objectContaining({
        input_cursor: null,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'partial',
        observed_source_refs: [
          { url: 'https://example.test/page' },
          { url: 'https://example.test/logo.svg' },
        ],
      }),
      binding.actorContext
    )
  })
})
