import { describe, expect, it, vi } from 'vitest'

import {
  evidenceRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
} from './AtomicUnitTypes'
import {
  ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION,
  AtomicUnitDamPilotService,
  type AtomicUnitDamCandidateContext,
  type AtomicUnitDamCanonicalSnapshot,
} from './AtomicUnitDamPilotService'
import { TENANT_WORKSPACE_KEY, type AtomicUnitCandidateRecord } from './AtomicUnitStore'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ASSET_ID = 'asset-1'
const VERSION_ID = 'asset-version-1'
const RUN_ID = 'run-1'
const TURN_ID = 'turn-1'
const ARTIFACT_ID = 'artifact-1'

function sourceRef(
  role: AtomicEvidenceRefV1['role'] = 'contextual',
  visual = false
): AtomicEvidenceRefV1 {
  const version = {
    tenant_id: TENANT_ID,
    object_type: 'asset_version' as const,
    object_id: VERSION_ID,
  }
  return {
    object: version,
    source_version: 'asset-version-7',
    source_hash: 'a'.repeat(64),
    observed_at: '2026-07-12T10:00:00.000Z',
    locator: visual
      ? {
          type: 'document_page',
          page_ref: {
            tenant_id: TENANT_ID,
            object_type: 'prepared_document_page',
            object_id: 'page-7',
          },
        }
      : { type: 'whole_object' },
    role,
    visibility_scope: 'scope',
    sensitivity: 'normal',
    trust_tier: 'tenant_internal',
    allowed_use: ['candidate_generation', 'audit'],
  }
}

function canonicalSnapshot(
  overrides: Partial<AtomicUnitDamCanonicalSnapshot> = {}
): AtomicUnitDamCanonicalSnapshot {
  const asset = {
    tenant_id: TENANT_ID,
    object_type: 'asset' as const,
    object_id: ASSET_ID,
  }
  return {
    tenant_id: TENANT_ID,
    asset: {
      ref: asset,
      mime_type: 'application/pdf',
      original_filename: 'signed-contract.pdf',
      current_version_ref: {
        tenant_id: TENANT_ID,
        object_type: 'asset_version',
        object_id: VERSION_ID,
      },
    },
    asset_version: {
      ref: {
        tenant_id: TENANT_ID,
        object_type: 'asset_version',
        object_id: VERSION_ID,
      },
      author: 'Document author',
      created_at: '2026-07-01T09:00:00.000Z',
      modified_at: '2026-07-12T09:00:00.000Z',
    },
    source: {
      object: asset,
      source_version: 'asset-revision-3',
      source_hash: 'b'.repeat(64),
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
      visible: true,
      deleted: false,
      no_ai_usage: false,
      sensitivity: 'normal',
    },
    invalidation: { invalidated: false },
    ...overrides,
  }
}

function candidate(overrides: Partial<AtomicUnitCandidateV1> = {}): AtomicUnitCandidateV1 {
  const version = {
    tenant_id: TENANT_ID,
    object_type: 'asset_version' as const,
    object_id: VERSION_ID,
  }
  const source = sourceRef('contextual')
  const visual = sourceRef('visual_confirmation', true)
  return {
    id: '33333333-3333-4333-8333-333333333333',
    tenant_id: TENANT_ID,
    state: 'pending',
    meaning: {
      subject: version,
      label: { key: 'document.signature_state', version: 1 },
      unit_type: 'observation',
      value: { type: 'enum', value: 'visibly_signed' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-07-12T10:00:00.000Z',
    },
    scopes: { primary: { class: 'object', ref: version }, additional: [] },
    source_refs: [source],
    evidence_refs: [visual],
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
    origin_run: { tenant_id: TENANT_ID, object_type: 'chat_run', object_id: RUN_ID },
    origin_turn: { tenant_id: TENANT_ID, object_type: 'chat_turn', object_id: TURN_ID },
    terminal_artifact: {
      tenant_id: TENANT_ID,
      object_type: 'tool_artifact',
      object_id: ARTIFACT_ID,
    },
    semantic_fingerprint: 'c'.repeat(64),
    idempotency_key: 'dam-proposal-1',
    reason_code: 'model_extraction',
    limitations: [],
    ...overrides,
  }
}

function candidateContext(value = candidate()): AtomicUnitDamCandidateContext {
  const evidence = Object.fromEntries(
    [...value.source_refs, ...value.evidence_refs].map((ref) => [
      evidenceRefAddress(ref),
      {
        source_class: 'source_explicit' as const,
        freshness: 'current' as const,
        source_lineage: VERSION_ID,
        no_ai_usage: false,
        locator_valid: true,
        visual_inspection_complete: true,
      },
    ])
  )
  return {
    validation: {
      subject_resolution: 'resolved',
      scope_resolution: 'resolved',
      coverage: 'complete',
      confirmation: 'user_confirmed',
      actor_competent: true,
      origin_terminal_state: 'successful',
      evidence,
    },
    factory: {
      workspaceKey: TENANT_WORKSPACE_KEY,
      createdAt: new Date('2026-07-12T10:05:00.000Z'),
      expiresAt: new Date('2026-07-19T10:05:00.000Z'),
      inheritedPolicy: { source: 'dam' },
      originFence: { originRunId: RUN_ID, terminalArtifactId: ARTIFACT_ID },
      resolveObjectRef: vi.fn(),
      resolveSourceContext: vi.fn(),
    },
    invalidation: { invalidated: false },
  }
}

function record(): AtomicUnitCandidateRecord {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    status: 'pending',
  } as AtomicUnitCandidateRecord
}

function setup(
  options: {
    enabled?: boolean
    snapshot?: AtomicUnitDamCanonicalSnapshot | null
    context?: AtomicUnitDamCandidateContext
    remainsCurrent?: boolean
  } = {}
) {
  const rollout = { isExecutionAllowed: vi.fn().mockResolvedValue(options.enabled ?? true) }
  const canonicalSnapshots = {
    readCurrentAssetSnapshot: vi
      .fn()
      .mockResolvedValue(options.snapshot === undefined ? canonicalSnapshot() : options.snapshot),
  }
  const contexts = {
    resolve: vi
      .fn()
      .mockImplementation(
        async ({ candidate: value }) => options.context ?? candidateContext(value)
      ),
    remainsCurrent: vi.fn().mockResolvedValue(options.remainsCurrent ?? true),
  }
  const factory = { create: vi.fn().mockResolvedValue(record()) }
  const store = { intakeCandidate: vi.fn().mockResolvedValue(record()) }
  const service = new AtomicUnitDamPilotService(
    rollout,
    canonicalSnapshots,
    contexts,
    factory,
    store
  )
  return { service, rollout, canonicalSnapshots, contexts, factory, store }
}

describe('AtomicUnitDamPilotService', () => {
  it('projects current canonical asset metadata virtually without physical persistence', async () => {
    const fixture = setup()
    const units = await fixture.service.readVirtualAssetUnits({
      tenant_id: TENANT_ID,
      asset_id: ASSET_ID,
    })

    expect(units.map((unit) => unit.meaning.label.key)).toEqual([
      'asset.mime_type',
      'asset.original_filename',
      'asset.current_version',
      'asset_version.author',
      'asset_version.created_at',
      'asset_version.modified_at',
    ])
    expect(units.every((unit) => unit.physical_class === 'virtual')).toBe(true)
    expect(fixture.factory.create).not.toHaveBeenCalled()
    expect(fixture.store.intakeCandidate).not.toHaveBeenCalled()
  })

  it('fails closed for stale, invalidated, or cross-tenant canonical snapshots', async () => {
    for (const snapshot of [
      canonicalSnapshot({ freshness: 'stale' }),
      canonicalSnapshot({ invalidation: { invalidated: true } }),
      canonicalSnapshot({ tenant_id: OTHER_TENANT_ID }),
    ]) {
      const fixture = setup({ snapshot })
      await expect(
        fixture.service.readVirtualAssetUnits({ tenant_id: TENANT_ID, asset_id: ASSET_ID })
      ).resolves.toEqual([])
    }
  })

  it('persists a structured, visually verified document candidate only in shadow', async () => {
    const fixture = setup()
    const proposal = candidate()
    const result = await fixture.service.submitCandidate({
      tenant_id: TENANT_ID,
      profile: 'document-visual',
      proposal,
    })

    expect(result).toMatchObject({
      ok: true,
      disposition: 'shadow_candidate_persisted',
      candidate: { status: 'pending' },
    })
    expect(fixture.rollout.isExecutionAllowed).toHaveBeenCalledWith(
      {
        tenant_id: TENANT_ID,
        capability_id: ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
        capability_version: ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION,
      },
      'shadow'
    )
    expect(fixture.factory.create).toHaveBeenCalledTimes(1)
    expect(fixture.store.intakeCandidate).toHaveBeenCalledTimes(1)
  })

  it('rejects visual claims without current page evidence before factory execution', async () => {
    const fixture = setup()
    const result = await fixture.service.submitCandidate({
      tenant_id: TENANT_ID,
      profile: 'document-visual',
      proposal: candidate({ evidence_refs: [] }),
    })

    expect(result).toMatchObject({ ok: false, code: 'visual_evidence_required' })
    expect(fixture.contexts.resolve).not.toHaveBeenCalled()
    expect(fixture.factory.create).not.toHaveBeenCalled()
  })

  it('rejects a document claim scoped to the asset instead of the selected asset version', async () => {
    const asset = { tenant_id: TENANT_ID, object_type: 'asset' as const, object_id: ASSET_ID }
    const fixture = setup()
    const result = await fixture.service.submitCandidate({
      tenant_id: TENANT_ID,
      profile: 'document-visual',
      proposal: candidate({
        meaning: { ...candidate().meaning, subject: asset },
        scopes: { primary: { class: 'object', ref: asset }, additional: [] },
      }),
    })

    expect(result).toMatchObject({ ok: false, code: 'candidate_invalid' })
    expect(fixture.factory.create).not.toHaveBeenCalled()
  })

  it('rejects invalidated context and a source-fence race before intake', async () => {
    const invalidated = setup({
      context: { ...candidateContext(), invalidation: { invalidated: true, reason: 'deleted' } },
    })
    await expect(
      invalidated.service.submitCandidate({
        tenant_id: TENANT_ID,
        profile: 'document-visual',
        proposal: candidate(),
      })
    ).resolves.toMatchObject({ ok: false, code: 'source_invalidated' })
    expect(invalidated.factory.create).not.toHaveBeenCalled()

    const drifted = setup({ remainsCurrent: false })
    await expect(
      drifted.service.submitCandidate({
        tenant_id: TENANT_ID,
        profile: 'document-visual',
        proposal: candidate(),
      })
    ).resolves.toMatchObject({ ok: false, code: 'source_invalidated' })
    expect(drifted.store.intakeCandidate).not.toHaveBeenCalled()
  })

  it('does nothing when exact shadow rollout is disabled', async () => {
    const fixture = setup({ enabled: false })
    await expect(
      fixture.service.submitCandidate({
        tenant_id: TENANT_ID,
        profile: 'document-visual',
        proposal: candidate(),
      })
    ).resolves.toMatchObject({ ok: false, code: 'rollout_disabled' })
    await expect(
      fixture.service.readVirtualAssetUnits({ tenant_id: TENANT_ID, asset_id: ASSET_ID })
    ).resolves.toEqual([])
    expect(fixture.factory.create).not.toHaveBeenCalled()
  })

  it('honors cancellation before intake and ignores untyped prose outside the proposal', async () => {
    const before = new AbortController()
    before.abort()
    const fixture = setup()
    await expect(
      fixture.service.submitCandidate({
        tenant_id: TENANT_ID,
        profile: 'document-visual',
        proposal: candidate(),
        signal: before.signal,
      })
    ).resolves.toMatchObject({ ok: false, code: 'cancelled' })

    const withProse = {
      tenant_id: TENANT_ID,
      profile: 'document-visual' as const,
      proposal: candidate(),
      raw_document_prose: 'signature missing',
    }
    await expect(fixture.service.submitCandidate(withProse)).resolves.toMatchObject({ ok: true })
  })
})
