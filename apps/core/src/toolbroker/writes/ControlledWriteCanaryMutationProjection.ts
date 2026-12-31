import type { ToolBrokerRolloutDecisionRecord } from '../rollout/ToolBrokerRolloutService'
import {
  ControlledWriteCanaryError,
  type ControlledWriteCanaryMutationResult,
  type ControlledWriteCanaryRolloutState,
} from './ControlledWriteCanaryContracts'
import type { StoredToolBrokerWriteBundle } from './ToolBrokerWriteArtifactStore'

export function controlledWriteCanaryRolloutState(
  decision: ToolBrokerRolloutDecisionRecord
): ControlledWriteCanaryRolloutState {
  if (!['disabled', 'shadow', 'canary', 'preferred', 'default'].includes(decision.to_stage)) {
    throw new ControlledWriteCanaryError('CANARY_SCOPE_MISMATCH', 'Rollout stage is invalid.')
  }
  return {
    stage: decision.to_stage,
    decision_id: decision.id,
    scorecard_id: decision.scorecard_id,
    emergency_disabled: decision.emergency_disabled,
  }
}

export function controlledWriteCanaryCommandResult(
  bundle: StoredToolBrokerWriteBundle,
  externalRef: string | null,
  replayed: boolean
): ControlledWriteCanaryMutationResult {
  const command = bundle.command
  if (!command) throw new Error('CANARY_COMMAND_MISSING: Confirmed command is missing.')
  const status = ['succeeded', 'ambiguous'].includes(command.status) ? command.status : 'failed'
  const explicitlyBlocked = command.result?.provider_dispatch_started === false
  return {
    status: status as ControlledWriteCanaryMutationResult['status'],
    proposal_id: bundle.proposal.id,
    command_id: command.id,
    external_ref: externalRef,
    provider_mutation_dispatched: replayed
      ? false
      : !explicitlyBlocked && command.provider_request_started_at !== null,
    replayed,
  }
}
