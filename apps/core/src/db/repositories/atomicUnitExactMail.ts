import { readKnowledge } from './knowledgeRead'
import { sql, type RawBuilder } from 'kysely'
import type { ExactMailSource } from '../../services/atomic-units/ExactMailContextSource'

export function exactMailUnitPredicate(
  unitId: RawBuilder<unknown>,
  sources: readonly ExactMailSource[],
  tenantId: RawBuilder<unknown>,
  workspaceKey: RawBuilder<unknown>
): RawBuilder<boolean> {
  if (!sources.length) return sql<boolean>`false`
  const matches = (alias: string) =>
    sql.join(
      sources.map(
        (source) => sql<boolean>`(
    ${sql.ref(alias + (alias === 'e' ? '.evidence_object_ref_id' : '.source_object_ref_id'))} = ${source.object_ref_id}::uuid
    AND ${sql.ref(alias + '.source_version')} = ${source.source_version}
    AND ${sql.ref(alias + '.source_hash')} = decode(${source.source_hash}, 'hex'))`
      ),
      sql` OR `
    )
  return sql<boolean>`EXISTS (SELECT 1 ${readKnowledge('source', 'local').from} d
    WHERE d.tenant_id = ${tenantId} AND d.workspace_key = ${workspaceKey} AND d.unit_id = ${unitId} AND (${matches('d')}))
    AND NOT EXISTS (SELECT 1 ${readKnowledge('source', 'local').from} d
      WHERE d.tenant_id = ${tenantId} AND d.workspace_key = ${workspaceKey} AND d.unit_id = ${unitId} AND NOT (${matches('d')}))
    AND NOT EXISTS (SELECT 1 ${readKnowledge('evidence', 'local').from} e
      WHERE e.tenant_id = ${tenantId} AND e.workspace_key = ${workspaceKey} AND e.unit_id = ${unitId} AND NOT (${matches('e')}))`
}
