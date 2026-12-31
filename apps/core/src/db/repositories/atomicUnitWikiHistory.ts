import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import { TENANT_WIDE_WIKI_WORKSPACE_KEY } from '../../services/semantic-memory/wiki/ObjectWikiRevisionContracts'
import type { ObjectWikiRevisionDatabase } from '../../services/semantic-memory/wiki/KyselyObjectWikiRevisionPersistence'

export function readGovernedWikiCorrectionsPage(
  db: Kysely<ObjectWikiRevisionDatabase>,
  input: { tenantId: string; objectRefId: string; itemKey: string | null },
  limit: number,
  after?: string | null
) {
  const rows = sql<
    Record<
      | 'action_id'
      | 'operation_id'
      | 'tenant_id'
      | 'prior_unit_id'
      | 'replacement_unit_id'
      | 'editor_user_id'
      | 'actor_type'
      | 'agent_origin'
      | 'created_at'
      | 'applied_at'
      | 'prior_schema_version'
      | 'prior_qualifier_schema_version'
      | 'prior_value_type'
      | 'prior_sensitivity'
      | 'prior_value_json'
      | 'prior_value_ciphertext'
      | 'prior_value_nonce'
      | 'prior_value_tag'
      | 'prior_value_key_version'
      | 'prior_qualifiers_json'
      | 'prior_qualifiers_ciphertext'
      | 'prior_qualifiers_nonce'
      | 'prior_qualifiers_tag'
      | 'prior_qualifiers_key_version'
      | 'replacement_schema_version'
      | 'replacement_qualifier_schema_version'
      | 'replacement_value_type'
      | 'replacement_sensitivity'
      | 'replacement_value_json'
      | 'replacement_value_ciphertext'
      | 'replacement_value_nonce'
      | 'replacement_value_tag'
      | 'replacement_value_key_version'
      | 'replacement_qualifiers_json'
      | 'replacement_qualifiers_ciphertext'
      | 'replacement_qualifiers_nonce'
      | 'replacement_qualifiers_tag'
      | 'replacement_qualifiers_key_version',
      unknown
    >
  >`(
      SELECT
        action.id::text AS action_id,
        action.operation_id::text AS operation_id,
        action.tenant_id::text AS tenant_id,
        prior.id::text AS prior_unit_id,
        replacement.id::text AS replacement_unit_id,
        action.actor_user_id::text AS editor_user_id,
        correction.actor_type,
        action.payload_json -> 'agent_origin' AS agent_origin,
        action.created_at,
        latest.created_at AS applied_at,
        prior.schema_version AS prior_schema_version,
        prior.qualifier_schema_version AS prior_qualifier_schema_version,
        prior.value_type AS prior_value_type,
        prior.sensitivity AS prior_sensitivity,
        prior.value_json AS prior_value_json,
        prior.value_ciphertext AS prior_value_ciphertext,
        prior.value_nonce AS prior_value_nonce,
        prior.value_tag AS prior_value_tag,
        prior.value_key_version AS prior_value_key_version,
        prior.qualifiers_json AS prior_qualifiers_json,
        prior.qualifiers_ciphertext AS prior_qualifiers_ciphertext,
        prior.qualifiers_nonce AS prior_qualifiers_nonce,
        prior.qualifiers_tag AS prior_qualifiers_tag,
        prior.qualifiers_key_version AS prior_qualifiers_key_version,
        replacement.schema_version AS replacement_schema_version,
        replacement.qualifier_schema_version AS replacement_qualifier_schema_version,
        replacement.value_type AS replacement_value_type,
        replacement.sensitivity AS replacement_sensitivity,
        replacement.value_json AS replacement_value_json,
        replacement.value_ciphertext AS replacement_value_ciphertext,
        replacement.value_nonce AS replacement_value_nonce,
        replacement.value_tag AS replacement_value_tag,
        replacement.value_key_version AS replacement_value_key_version,
        replacement.qualifiers_json AS replacement_qualifiers_json,
        replacement.qualifiers_ciphertext AS replacement_qualifiers_ciphertext,
        replacement.qualifiers_nonce AS replacement_qualifiers_nonce,
        replacement.qualifiers_tag AS replacement_qualifiers_tag,
        replacement.qualifiers_key_version AS replacement_qualifiers_key_version
      FROM public.atomic_unit_governed_action AS action
      JOIN LATERAL (
        SELECT transition.state, transition.result_json, transition.created_at
        FROM public.atomic_unit_governed_action_transition AS transition
        WHERE transition.tenant_id = action.tenant_id
          AND transition.action_id = action.id
        ORDER BY transition.transition_sequence DESC
        LIMIT 1
      ) AS latest ON latest.state = 'completed'
      ${readKnowledge('unit').join} AS prior
        ON prior.tenant_id = action.tenant_id
       AND prior.workspace_key = ${TENANT_WIDE_WIKI_WORKSPACE_KEY}::uuid
       AND prior.id = action.target_id
      ${readKnowledge('unit').join} AS replacement
        ON replacement.tenant_id = prior.tenant_id
       AND replacement.workspace_key = prior.workspace_key
       AND replacement.id::text = latest.result_json #>> '{semantic,details,replacementUnitId}'
      JOIN LATERAL (
        SELECT transition.actor_type
        ${readKnowledge('transition').from} AS transition
        WHERE transition.tenant_id = prior.tenant_id
          AND transition.workspace_key = prior.workspace_key
          AND transition.unit_id = prior.id
          AND transition.superseding_unit_id = replacement.id
          AND transition.transition_type = 'user_correct'
        ORDER BY transition.unit_sequence DESC
        LIMIT 1
      ) AS correction ON TRUE
      WHERE action.tenant_id = ${input.tenantId}::uuid
        AND action.action = 'correct'
        AND action.target_kind = 'unit'
        AND action.scope_json ->> 'tenantId' = ${input.tenantId}
        AND action.scope_json ->> 'labelKey' = 'chat.source_fact'
        AND prior.subject_object_ref_id = ${input.objectRefId}::uuid
        AND replacement.subject_object_ref_id = prior.subject_object_ref_id
        AND replacement.primary_scope_object_ref_id = prior.primary_scope_object_ref_id
        AND prior.label_key = 'chat.source_fact'
        AND replacement.label_key = prior.label_key
        AND replacement.label_schema_version = prior.label_schema_version
        AND replacement.unit_type = prior.unit_type
        AND prior.value_type = 'structured'
        AND replacement.value_type = 'structured'
        AND prior.value_object_ref_id IS NULL
        AND replacement.value_object_ref_id IS NULL
        AND latest.result_json #>> '{semantic,status}' = 'unit_correct'
        AND latest.result_json #>> '{semantic,details,priorUnitId}' = action.target_id::text
        AND latest.result_json #>> '{semantic,details,supersedingUnitId}' = replacement.id::text
        AND latest.result_json #>> '{semantic,details,replacementUnitId}' = replacement.id::text
        AND public.atomic_unit_visible_v1(prior.tenant_id, prior.workspace_key, prior.id)
        AND public.atomic_unit_visible_v1(
          replacement.tenant_id, replacement.workspace_key, replacement.id
        )
        AND EXISTS (
          SELECT 1 ${readKnowledge('source').from} AS prior_source
          WHERE prior_source.tenant_id = prior.tenant_id
            AND prior_source.workspace_key = prior.workspace_key
            AND prior_source.unit_id = prior.id
            AND public.atomic_unit_object_ref_visible_v1(
              prior_source.tenant_id, prior_source.source_object_ref_id
            )
        )
        AND EXISTS (
          SELECT 1 ${readKnowledge('source').from} AS replacement_source
          WHERE replacement_source.tenant_id = replacement.tenant_id
            AND replacement_source.workspace_key = replacement.workspace_key
            AND replacement_source.unit_id = replacement.id
            AND public.atomic_unit_object_ref_visible_v1(
              replacement_source.tenant_id, replacement_source.source_object_ref_id
            )
        )
        AND NOT EXISTS (
          SELECT 1 ${readKnowledge('revision').from} AS represented
          WHERE represented.tenant_id = action.tenant_id
            AND represented.workspace_key = prior.workspace_key
            AND represented.operation_id = action.operation_id
        )
        AND (
          ${input.itemKey}::text IS NULL
          OR ${input.itemKey}::text = 'atomic_unit:' || action.target_id::text
        )
    )`
  const query = connection(db as unknown as Kysely<Database>, input.tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select([
      'action_id',
      'operation_id',
      'tenant_id',
      'prior_unit_id',
      'replacement_unit_id',
      'editor_user_id',
      'actor_type',
      'agent_origin',
      'created_at',
      'applied_at',
      'prior_schema_version',
      'prior_qualifier_schema_version',
      'prior_value_type',
      'prior_sensitivity',
      'prior_value_json',
      'prior_value_ciphertext',
      'prior_value_nonce',
      'prior_value_tag',
      'prior_value_key_version',
      'prior_qualifiers_json',
      'prior_qualifiers_ciphertext',
      'prior_qualifiers_nonce',
      'prior_qualifiers_tag',
      'prior_qualifiers_key_version',
      'replacement_schema_version',
      'replacement_qualifier_schema_version',
      'replacement_value_type',
      'replacement_sensitivity',
      'replacement_value_json',
      'replacement_value_ciphertext',
      'replacement_value_nonce',
      'replacement_value_tag',
      'replacement_value_key_version',
      'replacement_qualifiers_json',
      'replacement_qualifiers_ciphertext',
      'replacement_qualifiers_nonce',
      'replacement_qualifiers_tag',
      'replacement_qualifiers_key_version',
    ])
  return keysetPage({
    query,
    key: [
      { column: 'created_at', direction: 'desc' },
      { column: 'action_id', direction: 'desc' },
    ],
    after,
  })
}
