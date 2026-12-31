import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { KyselyAtomicUnitPersistenceAdapter, type CurrentContextRow } from '../atomic-units/AtomicUnitStore'
import { AtomicUnitPayloadRowCodec } from '../atomic-units/AtomicUnitPayloadRowCodec'
import { AtomicUnitPayloadCipherAdapter } from '../atomic-units/AtomicUnitPayloadCipherAdapter'
import { renderTypedValue } from '../atomic-units/AtomicUnitProjectionRenderer'
import { TypedValueSchema } from '../atomic-units/AtomicUnitTypes'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { KyselyGovernedEmailAtomicUnitContextRepository } from './KyselyGovernedEmailAtomicUnitContextRepository'
import { withMailPolicyReadSnapshot } from './EmailAtomicUnitSettingsPolicyCompatibility'
import type { PreparedAtomicUnitEmailMaterializationClaim } from './PreparedAtomicUnitEmailMaterializationPipelineService'

export interface EmailReplacementCandidate {
  readonly ref: string
  readonly unit_id: string
  readonly label_key: string
  readonly value: string
  readonly observed_at: string
  readonly updated_at: string
}

/** IDs stay server-side; only the short refs below are model vocabulary. */
export interface EmailReplacementCandidates {
  readonly tenant_id: string
  readonly workspace_key: string
  readonly candidates: readonly EmailReplacementCandidate[]
  readonly candidates_offered: number
  readonly candidates_total: number
}

export function emptyEmailReplacementCandidates(claim: PreparedAtomicUnitEmailMaterializationClaim): EmailReplacementCandidates {
  return { tenant_id: claim.tenantId, workspace_key: claim.sourceGeneration.workspaceKey,
    candidates: [], candidates_offered: 0, candidates_total: 0 }
}

export function selectEmailReplacementCandidates(
  claim: PreparedAtomicUnitEmailMaterializationClaim,
  rows: readonly CurrentContextRow[]
): EmailReplacementCandidates {
  const eligible = new Map<string, Omit<EmailReplacementCandidate, 'ref'>>()
  for (const row of rows) {
    const unit = row.unit
    if (!unit || unit.tenantId !== claim.tenantId || unit.workspaceKey !== claim.sourceGeneration.workspaceKey ||
        !['public', 'internal', 'confidential'].includes(unit.sensitivity) ||
        row.head.exposureState !== 'active' || row.head.currentUnitId !== unit.id ||
        !row.sources.length || row.sources.some(source => source.noAiUsage || source.object.objectType !== 'email_message')) continue
    const parsed = TypedValueSchema.safeParse(unit.value)
    if (!parsed.success || parsed.data.type === 'object_ref') continue
    const value = renderTypedValue(parsed.data)
    if (redactSensitiveText(value) !== value) continue
    eligible.set(unit.id, { unit_id: unit.id, label_key: unit.labelKey, value,
      observed_at: unit.observedAt.toISOString(), updated_at: row.head.updatedAt.toISOString() })
  }
  const sorted = [...eligible.values()].sort((a, b) =>
    b.updated_at.localeCompare(a.updated_at) || a.unit_id.localeCompare(b.unit_id))
  const candidates = sorted.slice(0, 20).map((candidate, index) => ({ ...candidate, ref: `k${index + 1}` }))
  return { ...emptyEmailReplacementCandidates(claim), candidates,
    candidates_offered: candidates.length, candidates_total: sorted.length }
}

/** Read all pages before ranking: the count describes the admitted population, not one DB page. */
export async function readEmailReplacementCandidates(
  db: Kysely<Database>, claim: PreparedAtomicUnitEmailMaterializationClaim
): Promise<EmailReplacementCandidates> {
  const generation = claim.sourceGeneration
  if (generation.tenantId !== claim.tenantId) throw new Error('EMAIL_REPLACEMENT_TENANT_MISMATCH')
  if (generation.sourceFamily === 'email_attachment') return emptyEmailReplacementCandidates(claim)
  return withMailPolicyReadSnapshot(db, async snapshot => {
    const subjectId = generation.sourceFamily === 'email_message' ? generation.threadObjectId : generation.sourceObjectId
    const subject = await snapshot.selectFrom('object_ref').select(['id', 'object_id'])
      .where('tenant_id', '=', claim.tenantId).where('object_type', '=', 'email_thread')
      .where('object_id', '=', subjectId).where('deleted_at', 'is', null).where('no_ai_usage', '=', false)
      .executeTakeFirst()
    if (!subject) return emptyEmailReplacementCandidates(claim)
    const contexts = new KyselyGovernedEmailAtomicUnitContextRepository(snapshot)
    const admission = createSemanticSourceAdmissionService(snapshot)
    const reader = new KyselyAtomicUnitPersistenceAdapter(
      snapshot as unknown as ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0], {
        readOriginFence: async () => undefined,
        readSourcePolicy: async input => {
          const policy = await contexts.readSourcePolicy(input)
          if (!policy?.visible || input.source.object.objectType !== 'email_message') return undefined
          // Candidate context is provider egress too. A readable local-only source is not enough.
          const current = await admission.read({ tenantId: claim.tenantId, objectRefId: input.source.object.objectRefId })
          if (!current?.admitted || current.decision?.processingPolicy !== 'remote_allowed') return undefined
          const mail = await snapshot.selectFrom('email_message').select('id')
            .where('tenant_id', '=', claim.tenantId).where('id', '=', input.source.object.objectId)
            .where('source_account_id', '=', generation.sourceAccountId).where('deleted_at', 'is', null).executeTakeFirst()
          return mail ? policy : undefined
        },
      }, new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter()))
    const rows: CurrentContextRow[] = []
    let after: string | undefined
    do {
      const page = await reader.readCurrentContextPage({ tenantId: claim.tenantId, workspaceKey: generation.workspaceKey,
        subjects: [{ objectRefId: subject.id, objectType: 'email_thread', objectId: subject.object_id }],
        linkedScope: { unitIds: [], groupIds: [] },
        profileSelection: { profile: 'email-replacement', exposureStates: ['active'], requiresEvidence: true },
        limit: 100, ...(after ? { after } : {}) })
      rows.push(...page.entries.flatMap(entry => entry.row ? [entry.row] : []))
      if (page.exhausted) break
      after = page.entries.at(-1)?.cursor
      if (!after) throw new Error('EMAIL_REPLACEMENT_CANDIDATE_PAGE_INVALID')
    } while (after)
    return selectEmailReplacementCandidates(claim, rows)
  })
}
