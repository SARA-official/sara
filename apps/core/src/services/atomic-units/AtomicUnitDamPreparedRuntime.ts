import { findVisibleObjectRefIdentity, findObjectRefDetail, findObjectRefPolicy, findObjectRefFenceByObjectId, findObjectRefFenceByIdentity, pageAssetObjectRefs, pageVisibleDocumentPageRefs } from '../../db/repositories/objectRef'
import type { Kysely, Selectable } from 'kysely'

import type { Database } from '../../config/database'
import { readSignatureVisualInspection } from '../evidence/SignatureStatusVerificationService'
import {
  AtomicUnitCandidateRecordFactory,
  type AtomicUnitCandidateRecordFactoryInput,
  type ResolvedAtomicUnitSourceContext,
} from './AtomicUnitCandidateRecordFactory'
import {
  atomicUnitDamPreparedPolicyFingerprint,
  atomicUnitDamPreparedSourceFingerprint,
  AtomicUnitDamPreparedMaterializerService,
  type AtomicUnitDamPreparedPolicyFence,
  type AtomicUnitDamPreparedSource,
  type AtomicUnitDamPreparedSourceReader,
  type AtomicUnitDamCurrentVisualEvidence,
} from './AtomicUnitDamPreparedMaterializerService'
import {
  AtomicUnitDamPilotService,
  type AtomicUnitDamCandidateContext,
  type AtomicUnitDamCandidateContextResolver,
  type AtomicUnitDamCanonicalSnapshot,
  type AtomicUnitDamCanonicalSnapshotReader,
} from './AtomicUnitDamPilotService'
import { AtomicUnitToolBrokerDecisionStore } from './AtomicUnitRolloutDecisionStore'
import { AtomicUnitRolloutService } from './AtomicUnitRolloutService'
import { createAtomicUnitFingerprintRuntime } from './AtomicUnitRuntimeFactory'
import {
  AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter,
  TENANT_WORKSPACE_KEY,
  type AtomicObjectRef,
  type AtomicUnitCandidateRecord,
  type SourcePolicySnapshot,
} from './AtomicUnitStore'
import {
  evidenceRefAddress,
  objectRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
  type ObjectRef,
} from './AtomicUnitTypes'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'

type ObjectRefRow = Selectable<Database['object_ref']>
type EvidenceSourceRow = Pick<
  ObjectRefRow,
  | 'source_hash'
  | 'source_version'
  | 'updated_at'
  | 'visibility_scope'
  | 'privacy_flags'
  | 'source_kind'
>

type AtomicPersistenceDatabase = ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0]

interface DamAtomicUnitRuntimeComponents {
  readonly factory: AtomicUnitCandidateRecordFactory
  readonly store: AtomicUnitStore
  readonly fingerprints: ReturnType<typeof createAtomicUnitFingerprintRuntime>['fingerprints']
  ensureTenantKey(tenantId: string): Promise<void>
}

/** Builds the selected, source-fenced DAM materializer used by Prepared Work. */
export class AtomicUnitDamPreparedRuntime {
  private runtime: DamAtomicUnitRuntimeComponents | null = null
  readonly materializer: AtomicUnitDamPreparedMaterializerService
  private readonly sources: KyselyAtomicUnitDamSourceReader

  constructor(private readonly db: Kysely<Database>) {
    const rollout = new AtomicUnitRolloutService(
      new AtomicUnitToolBrokerDecisionStore(new ToolBrokerRolloutService(db as any))
    )
    this.sources = new KyselyAtomicUnitDamSourceReader(db)
    const pilot = new AtomicUnitDamPilotService(
      rollout,
      this.sources,
      new KyselyAtomicUnitDamCandidateContextResolver(db, this.sources),
      { create: (input) => this.createCandidateRecord(input) },
      { intakeCandidate: (candidate) => this.intakeCandidate(candidate) }
    )
    this.materializer = new AtomicUnitDamPreparedMaterializerService(rollout, this.sources, pilot, {
      semanticFingerprint: async (input) => {
        const runtime = await this.getRuntime(input.tenantId)
        return runtime.fingerprints.semanticFingerprint(input)
      },
    })
  }

  private async createCandidateRecord(
    input: AtomicUnitCandidateRecordFactoryInput
  ): Promise<AtomicUnitCandidateRecord> {
    const runtime = await this.getRuntime(input.tenantId)
    const fingerprint = await runtime.fingerprints.semanticFingerprint({
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      primaryScope: input.candidate.scopes.primary,
      meaning: input.candidate.meaning,
    })
    return runtime.factory.create({
      ...input,
      candidate: { ...input.candidate, semantic_fingerprint: fingerprint.value },
    })
  }

  private async intakeCandidate(
    candidate: AtomicUnitCandidateRecord
  ): Promise<AtomicUnitCandidateRecord> {
    const runtime = await this.getRuntime(candidate.tenantId)
    return runtime.store.intakeCandidate(candidate)
  }

  private async getRuntime(tenantId: string): Promise<DamAtomicUnitRuntimeComponents> {
    if (!this.runtime) {
      const fingerprintRuntime = createAtomicUnitFingerprintRuntime(this.db)
      const adapter = new KyselyAtomicUnitPersistenceAdapter(
        this.db as unknown as AtomicPersistenceDatabase,
        {
          readSourcePolicy: ({ tenantId: boundaryTenantId, source }) =>
            this.sources.readSourcePolicy(boundaryTenantId, source.object.objectRefId),
          readOriginFence: ({ candidate }) => this.sources.readOriginFence(candidate),
        }
      )
      this.runtime = {
        fingerprints: fingerprintRuntime.fingerprints,
        factory: new AtomicUnitCandidateRecordFactory(fingerprintRuntime.fingerprints),
        store: new AtomicUnitStore(adapter),
        ensureTenantKey: (boundaryTenantId) => fingerprintRuntime.ensureTenantKey(boundaryTenantId),
      }
    }
    await this.runtime.ensureTenantKey(tenantId)
    return this.runtime
  }
}

class KyselyAtomicUnitDamSourceReader
  implements AtomicUnitDamPreparedSourceReader, AtomicUnitDamCanonicalSnapshotReader
{
  constructor(private readonly db: Kysely<Database>) {}

  async readCurrentAssetSnapshot(input: { tenant_id: string; asset_id: string }) {
    return (await this.loadCurrentAsset(input.tenant_id, input.asset_id, null))?.snapshot ?? null
  }

  async loadCurrent(input: {
    tenant_id: string
    asset_id: string
    asset_version_id: string
  }): Promise<Readonly<AtomicUnitDamPreparedSource> | null> {
    return this.loadCurrentAsset(input.tenant_id, input.asset_id, input.asset_version_id)
  }

  async remainsCurrent(input: {
    tenant_id: string
    source: Readonly<AtomicUnitDamPreparedSource>
  }): Promise<boolean> {
    const current = await this.loadCurrentAsset(
      input.tenant_id,
      input.source.fence.asset_id,
      input.source.fence.asset_version_id
    )
    return Boolean(
      current &&
      JSON.stringify(current.fence) === JSON.stringify(input.source.fence) &&
      JSON.stringify(current.policy) === JSON.stringify(input.source.policy) &&
      current.prepared_source_chain.status === input.source.prepared_source_chain.status &&
      current.prepared_source_chain.source_hash ===
        input.source.prepared_source_chain.source_hash &&
      current.prepared_source_chain.source_version ===
        input.source.prepared_source_chain.source_version &&
      JSON.stringify(
        current.visual_evidence.map((item) => evidenceRefAddress(item.evidence_ref))
      ) ===
        JSON.stringify(
          input.source.visual_evidence.map((item) => evidenceRefAddress(item.evidence_ref))
        )
    )
  }

  async resolveObjectRef(ref: ObjectRef): Promise<AtomicObjectRef | undefined> {
    const row = await findVisibleObjectRefIdentity(this.db, ref.tenant_id, ref.object_type, ref.object_id)
    if (!row || row.object_type !== ref.object_type || row.object_id !== ref.object_id) {
      return undefined
    }
    return { objectRefId: row.id, objectType: ref.object_type, objectId: ref.object_id }
  }

  async resolveSourceContext(
    ref: AtomicEvidenceRefV1,
    kind: 'source' | 'evidence'
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    const resolved = await this.resolveObjectRef(ref.object)
    if (!resolved) return undefined
    const row = await findObjectRefDetail(this.db, ref.object.tenant_id, resolved.objectRefId)
    if (!row) return undefined
    return sourceContext(row, kind)
  }

  async readSourcePolicy(
    tenantId: string,
    objectRefId: string
  ): Promise<SourcePolicySnapshot | undefined> {
    const row = await findObjectRefPolicy(this.db, tenantId, objectRefId)
    if (!row) return undefined
    return {
      exists: true,
      visible: row.deleted_at === null && !row.no_ai_usage,
      noAiUsage: row.no_ai_usage,
      deleted: row.deleted_at !== null,
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash.toLowerCase(),
      policyVersion: 1,
    }
  }

  async readOriginFence(candidate: AtomicUnitCandidateRecord) {
    const fence = candidate.originFence
    if (!fence?.originRunId || !fence.terminalArtifactId) return undefined
    const terminal = await findObjectRefFenceByObjectId(this.db, candidate.tenantId, fence.terminalArtifactId)
    if (!terminal || terminal.deleted_at || terminal.no_ai_usage) return undefined
    return {
      originRunId: fence.originRunId,
      terminalArtifactId: fence.terminalArtifactId,
      terminalSequence: terminal.source_version,
      cancellationVersion: 0,
      ownershipEpoch: terminal.updated_at.getTime(),
    }
  }

  async originFence(candidate: AtomicUnitCandidateV1) {
    if (!candidate.origin_run || !candidate.terminal_artifact) return undefined
    const terminal = await findObjectRefFenceByIdentity(this.db, candidate.tenant_id, candidate.terminal_artifact.object_type, candidate.terminal_artifact.object_id)
    if (!terminal || terminal.deleted_at || terminal.no_ai_usage) return undefined
    return {
      originRunId: candidate.origin_run.object_id,
      terminalArtifactId: candidate.terminal_artifact.object_id,
      terminalSequence: terminal.source_version,
      cancellationVersion: 0,
      ownershipEpoch: terminal.updated_at.getTime(),
    }
  }

  private async loadCurrentAsset(
    tenantId: string,
    assetId: string,
    requestedVersionId: string | null
  ): Promise<Readonly<AtomicUnitDamPreparedSource> | null> {
    const asset = await this.db
      .selectFrom('assets')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', assetId)
      .executeTakeFirst()
    if (!asset) return null
    const version = await this.db
      .selectFrom('asset_versions')
      .selectAll()
      .where('asset_id', '=', asset.id)
      .where('version_number', '=', asset.current_version)
      .$if(Boolean(requestedVersionId), (query) => query.where('id', '=', requestedVersionId!))
      .executeTakeFirst()
    if (!version) return null
    const refs: ObjectRefRow[] = []
    let refCursor: string | null = null
    do {
      const page = await pageAssetObjectRefs(this.db, tenantId, asset.id, version.id, refCursor)
      refs.push(...page.rows)
      refCursor = page.next
    } while (refCursor)
    const assetRef = refs.find((ref) => ref.object_type === 'asset')
    const versionRef = refs.find((ref) => ref.object_type === 'asset_version')
    if (!assetRef || !versionRef) return null

    const policy: AtomicUnitDamPreparedPolicyFence = {
      visible:
        asset.status === 'ready' &&
        !asset.deleted_at &&
        !version.deleted_at &&
        !assetRef.deleted_at &&
        !versionRef.deleted_at,
      deleted: Boolean(
        asset.deleted_at || version.deleted_at || assetRef.deleted_at || versionRef.deleted_at
      ),
      no_ai_usage: asset.no_ai_usage || assetRef.no_ai_usage || versionRef.no_ai_usage,
      sensitivity: evidenceSensitivity(assetRef.privacy_flags),
      policy_version: 'object-ref-policy.v1',
    }
    const policyFingerprint = atomicUnitDamPreparedPolicyFingerprint({
      tenant_id: tenantId,
      policy,
    })
    const fenceBase = {
      asset_id: asset.id,
      asset_version_id: version.id,
      root_source_version: String(assetRef.source_version),
      root_source_hash: assetRef.source_hash.toLowerCase(),
      asset_version_source_version: String(versionRef.source_version),
      asset_version_source_hash: versionRef.source_hash.toLowerCase(),
      policy_fingerprint: policyFingerprint,
    }
    const fence = {
      ...fenceBase,
      source_fingerprint: atomicUnitDamPreparedSourceFingerprint({
        tenant_id: tenantId,
        fence: fenceBase,
      }),
    }
    const assetObject: ObjectRef & { object_type: 'asset' } = {
      tenant_id: tenantId,
      object_type: 'asset',
      object_id: asset.id,
    }
    const versionObject: ObjectRef & { object_type: 'asset_version' } = {
      tenant_id: tenantId,
      object_type: 'asset_version',
      object_id: version.id,
    }
    const snapshot: AtomicUnitDamCanonicalSnapshot = {
      tenant_id: tenantId,
      asset: {
        ref: assetObject,
        mime_type: asset.mime,
        original_filename: asset.original_filename,
        current_version_ref: versionObject,
      },
      asset_version: {
        ref: versionObject,
        author: stringMetadata(version.metadata, 'author'),
        created_at: version.created_at.toISOString(),
        modified_at: version.updated_at.toISOString(),
      },
      source: evidenceRef(assetObject, assetRef, 'supporting', 'asset'),
      freshness: policy.visible && !policy.no_ai_usage ? 'current' : 'stale',
      canonical_current: asset.current_version === version.version_number,
      policy: {
        visible: policy.visible,
        deleted: policy.deleted,
        no_ai_usage: policy.no_ai_usage,
        sensitivity: policy.sensitivity,
      },
      invalidation: {
        invalidated: policy.deleted || policy.no_ai_usage || !policy.visible,
        reason: policy.deleted
          ? 'source_deleted'
          : policy.no_ai_usage
            ? 'no_ai_usage'
            : !policy.visible
              ? 'source_hidden'
              : undefined,
      },
    }
    const chain = await this.db
      .selectFrom('prepared_source_chain')
      .select(['status', 'source_hash', 'chain_version', 'invalidated_at'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', versionRef.id)
      .orderBy('prepared_at', 'desc')
      .executeTakeFirst()
    const visualRows = await this.db
      .selectFrom('prepared_visual_evidence_page')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('asset_id', '=', asset.id)
      .where('asset_version_id', '=', version.id)
      .where('status', '=', 'available')
      .where('invalidated_at', 'is', null)
      .orderBy('page_number', 'asc')
      .execute()
    const physicalVisualPageRefs: { object_id: string }[] = []
    if (visualRows.length) {
      let pageCursor: string | null = null
      do {
        const page = await pageVisibleDocumentPageRefs(this.db, tenantId, visualRows.map(row => row.id), pageCursor)
        physicalVisualPageRefs.push(...page.rows)
        pageCursor = page.next
      } while (pageCursor)
    }
    const visualEvidence = mapCurrentDamVisualEvidence({
      tenantId,
      versionObject,
      versionSource: versionRef,
      visualRows,
      physicalPageObjectIds: new Set(physicalVisualPageRefs.map((ref) => ref.object_id)),
    })
    return {
      snapshot,
      fence,
      policy,
      prepared_source_chain:
        chain && !chain.invalidated_at && chain.status === 'active'
          ? {
              status: 'current' as const,
              source_hash: chain.source_hash,
              source_version: chain.chain_version,
            }
          : {
              status: chain ? ('stale_or_unmaterialized' as const) : ('not_available' as const),
              source_hash: chain?.source_hash ?? null,
              source_version: chain?.chain_version ?? null,
            },
      allowed_candidate_subjects: [versionObject],
      visual_evidence: visualEvidence,
    }
  }
}

export function mapCurrentDamVisualEvidence(input: {
  tenantId: string
  versionObject: ObjectRef
  versionSource: EvidenceSourceRow
  visualRows: readonly Database['prepared_visual_evidence_page'][]
  physicalPageObjectIds: ReadonlySet<string>
}): AtomicUnitDamCurrentVisualEvidence[] {
  return input.visualRows.flatMap((page) => {
    if (!input.physicalPageObjectIds.has(page.id)) return []
    const inspection = readSignatureVisualInspection(page.metadata_json)
    const claimAllowed = Boolean(
      inspection &&
      inspection.status !== 'not_visually_verified' &&
      inspection.status !== 'unknown' &&
      (inspection.status !== 'unsigned_in_inspected_version' ||
        inspection.scope === 'document_version')
    )
    if (!claimAllowed || page.source_hash !== input.versionSource.source_hash) return []
    return [
      {
        evidence_ref: evidenceRef(
          input.versionObject,
          input.versionSource,
          'visual_confirmation',
          `page:${page.page_number}`,
          {
            tenant_id: input.tenantId,
            object_type: 'prepared_document_page',
            object_id: page.id,
          }
        ),
        asset_version_id: input.versionObject.object_id,
        page_number: page.page_number,
        render_profile_version: page.render_profile_version,
        status: 'available' as const,
        visual_inspection_complete: true as const,
        visual_claim_allowed: true as const,
      },
    ]
  })
}

class KyselyAtomicUnitDamCandidateContextResolver implements AtomicUnitDamCandidateContextResolver {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly sources: KyselyAtomicUnitDamSourceReader
  ) {}

  async resolve(input: {
    tenant_id: string
    candidate: AtomicUnitCandidateV1
  }): Promise<Readonly<AtomicUnitDamCandidateContext>> {
    const refs = candidateObjectRefs(input.candidate)
    const resolved = await Promise.all(refs.map((ref) => this.sources.resolveObjectRef(ref)))
    const evidenceEntries = await Promise.all(
      [...input.candidate.source_refs, ...input.candidate.evidence_refs].map(async (ref) => {
        const context = await this.sources.resolveSourceContext(ref, 'evidence')
        return context
          ? ([
              evidenceRefAddress(ref),
              {
                source_class: 'source_explicit' as const,
                freshness: 'current' as const,
                source_lineage: context.sourceHash,
                no_ai_usage: context.noAiUsage,
                locator_valid: true,
                visual_inspection_complete: ref.role === 'visual_confirmation' ? true : undefined,
              },
            ] as const)
          : null
      })
    )
    const evidence = Object.fromEntries(
      evidenceEntries.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    )
    const observedAt = input.candidate.meaning.observed_at
      ? new Date(input.candidate.meaning.observed_at)
      : null
    const validObservedAt = Boolean(observedAt && Number.isFinite(observedAt.getTime()))
    const complete =
      resolved.every(Boolean) &&
      Object.keys(evidence).length === evidenceEntries.length &&
      validObservedAt
    const originFence = await this.sources.originFence(input.candidate)
    return {
      validation: {
        subject_resolution: complete ? 'resolved' : 'missing',
        scope_resolution: complete ? 'resolved' : 'missing',
        known_refs: new Set(refs.map(objectRefAddress)),
        evidence,
        coverage: complete ? 'complete' : 'partial',
        confirmation: 'unreviewed',
        temporal_applicability: 'current',
        actor_competent: false,
        policy_gate_satisfied: complete,
        authority_tied: false,
        canonical_state_current: false,
        origin_terminal_state: originFence ? 'successful' : 'non_terminal',
      },
      factory: {
        workspaceKey: TENANT_WORKSPACE_KEY,
        createdAt: observedAt ?? new Date(0),
        expiresAt: new Date((observedAt?.getTime() ?? 0) + 7 * 24 * 60 * 60 * 1_000),
        inheritedPolicy: { schema: 'sara.dam.atomic-unit-shadow.v1' },
        originFence,
        resolveObjectRef: (ref) => this.sources.resolveObjectRef(ref),
        resolveSourceContext: (ref, kind) => this.sources.resolveSourceContext(ref, kind),
      },
      invalidation: {
        invalidated: !complete || !originFence,
        reason: !validObservedAt
          ? 'candidate_observed_at_missing_or_invalid'
          : !complete
            ? 'source_context_incomplete'
            : !originFence
              ? 'terminal_fence_missing'
              : undefined,
      },
    }
  }

  async remainsCurrent(input: {
    tenant_id: string
    candidate: AtomicUnitCandidateV1
    context: Readonly<AtomicUnitDamCandidateContext>
  }): Promise<boolean> {
    if (input.context.invalidation.invalidated) return false
    const refreshed = await this.resolve(input)
    return !refreshed.invalidation.invalidated
  }
}

function candidateObjectRefs(candidate: AtomicUnitCandidateV1): ObjectRef[] {
  const refs = [
    candidate.meaning.subject,
    candidate.scopes.primary.ref,
    ...candidate.source_refs.map((ref) => ref.object),
    ...candidate.evidence_refs.map((ref) => ref.object),
    ...candidate.contradiction_refs.map((ref) => ref.object),
  ]
  if (candidate.origin_run) refs.push(candidate.origin_run)
  if (candidate.origin_turn) refs.push(candidate.origin_turn)
  if (candidate.terminal_artifact) refs.push(candidate.terminal_artifact)
  for (const evidence of [
    ...candidate.source_refs,
    ...candidate.evidence_refs,
    ...candidate.contradiction_refs,
  ]) {
    if (evidence.locator.type === 'document_page') refs.push(evidence.locator.page_ref)
  }
  return [...new Map(refs.map((ref) => [objectRefAddress(ref), ref])).values()]
}

function evidenceRef(
  object: ObjectRef,
  source: EvidenceSourceRow,
  role: AtomicEvidenceRefV1['role'],
  field: string,
  pageRef?: ObjectRef
): AtomicEvidenceRefV1 {
  return {
    object,
    source_version: String(source.source_version),
    source_hash: source.source_hash.toLowerCase(),
    locator:
      pageRef === undefined
        ? { type: 'structured_field', field_path: [field] }
        : { type: 'document_page', page_ref: pageRef },
    role,
    observed_at: source.updated_at.toISOString(),
    visibility_scope: sourceVisibility(source.visibility_scope),
    sensitivity: evidenceSensitivity(source.privacy_flags),
    trust_tier: sourceTrustTier(source.source_kind),
    allowed_use: ['candidate_generation', 'audit'],
  }
}

function sourceContext(
  row: ObjectRefRow,
  kind: 'source' | 'evidence'
): ResolvedAtomicUnitSourceContext {
  return {
    sourceVersion: String(row.source_version),
    sourceHash: row.source_hash.toLowerCase(),
    observedAt: row.updated_at,
    sourceRole: kind === 'source' ? 'derivation' : 'prepared_observation',
    policyVersion: 1,
    policySnapshot: sourcePolicySnapshot(row),
    exists: true,
    visible: row.deleted_at === null && !row.no_ai_usage,
    deleted: row.deleted_at !== null,
    noAiUsage: row.no_ai_usage,
    sensitivity: sourceSensitivity(row.privacy_flags),
    trustTier: sourceTrustTier(row.source_kind),
    visibilityScope: sourceVisibility(row.visibility_scope),
    allowedUse: ['candidate_generation', 'audit'],
  }
}

function sourcePolicySnapshot(row: ObjectRefRow): Readonly<Record<string, unknown>> {
  return {
    object_ref_id: row.id,
    source_version: row.source_version,
    source_hash: row.source_hash,
    visibility_scope: row.visibility_scope,
    no_ai_usage: row.no_ai_usage,
    deleted: row.deleted_at !== null,
  }
}

function stringMetadata(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const candidate = (value as Record<string, unknown>)[key]
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined
}

function evidenceSensitivity(
  privacyFlags: Record<string, unknown>
): AtomicEvidenceRefV1['sensitivity'] {
  const value = privacyFlags?.sensitivity
  return value === 'sensitive' || value === 'restricted' ? value : 'normal'
}

function sourceSensitivity(
  privacyFlags: Record<string, unknown>
): ResolvedAtomicUnitSourceContext['sensitivity'] {
  const value = evidenceSensitivity(privacyFlags)
  return value === 'normal' ? 'internal' : value
}

function sourceVisibility(value: string): AtomicEvidenceRefV1['visibility_scope'] {
  return value === 'scope' || value === 'tenant' || value === 'restricted' || value === 'audit_only'
    ? value
    : 'restricted'
}

function sourceTrustTier(
  sourceKind: ObjectRefRow['source_kind']
): AtomicEvidenceRefV1['trust_tier'] {
  if (sourceKind === 'system_created') return 'system'
  if (sourceKind === 'user_created') return 'first_party'
  if (sourceKind === 'provider_synced') return 'connected_provider'
  if (sourceKind === 'agent_created') return 'tenant_internal'
  if (sourceKind === 'imported') return 'external'
  return 'untrusted'
}
