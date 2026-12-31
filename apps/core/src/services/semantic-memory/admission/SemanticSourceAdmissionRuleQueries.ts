import type { Kysely, Transaction } from 'kysely'

import {
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
  type SemanticSourceAdmissionRule,
} from './SemanticSourceAdmissionContracts'
import {
  rowToRule,
  type SemanticSourceAdmissionDatabase,
} from './SemanticSourceAdmissionRuleContracts'

/**
 * Current-revision reads over the append-versioned admission table, taking their executor so the
 * same query serves a transaction and a plain connection.
 *
 * Moved verbatim out of `SemanticSourceAdmissionRuleService` — they never referenced `this` — to
 * keep that module inside the <600-line bound the semantic memory F0 architecture spec enforces.
 */

export async function findCurrent(
  db: Kysely<SemanticSourceAdmissionDatabase> | Transaction<SemanticSourceAdmissionDatabase>,
  tenantId: string,
  ruleKey: string,
  forUpdate = false
): Promise<SemanticSourceAdmissionRule | null> {
  const query = db
    .selectFrom('semantic_source_admission_rule')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
    .where('owner_user_id', 'is', null)
    .where('rule_key', '=', ruleKey)
    .where('is_current', '=', true)
  const row = await (forUpdate ? query.forUpdate() : query).executeTakeFirst()
  return row ? rowToRule(row) : null
}

export async function findByOperation(
  db: Kysely<SemanticSourceAdmissionDatabase> | Transaction<SemanticSourceAdmissionDatabase>,
  tenantId: string,
  operationId: string
): Promise<SemanticSourceAdmissionRule | null> {
  const row = await db
    .selectFrom('semantic_source_admission_rule')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('operation_id', '=', operationId)
    .executeTakeFirst()
  return row ? rowToRule(row) : null
}

export async function findById(
  db: Transaction<SemanticSourceAdmissionDatabase>,
  tenantId: string,
  id: string | null
): Promise<SemanticSourceAdmissionRule | null> {
  if (id === null) return null
  const row = await db
    .selectFrom('semantic_source_admission_rule')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .executeTakeFirst()
  return row ? rowToRule(row) : null
}

export async function listCurrent(
  db: Kysely<SemanticSourceAdmissionDatabase> | Transaction<SemanticSourceAdmissionDatabase>,
  tenantId: string
): Promise<SemanticSourceAdmissionRule[]> {
  const rows = await db
    .selectFrom('semantic_source_admission_rule')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
    .where('owner_user_id', 'is', null)
    .where('is_current', '=', true)
    .orderBy('rule_key', 'asc')
    .orderBy('revision', 'asc')
    .execute()
  return rows.map(rowToRule)
}
