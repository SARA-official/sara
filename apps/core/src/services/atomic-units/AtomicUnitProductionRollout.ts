import type { Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import { AtomicUnitToolBrokerDecisionStore } from './AtomicUnitRolloutDecisionStore'
import { AtomicUnitRolloutService } from './AtomicUnitRolloutService'

export function createAtomicUnitProductionRollout(
  db: Kysely<Database> = getDatabase(),
  // A caller that read its decisions in one batch hands over what it read.
  decisions: ConstructorParameters<typeof AtomicUnitToolBrokerDecisionStore>[0] = new ToolBrokerRolloutService(db)
): AtomicUnitRolloutService {
  return new AtomicUnitRolloutService(new AtomicUnitToolBrokerDecisionStore(decisions))
}
