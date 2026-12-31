import { CoreEngine } from '../../coreengine/coreEngine'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { UniversalConnectorService } from '../../services/uconnector/UniversalConnectorService'
import { CapabilityGraphSnapshotService } from '../capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerRolloutService } from '../rollout/ToolBrokerRolloutService'
import { ControlledWriteCanaryAuditStore } from './ControlledWriteCanaryAuditStore'
import type { ControlledWriteCanaryInput } from './ControlledWriteCanaryContracts'
import { ControlledWriteCanaryDriver } from './ControlledWriteCanaryDriver'
import { ControlledWriteCanaryIdentityAuthorizationService } from './ProductionControlledWriteCanaryAuthorization'
import { withAuthorizedControlledWriteCanaryContext } from './ProductionControlledWriteCanaryExecution'
import { ToolBrokerWriteArtifactStore } from './ToolBrokerWriteArtifactStore'
import { ToolBrokerUconnectorWriteResolutionService } from './ToolBrokerUconnectorWriteResolutionService'
import { ToolBrokerWriteProposalService } from './ToolBrokerWriteProposalService'
import {
  ProductionControlledWriteCanaryPort,
  type ProductionControlledWriteCanaryDependencies,
} from './ProductionControlledWriteCanaryPort'

export function createProductionControlledWriteCanaryPort(): ProductionControlledWriteCanaryPort {
  const connector = new UniversalConnectorService()
  const dependencies: ProductionControlledWriteCanaryDependencies = {
    authorization: new ControlledWriteCanaryIdentityAuthorizationService(),
    resolver: new ToolBrokerUconnectorWriteResolutionService(),
    proposals: new ToolBrokerWriteProposalService(),
    core: new CoreEngine(),
    artifacts: new ToolBrokerWriteArtifactStore(),
    audit: new ControlledWriteCanaryAuditStore(),
    graph: new CapabilityGraphSnapshotService(),
    connector,
    rollout: new ToolBrokerRolloutService(),
  }
  return new ProductionControlledWriteCanaryPort(dependencies)
}

export function runProductionControlledWriteCanary(input: ControlledWriteCanaryInput) {
  return withAuthorizedControlledWriteCanaryContext(
    {
      tenantId: input.tenantId,
      actorId: input.actorId,
      activeHatId: input.activeHatId,
    },
    {
      authorize: (identity) =>
        new ControlledWriteCanaryIdentityAuthorizationService().authorize(identity),
      runWithDatabaseTenantContext,
    },
    () => new ControlledWriteCanaryDriver(createProductionControlledWriteCanaryPort()).run(input)
  )
}
