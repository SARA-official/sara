import { describe, expect, it, vi } from 'vitest'

import type { AtomicUnitKeyedDigest } from './AtomicUnitFingerprintService'
import type { AtomicUnitCandidateRecord } from './AtomicUnitStore'
import type { AtomicEvidenceRefV1, AtomicUnitCandidateV1, ObjectRef } from './AtomicUnitTypes'
import type {
  AtomicUnitDamCandidateResult,
  AtomicUnitDamCanonicalSnapshot,
  AtomicUnitDamVirtualUnit,
} from './AtomicUnitDamPilotService'
import type { AtomicUnitEffectiveRollout } from './AtomicUnitRolloutService'
import {
  ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
  AtomicUnitDamPreparedMaterializerService,
  atomicUnitDamPreparedPolicyFingerprint,
  atomicUnitDamPreparedRequestFingerprint,
  atomicUnitDamPreparedSourceFingerprint,
  type AtomicUnitDamPreparedMaterializationInput,
  type AtomicUnitDamPreparedPolicyFence,
  type AtomicUnitDamPreparedSource,
} from './AtomicUnitDamPreparedMaterializerService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ASSET_ID = 'asset-1'
const VERSION_ID = 'asset-version-7'
const ROOT_VERSION = 'asset-source-3'
const VERSION_VERSION = 'asset-version-source-7'
const ROOT_HASH = 'a'.repeat(64)
const VERSION_HASH = 'b'.repeat(64)
const SEMANTIC_HASH = 'c'.repeat(64)

const assetRef: ObjectRef = {
  tenant_id: TENANT_ID,
  object_type: 'asset',
  object_id: ASSET_ID,
}
const versionRef: ObjectRef = {
  tenant_id: TENANT_ID,
  object_type: 'asset_version',
  object_id: VERSION_ID,
}

function visualEvidenceRef(): AtomicEvidenceRefV1 {
  return {
    object: versionRef,
    source_version: VERSION_VERSION,
    source_hash: VERSION_HASH,
    observed_at: '2026-07-12T10:00:00.000Z',
    locator: {
      type: 'document_page',
      page_ref: {
        tenant_id: TENANT_ID,
        object_type: 'prepared_document_page',
        object_id: `${VERSION_ID}:1`,
      },
    },
    role: 'visual_confirmation',
    visibility_scope: 'scope',
    sensitivity: 'normal',
    trust_tier: 'tenant_internal',
    allowed_use: ['candidate_generation', 'audit'],
  }
}

function sourceEvidenceRef(): AtomicEvidenceRefV1 {
  return {
    object: versionRef,
    source_version: VERSION_VERSION,
    source_hash: VERSION_HASH,
    observed_at: '2026-07-12T10:00:00.000Z',
    locator: { type: 'whole_object' },
    role: 'contextual',
    visibility_scope: 'scope',
    sensitivity: 'normal',
    trust_tier: 'tenant_internal',
    allowed_use: ['candidate_generation', 'audit'],
  }
}

function candidate(overrides: Partial<AtomicUnitCandidateV1> = {}): AtomicUnitCandidateV1 {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    tenant_id: TENANT_ID,
    state: 'pending',
    meaning: {
      subject: versionRef,
      label: { key: 'document.signature_state', version: 1 },
      unit_type: 'observation',
      value: { type: 'enum', value: 'visibly_signed' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-07-12T10:00:00.000Z',
    },
    scopes: { primary: { class: 'object', ref: versionRef }, additional: [] },
    source_refs: [sourceEvidenceRef()],
    evidence_refs: [visualEvidenceRef()],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'model_self_assessment', value: 0.9 },
    persistence_intent: 'object_scoped',
    origin: {
      kind: 'model',
      key: 'dam.document.extractor',
      version: '1',
      model_provider: 'openai',
      model_name: 'test-model',
      prompt_version: 'dam-pilot-v1',
    },
    semantic_fingerprint: SEMANTIC_HASH,
    idempotency_key: 'dam-proposal-1',
    reason_code: 'model_extraction',
    limitations: [],
    ...overrides,
  }
}

function canonicalSnapshot(
  policy: AtomicUnitDamPreparedPolicyFence
): AtomicUnitDamCanonicalSnapshot {
  return {
    tenant_id: TENANT_ID,
    asset: {
      ref: assetRef as ObjectRef & { object_type: 'asset' },
      mime_type: 'application/pdf',
      original_filename: 'contract.pdf',
      current_version_ref: versionRef as ObjectRef & { object_type: 'asset_version' },
    },
    asset_version: {
      ref: versionRef as ObjectRef & { object_type: 'asset_version' },
      author: 'Document author',
      created_at: '2026-07-01T09:00:00.000Z',
      modified_at: '2026-07-12T09:00:00.000Z',
    },
    source: {
      object: assetRef,
      source_version: ROOT_VERSION,
      source_hash: ROOT_HASH,
      observed_at: '2026-07-12T10:00:00.000Z',
      locator: { type: 'whole_object' },
      role: 'supporting',
      visibility_scope: 'tenant',
      sensitivity: 'normal',
      trust_tier: 'tenant_internal',
      allowed_use: ['context', 'retrieval', 'projection', 'audit'],
    },
    freshness: 'current',
    canonical_current: true,
    policy: {
      visible: policy.visible,
      deleted: policy.deleted,
      no_ai_usage: policy.no_ai_usage,
      sensitivity: policy.sensitivity,
    },
    invalidation: { invalidated: false },
  }
}

function preparedSource(
  overrides: {
    policy?: Partial<AtomicUnitDamPreparedPolicyFence>
    visual?: boolean
    preparedStatus?: AtomicUnitDamPreparedSource['prepared_source_chain']['status']
  } = {}
): AtomicUnitDamPreparedSource {
  const policy: AtomicUnitDamPreparedPolicyFence = {
    visible: true,
    deleted: false,
    no_ai_usage: false,
    sensitivity: 'normal',
    policy_version: 'asset-policy.v1',
    ...overrides.policy,
  }
  const policyFingerprint = atomicUnitDamPreparedPolicyFingerprint({
    tenant_id: TENANT_ID,
    policy,
  })
  const partialFence = {
    asset_id: ASSET_ID,
    asset_version_id: VERSION_ID,
    root_source_version: ROOT_VERSION,
    root_source_hash: ROOT_HASH,
    asset_version_source_version: VERSION_VERSION,
    asset_version_source_hash: VERSION_HASH,
    policy_fingerprint: policyFingerprint,
  }
  return {
    snapshot: canonicalSnapshot(policy),
    fence: {
      ...partialFence,
      source_fingerprint: atomicUnitDamPreparedSourceFingerprint({
        tenant_id: TENANT_ID,
        fence: partialFence,
      }),
    },
    policy,
    prepared_source_chain: {
      status: overrides.preparedStatus ?? 'current',
      source_hash: VERSION_HASH,
      source_version: VERSION_VERSION,
    },
    allowed_candidate_subjects: [versionRef],
    visual_evidence:
      overrides.visual === false
        ? []
        : [
            {
              evidence_ref: visualEvidenceRef(),
              asset_version_id: VERSION_ID,
              page_number: 1,
              render_profile_version: 'visual-evidence.page.v1',
              status: 'available',
              visual_inspection_complete: true,
              visual_claim_allowed: true,
            },
          ],
  }
}

function virtualUnit(): AtomicUnitDamVirtualUnit {
  return {
    schema: 'sara.atomic-unit.virtual.v1',
    physical_class: 'virtual',
    provider: { id: 'dam.canonical-metadata', version: '1.0.0' },
    meaning: {
      subject: assetRef,
      label: { key: 'asset.mime_type', version: 1 },
      unit_type: 'fact',
      value: { type: 'string', value: 'application/pdf' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-07-12T10:00:00.000Z',
    },
    scopes: { primary: { class: 'object', ref: assetRef }, additional: [] },
    source_ref: canonicalSnapshot(preparedSourcePolicy()).source,
    authority_class: 'canonical_source',
    freshness: 'current',
    canonical_current: true,
    invalidation: { invalidated: false },
  }
}

function preparedSourcePolicy(): AtomicUnitDamPreparedPolicyFence {
  return {
    visible: true,
    deleted: false,
    no_ai_usage: false,
    sensitivity: 'normal',
    policy_version: 'asset-policy.v1',
  }
}

function rollout(overrides: Partial<AtomicUnitEffectiveRollout> = {}): AtomicUnitEffectiveRollout {
  return {
    schema: 'sara.atomic-unit-effective-rollout.v1',
    tenant_id: TENANT_ID,
    capability_id: 'atomic-units.dam-document-shadow',
    capability_version: '1.0.0',
    stage: 'shadow',
    enabled: true,
    shadow_evaluation_enabled: true,
    fixture_evaluation_enabled: false,
    materialization_enabled: false,
    consumer_read_enabled: false,
    fallback_allowed: false,
    emergency_disabled: false,
    decision_id: 'rollout-1',
    decision_revision: 'revision-1',
    scorecard_id: null,
    scorecard_input_hash: null,
    state: 'decision_applied',
    reason: 'test shadow rollout',
    ...overrides,
  }
}

function persistedCandidateResult(): AtomicUnitDamCandidateResult {
  return {
    ok: true,
    disposition: 'shadow_candidate_persisted',
    candidate: {
      id: '33333333-3333-4333-8333-333333333333',
      status: 'pending',
    } as AtomicUnitCandidateRecord,
    authority: {
      decision: 'activate',
      head_action: 'select',
      reason_codes: [],
      authority_policy_id: 'document-visual-v1',
      authority_policy_version: 1,
    },
  }
}

function request(
  overrides: Partial<Omit<AtomicUnitDamPreparedMaterializationInput, 'request_fingerprint'>> = {}
): AtomicUnitDamPreparedMaterializationInput {
  const identity = {
    tenant_id: TENANT_ID,
    profile_id: ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
    selection_id: 'selection-1',
    asset_id: ASSET_ID,
    asset_version_id: VERSION_ID,
    source_object_type: 'asset_version' as const,
    expected_source_version: VERSION_VERSION,
    expected_source_hash: VERSION_HASH,
    proposals: [{ profile: 'document-visual' as const, proposal: candidate() }],
    ...overrides,
  }
  return {
    ...identity,
    request_fingerprint: atomicUnitDamPreparedRequestFingerprint(identity),
  }
}

function setup(
  options: {
    source?: AtomicUnitDamPreparedSource | null
    remainsCurrent?: boolean | boolean[]
    rollouts?: AtomicUnitEffectiveRollout[]
    submitResult?: AtomicUnitDamCandidateResult
    onLoad?: () => void
  } = {}
) {
  const current = options.source === undefined ? preparedSource() : options.source
  const sourceReader = {
    loadCurrent: vi.fn().mockImplementation(async () => {
      options.onLoad?.()
      return current
    }),
    remainsCurrent: vi.fn(),
  }
  const currentValues = Array.isArray(options.remainsCurrent)
    ? [...options.remainsCurrent]
    : [options.remainsCurrent ?? true]
  sourceReader.remainsCurrent.mockImplementation(async () => currentValues.shift() ?? true)
  const rolloutValues = [...(options.rollouts ?? [rollout()])]
  const rolloutService = {
    getEffectiveRollout: vi.fn().mockImplementation(async () => rolloutValues.shift() ?? rollout()),
  }
  const pilot = {
    readVirtualAssetUnits: vi.fn().mockResolvedValue([virtualUnit()]),
    submitCandidate: vi.fn().mockResolvedValue(options.submitResult ?? persistedCandidateResult()),
  }
  const fingerprints = {
    semanticFingerprint: vi.fn().mockResolvedValue({
      algorithm: 'HMAC-SHA-256',
      contractVersion: 1,
      keyVersion: 1,
      value: SEMANTIC_HASH,
    } satisfies AtomicUnitKeyedDigest),
  }
  const service = new AtomicUnitDamPreparedMaterializerService(
    rolloutService,
    sourceReader,
    pilot,
    fingerprints
  )
  return { service, sourceReader, rolloutService, pilot, fingerprints }
}

describe('AtomicUnitDamPreparedMaterializerService', () => {
  it('emits fenced virtual metadata and persists selected structured candidates only through the pilot boundary', async () => {
    const fixture = setup()
    const result = await fixture.service.materialize(request())

    expect(result).toMatchObject({
      status: 'shadowed',
      artifact: {
        virtual_unit_count: 1,
        persisted_candidate_count: 1,
        canonical_mutation_count: 0,
        consumer_cutover: false,
        rollout_decision_id: 'rollout-1',
      },
    })
    expect(fixture.pilot.readVirtualAssetUnits).toHaveBeenCalledTimes(1)
    expect(fixture.pilot.submitCandidate).toHaveBeenCalledTimes(1)
    expect(fixture.sourceReader.remainsCurrent).toHaveBeenCalledTimes(3)
    if (result.status === 'shadowed') {
      expect(result.artifact.artifact_fingerprint).toMatch(/^[a-f0-9]{64}$/)
      expect(result.artifact.virtual_units[0]?.semantic_fingerprint).toBe(SEMANTIC_HASH)
    }
  })

  it('supports an asset-rooted shadow claim while retaining the exact selected current version', async () => {
    const fixture = setup()
    const result = await fixture.service.materialize(
      request({
        source_object_type: 'asset',
        expected_source_version: ROOT_VERSION,
        expected_source_hash: ROOT_HASH,
        proposals: [],
      })
    )

    expect(result).toMatchObject({
      status: 'shadowed',
      artifact: {
        virtual_unit_count: 1,
        persisted_candidate_count: 0,
        source_fence: { asset_id: ASSET_ID, asset_version_id: VERSION_ID },
      },
    })
    expect(fixture.pilot.submitCandidate).not.toHaveBeenCalled()
  })

  it('abstains from visual claims unless exact current inspected page evidence exists', async () => {
    const fixture = setup({ source: preparedSource({ visual: false }) })
    const result = await fixture.service.materialize(request())

    expect(result).toMatchObject({
      status: 'shadowed',
      artifact: {
        persisted_candidate_count: 0,
        candidate_outcomes: [{ disposition: 'abstained', code: 'visual_evidence_required' }],
      },
    })
    expect(fixture.pilot.submitCandidate).not.toHaveBeenCalled()
  })

  it('fails closed for stale source versions and source-fence drift', async () => {
    const mismatched = setup()
    await expect(
      mismatched.service.materialize(request({ expected_source_version: 'stale-version' }))
    ).resolves.toMatchObject({ status: 'abstained', code: 'source_mismatch' })
    expect(mismatched.pilot.readVirtualAssetUnits).not.toHaveBeenCalled()

    const drifted = setup({ remainsCurrent: false })
    await expect(drifted.service.materialize(request())).resolves.toMatchObject({
      status: 'abstained',
      code: 'source_changed',
    })
    expect(drifted.pilot.submitCandidate).not.toHaveBeenCalled()
  })

  it('blocks deleted and no-AI-use sources before virtual or candidate work', async () => {
    for (const policy of [{ deleted: true }, { no_ai_usage: true }]) {
      const fixture = setup({ source: preparedSource({ policy }) })
      await expect(fixture.service.materialize(request())).resolves.toMatchObject({
        status: 'abstained',
        code: 'source_ineligible',
      })
      expect(fixture.pilot.readVirtualAssetUnits).not.toHaveBeenCalled()
      expect(fixture.pilot.submitCandidate).not.toHaveBeenCalled()
    }
  })

  it('keeps unsupported labels as rejected candidate outcomes without persistence authority', async () => {
    const unsupported = candidate({
      meaning: {
        ...candidate().meaning,
        label: { key: 'document.document_type', version: 1 },
        value: { type: 'enum', value: 'contract' },
      },
    })
    const fixture = setup({
      submitResult: {
        ok: false,
        disposition: 'rejected',
        code: 'profile_denied',
        issues: ['The label is not allowlisted for document-visual.'],
      },
    })
    const result = await fixture.service.materialize(
      request({ proposals: [{ profile: 'document-visual', proposal: unsupported }] })
    )

    expect(result).toMatchObject({
      status: 'shadowed',
      artifact: {
        persisted_candidate_count: 0,
        candidate_outcomes: [{ disposition: 'rejected', code: 'profile_denied' }],
      },
    })
    expect(fixture.pilot.submitCandidate).toHaveBeenCalledTimes(1)
  })

  it('fails closed on cancellation before and across asynchronous source loading', async () => {
    const before = new AbortController()
    before.abort()
    const untouched = setup()
    await expect(
      untouched.service.materialize(request({ signal: before.signal }))
    ).resolves.toMatchObject({ status: 'abstained', code: 'cancelled' })
    expect(untouched.rolloutService.getEffectiveRollout).not.toHaveBeenCalled()

    const during = new AbortController()
    const loading = setup({ onLoad: () => during.abort() })
    await expect(
      loading.service.materialize(request({ signal: during.signal }))
    ).resolves.toMatchObject({ status: 'abstained', code: 'cancelled' })
    expect(loading.pilot.readVirtualAssetUnits).not.toHaveBeenCalled()

    const fromPilot = new AbortController()
    const interrupted = setup()
    interrupted.pilot.readVirtualAssetUnits.mockImplementation(async () => {
      fromPilot.abort()
      throw new Error('injected boundary aborted')
    })
    await expect(
      interrupted.service.materialize(request({ signal: fromPilot.signal }))
    ).resolves.toMatchObject({ status: 'abstained', code: 'cancelled' })
    expect(interrupted.pilot.submitCandidate).not.toHaveBeenCalled()
  })

  it('rejects request-fingerprint tampering and a changed rollout fence', async () => {
    const tampered = setup()
    await expect(
      tampered.service.materialize({ ...request(), request_fingerprint: 'f'.repeat(64) })
    ).resolves.toMatchObject({ status: 'abstained', code: 'request_fingerprint_mismatch' })
    expect(tampered.rolloutService.getEffectiveRollout).not.toHaveBeenCalled()

    const changed = setup({
      rollouts: [rollout(), rollout({ decision_revision: 'revision-2' })],
    })
    await expect(changed.service.materialize(request())).resolves.toMatchObject({
      status: 'abstained',
      code: 'rollout_changed',
    })
  })

  it('rejects invalid source and policy fingerprints before materialization', async () => {
    const source = preparedSource()
    const invalidSource = setup({
      source: { ...source, fence: { ...source.fence, source_fingerprint: 'f'.repeat(64) } },
    })
    await expect(invalidSource.service.materialize(request())).resolves.toMatchObject({
      status: 'abstained',
      code: 'source_fingerprint_invalid',
    })

    const invalidPolicy = setup({
      source: { ...source, fence: { ...source.fence, policy_fingerprint: 'f'.repeat(64) } },
    })
    await expect(invalidPolicy.service.materialize(request())).resolves.toMatchObject({
      status: 'abstained',
      code: 'policy_fingerprint_invalid',
    })
  })
})
