import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import type { AuthUser } from '../middleware/auth'
import type {
  AtomicUnitGovernedActionInput,
  AtomicUnitGovernedActionResult,
} from '../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { ReviewCenterReferenceCodec } from '../services/review-center/ReviewCenterReferenceCodec'
import type {
  AtomicUnitReviewCenterAtomicUnitsApi,
  AtomicUnitReviewAllowedAction,
  AtomicUnitReviewPrepareActionInput,
  AtomicUnitReviewPrepareActionResult,
  AtomicUnitReviewPresentation,
  AtomicUnitReviewSearchInput,
  AtomicUnitReviewSearchResult,
} from '../services/review-center/atomic-units'
import type {
  ReviewCenterGovernanceCapabilityDetail,
  ReviewCenterGovernanceCatalog,
  ReviewCenterGovernancePreview,
} from '../services/review-center/governance/types'
import type { QualityLifecycleDetail } from '../services/review-center/quality'
import {
  reviewCenterAdvancedRoutes,
  type ReviewCenterAdvancedRoutesOptions,
} from './review-center-advanced'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const MEMBER_ID = '33333333-3333-4333-8333-333333333333'
const PLATFORM_ADMIN_ID = '44444444-4444-4444-8444-444444444444'
const CAPABILITY_ID = 'capability-internal-id'
const CAPABILITY_VERSION = '2026.07.15'

function headers(role: 'member' | 'tenant-admin' | 'platform-admin', tenantId?: string) {
  return {
    'x-test-role': role,
    ...(tenantId ? { 'x-sara-tenant-id': tenantId } : {}),
  }
}

async function testAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const role = request.headers['x-test-role']
  if (typeof role !== 'string') {
    await reply.status(401).send({ error: { code: 'UNAUTHENTICATED' } })
    return
  }

  const isPlatformAdmin = role === 'platform-admin'
  const tenantRole = role === 'member' ? 'user' : 'admin'
  const requestedTenantId = request.headers['x-sara-tenant-id']
  const tenantId =
    isPlatformAdmin && typeof requestedTenantId === 'string' ? requestedTenantId : TENANT_A
  const user: AuthUser = {
    id: isPlatformAdmin ? PLATFORM_ADMIN_ID : MEMBER_ID,
    email: 'reviewer@example.invalid',
    tenant_id: tenantId,
    role: tenantRole,
    tenant_role: tenantRole,
    is_platform_admin: isPlatformAdmin,
  }

  request.user = user
  request.tenantId = tenantId
  request.tenantRole = tenantRole
  request.isPlatformAdmin = isPlatformAdmin
}

function capabilityDetail(): ReviewCenterGovernanceCapabilityDetail {
  return {
    provider: { id: 'provider-internal-id', label: 'Tool Broker' },
    capability: {
      id: CAPABILITY_ID,
      label: 'Opportunity research',
      version: CAPABILITY_VERSION,
      exactVersionLabel: 'Opportunity research v2026.07.15',
      purpose: 'Find evidence-backed opportunities.',
    },
    ownership: {
      governance: 'ToolBrokerRolloutService',
      authorization: 'Tenant connection authorization',
      exposure: 'Review Center',
    },
    rollout: {
      stage: 'shadow',
      stageLabel: 'Shadow',
      executionAllowed: false,
      emergencyDisabled: false,
      decisionId: 'rollout-decision-internal-id',
      reason: null,
    },
    evidence: {
      scorecard: null,
      gates: [],
      artifacts: [],
      criticalFailures: [],
      missingEvidence: ['Representative suite evidence'],
    },
    fallback: {
      registered: true,
      capabilityId: 'fallback-internal-id',
      capabilityLabel: 'Legacy opportunity research',
      capabilityVersion: 'legacy-v1',
      lifecycle: 'active',
      decisionId: 'fallback-decision-internal-id',
      minimumZeroReaderWindowMs: 86_400_000,
    },
    tenantConnectionConsent: {
      separateFromRollout: true,
      label: 'Tenant connection consent unchanged',
    },
  }
}

function catalog(): ReviewCenterGovernanceCatalog {
  return {
    schema: 'sara.review-center.governance-catalog.v1',
    generatedAt: '2026-07-15T10:00:00.000Z',
    capabilityGraph: {
      snapshotId: 'graph-snapshot-internal-id',
      graphHash: 'b'.repeat(64),
      generatedAt: '2026-07-15T10:00:00.000Z',
    },
    capabilities: [capabilityDetail()],
    limitations: ['Representative evidence is not available.'],
  }
}

function preview(available = false): ReviewCenterGovernancePreview {
  return {
    schema: 'sara.review-center.governance-preview.v1',
    kind: 'emergency_disable',
    identity: {
      previewId: '55555555-5555-4555-8555-555555555555',
      previewHash: 'c'.repeat(64),
      createdAt: '2026-07-15T10:00:00.000Z',
      expiresAt: '2026-07-15T10:15:00.000Z',
      immutable: true,
    },
    provider: capabilityDetail().provider,
    capability: capabilityDetail().capability,
    currentState: {
      rolloutStage: 'shadow',
      rolloutStageLabel: 'Shadow',
      emergencyDisabled: false,
      fallbackLifecycle: 'active',
    },
    targetState: {
      rolloutStage: 'shadow',
      rolloutStageLabel: 'Shadow',
      emergencyDisabled: true,
      fallbackLifecycle: 'active',
    },
    evidence: capabilityDetail().evidence,
    affectedScope: {
      tenantId: TENANT_B,
      label: 'Tenant B, exact capability version',
      tenantCount: 1,
      exactCapabilityVersionOnly: true,
      tenantConnectionConsentChanges: false,
    },
    fallbackImpact: { label: 'Fallback unchanged', detail: 'The fallback remains active.' },
    rollback: {
      available: true,
      label: 'Restore',
      detail: 'Request an emergency restore preview.',
    },
    reasonRequirement: { required: true, maximumLength: 2_000, label: 'Reason' },
    revision: {
      casRequired: true,
      rolloutDecisionId: 'rollout-decision-internal-id',
      fallbackDecisionId: null,
      label: 'Preview revision',
    },
    confirmation: {
      available,
      label: available ? 'Available' : 'Blocked',
      blockers: available ? [] : ['Representative evidence is missing.'],
      authoritativeOwner: 'ToolBrokerRolloutService',
    },
  }
}

function qualityDetail(): QualityLifecycleDetail {
  return {
    schema: 'sara.review-center.quality-detail.v1',
    capability: {
      label: 'Opportunity research v2026.07.15',
      sourceLabel: 'Tool Broker / Tool Broker evaluation',
      assessedAt: null,
    },
    status: { value: 'blocked', label: 'Blocked by missing evidence' },
    summary: 'Quality cannot be assessed safely because required canonical evidence is missing.',
    coverage: { label: 'Evidence missing', reviewed: 0, expected: null, abstained: 0 },
    dimensions: [
      {
        label: 'Representative evidence',
        status: { value: 'blocked', label: 'Blocked by missing evidence' },
        summary: 'Required representative evaluation evidence is incomplete or unavailable.',
        metrics: [],
        missingEvidence: [
          {
            label: 'Representative suite evidence',
            impact: 'Representative evidence is required before the quality state can pass.',
            nextAction: 'Collect a canonical representative-suite artifact.',
          },
        ],
      },
    ],
    missingEvidence: [
      {
        label: 'Exact-version scorecard',
        impact: 'There is no canonical quality scorecard for this capability version.',
        nextAction: 'Run the canonical evaluation workflow.',
      },
    ],
    nextAction: 'Run the canonical evaluation workflow.',
    artifactDownloadUrl: null,
    technical: [{ label: 'Provider', value: 'Tool Broker' }],
  }
}

function atomicPresentation(): AtomicUnitReviewPresentation {
  const label = (value: string, text: string) => ({ value, label: text })
  const actionLabel = (
    value: AtomicUnitReviewAllowedAction['action']['value'],
    text: string
  ): AtomicUnitReviewAllowedAction['action'] => ({ value, label: text })
  const evidence = {
    label: 'Customer conversation',
    source: { name: 'Acme account', type: label('account', 'Account') },
    role: label('supporting', 'Supporting evidence'),
    observedAt: '2026-07-15T09:00:00.000Z',
    visibility: label('tenant', 'Workspace visible'),
    trust: label('verified', 'Verified'),
    locator: 'Conversation from 15 July',
    technical: {
      objectRefId: 'evidence-object-ref-internal-id',
      reference: 'evidence-reference-internal-id',
      addressHash: 'address-hash-internal',
      sourceHash: 'source-hash-internal',
    },
  }
  const transition = {
    transition: label('reviewed', 'Reviewed'),
    from: label('candidate', 'Candidate'),
    to: label('active', 'Active'),
    reason: 'Imported evidence was reviewed.',
    actor: 'Reviewer',
    effectiveAt: '2026-07-15T09:30:00.000Z',
    technical: {
      transitionId: 'transition-internal-id',
      operationId: 'operation-internal-id',
      sequence: 4,
    },
  }
  const availableAction: AtomicUnitReviewAllowedAction = {
    action: actionLabel('confirm', 'Confirm'),
    status: 'available' as const,
    description: 'Confirm this assertion.',
    unavailableReason: null,
  }

  return {
    schema: 'sara.review-center.atomic-unit-presentation.v1',
    object: {
      name: 'Acme renewal',
      type: label('opportunity', 'Opportunity'),
      description: 'A likely renewal for Acme.',
      assertionCount: 2,
      freshness: label('current', 'Current'),
      visibility: label('tenant', 'Workspace visible'),
      updatedAt: '2026-07-15T09:30:00.000Z',
      technical: { objectRefId: 'object-ref-internal-id', objectId: 'object-id-internal-id' },
    },
    state: label('active', 'Active'),
    support: label('supported', 'Supported'),
    freshness: label('current', 'Current'),
    assertions: [
      {
        label: label('renewal_date', 'Renewal date'),
        state: label('active', 'Active'),
        assertion: { text: 'Renewal is expected in September.', kind: label('claim', 'Claim') },
        support: {
          state: label('supported', 'Supported'),
          confirmation: label('reviewed', 'Reviewed'),
          authority: label('tenant', 'Workspace authority'),
          confidence: { kind: label('high', 'High'), score: 0.91 },
        },
        freshness: {
          state: label('current', 'Current'),
          observedAt: '2026-07-15T09:00:00.000Z',
          headUpdatedAt: '2026-07-15T09:30:00.000Z',
          validFrom: null,
          validUntil: null,
        },
        evidence: [evidence],
        contradictions: [],
        transitions: [transition],
        visibility: label('tenant', 'Workspace visible'),
        limitations: [],
        allowedActions: [availableAction],
        technical: {
          unitId: 'unit-internal-id',
          assessmentId: 'assessment-internal-id',
          headKeyHash: 'head-key-hash-internal',
          headVersion: 7,
          semanticFingerprint: null,
          canonicalMeaningHash: 'meaning-hash-internal',
          contradictionGroupId: null,
        },
      },
      {
        label: label('stakeholder', 'Stakeholder'),
        state: label('candidate', 'Candidate'),
        assertion: { text: 'Pat Doe is the renewal owner.', kind: label('claim', 'Claim') },
        support: null,
        freshness: {
          state: label('needs_review', 'Needs review'),
          observedAt: '2026-07-14T09:00:00.000Z',
          headUpdatedAt: '2026-07-15T09:30:00.000Z',
          validFrom: null,
          validUntil: null,
        },
        evidence: [evidence],
        contradictions: [],
        transitions: [transition],
        visibility: label('tenant', 'Workspace visible'),
        limitations: ['Needs confirmation.'],
        allowedActions: [availableAction],
        technical: {
          unitId: 'unit-internal-id-two',
          assessmentId: 'assessment-internal-id-two',
          headKeyHash: 'head-key-hash-internal-two',
          headVersion: 2,
          semanticFingerprint: null,
          canonicalMeaningHash: 'meaning-hash-internal-two',
          contradictionGroupId: null,
        },
      },
    ],
    relationCandidates: [
      {
        relation: label('belongs_to', 'Belongs to'),
        source: { name: 'Acme renewal', type: label('opportunity', 'Opportunity') },
        target: { name: 'Acme account', type: label('account', 'Account') },
        state: label('pending_review', 'Pending review'),
        support: {
          confidence: 0.84,
          source: label('memory_firewall', 'Memory Firewall'),
          policy: label('review_required', 'Review required'),
        },
        freshness: { updatedAt: '2026-07-15T09:30:00.000Z', expiresAt: null },
        evidence: [evidence],
        contradictions: [],
        transitions: [transition],
        visibility: label('tenant', 'Workspace visible'),
        limitations: ['Identity must be confirmed.'],
        allowedActions: [availableAction],
        technical: {
          candidateId: 'relation-candidate-internal-id',
          revision: 3,
          sourceHash: 'relation-hash',
        },
      },
    ],
    coverage: {
      state: label('complete', 'Complete'),
      returnedAssertions: 2,
      omittedCount: 0,
      nextCursor: null,
    },
    visibility: label('tenant', 'Workspace visible'),
    limitations: [],
  }
}

function atomicApi(presentation = atomicPresentation()): AtomicUnitReviewCenterAtomicUnitsApi {
  return {
    search: vi.fn(
      async (_input: AtomicUnitReviewSearchInput): Promise<AtomicUnitReviewSearchResult> => ({
        schema: 'sara.review-center.atomic-unit-search.v1',
        query: '',
        items: [presentation.object],
        page: { nextCursor: null, limit: 25 },
        limitations: [],
      })
    ),
    present: vi.fn(async () => presentation),
    prepareAction: vi.fn(
      async (
        _input: AtomicUnitReviewPrepareActionInput
      ): Promise<AtomicUnitReviewPrepareActionResult> => ({
        schema: 'sara.review-center.atomic-unit-action-preview.v1',
        status: 'unavailable',
        unavailable: {
          code: 'AU7_ACTION_BLOCKED',
          reason: 'A current policy decision is required before this action can be previewed.',
        },
      })
    ),
    resolveActionToken: vi.fn(async () => ({
      input: resolvedActionInput(),
      expiresAt: '2026-07-15T10:15:00.000Z',
    })),
  }
}

function resolvedActionInput(): AtomicUnitGovernedActionInput {
  return {
    action: 'confirm',
    tenantId: TENANT_A,
    actorUserId: MEMBER_ID,
    scope: {
      tenantId: TENANT_A,
      consumerId: 'review-center',
      objectFamily: 'opportunity',
      profileId: 'default',
      labelKey: 'renewal',
      sourceClass: 'conversation',
      capabilityId: 'atomic-review',
      capabilityVersion: 'v1',
    },
    targetKind: 'unit',
    targetId: 'unit-internal-id',
    requestId: 'server-resolved-request-id',
    reasonCode: 'HUMAN_CONFIRMATION',
    expectedRevision: 7,
    expectedPolicyRevision: 'policy-revision',
    expectedHeadVersions: { ['a'.repeat(64)]: 7 },
    correctionText: null,
    proposedScope: null,
    canonicalUpdate: null,
  }
}

function governanceApi() {
  return {
    listCapabilities: vi.fn(async () => catalog()),
    getCapability: vi.fn(async () => capabilityDetail()),
    previewStageChange: vi.fn(async () => preview()),
    previewEmergencyDisable: vi.fn(async () => preview()),
    previewEmergencyRestore: vi.fn(async () => preview()),
    previewFallbackRetirement: vi.fn(async () => preview()),
    previewFallbackRestore: vi.fn(async () => preview()),
    confirm: vi.fn(async () => ({ applied: false, audit: { decisionId: 'governance-audit-id' } })),
  }
}

function qualityApi() {
  return { getDetailByIdentity: vi.fn(async () => qualityDetail()) }
}

function reviewerDirectory() {
  return {
    list: vi.fn(async ({ tenantId }: { tenantId: string }) => [
      {
        id: '55555555-5555-4555-8555-555555555555',
        label: tenantId === TENANT_B ? 'Morgan Rivera' : 'Avery Chen',
        email: tenantId === TENANT_B ? 'morgan@example.invalid' : 'avery@example.invalid',
        role: 'admin' as const,
        privateMetadata: 'must-not-be-serialized',
      },
    ]),
  }
}

async function buildApp(overrides: Partial<ReviewCenterAdvancedRoutesOptions> = {}) {
  const references = new ReviewCenterReferenceCodec('r'.repeat(32))
  const atomicUnits = overrides.atomicUnits ?? atomicApi()
  const atomicCoordinator =
    overrides.atomicCoordinator ??
    ({
      execute: vi.fn(
        async (_input: AtomicUnitGovernedActionInput): Promise<AtomicUnitGovernedActionResult> => ({
          schema: 'sara.atomic-unit-governed-action-result.v1',
          actionId: 'action-id',
          operationId: 'operation-id',
          action: 'confirm',
          state: 'completed',
          semantic: { status: 'applied', staleReadsBlocked: true, details: {} },
          canonicalUpdateProposal: null,
          exactRetry: false,
        })
      ),
      confirmAndExecute: vi.fn(),
    } satisfies NonNullable<ReviewCenterAdvancedRoutesOptions['atomicCoordinator']>)
  const governance = overrides.governance ?? governanceApi()
  const quality = overrides.quality ?? qualityApi()
  const reviewers = overrides.reviewerDirectory ?? reviewerDirectory()
  const app = Fastify({ routerOptions: { maxParamLength: 4_000 } })
  await app.register(reviewCenterAdvancedRoutes, {
    authPreHandler: testAuth,
    atomicUnits,
    atomicCoordinator,
    governance,
    quality,
    references,
    reviewerDirectory: reviewers,
  })
  return { app, atomicUnits, atomicCoordinator, governance, quality, reviewers, references }
}

describe('reviewCenterAdvancedRoutes', () => {
  it('enforces unauthenticated, member, tenant-admin, and platform-admin boundaries', async () => {
    const { app, governance } = await buildApp()

    const unauthenticated = await app.inject({ method: 'GET', url: '/api/review-center/quality' })
    const member = await app.inject({
      method: 'GET',
      url: '/api/review-center/quality',
      headers: headers('member'),
    })
    const tenantAdmin = await app.inject({
      method: 'GET',
      url: '/api/review-center/quality',
      headers: headers('tenant-admin'),
    })
    const tenantAdminGovernance = await app.inject({
      method: 'GET',
      url: '/api/admin/review-center/capabilities',
      headers: headers('tenant-admin'),
    })
    const platformAdmin = await app.inject({
      method: 'GET',
      url: '/api/admin/review-center/capabilities',
      headers: headers('platform-admin', TENANT_B),
    })

    expect(unauthenticated.statusCode).toBe(401)
    expect(member.statusCode).toBe(403)
    expect(tenantAdmin.statusCode).toBe(200)
    expect(tenantAdminGovernance.statusCode).toBe(403)
    expect(platformAdmin.statusCode).toBe(200)
    expect(governance.listCapabilities).toHaveBeenCalledWith({ tenantId: TENANT_A })
    expect(governance.listCapabilities).toHaveBeenCalledWith({ tenantId: TENANT_B })
    await app.close()
  })

  it('lists only resolved-tenant reviewer candidates for platform administrators and strips private fields', async () => {
    const { app, reviewers } = await buildApp()

    const tenantAdmin = await app.inject({
      method: 'GET',
      url: '/api/admin/review-center/reviewer-candidates',
      headers: headers('tenant-admin', TENANT_B),
    })
    const platformAdmin = await app.inject({
      method: 'GET',
      url: '/api/admin/review-center/reviewer-candidates',
      headers: headers('platform-admin', TENANT_B),
    })

    expect(tenantAdmin.statusCode).toBe(403)
    expect(platformAdmin.statusCode).toBe(200)
    expect(platformAdmin.json()).toEqual([
      {
        id: '55555555-5555-4555-8555-555555555555',
        label: 'Morgan Rivera',
        email: 'morgan@example.invalid',
        role: 'admin',
      },
    ])
    expect(platformAdmin.body).not.toContain('privateMetadata')
    expect(reviewers.list).toHaveBeenCalledWith({ tenantId: TENANT_B })
    await app.close()
  })

  it('uses the resolved tenant scope and rejects opaque references from another tenant or kind', async () => {
    const { app, governance, quality, references } = await buildApp()
    const tenantAReference = references.encode({
      tenantId: TENANT_A,
      kind: 'capability',
      values: [CAPABILITY_ID, CAPABILITY_VERSION],
    })
    const wrongKindReference = references.encode({
      tenantId: TENANT_B,
      kind: 'atomic_object',
      values: ['object-ref-internal-id'],
    })

    const tenantAdminWithHeader = await app.inject({
      method: 'GET',
      url: '/api/review-center/quality',
      headers: headers('tenant-admin', TENANT_B),
    })
    const crossTenant = await app.inject({
      method: 'GET',
      url: `/api/review-center/quality/${tenantAReference}`,
      headers: headers('platform-admin', TENANT_B),
    })
    const wrongKind = await app.inject({
      method: 'GET',
      url: `/api/review-center/quality/${wrongKindReference}`,
      headers: headers('platform-admin', TENANT_B),
    })

    expect(tenantAdminWithHeader.statusCode).toBe(200)
    expect(governance.listCapabilities).toHaveBeenCalledWith({ tenantId: TENANT_A })
    expect(crossTenant.statusCode).toBe(400)
    expect(wrongKind.statusCode).toBe(400)
    expect(quality.getDetailByIdentity).not.toHaveBeenCalled()
    await app.close()
  })

  it('presents Atomic Units with human labels and opaque action references', async () => {
    const { app, atomicUnits, references } = await buildApp()
    const objectReference = references.encode({
      tenantId: TENANT_A,
      kind: 'atomic_object',
      values: ['object-ref-internal-id'],
    })

    const list = await app.inject({
      method: 'GET',
      url: '/api/review-center/atomic-units',
      headers: headers('tenant-admin'),
    })
    const detail = await app.inject({
      method: 'GET',
      url: `/api/review-center/atomic-units/${objectReference}`,
      headers: headers('tenant-admin'),
    })

    expect(list.statusCode).toBe(200)
    expect(list.json()).toMatchObject({
      items: [{ name: 'Acme renewal', type: { label: 'Opportunity' } }],
    })
    expect(detail.statusCode).toBe(200)
    const body = detail.json()
    expect(body).toMatchObject({
      object: { name: 'Acme renewal', type: { label: 'Opportunity' } },
      assertions: [{ label: { label: 'Renewal date' } }, { label: { label: 'Stakeholder' } }],
      relationCandidates: [{ relation: { label: 'Belongs to' }, target: { name: 'Acme account' } }],
    })
    expect(body.assertions[0].actions[0].targetReference).not.toBe('unit-internal-id')
    expect(body.relationCandidates[0].actions[0].targetReference).not.toBe(
      'relation-candidate-internal-id'
    )
    expect(detail.body).not.toMatch(
      /object-ref-internal-id|object-id-internal-id|unit-internal-id|relation-candidate-internal-id/
    )
    expect(atomicUnits.present).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_A,
        actorUserId: MEMBER_ID,
        objectRefId: 'object-ref-internal-id',
      })
    )
    await app.close()
  })

  it('returns a clear conflict for unavailable actions and executes only the server-resolved input', async () => {
    const api = atomicApi()
    const resolved = resolvedActionInput()
    ;(api.resolveActionToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      input: resolved,
      expiresAt: '2026-07-15T10:15:00.000Z',
    })
    const { app, atomicCoordinator, references } = await buildApp({ atomicUnits: api })
    const targetReference = references.encode({
      tenantId: TENANT_A,
      kind: 'atomic_target',
      values: ['unit', 'unit-internal-id'],
    })

    const unavailable = await app.inject({
      method: 'POST',
      url: '/api/review-center/atomic-units/actions/preview',
      headers: headers('tenant-admin'),
      payload: { action: 'confirm', targetReference },
    })
    const confirmed = await app.inject({
      method: 'POST',
      url: '/api/review-center/atomic-units/actions/confirm',
      headers: headers('tenant-admin'),
      payload: { token: 'server-issued-action-token' },
    })

    expect(unavailable.statusCode).toBe(409)
    expect(unavailable.json()).toMatchObject({
      error: {
        code: 'AU7_ACTION_BLOCKED',
        message: 'A current policy decision is required before this action can be previewed.',
      },
    })
    expect(confirmed.statusCode).toBe(200)
    expect(api.resolveActionToken).toHaveBeenCalledWith({
      token: 'server-issued-action-token',
      tenantId: TENANT_A,
      actorUserId: MEMBER_ID,
    })
    expect(atomicCoordinator.execute).toHaveBeenCalledWith(resolved)
    await app.close()
  })

  it('keeps missing quality evidence visibly blocked while resolving raw capability identity server-side', async () => {
    const { app, quality, references } = await buildApp()
    const reference = references.encode({
      tenantId: TENANT_A,
      kind: 'capability',
      values: [CAPABILITY_ID, CAPABILITY_VERSION],
    })

    const list = await app.inject({
      method: 'GET',
      url: '/api/review-center/quality',
      headers: headers('tenant-admin'),
    })
    const detail = await app.inject({
      method: 'GET',
      url: `/api/review-center/quality/${reference}`,
      headers: headers('tenant-admin'),
    })

    expect(list.statusCode).toBe(200)
    expect(list.json()).toMatchObject({
      items: [{ label: 'Opportunity research v2026.07.15', status: { value: 'blocked' } }],
    })
    expect(detail.statusCode).toBe(200)
    expect(detail.json()).toMatchObject({
      status: { value: 'blocked' },
      missingEvidence: [{ label: 'Exact-version scorecard' }],
    })
    expect(detail.body).not.toContain(CAPABILITY_ID)
    expect(quality.getDetailByIdentity).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      capabilityId: CAPABILITY_ID,
      capabilityVersion: CAPABILITY_VERSION,
    })
    await app.close()
  })

  it('uses opaque capability references and preserves exact governance actor, tenant, revision, and reason', async () => {
    const { app, governance, references } = await buildApp()
    const reference = references.encode({
      tenantId: TENANT_B,
      kind: 'capability',
      values: [CAPABILITY_ID, CAPABILITY_VERSION],
    })
    const platformHeaders = headers('platform-admin', TENANT_B)

    const list = await app.inject({
      method: 'GET',
      url: '/api/admin/review-center/capabilities',
      headers: platformHeaders,
    })
    const detail = await app.inject({
      method: 'GET',
      url: `/api/admin/review-center/capabilities/${reference}`,
      headers: platformHeaders,
    })
    const blockedPreview = await app.inject({
      method: 'POST',
      url: `/api/admin/review-center/capabilities/${reference}/preview`,
      headers: platformHeaders,
      payload: { kind: 'emergency_disable' },
    })
    expect(list.statusCode).toBe(200)
    expect(list.body).not.toContain(CAPABILITY_ID)
    expect(detail.statusCode).toBe(200)
    expect(detail.body).not.toContain(CAPABILITY_ID)
    expect(blockedPreview.statusCode).toBe(200)
    expect(blockedPreview.json()).toMatchObject({
      token: '55555555-5555-4555-8555-555555555555',
      revision: 'c'.repeat(64),
      blockedEvidence: [{ label: 'Representative evidence is missing.' }],
    })
    expect(governance.confirm).not.toHaveBeenCalled()
    expect(governance.previewEmergencyDisable).toHaveBeenCalledWith({
      tenantId: TENANT_B,
      actorUserId: PLATFORM_ADMIN_ID,
      capabilityId: CAPABILITY_ID,
      capabilityVersion: CAPABILITY_VERSION,
    })
    const confirmation = await app.inject({
      method: 'POST',
      url: '/api/admin/review-center/capabilities/confirm',
      headers: platformHeaders,
      payload: {
        token: '55555555-5555-4555-8555-555555555555',
        revision: 'c'.repeat(64),
        reason: 'Disable until representative evidence is available.',
      },
    })
    expect(confirmation.statusCode).toBe(200)
    expect(governance.confirm).toHaveBeenCalledWith({
      tenantId: TENANT_B,
      actorUserId: PLATFORM_ADMIN_ID,
      previewId: '55555555-5555-4555-8555-555555555555',
      previewHash: 'c'.repeat(64),
      reason: 'Disable until representative evidence is available.',
    })
    await app.close()
  })

  it('fails closed for malformed or tampered references and confirmation input', async () => {
    const { app, governance, quality, references } = await buildApp()
    const validReference = references.encode({
      tenantId: TENANT_A,
      kind: 'capability',
      values: [CAPABILITY_ID, CAPABILITY_VERSION],
    })
    const tamperedIndex = validReference.length - 6
    const tamperedCharacter = validReference[tamperedIndex] === 'A' ? 'B' : 'A'
    const tamperedReference = `${validReference.slice(0, tamperedIndex)}${tamperedCharacter}${validReference.slice(tamperedIndex + 1)}`

    const tampered = await app.inject({
      method: 'GET',
      url: `/api/review-center/quality/${tamperedReference}`,
      headers: headers('tenant-admin'),
    })
    const malformedPreview = await app.inject({
      method: 'POST',
      url: '/api/admin/review-center/capabilities/confirm',
      headers: headers('platform-admin', TENANT_B),
      payload: { token: 'not-a-uuid', revision: 'not-a-hash', reason: '' },
    })
    const rawTarget = await app.inject({
      method: 'POST',
      url: '/api/review-center/atomic-units/actions/preview',
      headers: headers('tenant-admin'),
      payload: { action: 'confirm', targetReference: 'unit-internal-id' },
    })
    const incompleteCapabilityReference = references.encode({
      tenantId: TENANT_A,
      kind: 'capability',
      values: [CAPABILITY_ID],
    })
    const wrongArity = await app.inject({
      method: 'GET',
      url: `/api/review-center/quality/${incompleteCapabilityReference}`,
      headers: headers('tenant-admin'),
    })
    const missingTargetStage = await app.inject({
      method: 'POST',
      url: `/api/admin/review-center/capabilities/${validReference}/preview`,
      headers: headers('platform-admin', TENANT_A),
      payload: { kind: 'stage_change' },
    })

    expect(tampered.statusCode).toBe(400)
    expect(malformedPreview.statusCode).toBe(400)
    expect(rawTarget.statusCode).toBe(400)
    expect(wrongArity.statusCode).toBe(400)
    expect(missingTargetStage.statusCode).toBe(400)
    expect(quality.getDetailByIdentity).not.toHaveBeenCalled()
    expect(governance.confirm).not.toHaveBeenCalled()
    expect(governance.previewStageChange).not.toHaveBeenCalled()
    await app.close()
  })
})
