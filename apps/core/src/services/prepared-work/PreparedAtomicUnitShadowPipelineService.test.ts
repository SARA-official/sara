import { describe, expect, it, vi } from 'vitest'

import {
  ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
  atomicUnitDamPreparedRequestFingerprint,
  type AtomicUnitDamPreparedMaterializationResult,
  type AtomicUnitDamSelectedProposal,
} from '../atomic-units/AtomicUnitDamPreparedMaterializerService'
import {
  PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
  PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
  PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA,
  PreparedAtomicUnitShadowMaterializerRouter,
  PreparedAtomicUnitShadowPipelineService,
  damRequestFromClaim,
  type PreparedAtomicUnitShadowArtifact,
  type PreparedAtomicUnitShadowClaim,
} from './PreparedAtomicUnitShadowPipelineService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const SOURCE_HASH = 'a'.repeat(64)

function claim(
  overrides: Partial<PreparedAtomicUnitShadowClaim> = {}
): PreparedAtomicUnitShadowClaim {
  return {
    preparedJobId: 'job-1',
    tenantId: TENANT_ID,
    workerId: 'worker-1',
    leaseGeneration: 3,
    objectRefId: 'object-ref-1',
    objectType: 'initiative',
    objectId: 'initiative-1',
    sourceHash: SOURCE_HASH,
    sourceVersion: 7,
    laneVariant: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
    priorityClass: 'p4',
    parentBrokerRunId: null,
    noAiUsage: false,
    deletedAt: null,
    visibilityScope: 'tenant',
    metrics: {},
    ...overrides,
  }
}

function artifact(
  overrides: Partial<PreparedAtomicUnitShadowArtifact> = {}
): PreparedAtomicUnitShadowArtifact {
  return {
    schema: PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA,
    profile: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
    status: 'shadowed',
    source_hash: SOURCE_HASH,
    artifact_fingerprint: 'b'.repeat(64),
    unit_count: 3,
    candidate_count: 0,
    label_keys: ['initiative.current_status', 'initiative.name', 'initiative.target_date'],
    semantic_fingerprints: ['c'.repeat(64), 'd'.repeat(64), 'e'.repeat(64)],
    rollout_decision_id: 'decision-1',
    limitations: [],
    ...overrides,
  }
}

function setup(
  options: {
    claim?: PreparedAtomicUnitShadowClaim | null
    artifact?: PreparedAtomicUnitShadowArtifact
    staged?: boolean
    completed?: boolean
  } = {}
) {
  const store = {
    loadClaimed: vi.fn().mockResolvedValue(options.claim === undefined ? claim() : options.claim),
    stageArtifact: vi.fn().mockResolvedValue(options.staged ?? true),
  }
  const materializer = { materialize: vi.fn().mockResolvedValue(options.artifact ?? artifact()) }
  const ledger = {
    complete: vi.fn().mockResolvedValue(options.completed ?? true),
    fail: vi.fn().mockResolvedValue(true),
  }
  const service = new PreparedAtomicUnitShadowPipelineService({} as never, {
    store,
    materializer,
    ledger,
  })
  return { service, store, materializer, ledger }
}

const execution = {
  tenantId: TENANT_ID,
  preparedJobId: 'job-1',
  workerId: 'worker-1',
  leaseGeneration: 3,
}

function damClaim(
  sourceObjectType: 'asset' | 'asset_version' = 'asset_version',
  overrides: Partial<PreparedAtomicUnitShadowClaim> = {},
  proposals: readonly AtomicUnitDamSelectedProposal[] = []
): PreparedAtomicUnitShadowClaim {
  const assetId = 'asset-1'
  const assetVersionId = 'asset-version-7'
  const sourceVersion = 7
  const identity = {
    tenant_id: TENANT_ID,
    profile_id: ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
    selection_id: 'selection-1',
    asset_id: assetId,
    asset_version_id: assetVersionId,
    source_object_type: sourceObjectType,
    expected_source_version: String(sourceVersion),
    expected_source_hash: SOURCE_HASH,
    proposals,
  }
  return claim({
    objectType: sourceObjectType,
    objectId: sourceObjectType === 'asset' ? assetId : assetVersionId,
    sourceVersion,
    laneVariant: PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
    metrics: {
      atomic_unit_dam_request: {
        ...identity,
        tenant_id: undefined,
        profile_id: undefined,
        request_fingerprint: atomicUnitDamPreparedRequestFingerprint(identity),
      },
    },
    ...overrides,
  })
}

function damMaterializationResult(): AtomicUnitDamPreparedMaterializationResult {
  return {
    status: 'shadowed',
    artifact: {
      schema: 'sara.atomic-unit-dam-shadow-artifact.v1',
      profile_id: ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
      status: 'shadowed',
      source_fence: {
        asset_id: 'asset-1',
        asset_version_id: 'asset-version-7',
        root_source_version: '4',
        root_source_hash: 'f'.repeat(64),
        asset_version_source_version: '7',
        asset_version_source_hash: SOURCE_HASH,
        source_fingerprint: '1'.repeat(64),
        policy_fingerprint: '2'.repeat(64),
      },
      request_fingerprint: '3'.repeat(64),
      artifact_fingerprint: '4'.repeat(64),
      rollout_decision_id: 'dam-decision-1',
      rollout_decision_revision: 'dam-revision-1',
      virtual_units: [
        {
          label_key: 'asset.mime_type',
          subject_ref: `${TENANT_ID}:asset:asset-1`,
          semantic_fingerprint: '5'.repeat(64),
        },
        {
          label_key: 'asset.current_version',
          subject_ref: `${TENANT_ID}:asset:asset-1`,
          semantic_fingerprint: '6'.repeat(64),
        },
      ],
      candidate_outcomes: [
        {
          proposal_index: 0,
          candidate_id: 'candidate-1',
          label_key: 'document.signature_state',
          disposition: 'persisted',
          record_id: 'record-1',
          code: null,
          issues: [],
        },
        {
          proposal_index: 1,
          candidate_id: 'candidate-2',
          label_key: 'document.stamp_state',
          disposition: 'abstained',
          record_id: null,
          code: 'visual_evidence_required',
          issues: ['Exact visual evidence is required.'],
        },
      ],
      virtual_unit_count: 2,
      persisted_candidate_count: 1,
      canonical_mutation_count: 0,
      consumer_cutover: false,
      limitations: ['CANDIDATE_1_visual_evidence_required'],
    },
  }
}

describe('PreparedAtomicUnitShadowPipelineService', () => {
  it('stages a bounded artifact before completing through the canonical lease fence', async () => {
    const fixture = setup()
    const result = await fixture.service.executeClaimed(execution)

    expect(result).toMatchObject({
      preparedJobId: 'job-1',
      lane: 'prepared.atomic_unit',
      completed: true,
      nextPreparedJobId: null,
    })
    expect(fixture.store.loadClaimed).toHaveBeenCalledWith(execution)
    expect(fixture.store.stageArtifact).toHaveBeenCalledWith({
      claim: claim(),
      artifact: artifact(),
    })
    expect(fixture.store.stageArtifact.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.ledger.complete.mock.invocationCallOrder[0]
    )
    expect(fixture.ledger.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        ...execution,
        metrics: expect.objectContaining({
          schema: PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA,
          artifact_fingerprint: 'b'.repeat(64),
        }),
      })
    )
  })

  it.each([
    [null, 'PREPARED_ATOMIC_UNIT_CLAIM_MISSING'],
    [claim({ laneVariant: 'default' }), 'UNSUPPORTED_ATOMIC_UNIT_SHADOW_VARIANT:default'],
    [claim({ noAiUsage: true }), 'PREPARED_ATOMIC_UNIT_SOURCE_POLICY_BLOCKED'],
    [claim({ deletedAt: new Date() }), 'PREPARED_ATOMIC_UNIT_SOURCE_POLICY_BLOCKED'],
  ] as const)(
    'fails closed before materialization for an ineligible claim',
    async (value, message) => {
      const fixture = setup({ claim: value })
      await expect(fixture.service.executeClaimed(execution)).rejects.toThrow(message)
      expect(fixture.materializer.materialize).not.toHaveBeenCalled()
    }
  )

  it('rejects an artifact whose source fence or output cardinality is invalid', async () => {
    const fixture = setup({ artifact: artifact({ source_hash: 'f'.repeat(64), unit_count: 0 }) })
    await expect(fixture.service.executeClaimed(execution)).rejects.toThrow(
      'PREPARED_ATOMIC_UNIT_ARTIFACT_INVALID'
    )
    expect(fixture.store.stageArtifact).not.toHaveBeenCalled()
    expect(fixture.ledger.fail).toHaveBeenCalledTimes(1)
  })

  it('records a fenced failure when staging or completion loses ownership', async () => {
    const stageLost = setup({ staged: false })
    await expect(stageLost.service.executeClaimed(execution)).rejects.toThrow(
      'PREPARED_ATOMIC_UNIT_ARTIFACT_FENCE_REJECTED'
    )
    expect(stageLost.ledger.fail).toHaveBeenCalledTimes(1)

    const completionLost = setup({ completed: false })
    await expect(completionLost.service.executeClaimed(execution)).rejects.toThrow(
      'PREPARED_COMPLETION_FENCE_REJECTED'
    )
    expect(completionLost.ledger.fail).toHaveBeenCalledTimes(1)
  })
})

describe('PreparedAtomicUnitShadowMaterializerRouter', () => {
  it('routes Initiative and DAM variants only to their exact materializer ports', async () => {
    const initiative = { materialize: vi.fn().mockResolvedValue(artifact()) }
    const dam = { materialize: vi.fn().mockResolvedValue(damMaterializationResult()) }
    const router = new PreparedAtomicUnitShadowMaterializerRouter({} as never, {
      initiative,
      dam,
    })

    await expect(router.materialize(claim())).resolves.toEqual(artifact())
    expect(initiative.materialize).toHaveBeenCalledWith(claim())
    expect(dam.materialize).not.toHaveBeenCalled()

    const selectedDamClaim = damClaim()
    await router.materialize(selectedDamClaim)
    expect(dam.materialize).toHaveBeenCalledWith(damRequestFromClaim(selectedDamClaim))
    expect(initiative.materialize).toHaveBeenCalledTimes(1)
  })

  it.each(['asset', 'asset_version'] as const)(
    'binds the exact selected %s id, version, and hash into the DAM request',
    (sourceObjectType) => {
      const selectedClaim = damClaim(sourceObjectType)

      expect(damRequestFromClaim(selectedClaim)).toMatchObject({
        tenant_id: TENANT_ID,
        profile_id: ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
        asset_id: 'asset-1',
        asset_version_id: 'asset-version-7',
        source_object_type: sourceObjectType,
        expected_source_version: '7',
        expected_source_hash: SOURCE_HASH,
        proposals: [],
      })
    }
  )

  it.each([
    [{ metrics: {} }, 'DAM_ATOMIC_UNIT_SHADOW_REQUEST_MISSING'],
    [{ metrics: { atomic_unit_dam_request: [] } }, 'DAM_ATOMIC_UNIT_SHADOW_REQUEST_MISSING'],
    [
      {
        metrics: {
          atomic_unit_dam_request: {
            ...(damClaim().metrics.atomic_unit_dam_request as Record<string, unknown>),
            proposals: null,
          },
        },
      },
      'DAM_ATOMIC_UNIT_SHADOW_REQUEST_INVALID:proposals',
    ],
    [{ objectId: 'other-version' }, 'DAM_ATOMIC_UNIT_SHADOW_REQUEST_SOURCE_MISMATCH'],
    [{ objectType: 'asset' }, 'DAM_ATOMIC_UNIT_SHADOW_REQUEST_SOURCE_MISMATCH'],
    [{ sourceHash: 'b'.repeat(64) }, 'DAM_ATOMIC_UNIT_SHADOW_REQUEST_SOURCE_HASH_MISMATCH'],
    [{ sourceVersion: 8 }, 'DAM_ATOMIC_UNIT_SHADOW_REQUEST_SOURCE_VERSION_MISMATCH'],
  ] as const)('rejects missing, invalid, or mismatched DAM requests', (overrides, message) => {
    expect(() => damRequestFromClaim(damClaim('asset_version', overrides))).toThrow(message)
  })

  it('maps virtual/candidate counts, persisted labels, and limitations for virtual-capable DAM output', async () => {
    const dam = { materialize: vi.fn().mockResolvedValue(damMaterializationResult()) }
    const router = new PreparedAtomicUnitShadowMaterializerRouter({} as never, {
      initiative: { materialize: vi.fn() },
      dam,
    })

    const selectedClaim = damClaim('asset_version', {}, [
      { profile: 'document-visual', proposal: { selected: true } },
      { profile: 'document-visual', proposal: { selected: true } },
    ])
    await expect(router.materialize(selectedClaim)).resolves.toMatchObject({
      profile: PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
      unit_count: 2,
      candidate_count: 1,
      label_keys: ['asset.current_version', 'asset.mime_type', 'document.signature_state'],
      semantic_fingerprints: ['5'.repeat(64), '6'.repeat(64)],
      rollout_decision_id: 'dam-decision-1',
      limitations: ['CANDIDATE_1_visual_evidence_required'],
    })
    expect(dam.materialize.mock.calls[0]?.[0].proposals).toHaveLength(2)
  })

  it('accepts an empty proposal selection when DAM returns virtual units only', async () => {
    const result = damMaterializationResult()
    if (result.status !== 'shadowed') throw new Error('Expected a shadowed DAM fixture.')
    const dam = {
      materialize: vi.fn().mockResolvedValue({
        status: 'shadowed',
        artifact: {
          ...result.artifact,
          candidate_outcomes: [],
          persisted_candidate_count: 0,
          limitations: [],
        },
      } satisfies AtomicUnitDamPreparedMaterializationResult),
    }
    const router = new PreparedAtomicUnitShadowMaterializerRouter({} as never, {
      initiative: { materialize: vi.fn() },
      dam,
    })

    await expect(router.materialize(damClaim())).resolves.toMatchObject({
      unit_count: 2,
      candidate_count: 0,
      limitations: [],
    })
    expect(dam.materialize.mock.calls[0]?.[0].proposals).toEqual([])
  })

  it('rejects unsupported variants without falling back to either materializer', async () => {
    const initiative = { materialize: vi.fn() }
    const dam = { materialize: vi.fn() }
    const router = new PreparedAtomicUnitShadowMaterializerRouter({} as never, {
      initiative,
      dam,
    })

    expect(() => router.materialize(claim({ laneVariant: 'unknown.v1' }))).toThrow(
      'UNSUPPORTED_ATOMIC_UNIT_SHADOW_VARIANT:unknown.v1'
    )
    expect(initiative.materialize).not.toHaveBeenCalled()
    expect(dam.materialize).not.toHaveBeenCalled()
  })
})
