import { sql, type DeleteQueryBuilder, type DeleteResult, type SelectQueryBuilder,
  type Transaction, type UpdateQueryBuilder, type UpdateResult } from 'kysely'

import type { Database } from '../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { resolveTenantConnection } from './connection'

export interface TenantScope {
  tenantId: string
  trx?: Transaction<Database>
}

/** Only tables with a direct tenant column can use these builders. Parent-scoped
 * tables must establish tenant scope through their repository's parent join. */
export type TenantTable = {
  [Table in keyof Database]: 'tenant_id' extends keyof Database[Table] ? Table : never
}[keyof Database] & string

export async function withTenantTransaction<T>(
  tenantId: string,
  fn: (scope: TenantScope) => Promise<T>,
): Promise<T> {
  const db = resolveTenantConnection(tenantId)
  const context = getDatabaseTenantContext()
  return runWithDatabaseTenantContext(
    { ...context, tenantId, isPlatformAdmin: false },
    () => db.transaction().execute(trx => fn({ tenantId, trx })),
  )
}

function tenantCondition(scope: TenantScope, table: TenantTable) {
  if (!scope.tenantId || scope.tenantId !== scope.tenantId.trim()) {
    throw new Error('A non-empty, normalized tenant ID is required')
  }
  return sql<boolean>`${sql.ref(`${table}.tenant_id`)} = ${scope.tenantId}`
}

export function tenantSelect<Table extends TenantTable>(scope: TenantScope, table: Table) {
  const condition = tenantCondition(scope, table)
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  // Kysely's conditional table parser cannot reduce a generic table parameter.
  const query = db.selectFrom(table) as SelectQueryBuilder<Database, Table, {}>
  return query.where(condition)
}

export function tenantUpdate<Table extends TenantTable>(scope: TenantScope, table: Table) {
  const condition = tenantCondition(scope, table)
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.updateTable(table) as UpdateQueryBuilder<Database, Table, Table, UpdateResult>
  return query.where(condition)
}

export function tenantDelete<Table extends TenantTable>(scope: TenantScope, table: Table) {
  const condition = tenantCondition(scope, table)
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.deleteFrom(table) as DeleteQueryBuilder<Database, Table, DeleteResult>
  return query.where(condition)
}

export const WIDE_LIST_COLUMN_THRESHOLD_BYTES = 500

/** Measured once on Demo, 2026-11-16, 17:14:07–17:15:05 UTC.
 * avg(pg_column_size(column)), TABLESAMPLE SYSTEM (1) REPEATABLE (224).
 * All 566 inventory public tables were sampled: 239,716 sampled rows, 396 empty
 * samples. Only the 107 columns averaging >=500 bytes (62 tables) appear below.
 * Missing entries mean no measured wide value, not proof that a column is small.
 * Empty/all-NULL samples have no average. Re-measure when a repository introduces
 * a list profile for data absent from this sample; table-specific exclusions in
 * its card still apply even when its measured average is below this threshold.
 * Raw measurements: internal notes
 */
export const WIDE_LIST_COLUMN_AVERAGE_BYTES: Readonly<Record<string, Readonly<Record<string, number>>>> = Object.freeze({
  "action_log": Object.freeze({"plan_json": 1712.32, "intent_json": 1008.04, "result_json": 3644.86}),
  "agent_session_context_block": Object.freeze({"metadata": 183836.48}),
  "agent_session_pending_event": Object.freeze({"event_payload": 3442.35}),
  "agent_session_progress_event": Object.freeze({"event_payload": 523.51}),
  "agent_session_run": Object.freeze({"error_json": 3852.56, "tool_scope_snapshot_json": 18175.57}),
  "agent_session_step": Object.freeze({"error_json": 589.52, "result_json": 22555.5, "checkpoint_json": 1804.54, "normalized_input_json": 510.42}),
  "agent_tool_mutation_repair": Object.freeze({"error_json": 841.6, "original_input_json": 1155.6, "normalized_input_json": 1158.0}),
  "ai_knowledge_embedding": Object.freeze({"embedding": 6088.64}),
  "ai_knowledge_record": Object.freeze({"summary_long": 506.75, "historical_search_vector": 1007.74}),
  "asset_text": Object.freeze({"text_plain": 3352.43}),
  "asset_text_segment": Object.freeze({"text_exact": 996.46, "text_search": 980.16}),
  "atomic_unit_candidate": Object.freeze({"inherited_policy_json": 993.62}),
  "atomic_unit_candidate_evidence": Object.freeze({"quote_text": 754.0, "policy_snapshot_json": 828.21}),
  "atomic_unit_candidate_source": Object.freeze({"policy_snapshot_json": 660.31}),
  "atomic_unit_derivation_source": Object.freeze({"policy_snapshot_json": 747.81}),
  "atomic_unit_evidence": Object.freeze({"quote_text": 661.0, "policy_snapshot_json": 769.92}),
  "b_result": Object.freeze({"lineage": 580.0, "original_sentence": 1968.2}),
  "calendar_event": Object.freeze({"raw": 1591.47, "description": 1013.48}),
  "chat_messages": Object.freeze({"content": 894.11, "search_tsv": 1734.02}),
  "chat_runtime_bookkeeping_outbox": Object.freeze({"payload_json": 3326.74, "projected_events_json": 1170.32}),
  "email_lane_d_result": Object.freeze({"decision_trace_json": 717.83}),
  "email_message": Object.freeze({"raw": 21359.24, "flags": 2111.31, "body_html": 14097.11, "body_text": 1960.75, "raw_headers": 2338.37, "search_vector": 3371.29, "rspamd_symbols": 1618.01, "body_clean_text": 1606.95}),
  "email_message_raw": Object.freeze({"raw": 32666.71}),
  "email_message_speaker_view": Object.freeze({"view_text": 1583.44}),
  "email_qualification": Object.freeze({"body_new_only": 3379.11, "reason_codes_json": 679.81, "mailbox_context_json": 824.07}),
  "email_semantic": Object.freeze({"semantic_relevance_components_json": 592.17}),
  "email_workspace_search_document": Object.freeze({"content": 28729.3}),
  "email_workspace_visible_document": Object.freeze({"content": 1860.74}),
  "external_contact": Object.freeze({"raw": 987.6}),
  "hat_discovery_bundle": Object.freeze({"domain_summary_json": 576.46}),
  "hat_injection_cache": Object.freeze({"injection_json": 1761.5}),
  "heartbeat_tick_health": Object.freeze({"lanes": 1035.69, "config": 658.62}),
  "lagebild_hint_judgment": Object.freeze({"verdict": 520.8}),
  "lagebild_section": Object.freeze({"payload": 1479.33}),
  "object_projection": Object.freeze({"coverage_json": 2331.0, "content_ciphertext": 73963.45, "source_lineage_json": 8510.91}),
  "outbound_draft_request": Object.freeze({"result_snapshot": 1071.33}),
  "prepared_chunk_embedding": Object.freeze({"vector_data": 6148.0}),
  "prepared_email_brief": Object.freeze({"priority_reasons": 664.13}),
  "prepared_email_paid_result": Object.freeze({"raw_output": 522.88}),
  "prepared_feed_item": Object.freeze({"reasons": 653.52}),
  "prepared_job_archive": Object.freeze({"metrics_json": 599.0}),
  "prepared_object_evidence": Object.freeze({"excerpt": 1156.86}),
  "prepared_object_item": Object.freeze({"payload": 765.55}),
  "prepared_object_projection": Object.freeze({"projection_payload": 1929.6}),
  "prepared_source_chain": Object.freeze({"coverage_json": 560.0}),
  "rag_chunk": Object.freeze({"chunk_text": 669.41, "sparse_doc": 1163.08}),
  "router_logs": Object.freeze({"injected_tools": 529.11}),
  "runtime_instance_heartbeat": Object.freeze({"config": 863.12}),
  "settings_mutation_event": Object.freeze({"after_value": 854.74, "before_value": 850.67}),
  "source_text_segment": Object.freeze({"text": 1324.98}),
  "sync_run": Object.freeze({"request_profile": 596.35}),
  "today_system_c_run": Object.freeze({"run": 2861.85}),
  "tool_argument_repair_log": Object.freeze({"after_json": 1232.45, "before_json": 1197.74}),
  "tool_broker_capability_graph_snapshot": Object.freeze({"snapshot_json": 67459.0, "input_versions_json": 7138.0, "model_manifest_json": 10386.0}),
  "tool_broker_run": Object.freeze({"plan_json": 1081.44, "error_json": 505.83, "result_json": 7990.51, "metrics_json": 1263.27}),
  "tool_broker_run_replay_artifact": Object.freeze({"replay_input_json": 1318.75, "version_bundle_json": 1786.0, "expected_artifact_json": 1845.75}),
  "uconnector_record": Object.freeze({"display_name": 624.25, "payload_json": 1270.5}),
  "uconnector_resource": Object.freeze({"raw_json": 1108.75, "schema_json": 2554.25, "operations_json": 13389.75}),
  "user_notification": Object.freeze({"body": 2073.89, "metadata": 5606.56}),
  "verified_snippet": Object.freeze({"snippet_text": 729.69}),
  "workplanner_node": Object.freeze({"input_json": 2576.73, "output_json": 1981.39}),
  "workplanner_run": Object.freeze({"plan_json": 1285.33, "final_result_json": 669.33, "partial_result_json": 668.0}),
})

type Column<Table extends keyof Database> = Extract<keyof Database[Table], string>

/** Call at module load. List/detail/read are explicit physical column names, not SQL
 * expressions or wildcards, so a broad column cannot hide behind an alias. `read` is the
 * projection a decoder consumes and defaults to `detail`. */
export function defineColumns<
  Table extends keyof Database & string,
  const List extends readonly Column<Table>[],
  const Detail extends readonly Column<Table>[],
  const Read extends readonly Column<Table>[] = Detail,
>(table: Table, columns: { list: List; detail: Detail; read?: Read }): {
  readonly list: List
  readonly detail: Detail
  readonly read: Read
} {
  const read = columns.read ?? columns.detail
  for (const column of [...columns.list, ...columns.detail, ...read]) {
    if (!/^[a-z_][a-z0-9_]*$/u.test(column)) {
      throw new Error('Column profiles require explicit physical column names')
    }
  }
  for (const column of columns.list) {
    const average = WIDE_LIST_COLUMN_AVERAGE_BYTES[table]?.[column]
    if (average !== undefined && average >= WIDE_LIST_COLUMN_THRESHOLD_BYTES) {
      throw new Error(`Wide list column rejected: ${table}.${column} (${average} bytes on average)`)
    }
  }
  return Object.freeze({
    list: Object.freeze([...columns.list]) as unknown as List,
    detail: Object.freeze([...columns.detail]) as unknown as Detail,
    read: Object.freeze([...read]) as unknown as Read,
  })
}
