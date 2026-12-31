import type { StoredToolBrokerWriteBundle } from '../../toolbroker/writes/ToolBrokerWriteArtifactStore'
import {
  ToolBrokerWriteArtifactStore,
  type ToolBrokerWriteArtifactRepository,
} from '../../toolbroker/writes/ToolBrokerWriteArtifactStore'
import type { ToolBrokerWriteProposalStatus } from '../../toolbroker/writes/contracts'
import { ToolBrokerWriteError } from '../../toolbroker/writes/errors'
import { isToolBrokerControlledWriteEnabled } from '../../toolbroker/writes/ToolBrokerControlledWriteRuntimePolicy'
import { CoreEngineControlledWriteExecutor } from './ToolBrokerControlledWriteExecutor'

export interface ToolBrokerControlledWriteExecutorPort {
  execute(input: {
    tenantId: string
    proposalId: string
    expectedProposalHash: string
    expectedCommandId: string
    executionActor: { type: 'human'; id: string }
    hatId: string
  }): Promise<StoredToolBrokerWriteBundle>
}

export interface ToolBrokerControlledWriteActionResult {
  proposal_id: string
  proposal_status: ToolBrokerWriteProposalStatus
  command_id: string | null
  command_status: string | null
  mutation_count: 0 | 1
}

const terminalProposalStatuses = new Set<ToolBrokerWriteProposalStatus>([
  'succeeded',
  'failed',
  'ambiguous',
  'cancelled',
  'expired',
  'stale',
])

function frozenHatId(bundle: StoredToolBrokerWriteBundle): string | null {
  const origin = bundle.proposal.origin as Record<string, unknown>
  return typeof origin.active_hat_id === 'string' ? origin.active_hat_id : null
}

function toSafeResult(bundle: StoredToolBrokerWriteBundle): ToolBrokerControlledWriteActionResult {
  return {
    proposal_id: bundle.proposal.id,
    proposal_status: bundle.proposal.status,
    command_id: bundle.command?.id ?? null,
    command_status: bundle.command?.status ?? null,
    mutation_count: bundle.proposal.status === 'succeeded' ? 1 : 0,
  }
}

export class ToolBrokerControlledWriteAction {
  constructor(
    private readonly repository: ToolBrokerWriteArtifactRepository = new ToolBrokerWriteArtifactStore(),
    private readonly executor: ToolBrokerControlledWriteExecutorPort = new CoreEngineControlledWriteExecutor(
      undefined,
      undefined,
      undefined,
      { executionEnabled: true }
    ),
    private readonly executionEnabledForTenant: (tenantId: string) => boolean = () =>
      isToolBrokerControlledWriteEnabled()
  ) {}

  async execute(input: {
    tenantId: string
    proposalId: string
    expectedProposalHash: string
    expectedCommandId: string
    executionActor: { type: 'human'; id: string }
    hatId: string
  }): Promise<ToolBrokerControlledWriteActionResult> {
    if (!this.executionEnabledForTenant(input.tenantId)) {
      throw new ToolBrokerWriteError(
        'WRITE_EXECUTION_DISABLED',
        'Controlled Tool Broker writes are not enabled for this tenant.'
      )
    }
    const bundle = await this.repository.get(input.tenantId, input.proposalId)
    if (!bundle) {
      throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
    }
    if (bundle.proposal.proposal_hash !== input.expectedProposalHash) {
      throw new ToolBrokerWriteError(
        'WRITE_REVALIDATION_FAILED',
        'The write proposal hash no longer matches the confirmed preview.'
      )
    }
    if (!bundle.command || bundle.command.id !== input.expectedCommandId) {
      throw new ToolBrokerWriteError(
        'WRITE_REVALIDATION_FAILED',
        'The write command no longer matches the confirmed preview.'
      )
    }
    if (bundle.proposal.origin.requested_by_user_id !== input.executionActor.id) {
      throw new ToolBrokerWriteError(
        'WRITE_REVALIDATION_FAILED',
        'The authenticated human does not own this confirmed proposal.'
      )
    }

    const activeHatId = frozenHatId(bundle)
    if (!activeHatId || activeHatId !== input.hatId) {
      throw new ToolBrokerWriteError(
        'WRITE_REVALIDATION_FAILED',
        'The immutable execution context no longer matches the confirmed proposal.'
      )
    }

    if (terminalProposalStatuses.has(bundle.proposal.status)) {
      return toSafeResult(bundle)
    }

    return toSafeResult(
      await this.executor.execute({
        tenantId: input.tenantId,
        proposalId: input.proposalId,
        expectedProposalHash: input.expectedProposalHash,
        expectedCommandId: input.expectedCommandId,
        executionActor: input.executionActor,
        hatId: activeHatId,
      })
    )
  }
}

export const toolBrokerControlledWriteAction = new ToolBrokerControlledWriteAction()
