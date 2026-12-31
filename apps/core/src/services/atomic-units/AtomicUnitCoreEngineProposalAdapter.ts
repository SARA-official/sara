import { z } from 'zod'

import {
  coreEngine,
  type CoreEngineCommand,
  type CoreEngineRequestContext,
  type CoreEngineResult,
} from '../../coreengine'
import type { AtomicUnitCanonicalProposalPort } from './AtomicUnitGovernedActionCoordinator'
import type { AtomicUnitCanonicalExecutionEvidence } from './AtomicUnitGovernedActionCoordinator'
import { AtomicUnitGovernedActionError } from './AtomicUnitGovernedActionCoordinator'

export interface AtomicUnitCoreEnginePort {
  execute(
    command: CoreEngineCommand,
    requestContext?: CoreEngineRequestContext
  ): Promise<CoreEngineResult>
}

const proposalResultSchema = z.object({ proposal_id: z.string().uuid() }).passthrough()
const proposalDataSchema = z.array(
  z
    .object({
      type: z.literal('proposal.create.result'),
      proposal: z.object({ id: z.string().uuid() }).passthrough(),
    })
    .passthrough()
)
const canonicalCommandSchema = z
  .object({
    intent: z.string().trim().min(1),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict()

export class CoreEngineAtomicUnitProposalAdapter implements AtomicUnitCanonicalProposalPort {
  constructor(private readonly engine: AtomicUnitCoreEnginePort = coreEngine) {}

  async create(
    input: Parameters<AtomicUnitCanonicalProposalPort['create']>[0]
  ): Promise<{ readonly proposalId: string; readonly status: 'pending_confirmation' }> {
    const result = await this.engine.execute(
      {
        source: 'ui',
        lane: 'execution',
        tenant_id: input.tenantId,
        actor: { type: 'user', id: input.actorUserId },
        idempotency_key: `atomic-unit-governed-proposal:${input.operationId}`,
        raw_intent: {
          intent: 'proposals.create',
          payload: {
            interaction_id: input.update.interactionId,
            agent_id: input.update.agentId,
            type: 'action_plan',
            title: 'Governed Atomic Unit update',
            summary: 'Canonical business update awaiting confirmation.',
            original_text: 'Governed Atomic Unit update awaiting confirmation.',
            actions: [
              {
                type: 'atomic_unit_governed_business_update',
                payload: {
                  operation_id: input.operationId,
                  action: input.action,
                  target_id: input.targetId,
                  correction_text: input.correctionText,
                  proposed_scope: input.proposedScope,
                  command: input.update.command,
                },
              },
            ],
          },
        },
      },
      { authenticatedTenantId: input.tenantId }
    )
    const parsed = proposalResultSchema.safeParse(result.result_json)
    const parsedData = proposalDataSchema.safeParse(result.data)
    const proposalId =
      result.proposal_id ??
      (parsed.success ? parsed.data.proposal_id : null) ??
      (parsedData.success ? parsedData.data[0]?.proposal.id : null)
    if (result.status !== 'success' || !proposalId) {
      throw new AtomicUnitGovernedActionError(
        'AU7_COREENGINE_PROPOSAL_REJECTED',
        'CoreEngine did not create a canonical update proposal.',
        502
      )
    }
    return { proposalId, status: 'pending_confirmation' }
  }

  async confirmAndExecute(
    input: Parameters<AtomicUnitCanonicalProposalPort['confirmAndExecute']>[0]
  ): Promise<AtomicUnitCanonicalExecutionEvidence> {
    const command = canonicalCommandSchema.safeParse(input.update.command)
    if (
      !command.success ||
      command.data.intent.startsWith('proposals.') ||
      command.data.intent.startsWith('tool_broker.')
    ) {
      throw new AtomicUnitGovernedActionError(
        'AU7_COREENGINE_COMMAND_UNSUPPORTED',
        'The canonical update is not an allowed business command.',
        400
      )
    }

    const confirmation = await this.execute(input, 'confirm', {
      intent: 'proposals.accept',
      payload: { proposal_id: input.proposalId },
    })
    if (!isExecutedMutation(confirmation) || !confirmation.action_log_id) {
      throw new AtomicUnitGovernedActionError(
        'AU7_COREENGINE_CONFIRMATION_REJECTED',
        'CoreEngine did not confirm the canonical update proposal.',
        502
      )
    }

    const executed = await this.execute(input, 'business-execute', command.data)
    if (!isExecutedMutation(executed) || !executed.action_log_id) {
      throw new AtomicUnitGovernedActionError(
        'AU7_COREENGINE_EXECUTION_REJECTED',
        'CoreEngine did not execute the canonical business command.',
        502
      )
    }

    const proposalMarkedExecuted = await this.execute(input, 'proposal-executed', {
      intent: 'proposals.execute',
      payload: { proposal_id: input.proposalId },
    })
    if (!isExecutedMutation(proposalMarkedExecuted)) {
      throw new AtomicUnitGovernedActionError(
        'AU7_RECONCILIATION_REQUIRED',
        'The business command executed, but proposal completion requires reconciliation.',
        500
      )
    }

    return {
      proposalId: input.proposalId,
      confirmationActionLogId: confirmation.action_log_id,
      confirmationTraceId: confirmation.trace_id,
      actionLogId: executed.action_log_id,
      traceId: executed.trace_id,
      mutationCount: executed.execution.mutation_count,
      commandIntent: command.data.intent,
    }
  }

  private execute(
    input: Parameters<AtomicUnitCanonicalProposalPort['confirmAndExecute']>[0],
    phase: string,
    rawIntent: Readonly<Record<string, unknown>>
  ): Promise<CoreEngineResult> {
    return this.engine.execute(
      {
        source: 'ui',
        lane: 'execution',
        tenant_id: input.tenantId,
        actor: { type: 'user', id: input.actorUserId },
        idempotency_key: `atomic-unit-governed-${phase}:${input.operationId}`,
        raw_intent: rawIntent,
      },
      { authenticatedTenantId: input.tenantId }
    )
  }
}

function isExecutedMutation(result: CoreEngineResult): boolean {
  return (
    result.status === 'success' &&
    result.execution.status === 'executed' &&
    result.execution.mutation_count > 0
  )
}
