import { createHash, randomUUID } from 'node:crypto'

import { coreEngine } from '../../../../coreengine'
import { writeDisplayNames } from '../../../../coreengine/presenter/confirmedWriteDisplay'
import { getOrCreateUnassignedHatId } from '../../../../services/hat-context'
import { INITIATIVE_CREATE_NAMES } from '../../../../records/initiative/fields'
import { executionError, validationError, type CanonicalAgentExecutorContext } from './shared'

interface InitiativeCreatePayload extends Partial<Record<(typeof INITIATIVE_CREATE_NAMES)[number], string | number | null>> {
  name: string
  definition?: string | null
}

/** The further fields of the call, as they were given. */
const further = (payload: InitiativeCreatePayload) => Object.fromEntries(INITIATIVE_CREATE_NAMES
  .filter(name => name !== 'hat_id' && payload[name] !== undefined).map(name => [name, payload[name]]))

/**
 * Retries of one durable tool step must replay the same CoreEngine effect, while separate user
 * turns with identical text remain separate explicit creation requests.
 */
export function canonicalInitiativeCreateIdempotencyKey(
  input: CanonicalAgentExecutorContext['input'],
  payload: InitiativeCreatePayload,
  hatId: string
): string | null {
  const runtime = input.runtime
  const stepIdentity = runtime?.stepId ?? runtime?.toolCallId ?? null
  if (!runtime?.sessionId || !runtime.runId || !stepIdentity) return null
  return createHash('sha256')
    .update(
      JSON.stringify({
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepIdentity,
        tenant_id: input.tenantId,
        requesting_user_id: input.userId ?? null,
        hat_id: hatId,
        name: payload.name,
        definition: payload.definition ?? null,
        ...further(payload),
      })
    )
    .digest('hex')
}

export async function executeCanonicalAgentInitiativeCreateTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, db, parsed } = ctx
  if (input.toolName !== 'initiative_create') return null
  if (!input.userId) {
    return validationError('Initiative creation requires the authenticated requesting user.')
  }

  const payload = parsed.data as InitiativeCreatePayload
  const runtime = input.runtime
  if (!runtime?.sessionId || !runtime.runId || !(runtime.stepId ?? runtime.toolCallId)) {
    return validationError(
      'Initiative creation requires durable session, run, and step identity for idempotency.'
    )
  }

  const hatId = (typeof payload.hat_id === 'string' ? payload.hat_id : undefined) ?? input.runtime?.activeHatId ?? (await getOrCreateUnassignedHatId(db, input.tenantId))
  const idempotencyKey = canonicalInitiativeCreateIdempotencyKey(input, payload, hatId)
  if (!idempotencyKey) {
    return validationError(
      'Initiative creation requires durable session, run, and step identity for idempotency.'
    )
  }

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
        intent: 'initiative.create',
        payload: {
          hat_id: hatId,
          name: payload.name,
          definition: payload.definition ?? null,
          ...further(payload),
        },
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

  const initiativeResult = (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item && typeof item === 'object' && item.type === 'initiative.create.result'
  ) as { initiative?: { id?: unknown; name?: unknown; definition?: unknown; status?: unknown; updated_at?: unknown; hat_id?: unknown } } | undefined
  const initiativeId = initiativeResult?.initiative?.id
  if (
    result.status !== 'success' ||
    result.execution?.status === 'error' ||
    typeof initiativeId !== 'string' ||
    initiativeId.length === 0
  ) {
    return executionError(
      result.errors?.[0]?.message ||
        (result.status === 'success'
          ? 'Initiative creation completed without returning the created Initiative ID.'
          : 'Initiative creation failed.')
    )
  }

  let hatName: string | undefined
  if (typeof initiativeResult?.initiative?.hat_id === 'string') {
    try {
      const hat = await db.selectFrom('hats').select('name')
        .where('id', '=', initiativeResult.initiative.hat_id).where('tenant_id', '=', input.tenantId).executeTakeFirst()
      hatName = hat?.name
    } catch { /* A missing optional label does not undo or repeat the committed creation. */ }
  }
  return JSON.stringify(
    {
      status: 'created',
      initiative_id: initiativeId,
      record_ref: `initiative:${initiativeId}`,
      display_labels: writeDisplayNames(initiativeResult?.initiative?.name, hatName),
      state_after: typeof initiativeResult?.initiative?.status === 'string'
        ? {name: initiativeResult.initiative.name, definition: initiativeResult.initiative.definition ?? null,
          status: initiativeResult.initiative.status, ...further(payload), updated_at: initiativeResult.initiative.updated_at ?? null,
          ...(typeof initiativeResult.initiative.hat_id === 'string' ? {hat_id: initiativeResult.initiative.hat_id} : {})} : null,
    },
    null,
    2
  )
}
