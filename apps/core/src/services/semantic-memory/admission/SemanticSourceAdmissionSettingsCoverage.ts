import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import {
  DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
  SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
  semanticMemorySourceSettingsSchema,
} from '../../../settings/semantic-memory/contracts'
import type { SemanticSourceAdmissionDatabase } from './SemanticSourceAdmissionRuleContracts'
import type { SemanticSourceAdmissionPolicyIdentity, SemanticSourceAdmissionPolicyChangeKind } from './SemanticSourceAdmissionPolicyIdentity'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from './SemanticSourceAdmissionContracts'

/** Settings govern intake, not the lifetime of already prepared metadata or knowledge. */
export async function applySettingsAdmissionCoverage(db: Kysely<SemanticSourceAdmissionDatabase>, input: {
  tenantId: string
  sourceFamily: string
  identity: SemanticSourceAdmissionPolicyIdentity
  changeKind: Exclude<SemanticSourceAdmissionPolicyChangeKind, 'none'>
  /** The lifecycle consumer supplies its immutable checkpoint fence during the upgrade. */
  checkpointId?: string
}): Promise<void> {
  const mail = input.sourceFamily === 'email_message' || input.sourceFamily === 'email_attachment'
  if (mail && db.isTransaction === false) {
    return db.transaction().execute(async transaction => {
      await sql`SET LOCAL lock_timeout = '2s'`.execute(transaction)
      await applySettingsAdmissionCoverage(transaction, input)
    })
  }
  const expand = input.changeKind === 'expansion'
  // UPDATE evaluates these expressions against the same locked old row. An exact
  // retry of an already applied identity must not erase a progressing scan cursor.
  // A legacy lifecycle checkpoint has already installed its identity, but still
  // needs this transition once before the ordinary adapter may take ownership.
  const reset = mail ? sql<boolean>`(
    admission_policy_revision IS DISTINCT FROM ${input.identity.revision}
    OR admission_policy_hash IS DISTINCT FROM ${input.identity.hash}
    OR (${Boolean(input.checkpointId)} AND coverage_state IN
      ('invalidating', 'coverage_expanding', 'stale_reprocess_required'))
  )` : sql<boolean>`${expand}`
  const floor = mail ? await mailHistoryFloor(db, input.tenantId) : null
  const gaps = sql<string[]>`ARRAY(SELECT DISTINCT gap FROM unnest(
    gap_codes || CASE WHEN ${reset} THEN ARRAY['source_discovery_pending']::text[] ELSE ARRAY[]::text[] END
  ) AS item(gap) WHERE gap <> 'durable_au_invalidation_pending' ORDER BY gap)`
  let update = db.updateTable('semantic_source_admission_checkpoint').set({
    admission_policy_revision: input.identity.revision,
    admission_policy_hash: input.identity.hash,
    // The checkpoint guard requires the real change kind whenever its policy identity moves.
    // Lifecycle ownership is determined by coverage_state, not by erasing this classification.
    policy_change_kind: input.changeKind,
    coverage_state: mail ? sql`CASE WHEN ${reset} AND control_state = 'active'
      THEN 'partial' ELSE coverage_state END` : expand ? 'partial' : sql`CASE
      WHEN coverage_state IN ('invalidating','coverage_expanding','stale_reprocess_required')
        THEN 'scanning' ELSE coverage_state END`,
    ...(mail ? { scan_floor_at: sql`CASE WHEN ${reset} THEN ${floor}::timestamptz ELSE scan_floor_at END` } : {}),
    cursor_completed_at: mail ? sql`CASE WHEN ${reset} THEN NULL ELSE cursor_completed_at END` : expand ? null : sql`cursor_completed_at`,
    cursor_source_id: mail ? sql`CASE WHEN ${reset} THEN NULL ELSE cursor_source_id END` : expand ? null : sql`cursor_source_id`,
    history_start_at: mail ? sql`CASE WHEN ${reset} THEN NULL ELSE history_start_at END` : expand ? null : sql`history_start_at`,
    history_end_at: mail ? sql`CASE WHEN ${reset} THEN NULL ELSE history_end_at END` : expand ? null : sql`history_end_at`,
    gap_codes: gaps, gap_count: sql<string>`cardinality(${gaps})`,
    updated_at: sql`CURRENT_TIMESTAMP`,
  }).where('tenant_id', '=', input.tenantId)
    .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
    .where('owner_user_id', 'is', null).where('source_family', '=', input.sourceFamily)
  if (input.checkpointId) update = update.where('id', '=', input.checkpointId)
    .where('admission_policy_revision', '=', input.identity.revision)
    .where('admission_policy_hash', '=', input.identity.hash)
    .where('policy_change_kind', '=', input.changeKind)
    .where('control_state', '=', 'active')
  const result = await update.executeTakeFirst()
  if (input.checkpointId && result.numUpdatedRows !== 1n) {
    throw new Error('SEMANTIC_SOURCE_POLICY_CHECKPOINT_TRANSITION_REJECTED')
  }
}

/** The validated saved setting remains the only configured start-date authority. */
async function mailHistoryFloor(db: Kysely<SemanticSourceAdmissionDatabase>, tenantId: string): Promise<Date> {
  const sourceDb = db as unknown as Kysely<Database>
  const stored = await sourceDb.selectFrom('tenant_settings').select('value')
    .where('tenant_id', '=', tenantId).where('key', '=', SEMANTIC_MEMORY_SOURCES_SETTING_KEY)
    .executeTakeFirst()
  const settings = semanticMemorySourceSettingsSchema.parse(stored?.value ?? DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
  if (settings.email.defaultHistoryStartAt !== null) return new Date(settings.email.defaultHistoryStartAt)
  const earliest = await sourceDb.selectFrom('email_message')
    .select(sql<Date | null>`min(ingested_at)`.as('at')).where('tenant_id', '=', tenantId).executeTakeFirst()
  return earliest?.at ?? new Date()
}
