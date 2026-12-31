import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import type { MailUnit } from '../../services/atomic-units/AtomicUnitMailLinkBackfillService'
import type { AtomicUnitObjectLinkRole } from '../../config/database'

export function readMailBackfillUnitsPage(
  db: Kysely<Database>,
  tenantId: string,
  historicalLabels: readonly { key: string; version: number }[],
  after?: string | null
) {
  const rows = sql<MailUnit>`(
      WITH mail_sources AS (
        SELECT tenant_id,workspace_key,unit_id,evidence_object_ref_id AS object_ref_id ${readKnowledge('evidence').from}
        WHERE tenant_id=${tenantId}::uuid
        UNION
        SELECT tenant_id,workspace_key,unit_id,source_object_ref_id ${readKnowledge('source').from}
        WHERE tenant_id=${tenantId}::uuid
      )
      SELECT unit.id AS unit_id, unit.workspace_key,
        COALESCE(unit.qualifiers_json->'fields'->>'subject_object_ref_id', unit.subject_object_ref_id::text) AS subject_object_ref_id,
        unit.qualifiers_json->'fields'->>'subject_name' AS subject_address_norm,
        jsonb_agg(DISTINCT jsonb_build_object('tenant_id', source.tenant_id,
          'object_type', source.object_type, 'object_id', source.object_id)) AS evidence_objects,
        (public.atomic_unit_visible_v1(unit.tenant_id,unit.workspace_key,unit.id)
          AND (EXISTS (SELECT 1 ${readKnowledge('head').from} head
            WHERE head.tenant_id=unit.tenant_id AND head.workspace_key=unit.workspace_key
              AND head.current_unit_id=unit.id AND head.exposure_state IN ('active','contested'))
          OR (EXISTS (SELECT 1 FROM unnest(${historicalLabels.map((label) => label.key)}::text[],
            ${historicalLabels.map((label) => label.version)}::integer[]) historical_label(label_key,label_version)
            WHERE historical_label.label_key=unit.label_key AND historical_label.label_version=unit.label_schema_version)
            AND NOT EXISTS (SELECT 1 ${readKnowledge('head').from} head WHERE head.tenant_id=unit.tenant_id
              AND head.workspace_key=unit.workspace_key AND head.current_unit_id=unit.id)))
          AND NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} trash WHERE trash.tenant_id=unit.tenant_id
            AND trash.workspace_key=unit.workspace_key AND trash.unit_id=unit.id AND trash.deleted_at IS NOT NULL)
          AND COALESCE((SELECT latest.next_state NOT IN ('superseded','invalidated','expired','archived')
            ${readKnowledge('transition').from} latest WHERE latest.tenant_id=unit.tenant_id
              AND latest.workspace_key=unit.workspace_key AND latest.unit_id=unit.id AND latest.affected_head_key IS NULL
            ORDER BY latest.unit_sequence DESC LIMIT 1),TRUE)) AS eligible
      ${readKnowledge('unit').from} unit
      JOIN mail_sources evidence ON evidence.tenant_id=unit.tenant_id
        AND evidence.workspace_key=unit.workspace_key AND evidence.unit_id=unit.id
      JOIN public.object_ref source ON source.tenant_id=evidence.tenant_id
        AND source.id=evidence.object_ref_id
      WHERE unit.tenant_id=${tenantId}::uuid AND source.object_type IN ('email_message','email_attachment')
      GROUP BY unit.id,unit.tenant_id,unit.workspace_key,unit.qualifiers_json,unit.subject_object_ref_id,unit.label_key,unit.label_schema_version
      ORDER BY unit.id
    )`
  const query = connection(db, tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select([
      'unit_id',
      'workspace_key',
      'subject_object_ref_id',
      'subject_address_norm',
      'evidence_objects',
      'eligible',
    ])
  return keysetPage({ query, key: 'unit_id', after })
}

export function readMailBackfillLinksPage(
  db: Kysely<Database>,
  tenantId: string,
  unit: { workspace_key: string; unit_id: string },
  after?: string | null
) {
  const rows = sql<{
    id: string
    role: AtomicUnitObjectLinkRole
    object_ref_id: string | null
    participant_email_norm: string | null
  }>`(
        SELECT id,role,object_ref_id,participant_email_norm ${readKnowledge('link').from}
        WHERE tenant_id=${tenantId}::uuid AND workspace_key=${unit.workspace_key}::uuid AND unit_id=${unit.unit_id}::uuid
      )`
  const query = connection(db, tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select(['id', 'role', 'object_ref_id', 'participant_email_norm'])
  return keysetPage({ query, key: 'id', after })
}
