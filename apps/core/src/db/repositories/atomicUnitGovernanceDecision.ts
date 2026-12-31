import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { AtomicUnitAu7Scope } from '../../services/atomic-units/AtomicUnitAu7Governance'
import { resolveTenantConnection } from '../connection'

export function readAtomicGovernanceDecision(db: Kysely<Database>, scope: AtomicUnitAu7Scope) {
  return sql<unknown>`
      SELECT id, stage, enabled, decision_revision, evidence_hash,
             allowed_operations, decided_by
      FROM public.atomic_unit_au7_governance_decision
      WHERE tenant_id = ${scope.tenantId}::uuid
        AND consumer_id = ${scope.consumerId}
        AND object_family = ${scope.objectFamily}
        AND profile_id = ${scope.profileId}
        AND label_key = ${scope.labelKey}
        AND source_class = ${scope.sourceClass}
        AND capability_id = ${scope.capabilityId}
        AND capability_version = ${scope.capabilityVersion}
      ORDER BY decision_sequence DESC
      LIMIT 1
    `.execute(db.isTransaction ? db : resolveTenantConnection(scope.tenantId))
}
