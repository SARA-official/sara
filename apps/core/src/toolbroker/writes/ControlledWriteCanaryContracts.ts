import { randomUUID } from 'node:crypto'

export const CONTROLLED_WRITE_CANARY_SCHEMA = 'sara.toolbroker.controlled-write-canary.v1' as const
export const CONTROLLED_WRITE_CANARY_PREFIX = 'SARA-CANARY'
export const CONTROLLED_WRITE_CANARY_RESOURCE = 'agendaevents'

export type ControlledWriteCanaryMutationStatus = 'succeeded' | 'failed' | 'ambiguous'
export type ControlledWriteCanaryRolloutStage =
  | 'disabled'
  | 'shadow'
  | 'canary'
  | 'preferred'
  | 'default'

export interface ControlledWriteCanaryMutationResult {
  status: ControlledWriteCanaryMutationStatus
  proposal_id: string
  command_id: string
  external_ref: string | null
  provider_mutation_dispatched: boolean
  replayed: boolean
}

export interface ControlledWriteCanaryRolloutState {
  stage: ControlledWriteCanaryRolloutStage
  decision_id: string
  scorecard_id: string | null
  emergency_disabled: boolean
}

export interface ControlledWriteCanaryIdentity {
  tenantId: string
  actorId: string
  activeHatId: string
  connectionId: string
  capabilityId: string
  capabilityVersion: string
  expectedDecisionId: string
  providerKey: string
  resourceKey: typeof CONTROLLED_WRITE_CANARY_RESOURCE
}

export interface ControlledWriteCanaryInput extends ControlledWriteCanaryIdentity {
  runId: string
  startsAt: string
  endsAt: string
  execute?: boolean
}

export interface ControlledWriteCanaryScope {
  tenant_id: string
  actor_id: string
  active_hat_id: string
  connection_id: string
  provider_key: string
  resource_key: typeof CONTROLLED_WRITE_CANARY_RESOURCE
  capability: {
    id: string
    version: string
    operations: string[]
    risk: 'governed_write'
  }
  rollout: ControlledWriteCanaryRolloutState
}

export interface ControlledWriteCanaryRecord {
  external_ref: string
  title: string
}

export interface ControlledWriteCanaryPreparedMutation {
  proposal_id: string
  command_id: string
}

export interface ControlledWriteCanaryLinkage {
  valid: boolean
  proposal_id: string
  command_id: string
  audit_id: string | null
  action_log_id: string | null
  external_ref: string | null
}

export interface ControlledWriteCanaryPort {
  assertScope(input: ControlledWriteCanaryIdentity): Promise<ControlledWriteCanaryScope>
  prepareAndConfirmMutation(
    input: ControlledWriteCanaryIdentity & {
      operation: 'create' | 'delete'
      runId: string
      title: string
      startsAt: string
      endsAt: string
      targetExternalRef: string | null
      expectedDecisionId: string
    }
  ): Promise<ControlledWriteCanaryPreparedMutation>
  executeConfirmedMutation(
    input: ControlledWriteCanaryCommandIdentity
  ): Promise<ControlledWriteCanaryMutationResult>
  readByRunId(input: {
    tenantId: string
    connectionId: string
    resourceKey: typeof CONTROLLED_WRITE_CANARY_RESOURCE
    runId: string
    targetExternalRef: string | null
  }): Promise<ControlledWriteCanaryRecord[]>
  retryExactCommand(
    input: ControlledWriteCanaryCommandIdentity
  ): Promise<ControlledWriteCanaryMutationResult>
  verifyLinkage(input: {
    tenantId: string
    proposalId: string
    commandId: string
  }): Promise<ControlledWriteCanaryLinkage>
  transitionRollout(input: {
    tenantId: string
    actorId: string
    capabilityId: string
    capabilityVersion: string
    expectedDecisionId: string
    toStage: ControlledWriteCanaryRolloutStage
    emergencyDisabled: boolean
    scorecardId: string | null
    runId: string
    phase: 'disable' | 'restore'
  }): Promise<ControlledWriteCanaryRolloutState>
}

export interface ControlledWriteCanaryCommandIdentity {
  tenantId: string
  actorId: string
  activeHatId: string
  proposalId: string
  commandId: string
}

export interface ControlledWriteCanaryPlan {
  schema: typeof CONTROLLED_WRITE_CANARY_SCHEMA
  mode: 'plan' | 'execute'
  run_id: string
  provider_key: string
  resource_key: typeof CONTROLLED_WRITE_CANARY_RESOURCE
  title: string
  starts_at: string
  ends_at: string
  allowed_record_class: 'standalone_agenda_event'
  steps: readonly string[]
  live_provider_mutation_executed: boolean
}

export class ControlledWriteCanaryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = 'ControlledWriteCanaryError'
  }
}

export function createControlledWriteCanaryRunId(now = new Date()): string {
  const timestamp = now.toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', '')
  return `${CONTROLLED_WRITE_CANARY_PREFIX}-${timestamp}-${randomUUID()}`
}
