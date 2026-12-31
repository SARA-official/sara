import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { toolBrokerCapabilityFallbacks } from './CapabilityFallbackRegistry'
import { KyselyToolBrokerFallbackRetirementStore } from './KyselyToolBrokerFallbackRetirementStore'
import { ToolBrokerFallbackRetirementService } from './ToolBrokerFallbackRetirementService'
import type { ToolBrokerFallbackRetirementEffectiveState } from './ToolBrokerFallbackRetirementContracts'

export async function loadToolBrokerFallbackRetirementStates(
  db: Kysely<Database>,
  tenantId: string
): Promise<ToolBrokerFallbackRetirementEffectiveState[]> {
  const service = new ToolBrokerFallbackRetirementService(
    new KyselyToolBrokerFallbackRetirementStore(db)
  )
  return service.getEffectiveStates(
    tenantId,
    toolBrokerCapabilityFallbacks.map((fallback) => ({
      capabilityId: fallback.capability_id,
      capabilityVersion: fallback.capability_version,
    }))
  )
}
