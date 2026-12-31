import {
  PreparedSourceChainService,
  SourceChainMailboxScopeError,
  sourceChainStartRefReadsMail,
  type SourceChainInclude,
} from '../../../../services/prepared-metadata/PreparedSourceChainService'
import { ToolBrokerRolloutService } from '../../../../toolbroker/rollout/ToolBrokerRolloutService'
import { policyDeniedError } from './errors'
import { notFoundError, resultPayloadString, type CanonicalAgentExecutorContext } from './shared'

interface SourceChainTracePayload {
  start_ref: string
  include?: SourceChainInclude[]
}

function sourceChainOwnerRequiredError(): string {
  return policyDeniedError(
    "Source-chain tracing reads email only from the acting user's own mailboxes, and this run has no acting user; no email was read."
  )
}

export async function executeCanonicalAgentSourceChainTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'source_chain_trace') return null

  const payload = ctx.parsed.data as SourceChainTracePayload
  const userId = ctx.input.userId ?? null
  // A mail ref cannot be traced without an acting user; refuse before any statement is issued.
  if (!userId && sourceChainStartRefReadsMail(payload.start_ref)) {
    return sourceChainOwnerRequiredError()
  }

  await ToolBrokerRolloutService.forTurn(ctx.db as any).assertExecutionAllowed(
    ctx.input.tenantId,
    'sara.source_chain.trace',
    '1.0.0'
  )

  const service = new PreparedSourceChainService(ctx.db)
  let result: Awaited<ReturnType<PreparedSourceChainService['trace']>>
  try {
    result = await service.trace({
      tenantId: ctx.input.tenantId,
      userId,
      startRef: payload.start_ref,
      include: payload.include,
    })
  } catch (error) {
    if (!(error instanceof SourceChainMailboxScopeError)) throw error
    if (error.reason === 'no_acting_user') return sourceChainOwnerRequiredError()
    // No mailbox was read, which says nothing about whether the source exists.
    return resultPayloadString({
      status: 'insufficient',
      insufficient_reason: error.reason,
      source_chain: null,
      limitations: [error.message],
    })
  }
  if (!result) {
    // Deliberately the same answer for a source that does not exist and one in another member's
    // mailbox: the second must not become a way to probe for the first.
    return notFoundError(
      "The requested source reference is unavailable in this tenant or outside the acting user's own mailboxes."
    )
  }

  return resultPayloadString({
    source_policy: {
      raw_source_inspected: false,
      raw_bodies_included: false,
      file_bytes_accessed: false,
      visual_claim_requires_available_page: true,
      probabilistic_mirror_attachment_attribution_allowed: false,
    },
    source_chain: result,
  })
}
