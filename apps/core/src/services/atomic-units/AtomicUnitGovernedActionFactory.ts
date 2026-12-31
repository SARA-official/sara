import type { Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { KyselyAtomicUnitAu7GovernanceGate } from './AtomicUnitAu7Governance'
import { CoreEngineAtomicUnitProposalAdapter } from './AtomicUnitCoreEngineProposalAdapter'
import { AtomicUnitGovernedActionCoordinator } from './AtomicUnitGovernedActionCoordinator'
import { KyselyAtomicUnitGovernedActionStore } from './AtomicUnitGovernedActionStore'
import { KyselyAtomicUnitGovernedSemanticAdapter } from './AtomicUnitGovernedSemanticAdapter'

/**
 * Creates the canonical AU7 coordinator used by both the legacy action route and
 * the Human Review Center. Keeping this wiring here prevents either surface
 * from becoming a second mutation owner.
 */
export function createAtomicUnitGovernedActionCoordinator(
  db: Kysely<Database> = getDatabase()
): AtomicUnitGovernedActionCoordinator {
  return new AtomicUnitGovernedActionCoordinator(
    new KyselyAtomicUnitAu7GovernanceGate(db),
    new KyselyAtomicUnitGovernedActionStore(db),
    new KyselyAtomicUnitGovernedSemanticAdapter(db),
    new CoreEngineAtomicUnitProposalAdapter()
  )
}
