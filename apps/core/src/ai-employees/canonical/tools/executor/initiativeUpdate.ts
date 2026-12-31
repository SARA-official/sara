import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { writeDisplayNames } from '../../../../coreengine/presenter/confirmedWriteDisplay'

import { executionError, notFoundError, policyDeniedError, validationError } from './errors'
import type { CanonicalAgentExecutorContext } from './shared'

const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .nullable()
  .optional()

export const ARCHIVE_NEEDS_WORDS = 'Archiving a project needs replace_quote, the literal words of the current user message that ask for it.'

/** Internal adapter schema; only data.change exposes this operation to the model. */
export const initiativeUpdateSchema = z
  .object({
    initiative_id: z.string().uuid(),
    hat_id: z.string().uuid().optional(),
    name: z.string().trim().min(1).optional(),
    definition: z.string().trim().nullable().optional(),
    status: z.enum(['active', 'paused', 'completed', 'archived']).optional(),
    start_date: dateOnly,
    target_date: dateOnly,
    end_date: dateOnly,
    notes: z.string().trim().nullable().optional(),
    priority: z.number().int().nullable().optional(),
    risk_level: z.string().trim().nullable().optional(),
    replace_quote: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine(
    (payload) =>
      Object.entries(payload).some(
        ([key, value]) => !['initiative_id', 'replace_quote'].includes(key) && value !== undefined
      ),
    { message: 'Initiative update requires at least one field to change.' }
  )

type InitiativeUpdatePayload = z.infer<typeof initiativeUpdateSchema>

export function canonicalInitiativeUpdateIdempotencyKey(
  input: CanonicalAgentExecutorContext['input'],
  payload: InitiativeUpdatePayload
): string | null {
  const runtime = input.runtime
  const stepIdentity = runtime?.stepId ?? runtime?.toolCallId
  if (!runtime?.sessionId || !runtime.runId || !stepIdentity) return null
  return createHash('sha256')
    .update(
      JSON.stringify({
        operation: 'initiative.update',
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepIdentity,
        tenant_id: input.tenantId,
        requesting_user_id: input.userId ?? null,
        agent_id: input.agentId,
        payload,
      })
    )
    .digest('hex')
}

export async function executeCanonicalAgentInitiativeUpdateTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input } = ctx
  // String comparison also permits the adapter to land before the internal registry wiring.
  if (String(input.toolName) !== 'initiative_update') return null
  if (!input.userId || !input.tenantId || !input.agentId) {
    return validationError(
      'Initiative update requires an authenticated requesting user, tenant and agent.'
    )
  }
  // Validate here as well as at admission: unknown/send-like keys must never be stripped and run.
  const parsed = initiativeUpdateSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) {
    return validationError(
      'Initiative update accepts only the supported internal initiative fields.',
      {
        issues: parsed.error.issues,
      }
    )
  }
  const { replace_quote: words, ...payload } = parsed.data
  const archive = payload.status === 'archived'
  if (archive && Object.keys(payload).length > 2) return validationError('Archiving is a step of its own.')
  const idempotencyKey = canonicalInitiativeUpdateIdempotencyKey(input, payload)
  if (!idempotencyKey) {
    return validationError(
      'Initiative update requires durable session, run, and step identity for idempotency.'
    )
  }

  let expectedUpdatedAt: string | undefined
  if (archive) {
    const { currentOwnerRequest } = await import('../../runtime/dataChangeOwnerStatement')
    if (!await currentOwnerRequest(input, ctx.db, words)) return policyDeniedError(ARCHIVE_NEEDS_WORDS + ' If he did not ask for it, leave status out.')
    // What SARA saw was compared just before (writeVersions.ts). The service compares once more while it writes.
    const stored = await ctx.db.selectFrom('initiative').select('updated_at')
      .where('id', '=', payload.initiative_id).where('tenant_id', '=', input.tenantId).executeTakeFirst()
    if (!stored) return notFoundError('Project not found in this workspace.')
    expectedUpdatedAt = stored.updated_at.toISOString()
  }

  const traceId = randomUUID()
  // Existing initiative.update action calls InitiativeService.update and its transaction/audit.
  // Schema imports must not initialize the execution graph and re-enter tools/schemas.
  const { coreEngine } = await import('../../../../coreengine')
  const result = await coreEngine.execute(
    {
      source: 'chat',
      lane: 'execution',
      tenant_id: input.tenantId,
      // The person archives, as with the button of the app. SARA carries it out.
      actor: archive ? { type: 'user', id: input.userId } : { type: 'agent', id: input.agentId },
      principal_type: archive ? 'human' : 'agent',
      principal_id: archive ? input.userId : input.agentId,
      thread_id: archive ? (input.runtime?.chatThreadId ?? undefined) : undefined,
      active_hat_id: input.runtime?.activeHatId ?? null,
      idempotency_key: idempotencyKey,
      raw_intent: archive
        ? { intent: 'initiative.archive', payload: { initiative_id: payload.initiative_id, confirmed: true, expected_updated_at: expectedUpdatedAt } }
        : { intent: 'initiative.update', payload },
    },
    {
      traceId,
      authenticatedTenantId: input.tenantId,
      ...(archive ? { authenticatedUserId: input.userId, authenticatedChatTurnId: input.runtime?.chatTurnId ?? undefined } : {}),
      actorContext: {
        traceId,
        source: 'canonical-agent',
        actorType: 'ai_employee',
        actorId: input.agentId,
        principalUserId: input.userId,
        tenantId: input.tenantId,
      },
    }
  )

  const output = (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item && typeof item === 'object' && item.type === (archive ? 'initiative.archive.result' : 'initiative.update.result')
  ) as { initiative?: Record<string, unknown> } | undefined
  const initiative = output?.initiative
  if (
    result.status !== 'success' ||
    !['executed', 'noop'].includes(result.execution?.status) ||
    !initiative ||
    initiative.id !== payload.initiative_id ||
    initiative.tenant_id !== input.tenantId ||
    !initiative.updated_at
  ) {
    return executionError(
      result.errors?.[0]?.message ||
        'Initiative update did not return the updated initiative in this tenant.'
    )
  }

  const noEffect = result.execution.status === 'noop' || result.execution.mutation_count === 0
  // Display enrichment must never turn a committed write into an apparent write failure.
  let hatName: string | undefined
  if (typeof initiative.hat_id === 'string') {
    try {
      const hat = await ctx.db.selectFrom('hats').select('name')
        .where('id', '=', initiative.hat_id).where('tenant_id', '=', input.tenantId).executeTakeFirst()
      hatName = hat?.name
    } catch { /* The original confirmed receipt remains valid if this optional label is unavailable. */ }
  }
  const fields = [
    'hat_id',
    'name',
    'definition',
    'status',
    'start_date',
    'target_date',
    'end_date',
    'notes',
    'priority',
    'risk_level',
  ]
  return JSON.stringify(
    {
      status: noEffect ? 'executed_no_effect' : 'updated',
      initiative_id: initiative.id,
      record_ref: `initiative:${initiative.id}`,
      what: 'initiative',
      where: `initiative:${initiative.id}`,
      id: initiative.id,
      state_after: Object.fromEntries([
        ...fields.map((field) => [field, initiative[field]]),
        ['updated_at', initiative.updated_at],
      ]),
      transition: noEffect ? 'none' : 'updated',
      display_labels: writeDisplayNames(initiative.name, hatName),
      provenance: {
        source: 'chat',
        executed_at: initiative.updated_at,
        executor: { type: 'ai_employee', id: input.agentId },
        principal_user_id: input.userId,
        session_id: input.runtime?.sessionId,
        run_id: input.runtime?.runId,
        step_id: input.runtime?.stepId ?? input.runtime?.toolCallId,
      },
    },
    null,
    2
  )
}
