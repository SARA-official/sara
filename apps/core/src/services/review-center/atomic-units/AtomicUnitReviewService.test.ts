import { describe, expect, it, vi } from 'vitest'

import type {
  AtomicContextReader,
  AtomicContextResponse,
} from '../../atomic-units/AtomicContextService'
import type {
  AtomicUnitAu7Decision,
  AtomicUnitAu7GovernanceGate,
  AtomicUnitAu7Scope,
} from '../../atomic-units/AtomicUnitAu7Governance'
import { InMemoryAtomicUnitReviewActionTokenStore } from './AtomicUnitReviewActionTokenStore'
import type {
  AtomicUnitReviewActionSnapshot,
  AtomicUnitReviewActionSnapshotResult,
  AtomicUnitReviewObjectRecord,
  AtomicUnitReviewRepository,
} from './AtomicUnitReviewRepository'
import {
  AtomicUnitReviewActionTokenError,
  AtomicUnitReviewService,
} from './AtomicUnitReviewService'

const tenantId = '10000000-0000-4000-8000-000000000001'
const otherTenantId = '10000000-0000-4000-8000-000000000002'
const actorUserId = '20000000-0000-4000-8000-000000000001'
const objectRefId = '30000000-0000-4000-8000-000000000001'
const evidenceRefId = '30000000-0000-4000-8000-000000000002'
const targetRefId = '30000000-0000-4000-8000-000000000003'
const unitId = '40000000-0000-4000-8000-000000000001'
const contestedUnitId1 = '40000000-0000-4000-8000-000000000002'
const contestedUnitId2 = '40000000-0000-4000-8000-000000000003'
const candidateId = '50000000-0000-4000-8000-000000000001'
const assessmentId = '60000000-0000-4000-8000-000000000001'
const headHash = 'a'.repeat(64)
const sourceHash = 'b'.repeat(64)
const evidenceHash = 'c'.repeat(64)
const policyRevision = 'd'.repeat(64)
const now = new Date('2026-07-15T12:00:00.000Z')

const scope: AtomicUnitAu7Scope = {
  tenantId,
  consumerId: 'review-center',
  objectFamily: 'contact',
  profileId: 'contact-memory-v1',
  labelKey: 'contact.role',
  sourceClass: 'source_explicit',
  capabilityId: 'atomic-unit-governed-actions',
  capabilityVersion: '1.0.0',
}

function decision(revision = 'decision-revision-1'): AtomicUnitAu7Decision {
  return {
    schema: 'sara.atomic-unit-au7-decision.v1',
    scope,
    stage: 'canary',
    enabled: true,
    decisionId: '70000000-0000-4000-8000-000000000001',
    decisionRevision: revision,
    evidenceHash,
    allowedOperations: ['governed_update'],
    decidedBy: 'operator',
  }
}

function objectRecord(
  id = objectRefId,
  name = 'Ada Lovelace',
  type = 'contact'
): AtomicUnitReviewObjectRecord {
  return {
    objectRefId: id,
    objectType: type,
    objectId: id,
    name,
    description: 'Primary technical stakeholder',
    assertionCount: 2,
    visibilityScope: 'tenant',
    updatedAt: new Date('2026-07-15T10:00:00.000Z'),
  }
}

function actionSnapshot(kind: 'unit' | 'candidate' = 'unit'): AtomicUnitReviewActionSnapshot {
  return {
    targetKind: kind,
    targetId: kind === 'unit' ? unitId : candidateId,
    targetName: kind === 'unit' ? 'Ada Lovelace role' : 'Ada Lovelace advises Acme',
    targetState: kind === 'unit' ? 'active' : 'pending',
    scope,
    expectedRevision: kind === 'candidate' ? 0 : null,
    expectedPolicyRevision: kind === 'unit' ? policyRevision : null,
    expectedHeadVersions: kind === 'unit' ? { [headHash]: 4 } : {},
  }
}

function contextResponse(): AtomicContextResponse {
  const assertion = (id: string, value: string, assessment: string) => ({
    unit_id: id,
    unit_type: 'observation',
    label_key: 'contact.role',
    label_schema_version: 1,
    value_type: 'string',
    value: { type: 'string', value },
    qualifier_schema_version: 1,
    qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
    observed_at: '2026-07-15T09:00:00.000Z',
    assessment: {
      assessment_id: assessment,
      support_state: 'supported',
      confirmation_state: 'review_required',
      authority_class: 'source_explicit',
      confidence_kind: 'calibrated',
      calibrated_score: 0.91,
      limitations: ['source_scope_only'],
      assessed_at: '2026-07-15T09:05:00.000Z',
    },
    lineage: {
      semantic_fingerprint: '1'.repeat(64),
      canonical_meaning_hash: '2'.repeat(64),
      source_set_hash: '3'.repeat(64),
      evidence_set_hash: '4'.repeat(64),
      origin_kind: 'candidate',
      origin_ref: 'candidate:internal',
      creation_operation_id: '80000000-0000-4000-8000-000000000001',
      sources: [
        {
          object_ref_id: evidenceRefId,
          object_type: 'email_message',
          object_id: evidenceRefId,
          role: 'origin',
          source_version: '1',
          source_hash: sourceHash,
          address_hash: '5'.repeat(64),
          observed_at: '2026-07-15T08:00:00.000Z',
        },
      ],
      evidence_refs: [
        {
          object_ref_id: evidenceRefId,
          object_type: 'email_message',
          object_id: evidenceRefId,
          role: 'supporting',
          source_version: '1',
          source_hash: sourceHash,
          address_hash: '6'.repeat(64),
          observed_at: '2026-07-15T08:00:00.000Z',
          locator_type: 'text_span',
          visibility_scope: 'tenant',
          trust_tier: 'source_explicit',
        },
      ],
    },
  })
  const head = (hash: string, state: 'active' | 'contested') => ({
    head_key_hash: hash,
    head_version: 4,
    label_key: 'contact.role',
    label_major_version: 1,
    cardinality_key: 'singleton',
    exposure_state: state,
    updated_at: '2026-07-15T10:00:00.000Z',
  })
  return {
    schema: 'sara.atomic-context-result.v1',
    status: 'partial',
    subject_refs: [{ object_ref_id: objectRefId, object_type: 'contact', object_id: objectRefId }],
    units: [
      { head: head(headHash, 'active'), assertion: assertion(unitId, 'Advisor', assessmentId) },
    ],
    contradictions: [
      {
        contradiction_group_id: '90000000-0000-4000-8000-000000000001',
        head: head('e'.repeat(64), 'contested'),
        assertions: [
          assertion(contestedUnitId1, 'Decision maker', '60000000-0000-4000-8000-000000000002'),
          assertion(contestedUnitId2, 'Observer', '60000000-0000-4000-8000-000000000003'),
        ],
        omitted_assertion_count: 1,
      },
    ],
    coverage: {
      status: 'partial',
      scanned_head_count: 2,
      returned_head_count: 2,
      current_unit_count: 1,
      contradiction_count: 1,
      evidence_ref_count: 3,
      omitted_head_count: 0,
      omitted_assertion_count: 1,
      continuation_available: true,
      scan_bound_reached: false,
      prepared_requirements: [],
      missing_sources: [],
      limitations: ['CONTRADICTION_ASSERTIONS_OMITTED'],
    },
    freshness: {
      state: 'current',
      basis: 'source_version_and_prepared_generation',
      latest_head_updated_at: '2026-07-15T10:00:00.000Z',
      oldest_source_observed_at: '2026-07-15T08:00:00.000Z',
    },
    missing_source_state: 'none',
    omissions: {
      total_count: 1,
      policy_filtered_count: 0,
      missing_source_count: 0,
      lineage_bound_exceeded_count: 0,
      incomplete_head_count: 0,
      invalid_contradiction_count: 0,
      contract_rejected_count: 0,
      contract_rejected_head_count: 0,
      contract_rejected_assertion_count: 0,
      contested_assertion_count: 1,
    },
    omitted_count: 1,
    continuation_ref: 'f'.repeat(64),
    unit_set_hash: '7'.repeat(64),
    prepared_generation: {
      state: 'current',
      generation_ref: '8'.repeat(64),
      latest_generation_number: 1,
      requirements: [],
      omitted_count: 0,
    },
    limitations: ['CONTRADICTION_ASSERTIONS_OMITTED'],
  } as AtomicContextResponse
}

function repository(): AtomicUnitReviewRepository {
  const labels = new Map([
    [objectRefId, objectRecord()],
    [evidenceRefId, objectRecord(evidenceRefId, 'Contract renewal email', 'email_message')],
    [targetRefId, objectRecord(targetRefId, 'Acme GmbH', 'company')],
  ])
  return {
    searchObjects: vi.fn(async () => ({ items: [objectRecord()], hasMore: false })),
    getObject: vi.fn(async () => objectRecord()),
    getObjectLabels: vi.fn(async () => labels),
    listUnitTransitions: vi.fn(
      async () =>
        new Map([
          [
            unitId,
            [
              {
                id: 'a0000000-0000-4000-8000-000000000001',
                targetId: unitId,
                sequence: 2,
                transitionType: 'activated',
                previousState: 'inactive',
                nextState: 'active',
                reason: 'policy_selected',
                actorType: 'system',
                operationId: 'b0000000-0000-4000-8000-000000000001',
                effectiveAt: new Date('2026-07-15T09:05:00.000Z'),
              },
            ],
          ],
        ])
    ),
    listRelationCandidates: vi.fn(async () => ({
      items: [
        {
          id: candidateId,
          sourceObjectRefId: objectRefId,
          targetObjectRefId: targetRefId,
          targetObjectType: 'company',
          targetLabel: 'Acme GmbH',
          relationType: 'contact.advises',
          relationLabel: 'Advises',
          confidenceScore: 0.88,
          candidateStatus: 'pending',
          candidateSource: 'user_explicit',
          policyState: 'review_required',
          sourceHash,
          evidenceRefs: [`object_ref:${evidenceRefId}`],
          conflictFlags: ['possible_duplicate'],
          reasoningSummary: 'Current correspondence supports the relation.',
          revision: 0,
          expiresAt: null,
          updatedAt: new Date('2026-07-15T10:30:00.000Z'),
          transitions: [],
        },
      ],
      omittedCount: 0,
    })),
    resolveUnitAction: vi.fn(
      async (_input: {
        readonly tenantId: string
        readonly unitId: string
      }): Promise<AtomicUnitReviewActionSnapshotResult> => ({
        available: true,
        snapshot: actionSnapshot(),
      })
    ),
    resolveRelationAction: vi.fn(
      async (_input: {
        readonly tenantId: string
        readonly candidateId: string
      }): Promise<AtomicUnitReviewActionSnapshotResult> => ({
        available: true,
        snapshot: actionSnapshot('candidate'),
      })
    ),
  }
}

function service(
  input: {
    repo?: AtomicUnitReviewRepository
    context?: AtomicContextReader
    governance?: AtomicUnitAu7GovernanceGate
    clock?: () => Date
  } = {}
) {
  const clock = input.clock ?? (() => now)
  return new AtomicUnitReviewService(
    input.context ?? { read: vi.fn(async () => contextResponse()) },
    input.repo ?? repository(),
    input.governance ?? { resolve: vi.fn(async () => decision()) },
    new InMemoryAtomicUnitReviewActionTokenStore(clock),
    clock,
    300
  )
}

describe('AtomicUnitReviewService', () => {
  it('searches with human text and binds pagination to the tenant and query', async () => {
    const repo = repository()
    vi.mocked(repo.searchObjects).mockResolvedValue({
      items: [objectRecord()],
      hasMore: true,
    })
    const api = service({ repo })
    const first = await api.search({ tenantId, actorUserId, query: 'Ada', limit: 1 })

    expect(repo.searchObjects).toHaveBeenCalledWith({ tenantId, query: 'Ada', offset: 0, limit: 1 })
    expect(first.items[0]).toMatchObject({
      name: 'Ada Lovelace',
      type: { label: 'Contact' },
      technical: { objectRefId },
    })
    expect(first.items[0]).not.toHaveProperty('id')
    expect(first.page.nextCursor).toBeTruthy()

    await api.search({
      tenantId,
      actorUserId,
      query: 'Ada',
      limit: 1,
      cursor: first.page.nextCursor!,
    })
    expect(repo.searchObjects).toHaveBeenLastCalledWith({
      tenantId,
      query: 'Ada',
      offset: 1,
      limit: 1,
    })
    await expect(
      api.search({
        tenantId: otherTenantId,
        actorUserId,
        query: 'Ada',
        limit: 1,
        cursor: first.page.nextCursor!,
      })
    ).rejects.toThrow('cursor is invalid')
  })

  it('presents assertions, support, evidence, contradictions, transitions and relation actions with technical data nested', async () => {
    const result = await service().present({ tenantId, actorUserId, objectRefId, limit: 10 })

    expect(result).toMatchObject({
      object: { name: 'Ada Lovelace', technical: { objectRefId } },
      state: { value: 'contested' },
      freshness: { value: 'current' },
      coverage: { returnedAssertions: 2, omittedCount: 1 },
    })
    expect(result?.assertions[0]).toMatchObject({
      label: { label: 'Contact Role' },
      assertion: { text: 'Advisor' },
      support: { state: { value: 'supported' } },
      evidence: [
        {
          source: { name: 'Contract renewal email' },
          visibility: { value: 'tenant' },
          technical: { objectRefId: evidenceRefId, sourceHash },
        },
      ],
      transitions: [{ transition: { value: 'activated' }, to: { value: 'active' } }],
      technical: { unitId, headKeyHash: headHash },
    })
    expect(result?.assertions[0]?.allowedActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: { value: 'correct', label: 'Correct' },
          status: 'available',
        }),
      ])
    )
    expect(result?.assertions[1]).toMatchObject({
      state: { value: 'contested' },
      assertion: null,
      contradictions: [
        { assertion: { text: 'Decision maker' } },
        { assertion: { text: 'Observer' } },
      ],
    })
    expect(result?.assertions[1]?.allowedActions).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: 'unavailable' })])
    )
    expect(result?.relationCandidates[0]).toMatchObject({
      relation: { label: 'Advises' },
      source: { name: 'Ada Lovelace' },
      target: { name: 'Acme GmbH' },
      technical: { candidateId, revision: 0 },
    })
    expect(result?.relationCandidates[0]?.allowedActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: { value: 'confirm', label: 'Confirm' },
          status: 'available',
        }),
      ])
    )
    expect(JSON.stringify(result)).not.toContain('policy_snapshot')
  })

  it('prepares an opaque actor-bound token and resolves the exact governed input for the existing owner', async () => {
    const api = service()
    const prepared = await api.prepareAction({
      tenantId,
      actorUserId,
      action: 'correct',
      target: { kind: 'unit', technical: { targetId: unitId } },
      correctionText: 'Executive sponsor',
    })

    expect(prepared).toMatchObject({
      status: 'prepared',
      preview: {
        target: { name: 'Ada Lovelace role' },
        policy: { status: { value: 'allowed' }, stage: { value: 'canary' } },
        technical: {
          targetId: unitId,
          expectedPolicyRevision: policyRevision,
          expectedHeadVersions: { [headHash]: 4 },
        },
      },
    })
    if (prepared.status !== 'prepared') throw new Error('expected prepared action')
    expect(prepared.actionToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(prepared.actionToken).not.toContain(unitId)

    const resolved = await api.resolveActionToken({
      token: prepared.actionToken,
      tenantId,
      actorUserId,
    })
    expect(resolved.input).toMatchObject({
      action: 'correct',
      tenantId,
      actorUserId,
      targetKind: 'unit',
      targetId: unitId,
      expectedPolicyRevision: policyRevision,
      expectedHeadVersions: { [headHash]: 4 },
      correctionText: 'Executive sponsor',
      canonicalUpdate: null,
    })
    await expect(
      api.resolveActionToken({
        token: prepared.actionToken,
        tenantId: otherTenantId,
        actorUserId,
      })
    ).rejects.toMatchObject({ code: 'ACTION_TOKEN_SCOPE_MISMATCH', statusCode: 403 })
  })

  it.each([
    {
      action: 'correct' as const,
      input: { correctionText: 'Executive sponsor' },
    },
    {
      action: 'promote_scope' as const,
      input: { proposedScope: { scope: 'Customer-success reviewers' } },
    },
  ])(
    'keeps the informational CoreEngine boundary non-blocking for $action',
    async ({ action, input }) => {
      const prepared = await service().prepareAction({
        tenantId,
        actorUserId,
        action,
        target: { kind: 'unit', technical: { targetId: unitId } },
        ...input,
      })

      if (prepared.status !== 'prepared') throw new Error('expected prepared action')
      expect(prepared.preview.limitations).toEqual([])
      expect(prepared.preview.warnings).toEqual(
        expect.arrayContaining([
          'Canonical business-field execution requires a separate validated CoreEngine command owner.',
        ])
      )
    }
  )

  it('fails closed when the bound policy changes after preview', async () => {
    let policy = decision()
    const governance: AtomicUnitAu7GovernanceGate = {
      resolve: vi.fn(async () => policy),
    }
    const api = service({ governance })
    const prepared = await api.prepareAction({
      tenantId,
      actorUserId,
      action: 'invalidate',
      target: { kind: 'unit', technical: { targetId: unitId } },
    })
    if (prepared.status !== 'prepared') throw new Error('expected prepared action')
    policy = decision('decision-revision-2')

    await expect(
      api.resolveActionToken({ token: prepared.actionToken, tenantId, actorUserId })
    ).rejects.toMatchObject({
      code: 'ACTION_TOKEN_POLICY_CHANGED',
      statusCode: 409,
    } satisfies Partial<AtomicUnitReviewActionTokenError>)
  })

  it('returns an explicit unavailable result when the existing AU owner cannot prove a safe mutation', async () => {
    const repo = repository()
    vi.mocked(repo.resolveUnitAction).mockResolvedValue({
      available: false,
      code: 'POLICY_SCOPE_AMBIGUOUS',
      reason: 'More than one governed scope matches this unit.',
    })
    const result = await service({ repo }).prepareAction({
      tenantId,
      actorUserId,
      action: 'forget',
      target: { kind: 'unit', technical: { targetId: unitId } },
    })

    expect(result).toEqual({
      schema: 'sara.review-center.atomic-unit-action-preview.v1',
      status: 'unavailable',
      unavailable: {
        code: 'POLICY_SCOPE_AMBIGUOUS',
        reason: 'More than one governed scope matches this unit.',
      },
    })
  })
})
