import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { redactSensitiveText } from '../../logging/SensitiveLogRedaction'
import { connectorContactAiVisibilityPredicate } from '../../../connectors/ConnectorSourceAuthorization'
import type { Database } from '../../../config/database'
import { createAtomicUnitFingerprintRuntime } from '../../atomic-units/AtomicUnitRuntimeFactory'
import { TENANT_WORKSPACE_KEY, stableOperationId } from '../../atomic-units/AtomicUnitStore'
import { validateAtomicUnitCandidate } from '../../atomic-units/AtomicUnitCandidateValidator'
import { evidenceRefAddress, type AtomicEvidenceRefV1, type AtomicUnitCandidateV1, type ObjectRef } from '../../atomic-units/AtomicUnitTypes'
import { materializeGovernedChatCandidate, createChatRegistry, readSourceContext } from '../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { checkAutoContactExternalSource, type AutoContactExternalSource } from './AutoContactSourcePolicy'
import { readResearchContactSourceSnapshot } from './ResearchContactSourceBinding'
import type { StoredResearchContactObservation } from './ResearchContactObservation'

export interface ResearchKnowledgeReceipt {
  status: string
  unitId: string | null
  reason?: string
}

/** Literal source observation, not an assertion inferred from the evaluation's summary.
 * Semantic meaning deliberately excludes research run, finding and source bookkeeping.
 */
export function researchSourceCandidate(input: {
  tenantId: string; runId: string; findingId: string; objectType: 'contact' | 'company';
  objectId: string; quote: string; evidence: AtomicEvidenceRefV1;
}): AtomicUnitCandidateV1 {
  const subject: ObjectRef = { tenant_id: input.tenantId, object_type: input.objectType, object_id: input.objectId }
  const identity = createHash('sha256').update(JSON.stringify([input.tenantId, input.runId,
    input.findingId, subject, input.quote, input.evidence.source_version])).digest('hex')
  return {
    id: stableOperationId('research-contact-source-candidate-v1', { identity }),
    tenant_id: input.tenantId, state: 'pending',
    meaning: { subject, label: { key: 'chat.source_fact', version: 3 }, unit_type: 'observation',
      value: { type: 'string', value: input.quote },
      qualifiers: { schema_id: 'statement.v1', schema_version: 1, fields: {} },
      observed_at: input.evidence.observed_at },
    scopes: { primary: { class: 'object', ref: subject }, additional: [] },
    source_refs: [input.evidence], evidence_refs: [input.evidence], contradiction_refs: [],
    proposed_support: 'supported', confidence: { kind: 'deterministic' },
    persistence_intent: 'object_scoped',
    // This producer copies verified native text byte-for-byte. It never materializes model prose.
    origin: { kind: 'deterministic', key: 'research.contact-source', version: '1' },
    semantic_fingerprint: '0'.repeat(64), idempotency_key: `research-contact-source:${identity}`,
    reason_code: 'explicit_source_statement', limitations: [],
  }
}

export async function attachResearchContactKnowledge(db: Kysely<Database>, input: {
  tenantId: string; userId: string; source: AutoContactExternalSource;
  objectType: 'contact' | 'company'; objectId: string; observation: StoredResearchContactObservation;
}): Promise<ResearchKnowledgeReceipt> {
  if (redactSensitiveText(input.observation.source_quote) !== input.observation.source_quote)
    return { status: 'skipped', unitId: null, reason: 'sensitive_source_quote' }
  const sourceMatch = /^(email_message|asset_version|asset_text_segment):([a-f0-9-]{36})$/iu.exec(input.observation.source_ref)
  if (!sourceMatch || !input.source.runId) return { status: 'skipped', unitId: null, reason: 'native_source_required' }
  let nativeId = sourceMatch[2]!
  if (sourceMatch[1] === 'asset_text_segment') {
    const segment = await db.selectFrom('asset_text_segment').select('asset_version_id')
      .where('tenant_id', '=', input.tenantId).where('id', '=', nativeId).executeTakeFirst()
    if (!segment) return { status: 'skipped', unitId: null, reason: 'native_source_unavailable' }
    nativeId = segment.asset_version_id
  }
  const sourceObject: ObjectRef = { tenant_id: input.tenantId,
    object_type: sourceMatch[1] === 'email_message' ? 'email_message' : 'asset_version', object_id: nativeId }
  const source = { ...input.source }
  const check = async (executor: Kysely<Database>) => {
    // This callback also runs on the reconciler's transaction. These locks fence source/policy
    // changes through the write, without holding a research or memory-pass lease row.
    const role = (await sql<{ role: string }>`SELECT role FROM public.user_roles
      WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid
      AND role IN ('admin','user') FOR SHARE`.execute(executor)).rows[0]
    if (!role) return false
    const target = (await sql<{ id: string }>`SELECT ref.id FROM public.object_ref ref
      JOIN ${sql.table(input.objectType)} target ON target.tenant_id=ref.tenant_id AND target.id=ref.object_id
      WHERE ref.tenant_id=${input.tenantId}::uuid AND ref.object_type=${input.objectType}
        AND ref.object_id=${input.objectId}::uuid AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
        AND ref.visibility_scope NOT IN ('restricted','audit_only') AND target.deleted_at IS NULL
        ${input.objectType === 'contact' ? sql`AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'target.tenant_id', contactIdColumn: 'target.id' })}` : sql``}
      FOR SHARE OF ref`.execute(executor)).rows[0]
    return Boolean(target && (await checkAutoContactExternalSource(executor, {
      tenantId: input.tenantId, userId: input.userId, source,
    })).allowed)
  }
  if (!await check(db)) return { status: 'skipped', unitId: null, reason: 'source_or_target_denied' }
  const native = await readResearchContactSourceSnapshot(db, { tenantId: input.tenantId, userId: input.userId,
    sourceRef: input.observation.source_ref, quote: input.observation.source_quote })
  if (!native || native.sourceVersion !== input.observation.source_version || native.sourceHash !== input.observation.source_hash)
    return { status: 'skipped', unitId: null, reason: 'source_changed_before_materialization' }
  const context = await readSourceContext(db, sourceObject)
  if (!context?.visible || context.noAiUsage || context.deleted)
    return { status: 'skipped', unitId: null, reason: 'source_context_unavailable' }
  const evidence: AtomicEvidenceRefV1 = {
    object: sourceObject, source_version: context.sourceVersion, source_hash: context.sourceHash,
    quote: input.observation.source_quote,
    locator: { type: 'structured_field', field_path: native.fieldPath }, role: 'supporting',
    observed_at: context.observedAt.toISOString(), visibility_scope: context.visibilityScope,
    sensitivity: context.sensitivity === 'sensitive' || context.sensitivity === 'restricted' ? context.sensitivity : 'normal',
    trust_tier: context.trustTier, allowed_use: ['candidate_generation', 'context', 'memory'],
    provenance: { source: sourceMatch[1] === 'email_message' ? 'mail' : 'document', form: 'literal', origin: 'background_run' },
  }
  const runtime = createAtomicUnitFingerprintRuntime(db)
  await runtime.ensureTenantKey(input.tenantId)
  const unkeyed = researchSourceCandidate({ ...input, runId: source.runId!, findingId: source.id,
    quote: input.observation.source_quote, evidence })
  const keyed = await runtime.fingerprints.semanticFingerprint({ tenantId: input.tenantId,
    workspaceKey: TENANT_WORKSPACE_KEY, primaryScope: unkeyed.scopes.primary, meaning: unkeyed.meaning })
  const candidate = { ...unkeyed, semantic_fingerprint: keyed.value }
  const validationContext = {
    subject_resolution: 'resolved' as const, scope_resolution: 'resolved' as const,
    coverage: 'complete' as const, confirmation: 'unreviewed' as const,
    temporal_applicability: 'current' as const, actor_competent: true,
    policy_gate_satisfied: true, authority_tied: false, canonical_state_current: false,
    evidence: { [evidenceRefAddress(evidence)]: { source_class: 'source_explicit' as const,
      freshness: 'current' as const, source_lineage: evidence.source_hash!, no_ai_usage: false, locator_valid: true } },
  }
  const validation = validateAtomicUnitCandidate(candidate, {
    ...validationContext, expected_tenant_id: input.tenantId, mode: 'activation',
  })
  if (!validation.ok) return { status: 'rejected', unitId: null, reason: validation.reasons.join(',') }
  const run = await db.selectFrom('evidence_research_run').select('created_at')
    .where('tenant_id', '=', input.tenantId).where('id', '=', source.runId!).executeTakeFirst()
  if (!run) return { status: 'skipped', unitId: null, reason: 'research_run_unavailable' }
  // Real research provenance; no fabricated chat run/turn or model terminal artifact.
  const originFence = { ownershipEpoch: run.created_at.getTime(), cancellationVersion: 0 }
  const result = await materializeGovernedChatCandidate({ db, fingerprints: runtime.fingerprints,
    candidate: validation.candidate, tenantId: input.tenantId, validationContext, originFence,
    preserveDuplicateObservationTime: true, linkOrigin: 'materialization',
    inheritedPolicy: { schema: 'sara.research-contact-source.v1', source_actor_user_id: input.userId,
      source_run_id: source.runId, source_finding_id: source.id, source_ref: source.sourceRef,
      source_url: source.sourceUrl, native_version: input.observation.source_version,
      native_hash: input.observation.source_hash, origin_fence: originFence },
    readOriginFence: async executor => await check(executor) ? originFence : undefined,
    createRegistry: record => createChatRegistry(runtime.fingerprints, record),
    revalidate: async () => ({ eligible: await check(db), disposition: undefined, reasonCode: 'RESEARCH_LITERAL_SOURCE' }),
    resolveAuthority: authority => ({ activation: 'activate',
      headAction: authority.currentHead?.currentUnitId && authority.currentHead.currentUnitId !== authority.duplicate?.id ? 'preserve' : 'select',
      strictWinner: false, authorityClass: 'source_explicit', supportState: 'supported',
      confirmationState: 'unreviewed', confidenceKind: 'deterministic', limitations: [],
      reasonCodes: ['RESEARCH_LITERAL_SOURCE'] }),
  })
  return { status: result.outcome, unitId: result.unitId ?? null }
}
