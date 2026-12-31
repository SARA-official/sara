import type { CoreEngineCommand, CoreEngineRequestContext } from '../../coreengine/types'
import type { UconnectorConnection, UconnectorResource } from '../../services/uconnector/types'
import type { ToolBrokerRolloutDecisionRecord } from '../rollout/ToolBrokerRolloutService'
import type { ControlledWriteCanaryAuditPort } from './ControlledWriteCanaryAuditStore'
import type { ControlledWriteCanaryIdentityAuthorizationPort } from './ProductionControlledWriteCanaryAuthorization'
import type { ControlledWriteCanaryRolloutState } from './ControlledWriteCanaryContracts'
import type { ControlledWriteCanaryReadConnector } from './ControlledWriteCanaryProviderRead'
import type { StoredToolBrokerWriteBundle } from './ToolBrokerWriteArtifactStore'
import type { ToolBrokerUconnectorWriteResolutionService } from './ToolBrokerUconnectorWriteResolutionService'
import type { ToolBrokerWriteProposalService } from './ToolBrokerWriteProposalService'

export interface CanaryCoreEnginePort {
  execute(
    command: CoreEngineCommand,
    context?: CoreEngineRequestContext
  ): Promise<{ status: string }>
}

export interface CanaryArtifactPort {
  get(tenantId: string, proposalId: string): Promise<StoredToolBrokerWriteBundle | null>
}

export interface CanaryGraphPort {
  getCurrentSnapshot(tenantId: string): Promise<{
    snapshot: {
      capabilities: Array<{
        available: boolean
        card: { id: string; version: string; operations: string[]; risk: string }
        supported_operations?: string[]
        connection: { id: string } | null
        resource: { resource_key: string } | null
        rollout: {
          stage: string | null
          decision_id: string | null
          emergency_disabled: boolean
        }
      }>
    }
  }>
}

export interface CanaryConnectorPort extends ControlledWriteCanaryReadConnector {
  listConnections(tenantId: string): Promise<UconnectorConnection[]>
  listResources(tenantId: string, connectionId: string): Promise<UconnectorResource[]>
}

export interface CanaryRolloutPort {
  getCurrentAppliedDecision(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerRolloutDecisionRecord | null>
  requestDecision(input: {
    tenantId: string
    capabilityId: string
    capabilityVersion: string
    idempotencyKey: string
    toStage: ControlledWriteCanaryRolloutState['stage']
    reason: string
    decidedBy: string
    scorecardId: string | null
    emergencyDisabled: boolean
    expectedDecisionId: string
  }): Promise<{ decision: ToolBrokerRolloutDecisionRecord }>
}

export interface ProductionControlledWriteCanaryDependencies {
  authorization: ControlledWriteCanaryIdentityAuthorizationPort
  resolver: Pick<ToolBrokerUconnectorWriteResolutionService, 'resolve'>
  proposals: Pick<ToolBrokerWriteProposalService, 'confirm'>
  core: CanaryCoreEnginePort
  artifacts: CanaryArtifactPort
  audit: ControlledWriteCanaryAuditPort
  graph: CanaryGraphPort
  connector: CanaryConnectorPort
  rollout: CanaryRolloutPort
}
