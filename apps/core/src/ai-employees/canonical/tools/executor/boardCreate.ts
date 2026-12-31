import { createHash, randomUUID } from 'node:crypto'

import { coreEngine } from '../../../../coreengine'
import { executionError, validationError } from './errors'
import type { CanonicalAgentExecutorContext } from './shared'

interface BoardCreatePayload {
  name: string
  description?: string | null
}

/**
 * A replay of one durable tool step must reuse its CoreEngine idempotency key. A distinct run is
 * a separate explicit creation request, even when the board name and description are identical.
 */
export function canonicalBoardCreateIdempotencyKey(
  input: CanonicalAgentExecutorContext['input'],
  payload: BoardCreatePayload
): string | null {
  const runtime = input.runtime
  const stepIdentity = runtime?.stepId?.trim() || runtime?.toolCallId?.trim() || null
  if (!runtime?.sessionId || !runtime.runId || !stepIdentity) return null
  const normalizedPayload = normalizeBoardCreatePayload(payload)

  return createHash('sha256')
    .update(
      JSON.stringify({
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepIdentity,
        tenant_id: input.tenantId,
        requesting_user_id: input.userId ?? null,
        hat_id: runtime.activeHatId ?? null,
        name: normalizedPayload.name,
        description: normalizedPayload.description,
      })
    )
    .digest('hex')
}

function normalizeBoardCreatePayload(payload: BoardCreatePayload): {
  name: string
  description: string | null
} {
  return {
    name: payload.name.trim(),
    description: payload.description?.trim() ?? null,
  }
}

export async function executeCanonicalAgentBoardCreateTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  if (input.toolName !== 'board_create') return null
  if (!input.userId) {
    return validationError('Board creation requires the authenticated requesting user.')
  }

  const payload = parsed.data as BoardCreatePayload
  const idempotencyKey = canonicalBoardCreateIdempotencyKey(input, payload)
  if (!idempotencyKey) {
    return validationError(
      'Board creation requires durable session, run, and step identity for idempotency.'
    )
  }
  const normalizedPayload = normalizeBoardCreatePayload(payload)

  const traceId = randomUUID()
  const result = await coreEngine.execute(
    {
      source: 'chat',
      lane: 'execution',
      tenant_id: input.tenantId,
      actor: { type: 'agent', id: input.agentId },
      principal_type: 'agent',
      principal_id: input.agentId,
      active_hat_id: input.runtime?.activeHatId ?? null,
      idempotency_key: idempotencyKey,
      raw_intent: {
        intent: 'boards.create',
        payload: normalizedPayload,
      },
    },
    {
      traceId,
      authenticatedTenantId: input.tenantId,
      actorContext: {
        traceId,
        source: 'canonical-agent',
        requestId: null,
        actorType: 'ai_employee',
        actorId: input.agentId,
        tenantId: input.tenantId,
      } as any,
    }
  )

  const boardResult = (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item && typeof item === 'object' && item.type === 'boards.create.result'
  ) as { board?: { id?: unknown } } | undefined
  const boardId = boardResult?.board?.id
  if (
    result.status !== 'success' ||
    result.execution?.status === 'error' ||
    typeof boardId !== 'string' ||
    boardId.length === 0
  ) {
    return executionError(
      result.errors?.[0]?.message ||
        (result.status === 'success'
          ? 'Board creation completed without returning the created Board ID.'
          : 'Board creation failed.')
    )
  }

  return JSON.stringify(
    {
      status: 'created',
      board_id: boardId,
      record_ref: `board:${boardId}`,
    },
    null,
    2
  )
}
