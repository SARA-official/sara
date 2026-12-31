import { classifyProviderFailure, emitProviderFailure, type ProviderFailure } from '../ai-runtime/usage/providerKeyIssue'
import { SearchError } from './SearchService'
import {
  persistChatSemanticNotice,
  webSearchFailedSemanticFields,
  type PersistChatSemanticNoticeInput,
} from './chat/chatSemanticMessages'

/** Shared by direct search and the reviewed Broker capability; the search leaf owns retries. */
export async function observeSearchProviderFailure(
  error: unknown,
  context: { tenantId: string; actorUserId: string | null }
) {
  const provider = error instanceof SearchError &&
    (error.provider === 'brave' || error.provider === 'serper') ? error.provider : null
  const original = error instanceof SearchError ? error.originalError : null
  const providerError = original ? {
    ...original,
    cause: original,
    httpStatus: (original as { httpStatus?: number; statusCode?: number }).httpStatus ??
      (original as { statusCode?: number }).statusCode,
  } : error
  const failure = provider ? classifyProviderFailure(providerError, provider) : null
  if (!failure || !provider) return null
  await emitProviderFailure({
    ...context,
    provider,
    model: 'web_search',
    credentialId: null,
    workload: 'web_search',
    error: providerError,
  })
  const fields = webSearchFailedSemanticFields(failure)
  return {
    code: 'provider_key_issue' as const,
    provider_failure: failure,
    message_key: fields.message_key,
    message_params: fields.message_params,
    message: `Public web search failed: ${failure.provider} (${failure.reason}). Report this search limitation to the user.`,
    retryable: false as const,
    attempts: (original as { attempts?: number } | null)?.attempts === 2 ? 2 : 1,
  }
}

/** Read only the closed safe contract retained on a trusted Broker error, including replay. */
export function brokerSearchProviderFailure(details: Record<string, unknown> | null): ProviderFailure | null {
  if (details?.capability_id !== 'sara.web.research' || details.failure_code !== 'provider_key_issue') return null
  const failure = classifyProviderFailure(details)
  return failure && (failure.provider === 'Brave' || failure.provider === 'Serper') ? failure : null
}

export async function persistSearchProviderFailureNotice(
  failure: ProviderFailure,
  context: Omit<PersistChatSemanticNoticeInput, 'fields'>
): Promise<void> {
  try {
    await persistChatSemanticNotice({ ...context, fields: webSearchFailedSemanticFields(failure) })
  } catch {
    console.warn('[web-search] provider failure notice could not be persisted', {
      provider: failure.provider, reason: failure.reason,
    })
  }
}
