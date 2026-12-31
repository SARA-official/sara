import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import {
  SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
  semanticMemorySourceSettingsSchema,
} from '../../settings/semantic-memory/contracts'
import { semanticMemorySettingsMailRulesApplied } from '../../settings/semantic-memory/SemanticMemorySettingsAdmissionSync'
import { atomicUnitEmailExtractionProcessingAllowed } from '../atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry'
import { SemanticSourceAdmissionRuleService } from '../semantic-memory/admission/SemanticSourceAdmissionRuleService'
import type { SemanticSourceAdmissionDatabase } from '../semantic-memory/admission/SemanticSourceAdmissionRuleContracts'
import { deriveSemanticSourceAdmissionPolicyIdentity } from '../semantic-memory/admission/SemanticSourceAdmissionPolicyIdentity'
import type { SemanticSourceAdmissionReadResult } from '../semantic-memory/admission/SemanticSourceAdmissionService'

interface CurrentMailPolicy {
  readonly tenantId: string
  readonly sourceFamily: string
  readonly policyRevision: string
  readonly policyHash: string
}

/**
 * Read-only proof for the settings-only compatibility exception. Current rules must exactly
 * match the persisted, validated settings and actual F2 permission (including an explicit deny).
 * This proves policy bookkeeping, not permission to write; an arbitrary policy revision never
 * qualifies. Callers keep their source/version/hash, current admission and lease fences.
 */
export async function currentSettingsMailPolicyApplied(
  db: Kysely<Database>,
  input: CurrentMailPolicy
): Promise<boolean> {
  if (input.sourceFamily !== 'email_message' && input.sourceFamily !== 'email_attachment') return false
  const permissionAllowed = await atomicUnitEmailExtractionProcessingAllowed(db, input.tenantId)
  const stored = await db.selectFrom('tenant_settings').select('value')
    .where('tenant_id', '=', input.tenantId).where('key', '=', SEMANTIC_MEMORY_SOURCES_SETTING_KEY)
    .executeTakeFirst()
  if (!stored) return false
  const settings = semanticMemorySourceSettingsSchema.safeParse(stored.value)
  if (!settings.success) return false
  const current = await new SemanticSourceAdmissionRuleService(
    db as unknown as Kysely<SemanticSourceAdmissionDatabase>
  ).readCurrentForTenant({ tenantId: input.tenantId })
  if (!semanticMemorySettingsMailRulesApplied(settings.data, current, permissionAllowed)) return false
  const identity = deriveSemanticSourceAdmissionPolicyIdentity(
    current.filter(rule => rule.selector.sourceFamily === input.sourceFamily)
  )
  return identity.revision === input.policyRevision && identity.hash === input.policyHash
}

/** Preserve a paid/queued generation only while current admission still permits its source. */
export async function emailAtomicUnitPolicyCompatible(
  db: Kysely<Database>,
  input: {
    readonly tenantId: string
    readonly sourceFamily: string
    readonly policyRevision: string
    readonly policyHash: string
    readonly current: SemanticSourceAdmissionReadResult | undefined
  }
): Promise<boolean> {
  const current = input.current
  if (!current?.admitted || !current.applicable || current.sourceFamily !== input.sourceFamily) return false
  // F2 is checked even for an unchanged policy identity; no legacy waiver remains authority.
  if (!(await atomicUnitEmailExtractionProcessingAllowed(db, input.tenantId))) return false
  if (current.policyRevision === input.policyRevision && current.policyHash === input.policyHash) return true
  return currentSettingsMailPolicyApplied(db, {
    tenantId: input.tenantId, sourceFamily: input.sourceFamily,
    policyRevision: current.policyRevision, policyHash: current.policyHash,
  })
}

/** One coherent source/rules/settings read, never held across a provider call. */
export async function withMailPolicyReadSnapshot<T>(
  db: Kysely<Database>, read: (snapshot: Kysely<Database>) => Promise<T>
): Promise<T> {
  if (db.isTransaction) return read(db)
  return db.transaction().setIsolationLevel('repeatable read').execute(async snapshot => {
    await sql`SET TRANSACTION READ ONLY`.execute(snapshot)
    return read(snapshot)
  })
}
