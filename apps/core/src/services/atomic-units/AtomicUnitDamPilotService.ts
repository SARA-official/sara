import type {
  AtomicUnitCandidateRecordFactory,
  AtomicUnitCandidateRecordFactoryInput,
} from './AtomicUnitCandidateRecordFactory'
import {
  validateAtomicUnitCandidate,
  type AtomicUnitCandidateValidationContext,
  type AtomicUnitCandidateValidationResult,
} from './AtomicUnitCandidateValidator'
import type { AtomicUnitRolloutService } from './AtomicUnitRolloutService'
import type { AtomicUnitCandidateRecord, AtomicUnitStore } from './AtomicUnitStore'
import type {
  AssertionMeaning,
  AtomicEvidenceRefV1,
  AtomicUnitCandidateV1,
  FreshnessState,
  ObjectRef,
  ScopeSet,
} from './AtomicUnitTypes'

export const ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID = 'atomic-units.dam-document-shadow'
export const ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION = '1.0.0'
export const ATOMIC_UNIT_DAM_VIRTUAL_PROVIDER_VERSION = '1.0.0'

export type AtomicUnitDamPilotProfile = 'document-metadata' | 'document-visual'

export interface AtomicUnitDamCanonicalSnapshot {
  readonly tenant_id: string
  readonly asset: {
    readonly ref: ObjectRef & { readonly object_type: 'asset' }
    readonly mime_type?: string
    readonly original_filename?: string
    readonly current_version_ref?: ObjectRef & { readonly object_type: 'asset_version' }
  }
  readonly asset_version?: {
    readonly ref: ObjectRef & { readonly object_type: 'asset_version' }
    readonly author?: string
    readonly created_at?: string
    readonly modified_at?: string
  }
  readonly source: AtomicEvidenceRefV1
  readonly freshness: FreshnessState
  readonly canonical_current: boolean
  readonly policy: {
    readonly visible: boolean
    readonly deleted: boolean
    readonly no_ai_usage: boolean
    readonly sensitivity: AtomicEvidenceRefV1['sensitivity']
  }
  readonly invalidation: {
    readonly invalidated: boolean
    readonly reason?: string
    readonly invalidated_at?: string
  }
}

export interface AtomicUnitDamCanonicalSnapshotReader {
  readCurrentAssetSnapshot(input: {
    tenant_id: string
    asset_id: string
    signal?: AbortSignal
  }): Promise<Readonly<AtomicUnitDamCanonicalSnapshot> | null>
}

export interface AtomicUnitDamVirtualUnit {
  readonly schema: 'sara.atomic-unit.virtual.v1'
  readonly physical_class: 'virtual'
  readonly provider: {
    readonly id: 'dam.canonical-metadata'
    readonly version: typeof ATOMIC_UNIT_DAM_VIRTUAL_PROVIDER_VERSION
  }
  readonly meaning: AssertionMeaning
  readonly scopes: ScopeSet
  readonly source_ref: AtomicEvidenceRefV1
  readonly authority_class: 'canonical_source'
  readonly freshness: FreshnessState
  readonly canonical_current: boolean
  readonly invalidation: AtomicUnitDamCanonicalSnapshot['invalidation']
}

export interface AtomicUnitDamCandidateContext {
  readonly validation: Omit<AtomicUnitCandidateValidationContext, 'expected_tenant_id' | 'mode'>
  readonly factory: Omit<AtomicUnitCandidateRecordFactoryInput, 'candidate' | 'tenantId'>
  readonly invalidation: {
    readonly invalidated: boolean
    readonly reason?: string
    readonly invalidated_at?: string
  }
}

export interface AtomicUnitDamCandidateContextResolver {
  resolve(input: {
    tenant_id: string
    profile: AtomicUnitDamPilotProfile
    candidate: AtomicUnitCandidateV1
    signal?: AbortSignal
  }): Promise<Readonly<AtomicUnitDamCandidateContext>>
  remainsCurrent(input: {
    tenant_id: string
    profile: AtomicUnitDamPilotProfile
    candidate: AtomicUnitCandidateV1
    context: Readonly<AtomicUnitDamCandidateContext>
    signal?: AbortSignal
  }): Promise<boolean>
}

export interface AtomicUnitDamCandidateFactory {
  create(input: AtomicUnitCandidateRecordFactoryInput): Promise<AtomicUnitCandidateRecord>
}

export interface AtomicUnitDamCandidateStore {
  intakeCandidate(candidate: AtomicUnitCandidateRecord): Promise<AtomicUnitCandidateRecord>
}

export type AtomicUnitDamPilotRejectionCode =
  | 'cancelled'
  | 'rollout_disabled'
  | 'profile_denied'
  | 'proposal_not_structured'
  | 'candidate_invalid'
  | 'candidate_not_document_scoped'
  | 'producer_denied'
  | 'evidence_required'
  | 'visual_evidence_required'
  | 'source_invalidated'
  | 'authority_denied'

export type AtomicUnitDamCandidateResult =
  | {
      readonly ok: true
      readonly disposition: 'shadow_candidate_persisted'
      readonly candidate: AtomicUnitCandidateRecord
      readonly authority: NonNullable<
        Extract<AtomicUnitCandidateValidationResult, { ok: true }>['authority']
      >
    }
  | {
      readonly ok: false
      readonly disposition: 'rejected' | 'abstained' | 'needs_review'
      readonly code: AtomicUnitDamPilotRejectionCode
      readonly issues: readonly string[]
    }

const PROFILE_LABELS: Readonly<Record<AtomicUnitDamPilotProfile, ReadonlySet<string>>> = {
  'document-metadata': new Set([
    'document.document_type',
    'document.author',
    'document.created_at',
    'document.modified_at',
    'document.contract_date',
    'document.parties',
    'document.text_extraction_state',
    'document.visual_verification_state',
    'document.related_initiative',
  ]),
  'document-visual': new Set(['document.signature_state', 'document.stamp_state']),
}

const ALLOWED_PRODUCER_KINDS = new Set<AtomicUnitCandidateV1['origin']['kind']>([
  'model',
  'extractor',
  'dossier_adapter',
])

const VISUAL_LABELS = new Set(['document.signature_state', 'document.stamp_state'])

export class AtomicUnitDamPilotService {
  constructor(
    private readonly rollout: Pick<AtomicUnitRolloutService, 'isExecutionAllowed'>,
    private readonly canonicalSnapshots: AtomicUnitDamCanonicalSnapshotReader,
    private readonly candidateContexts: AtomicUnitDamCandidateContextResolver,
    private readonly candidateFactory: AtomicUnitDamCandidateFactory,
    private readonly candidateStore: AtomicUnitDamCandidateStore,
    private readonly capabilityId = ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
    private readonly capabilityVersion = ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION
  ) {}

  async readVirtualAssetUnits(input: {
    readonly tenant_id: string
    readonly asset_id: string
    readonly signal?: AbortSignal
  }): Promise<readonly AtomicUnitDamVirtualUnit[]> {
    throwIfCancelled(input.signal)
    const allowed = await this.isShadowAllowed(input.tenant_id)
    throwIfCancelled(input.signal)
    if (!allowed) return []

    const snapshot = await this.canonicalSnapshots.readCurrentAssetSnapshot(input)
    throwIfCancelled(input.signal)
    if (!isEligibleCanonicalSnapshot(snapshot, input.tenant_id, input.asset_id)) return []

    const units: AtomicUnitDamVirtualUnit[] = []
    if (snapshot.asset.mime_type) {
      units.push(
        virtualUnit(snapshot, snapshot.asset.ref, 'asset.mime_type', 'fact', {
          type: 'string',
          value: snapshot.asset.mime_type,
        })
      )
    }
    if (snapshot.asset.original_filename) {
      units.push(
        virtualUnit(snapshot, snapshot.asset.ref, 'asset.original_filename', 'fact', {
          type: 'string',
          value: snapshot.asset.original_filename,
        })
      )
    }
    if (snapshot.asset.current_version_ref) {
      units.push(
        virtualUnit(snapshot, snapshot.asset.ref, 'asset.current_version', 'state', {
          type: 'object_ref',
          value: snapshot.asset.current_version_ref,
        })
      )
    }
    if (snapshot.asset_version?.author) {
      units.push(
        virtualUnit(snapshot, snapshot.asset_version.ref, 'asset_version.author', 'fact', {
          type: 'string',
          value: snapshot.asset_version.author,
        })
      )
    }
    if (snapshot.asset_version?.created_at) {
      units.push(
        virtualUnit(snapshot, snapshot.asset_version.ref, 'asset_version.created_at', 'fact', {
          type: 'datetime',
          value: snapshot.asset_version.created_at,
        })
      )
    }
    if (snapshot.asset_version?.modified_at) {
      units.push(
        virtualUnit(snapshot, snapshot.asset_version.ref, 'asset_version.modified_at', 'state', {
          type: 'datetime',
          value: snapshot.asset_version.modified_at,
        })
      )
    }
    return units
  }

  async submitCandidate(input: {
    readonly tenant_id: string
    readonly profile: AtomicUnitDamPilotProfile
    readonly proposal: unknown
    readonly signal?: AbortSignal
  }): Promise<AtomicUnitDamCandidateResult> {
    if (input.signal?.aborted) return cancelled()
    if (!(await this.isShadowAllowed(input.tenant_id))) {
      return rejected('rollout_disabled', 'The exact tenant and DAM pilot version are not enabled.')
    }
    if (input.signal?.aborted) return cancelled()
    if (!hasOwnProfile(input.profile)) {
      return rejected('profile_denied', 'The DAM proposal profile is not allowlisted.')
    }
    if (!input.proposal || typeof input.proposal !== 'object' || Array.isArray(input.proposal)) {
      return rejected(
        'proposal_not_structured',
        'DAM intake accepts only a structured AtomicUnitCandidateV1 proposal.'
      )
    }

    const shape = validateAtomicUnitCandidate(input.proposal, {
      expected_tenant_id: input.tenant_id,
      mode: 'shape',
    })
    if (!shape.ok) return validationFailure('candidate_invalid', shape)
    const candidate = shape.candidate
    const label = candidate.meaning.label.key

    if (!PROFILE_LABELS[input.profile].has(label)) {
      return rejected(
        'profile_denied',
        `Label ${label} is not allowlisted for DAM profile ${input.profile}.`
      )
    }
    if (!isDocumentScoped(candidate, input.tenant_id)) {
      return rejected(
        'candidate_not_document_scoped',
        'DAM candidates must remain object-scoped to one document or asset version.'
      )
    }
    if (!ALLOWED_PRODUCER_KINDS.has(candidate.origin.kind)) {
      return rejected(
        'producer_denied',
        'DAM candidate intake requires an explicit semantic, model, or dossier producer.'
      )
    }
    if (VISUAL_LABELS.has(label) && !hasExactVisualEvidence(candidate)) {
      return rejected(
        'visual_evidence_required',
        'Visible signature and stamp claims require explicit document-page visual evidence.'
      )
    }
    if (candidate.source_refs.length === 0 || candidate.evidence_refs.length === 0) {
      return rejected('evidence_required', 'DAM candidates require typed source and evidence refs.')
    }

    const context = await this.candidateContexts.resolve({
      tenant_id: input.tenant_id,
      profile: input.profile,
      candidate,
      signal: input.signal,
    })
    if (input.signal?.aborted) return cancelled()
    if (context.invalidation.invalidated) {
      return rejected(
        'source_invalidated',
        context.invalidation.reason ?? 'The candidate source has been invalidated.'
      )
    }

    const activation = validateAtomicUnitCandidate(candidate, {
      ...context.validation,
      expected_tenant_id: input.tenant_id,
      mode: 'activation',
    })
    if (!activation.ok) return validationFailure('authority_denied', activation)
    if (!activation.authority) {
      return rejected('authority_denied', 'DAM candidate authority was not evaluated.')
    }

    const record = await this.candidateFactory.create({
      ...context.factory,
      candidate,
      tenantId: input.tenant_id,
      validationContext: context.validation,
    })
    if (input.signal?.aborted) return cancelled()
    if (
      !(await this.candidateContexts.remainsCurrent({
        tenant_id: input.tenant_id,
        profile: input.profile,
        candidate,
        context,
        signal: input.signal,
      }))
    ) {
      return rejected(
        'source_invalidated',
        'The authoritative source or policy fence changed before candidate intake.'
      )
    }
    if (input.signal?.aborted) return cancelled()

    const persisted = await this.candidateStore.intakeCandidate(record)
    return {
      ok: true,
      disposition: 'shadow_candidate_persisted',
      candidate: persisted,
      authority: activation.authority,
    }
  }

  private isShadowAllowed(tenantId: string): Promise<boolean> {
    return this.rollout.isExecutionAllowed(
      {
        tenant_id: tenantId,
        capability_id: this.capabilityId,
        capability_version: this.capabilityVersion,
      },
      'shadow'
    )
  }
}

function virtualUnit(
  snapshot: Readonly<AtomicUnitDamCanonicalSnapshot>,
  subject: ObjectRef,
  label:
    | 'asset.mime_type'
    | 'asset.original_filename'
    | 'asset.current_version'
    | 'asset_version.author'
    | 'asset_version.created_at'
    | 'asset_version.modified_at',
  unitType: 'fact' | 'state',
  value: AssertionMeaning['value']
): AtomicUnitDamVirtualUnit {
  const unit: AtomicUnitDamVirtualUnit = {
    schema: 'sara.atomic-unit.virtual.v1',
    physical_class: 'virtual',
    provider: {
      id: 'dam.canonical-metadata' as const,
      version: ATOMIC_UNIT_DAM_VIRTUAL_PROVIDER_VERSION,
    },
    meaning: {
      subject,
      label: { key: label, version: 1 },
      unit_type: unitType,
      value,
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: snapshot.source.observed_at,
    },
    scopes: {
      primary: { class: 'object', ref: subject },
      additional: [],
    },
    source_ref: snapshot.source,
    authority_class: 'canonical_source',
    freshness: snapshot.freshness,
    canonical_current: snapshot.canonical_current,
    invalidation: snapshot.invalidation,
  }
  return Object.freeze(unit)
}

function isEligibleCanonicalSnapshot(
  snapshot: Readonly<AtomicUnitDamCanonicalSnapshot> | null,
  tenantId: string,
  assetId: string
): snapshot is Readonly<AtomicUnitDamCanonicalSnapshot> {
  return Boolean(
    snapshot &&
    snapshot.tenant_id === tenantId &&
    snapshot.asset.ref.tenant_id === tenantId &&
    snapshot.asset.ref.object_type === 'asset' &&
    snapshot.asset.ref.object_id === assetId &&
    snapshot.source.object.tenant_id === tenantId &&
    snapshot.policy.visible &&
    !snapshot.policy.deleted &&
    !snapshot.policy.no_ai_usage &&
    snapshot.policy.sensitivity === 'normal' &&
    snapshot.freshness === 'current' &&
    snapshot.canonical_current &&
    !snapshot.invalidation.invalidated &&
    snapshot.source.source_version &&
    snapshot.source.source_hash
  )
}

function isDocumentScoped(candidate: AtomicUnitCandidateV1, tenantId: string): boolean {
  const subject = candidate.meaning.subject
  const scope = candidate.scopes.primary
  return (
    candidate.tenant_id === tenantId &&
    subject.tenant_id === tenantId &&
    (subject.object_type === 'document' || subject.object_type === 'asset_version') &&
    scope.class === 'object' &&
    scope.ref.tenant_id === tenantId &&
    scope.ref.object_type === subject.object_type &&
    scope.ref.object_id === subject.object_id &&
    candidate.scopes.additional.length === 0 &&
    candidate.persistence_intent === 'object_scoped'
  )
}

function hasExactVisualEvidence(candidate: AtomicUnitCandidateV1): boolean {
  const subject = candidate.meaning.subject
  return candidate.evidence_refs.some(
    (ref) =>
      ref.role === 'visual_confirmation' &&
      ref.locator.type === 'document_page' &&
      ref.object.tenant_id === subject.tenant_id &&
      ref.object.object_type === subject.object_type &&
      ref.object.object_id === subject.object_id &&
      ref.locator.page_ref.tenant_id === subject.tenant_id &&
      Boolean(ref.source_version) &&
      Boolean(ref.source_hash) &&
      candidate.source_refs.some(
        (source) =>
          source.object.tenant_id === ref.object.tenant_id &&
          source.object.object_type === ref.object.object_type &&
          source.object.object_id === ref.object.object_id &&
          source.source_version === ref.source_version &&
          source.source_hash === ref.source_hash
      )
  )
}

function hasOwnProfile(profile: string): profile is AtomicUnitDamPilotProfile {
  return Object.prototype.hasOwnProperty.call(PROFILE_LABELS, profile)
}

function validationFailure(
  code: AtomicUnitDamPilotRejectionCode,
  validation: Extract<AtomicUnitCandidateValidationResult, { ok: false }>
): Extract<AtomicUnitDamCandidateResult, { ok: false }> {
  return {
    ok: false,
    disposition: validation.disposition,
    code,
    issues: validation.issues,
  }
}

function rejected(
  code: AtomicUnitDamPilotRejectionCode,
  issue: string
): Extract<AtomicUnitDamCandidateResult, { ok: false }> {
  return { ok: false, disposition: 'rejected', code, issues: [issue] }
}

function cancelled(): Extract<AtomicUnitDamCandidateResult, { ok: false }> {
  return { ok: false, disposition: 'abstained', code: 'cancelled', issues: ['Cancelled.'] }
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('Cancelled.')
}

// These aliases document that the production implementations are the intended dependencies.
void (null as unknown as AtomicUnitCandidateRecordFactory)
void (null as unknown as AtomicUnitStore)
