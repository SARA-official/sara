import { observeSearchProviderFailure, persistSearchProviderFailureNotice } from '../../../../services/SearchProviderFailure'
import { SearchError, searchService } from '../../../../services/SearchService'
import { webPageReadService } from '../../../../services/WebPageReadService'
import { getWebBrowseService } from '../../../../services/browser'
import {
  extractChatWebCaptures,
  WEB_BROWSE_CHAT_DISPLAY_NOTICE,
} from '../../../../services/browser/chatWebCaptures'
import { sourceLabelFromUrl, type CanonicalAgentExecutorContext } from './shared'
import { rememberWebSource } from './references'
import { actingUserRefusalError, policyDeniedError } from './errors'
import { resolveCompanySetupTaskContext } from './companySetupReadContext'

async function prepareCompanySetupWebRead(ctx: CanonicalAgentExecutorContext) {
  const binding = await resolveCompanySetupTaskContext(ctx)
  if (!binding) return null
  if (!ctx.input.userId || ctx.input.userId !== binding.creatorUserId) {
    return {
      kind: 'error' as const,
      output: actingUserRefusalError(
        'The Company Setup web reader is limited to the user who created this Setup Task.',
        { reason: 'company_setup_creator_mismatch' }
      ),
    }
  }

  const { CompanySetupService } = await import('../../../../services/CompanySetupService')
  const setup = new CompanySetupService(ctx.db as any)
  const position = await setup.getTrustedSourcePosition(
    ctx.input.tenantId,
    binding.taskId,
    'web',
    binding.actorContext
  )
  if (
    position.company_id !== binding.companyId ||
    position.creator_user_id !== binding.creatorUserId
  ) {
    return {
      kind: 'error' as const,
      output: policyDeniedError('The Company Setup web source position could not be verified.'),
    }
  }
  return { kind: 'setup' as const, binding, setup, position }
}

function setupWebScope(
  setupRead: Extract<
    NonNullable<Awaited<ReturnType<typeof prepareCompanySetupWebRead>>>,
    { kind: 'setup' }
  >
) {
  return {
    company_id: setupRead.position.company_id,
    principal_binding: 'company_setup_task_creator',
    lookback_start: setupRead.position.lookback_start,
  }
}

type CompanySetupWebRead = Extract<
  NonNullable<Awaited<ReturnType<typeof prepareCompanySetupWebRead>>>,
  { kind: 'setup' }
>

function httpUrls(values: ReadonlyArray<string | null | undefined>): Array<{ url: string }> {
  const urls = new Set<string>()
  for (const value of values) {
    if (!value) continue
    try {
      const parsed = new URL(value)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') urls.add(parsed.toString())
    } catch {
      // Not a citable web reference.
    }
  }
  return [...urls].map((url) => ({ url }))
}

/**
 * Records one website observation of a Company Setup run from the reader's own result. Web
 * observations are append-only: a search or a page read never ends the website source and never
 * blocks a later one; only the final findings submission does. The page's text continuation
 * cursor therefore stays a property of that one read and is not the run's source position.
 * Returns an error output when the observation could not be recorded, so the agent is never
 * shown content the run does not know it read.
 */
async function recordCompanySetupWebObservation(
  ctx: CanonicalAgentExecutorContext,
  setupRead: CompanySetupWebRead,
  observation: { itemCount: number; reasonCode: string; refs: Array<{ url: string }> }
): Promise<{ ok: true; observation: Record<string, unknown> } | { ok: false; output: string }> {
  try {
    await setupRead.setup.recordTrustedSourcePage(
      ctx.input.tenantId,
      setupRead.binding.taskId,
      {
        source: 'web',
        input_cursor: setupRead.position.input_cursor,
        page_item_count: observation.itemCount,
        known_total: null,
        next_cursor: setupRead.position.input_cursor,
        has_more: setupRead.position.input_cursor !== null,
        coverage_quality: 'partial',
        reason_codes: [observation.reasonCode],
        observed_source_refs: observation.refs,
      },
      setupRead.binding.actorContext
    )
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    return {
      ok: false,
      output: policyDeniedError(
        code === 'COMPANY_SETUP_SOURCE_POSITION_STALE'
          ? 'This Company Setup run is already completed; no further website reads are recorded. End the Task.'
          : code === 'COMPANY_SETUP_RUN_CANCELLED'
            ? 'This Company Setup run was cancelled by a person. Do not read or submit anything further; end your turn now.'
            : 'The website read could not be recorded for this Company Setup run, so its content is not usable as a source. Try the read again.'
      ),
    }
  }
  return {
    ok: true,
    observation: {
      source: 'web',
      returned_count: observation.itemCount,
      coverage_quality: 'partial',
      reason_codes: [observation.reasonCode],
      citable_source_urls: observation.refs.map((ref) => ref.url),
    },
  }
}

export async function executeCanonicalAgentWebTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx

  switch (input.toolName) {
    case 'web_search': {
      const payload = parsed.data as {
        query: string
        provider?: 'auto' | 'brave' | 'serper'
        limit?: number
        freshness?: 'd' | 'w' | 'm' | 'y' | null
        country?: string
        language?: string
      }
      const setupRead = await prepareCompanySetupWebRead(ctx)
      if (setupRead?.kind === 'error') return setupRead.output
      try {
        const readiness = await searchService.getProviderReadiness({
          tenantId: input.tenantId,
          userId: input.userId ?? undefined,
        })
        if (readiness.probe_status === 'undetermined') {
          return JSON.stringify(
            {
              status: 'error',
              code: 'SEARCH_READINESS_UNDETERMINED',
              message: 'Public web search availability could not be verified.',
              retryable: true,
            },
            null,
            2
          )
        }
        if (
          readiness.providers.length === 0 ||
          (payload.provider !== undefined &&
            payload.provider !== 'auto' &&
            !readiness.providers.includes(payload.provider))
        ) {
          return JSON.stringify(
            {
              status: 'error',
              code: 'SEARCH_UNAVAILABLE',
              message: 'Public web search is unavailable.',
              retryable: false,
            },
            null,
            2
          )
        }
        // Zod supplies 'auto' when the field is omitted. Preserve an explicit selection, but
        // let SearchService resolve the tenant's canonical policy for an omitted provider.
        const providerWasSpecified = input.payload !== null && typeof input.payload === 'object' &&
          'provider' in input.payload && input.payload.provider !== undefined
        const response = await searchService.search(
          {
            query: payload.query,
            provider: providerWasSpecified ? payload.provider : undefined,
            limit: Math.max(1, Math.min(payload.limit ?? 5, 10)),
            freshness: payload.freshness ?? undefined,
            country: payload.country,
            language: payload.language,
          },
          { tenantId: input.tenantId, userId: input.userId ?? undefined }
        )

        const results = response.results.map((result) => ({
          title: result.title,
          url: result.url,
          snippet: result.snippet,
          published_at: result.published ?? null,
          source: sourceLabelFromUrl(result.url),
          search_scope: result.search_scope,
          search_country: result.search_country,
        }))

        for (const result of results.slice(0, 5)) {
          rememberWebSource(input, {
            title: result.title,
            url: result.url,
            source: result.source,
            tool: 'web_search',
          })
        }

        const output: Record<string, unknown> = {
          query: payload.query,
          count: results.length,
          results,
          locale: response.locale,
          search_passes: response.search_passes,
          answer_box: response.answerBox ?? null,
          knowledge_graph: response.knowledgeGraph ?? null,
          people_also_ask: response.peopleAlsoAsk ?? [],
          warnings: [],
        }
        if (setupRead?.kind === 'setup') {
          const recorded = await recordCompanySetupWebObservation(ctx, setupRead, {
            itemCount: results.length,
            reasonCode: 'public_web_search_is_non_exhaustive',
            refs: httpUrls(results.map((result) => result.url)),
          })
          if (!recorded.ok) return recorded.output
          output.effective_setup_scope = {
            ...setupWebScope(setupRead),
            query_preserved: payload.query,
          }
          output.setup_source_observation = recorded.observation
        }
        return JSON.stringify(output, null, 2)
      } catch (error) {
        const failure = await observeSearchProviderFailure(error, {
          tenantId: input.tenantId, actorUserId: input.userId ?? null,
        })
        if (failure) {
          if (input.runtime?.chatThreadId) {
            await persistSearchProviderFailureNotice(failure.provider_failure, {
              db: ctx.db,
              threadId: input.runtime.chatThreadId,
              sessionId: input.runtime.sessionId,
              runId: input.runtime.runId,
              turnId: input.runtime.chatTurnId,
            })
          }
          return JSON.stringify({ status: 'error', ...failure }, null, 2)
        }
        const code =
          error instanceof SearchError && error.code === 'SEARCH_UNAVAILABLE'
            ? 'SEARCH_UNAVAILABLE'
            : error instanceof SearchError && error.code === 'SEARCH_READINESS_UNDETERMINED'
              ? 'SEARCH_READINESS_UNDETERMINED'
              : 'SEARCH_FAILED'
        const unavailable = code === 'SEARCH_UNAVAILABLE'
        return JSON.stringify(
          {
            status: 'error',
            code,
            message:
              code === 'SEARCH_UNAVAILABLE'
                ? 'Public web search is unavailable.'
                : code === 'SEARCH_READINESS_UNDETERMINED'
                  ? 'Public web search availability could not be verified.'
                  : 'Public web search failed.',
            retryable: !unavailable,
          },
          null,
          2
        )
      }
    }

    case 'web_page_read': {
      const setupRead = await prepareCompanySetupWebRead(ctx)
      if (setupRead?.kind === 'error') return setupRead.output
      const request = parsed.data as any
      const result = await webPageReadService.read(
        setupRead?.kind === 'setup' ? { ...request, include_logo_candidates: true } : request,
        {
          tenantId: input.tenantId,
          userId: input.userId ?? null,
        }
      )
      if (result.status === 'ok') {
        rememberWebSource(input, {
          title: result.title ?? sourceLabelFromUrl(result.final_url) ?? result.final_url,
          url: result.final_url,
          source: sourceLabelFromUrl(result.final_url),
          tool: 'web_page_read',
        })
      }
      if (result.status === 'ok' && setupRead?.kind === 'setup') {
        const logoCandidates = result.logo_candidates ?? []
        const recorded = await recordCompanySetupWebObservation(ctx, setupRead, {
          itemCount: 1,
          reasonCode: 'selected_web_page_is_non_exhaustive',
          // The page as requested and as finally served are both this read; the page's own
          // logo/icon image URLs were observed on it and are what a logo finding may cite.
          refs: httpUrls([result.final_url, result.url, request.url, ...logoCandidates]),
        })
        if (!recorded.ok) return recorded.output
        return JSON.stringify(
          {
            ...result,
            logo_candidates: logoCandidates,
            effective_setup_scope: {
              ...setupWebScope(setupRead),
              requested_url: request.url,
            },
            setup_source_observation: recorded.observation,
          },
          null,
          2
        )
      }
      return JSON.stringify(result, null, 2)
    }

    case 'web_browse': {
      const result = await getWebBrowseService().browse(parsed.data as any, {
        tenantId: input.tenantId,
        userId: input.userId ?? null,
        agentId: input.agentId,
      })
      if (result.status === 'ok' && typeof result.final_url === 'string') {
        rememberWebSource(input, {
          title:
            (typeof result.title === 'string' && result.title) ||
            sourceLabelFromUrl(result.final_url) ||
            result.final_url,
          url: result.final_url,
          source: sourceLabelFromUrl(result.final_url),
          tool: 'web_browse',
          evidence_level: 'page_content',
        })
      }
      // Only a chat renders capture cards, so only a chat run is told that it does.
      const shownInChat =
        Boolean(input.runtime?.chatThreadId) && extractChatWebCaptures(result).length > 0
      return JSON.stringify(
        shownInChat ? { chat_display: WEB_BROWSE_CHAT_DISPLAY_NOTICE, ...result } : result,
        null,
        2
      )
    }

    default:
      return null
  }
}
