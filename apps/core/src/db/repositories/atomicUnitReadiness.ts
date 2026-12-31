import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { AtomicUnitAu7Scope } from '../../services/atomic-units/AtomicUnitAu7Governance'
import { keysetPage } from '../paging'
import { resolveTenantConnection } from '../connection'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export function readAtomicReadinessRetry(
  db: Kysely<Database>,
  input: { scope: AtomicUnitAu7Scope; requestId: string },
  scopeHash: string
) {
  return sql<unknown>`
        SELECT id, retirement_revision, request_id, actor_id, source_status,
               evidence_json, result_json, result_hash, recorded_at
        FROM public.atomic_unit_au8_readiness
        WHERE tenant_id = ${input.scope.tenantId}::uuid AND scope_hash = ${scopeHash}
          AND request_id = ${input.requestId}
      `.execute(connection(db, input.scope.tenantId))
}

export function appendAtomicReadiness(
  db: Kysely<Database>,
  input: { scope: AtomicUnitAu7Scope; requestId: string; actorId: string },
  scopeHash: string,
  retirementRevision: number,
  id: string,
  evidenceJson: string,
  resultJson: string,
  resultHash: string
) {
  return sql<unknown>`
        INSERT INTO public.atomic_unit_au8_readiness (
          id, tenant_id, scope_hash, retirement_revision, request_id, actor_id,
          source_status, evidence_json, result_json, result_hash
        ) VALUES (
          ${id}::uuid, ${input.scope.tenantId}::uuid, ${scopeHash},
          ${retirementRevision}, ${input.requestId}, ${input.actorId},
          'unknown', ${evidenceJson}::jsonb,
          ${resultJson}::jsonb, ${resultHash}
        )
        ON CONFLICT (tenant_id, scope_hash, request_id) DO NOTHING
        RETURNING id, retirement_revision, request_id, actor_id, source_status,
                  evidence_json, result_json, result_hash, recorded_at
      `.execute(connection(db, input.scope.tenantId))
}

export function readAtomicReadinessHistoryPage(
  db: Kysely<Database>,
  scope: AtomicUnitAu7Scope,
  scopeHash: string,
  after?: string | null
) {
  const rows = sql<{
    id: string
    retirement_revision: number
    request_id: string
    actor_id: string
    source_status: string
    evidence_json: unknown
    result_json: unknown
    result_hash: string
    recorded_at: Date
  }>`(
    SELECT id, retirement_revision, request_id, actor_id, source_status,
      evidence_json, result_json, result_hash, recorded_at
    FROM public.atomic_unit_au8_readiness
    WHERE tenant_id = ${scope.tenantId}::uuid AND scope_hash = ${scopeHash})`
  const query = connection(db, scope.tenantId)
    .selectFrom(rows.as('readiness'))
    .select([
      'id',
      'retirement_revision',
      'request_id',
      'actor_id',
      'source_status',
      'evidence_json',
      'result_json',
      'result_hash',
      'recorded_at',
    ])
  return keysetPage({
    query,
    key: [
      { column: 'recorded_at', direction: 'desc' },
      { column: 'id', direction: 'desc' },
    ],
    after,
  })
}
