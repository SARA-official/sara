import {
  ATOMIC_CONTEXT_READ_CAPABILITY_ALIAS_ID,
  ATOMIC_CONTEXT_READ_CAPABILITY_ID,
  ATOMIC_CONTEXT_READ_CAPABILITY_VERSION,
  AtomicContextReadDisabledError,
} from '../../../../services/atomic-units/AtomicContextReadCapability'
import { getAtomicUnitProductionRuntime } from '../../../../services/atomic-units/AtomicUnitProductionRuntime'
import {
  AtomicSemanticContinuationMismatchError,
  type AtomicSemanticResolutionRequest,
} from '../../../../services/atomic-units/AtomicUnitSemanticResolutionContracts'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { ToolBrokerRolloutService } from '../../../../toolbroker/rollout/ToolBrokerRolloutService'
import { formatToolBrokerError } from './toolBrokerTools'
import { notFoundError, policyDeniedError, resultPayloadString, validationError } from './errors'
import type { CanonicalAgentExecutorContext } from './shared'

interface ContextReadPayload {
  object_ref_id: string
  profile:
    | 'current'
    | 'recent_changes'
    | 'decisions'
    | 'open_loops'
    | 'relationships'
    | 'timeline'
    | 'evidence'
    | 'contradictions'
  limit: number
  after?: string
  events_after?: string
  continuations?: AtomicSemanticResolutionRequest['continuations']
}

/**
 * `semantics.context.read` is the promoted capability id (AU4.context-read
 * C5); `atomic-context.read` is its pre-cutover compatibility alias. One
 * live tenant holds nine applied Tool Broker rollout decisions keyed only
 * on the old id (measured against production), and
 * `ToolBrokerRolloutService` resolves decisions by an exact
 * `capability_id` + `capability_version` match with no fallback. Checking
 * the alias only when the promoted id has no rollout decision keeps that
 * tenant's existing grant working without a data migration. An explicit
 * promoted-id decision (including `disabled` or emergency-disabled) is
 * authoritative and MUST NOT fall through to the compatibility alias.
 *
 * When both the primary id and the alias are denied, the thrown error keeps
 * the primary's `code`, `message`, and `retryable` verbatim -- the surfaced
 * status must never soften because a second lookup was also tried -- but its
 * `safe_details` gains `alias_capability_id` / `alias_denied` /
 * `alias_broker_error_code`. Without that, an operator sees only
 * `semantics.context.read` in the denial and can wrongly conclude the alias
 * was never consulted.
 */
function isMissingPromotedRolloutDecision(error: ToolBrokerError): boolean {
  const details = error.safe_details
  return (
    error.code === 'TOOL_DISABLED' &&
    details?.capability_id === ATOMIC_CONTEXT_READ_CAPABILITY_ID &&
    details?.capability_version === ATOMIC_CONTEXT_READ_CAPABILITY_VERSION &&
    details?.rollout_stage == null &&
    details?.rollout_decision_id == null &&
    details?.emergency_disabled === false
  )
}

async function assertAtomicContextReadExecutionAllowed(
  rollout: ToolBrokerRolloutService,
  tenantId: string
): Promise<void> {
  try {
    await rollout.assertExecutionAllowed(
      tenantId,
      ATOMIC_CONTEXT_READ_CAPABILITY_ID,
      ATOMIC_CONTEXT_READ_CAPABILITY_VERSION
    )
    return
  } catch (primaryError) {
    if (!(primaryError instanceof ToolBrokerError)) throw primaryError
    if (!isMissingPromotedRolloutDecision(primaryError)) throw primaryError
    try {
      await rollout.assertExecutionAllowed(
        tenantId,
        ATOMIC_CONTEXT_READ_CAPABILITY_ALIAS_ID,
        ATOMIC_CONTEXT_READ_CAPABILITY_VERSION
      )
      return
    } catch (aliasError) {
      if (!(aliasError instanceof ToolBrokerError)) throw aliasError
      throw new ToolBrokerError({
        code: primaryError.code,
        message: primaryError.message,
        retryable: primaryError.retryable,
        provider: primaryError.provider ?? undefined,
        entity: primaryError.entity ?? undefined,
        field: primaryError.field ?? undefined,
        safe_details: {
          ...(primaryError.safe_details ?? {}),
          alias_capability_id: ATOMIC_CONTEXT_READ_CAPABILITY_ALIAS_ID,
          alias_denied: true,
          alias_broker_error_code: aliasError.code,
        },
      })
    }
  }
}

export async function executeCanonicalAgentAtomicContextTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'item_open_questions_read') return null
  if (!ctx.input.userId) return policyDeniedError('Atomic Context requires user scope.')

  try {
    await assertAtomicContextReadExecutionAllowed(
      ToolBrokerRolloutService.forTurn(ctx.db as any),
      ctx.input.tenantId
    )
  } catch (error) {
    // Reuse the Tool Broker's canonical envelope projection rather than
    // letting a raw `ToolBrokerError` escape this handler: the top-level executor
    // catch in `index.ts` would otherwise coerce it through `normalizeExecutorError`'s
    // Postgres-error heuristic (it matches on a string `code` field) into
    // `UPSTREAM_ERROR`, discarding the Broker's own code, retryability, and
    // `safe_details`. This is a reporting change only -- the gate's allow/deny
    // outcome is unchanged.
    if (!(error instanceof ToolBrokerError)) throw error
    return formatToolBrokerError(error)
  }

  const payload = ctx.parsed.data as ContextReadPayload
  try {
    // The capability owner produces raw and semantic content from one authorized profile
    // traversal, inside its before/after exact rollout-cell fence.
    const gate = await getAtomicUnitProductionRuntime(undefined, undefined, { ignoreHistoryWindow: true }).contextRead.execute(
      {
        tenant_id: ctx.input.tenantId,
        user_id: ctx.input.userId,
        object_ref_id: payload.object_ref_id,
        profile: payload.profile,
        cohort: 'control',
        limit: payload.limit,
        after: payload.after,
        events_after: payload.events_after,
        continuations: payload.continuations,
      },
      { includeSemanticResolution: true }
    )
    if (!gate.context) return notFoundError('Atomic Context is unavailable for this object.')

    return resultPayloadString({
      instruction_authority: false,
      profile: gate.profile,
      rollout_cell_id: gate.rollout_cell_id,
      atomic_context: gate.context,
      semantic_resolution: gate.semantic_resolution,
    })
  } catch (error) {
    if (error instanceof AtomicSemanticContinuationMismatchError) {
      return validationError(
        `${error.message} Tell the user the earlier page is incomplete; restart without a continuation token.`
      )
    }
    if (error instanceof AtomicContextReadDisabledError) {
      return policyDeniedError('Atomic Context is disabled for this exact rollout cell.')
    }
    throw error
  }
}
