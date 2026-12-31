import { randomUUID } from 'node:crypto'

import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import {
  bytes,
  cleanupAtomicObjectContextFixture,
  emptyJsonArray,
  emptyJsonObject,
  hex,
  insertAtomicUnit,
  seedObjectRef,
} from './__tests__/atomicObjectContextIntegrationFixtures'
import {
  AtomicContextService,
  createAtomicContextService,
  type AtomicContextRepository,
  type AtomicContextViewReader,
} from './AtomicContextService'
import { TENANT_WORKSPACE_KEY, type AtomicObjectRef } from './AtomicUnitStore'
import type { AtomicUnitCurrentContextResult } from './AtomicUnitViewService'
import { createSemanticUnitRelationView } from './SemanticUnitRelationView'

/**
 * Derived relation reads and their wire mapping against real rows.
 *
 * The unit tests fake the repository, so the identifier shapes they exercise are the ones the test
 * chose. The wire contract drops any relation entry whose identifiers do not parse, which would
 * silently empty the section in production: the mapping test here therefore asserts zero
 * rejections against rows written through the live schema, not against invented ids.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAST = new Date('2026-07-01T10:00:00.000Z')
/**
 * Skips instead of failing when the isolated integration harness is absent: these suites need the
 * provisioned test database, and the runner is the only place that env exists.
 */
const integration =
  process.env.SARA_INTEGRATION_TESTS === '1' && process.env.SARA_TEST_ADMIN_DATABASE_URL
    ? describe.sequential
    : describe.skip

interface RelationFixture {
  readonly subject: AtomicObjectRef
  readonly subjectSourceHash: string
  readonly sourceObjectRefId: string
  readonly evidenceObjectRefId: string
  readonly targetObjectRefId: string
  readonly supersededUnitId: string
  readonly supersedingUnitId: string
}

integration('Semantic unit relation view over real canonical rows', () => {
  let db: Kysely<Database>
  let tenantId: string
  let fixture: RelationFixture

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
    fixture = await seedRelationFixture(db, tenantId)
  })

  afterEach(async () => {
    await cleanupAtomicObjectContextFixture(db, tenantId)
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('normalizes every derivable relation class from its canonical owner', async () => {
    const result = await createSemanticUnitRelationView(db).relations({
      tenantId,
      unitIds: [fixture.supersededUnitId, fixture.supersedingUnitId],
      objectRefId: fixture.subject.objectRefId,
    })

    expect(result.schema).toBe('sara.semantic-unit-relation-view-result.v1')
    expect(result.limitations).toEqual([])
    expect(result.coverage.state).toBe('complete')

    const classes = result.entries.map((entry) => entry.relationClass).sort()
    expect(classes).toEqual([
      'contradicts',
      'derived_from',
      'inferred_business_relation',
      'invalidated',
      'superseded_by',
      'supersedes',
      'supports',
    ])

    // Both directions come from the one transition row; the view stores no second edge.
    expect(result.entries.find((entry) => entry.relationClass === 'superseded_by')).toMatchObject({
      owner: 'transition',
      unitId: fixture.supersededUnitId,
      relatedUnitId: fixture.supersedingUnitId,
    })
    expect(result.entries.find((entry) => entry.relationClass === 'supersedes')).toMatchObject({
      owner: 'transition',
      unitId: fixture.supersedingUnitId,
      relatedUnitId: fixture.supersededUnitId,
    })
    expect(result.entries.find((entry) => entry.relationClass === 'invalidated')).toMatchObject({
      owner: 'transition',
      unitId: fixture.supersedingUnitId,
      relatedUnitId: null,
    })
    expect(result.entries.find((entry) => entry.relationClass === 'derived_from')).toMatchObject({
      owner: 'derivation_source',
      unitId: fixture.supersededUnitId,
      relatedObjectRefId: fixture.sourceObjectRefId,
      reasonCode: 'origin',
    })
    expect(result.entries.find((entry) => entry.relationClass === 'supports')).toMatchObject({
      owner: 'evidence',
      relatedObjectRefId: fixture.evidenceObjectRefId,
      reasonCode: 'supporting',
    })
    expect(result.entries.find((entry) => entry.relationClass === 'contradicts')).toMatchObject({
      owner: 'evidence',
      relatedObjectRefId: fixture.evidenceObjectRefId,
      reasonCode: 'contradicting',
    })
    expect(
      result.entries.find((entry) => entry.relationClass === 'inferred_business_relation')
    ).toMatchObject({
      owner: 'relation_candidate',
      unitId: null,
      relatedObjectRefId: fixture.targetObjectRefId,
    })
  })

  it('keeps contextual evidence and invalidated candidates out of the derived classes', async () => {
    await insertEvidence(db, {
      tenantId,
      unitId: fixture.supersededUnitId,
      evidenceObjectRefId: fixture.evidenceObjectRefId,
      evidenceRole: 'contextual',
    })
    await insertRelationCandidate(db, {
      tenantId,
      sourceObjectRefId: fixture.subject.objectRefId,
      targetObjectRefId: fixture.targetObjectRefId,
      invalidated: true,
    })

    const result = await createSemanticUnitRelationView(db).relations({
      tenantId,
      unitIds: [fixture.supersededUnitId, fixture.supersedingUnitId],
      objectRefId: fixture.subject.objectRefId,
    })

    expect(
      result.entries.filter((entry) => entry.relationClass === 'inferred_business_relation')
    ).toHaveLength(1)
    expect(result.entries.map((entry) => entry.reasonCode)).not.toContain('contextual')
  })

  it('scopes relation reads to the requesting tenant', async () => {
    const otherTenantId = id()
    await ensureTenant(db, otherTenantId)
    try {
      const result = await createSemanticUnitRelationView(db).relations({
        tenantId: otherTenantId,
        unitIds: [fixture.supersededUnitId, fixture.supersedingUnitId],
        objectRefId: fixture.subject.objectRefId,
      })

      expect(result.entries).toEqual([])
      expect(result.coverage).toMatchObject({ state: 'complete', scannedCount: 0 })
    } finally {
      await cleanupTenant(db, otherTenantId)
    }
  })

  it('maps every real row onto the v2 wire contract without a single rejection', async () => {
    const view = await createSemanticUnitRelationView(db).relations({
      tenantId,
      unitIds: [fixture.supersededUnitId, fixture.supersedingUnitId],
      objectRefId: fixture.subject.objectRefId,
    })
    const service = new AtomicContextService(
      stubView(fixture),
      stubRepository(fixture),
      () => new Date(),
      undefined,
      undefined,
      createSemanticUnitRelationView(db)
    )

    const response = await service.readV2({
      tenant_id: tenantId,
      user_id: randomUUID(),
      object_ref_id: fixture.subject.objectRefId,
      limit: 20,
    })

    expect(response?.relations).toBeDefined()
    // The mapper drops entries whose identifiers do not parse; real rows must lose none.
    expect(response?.relations?.entries).toHaveLength(view.entries.length)
    expect(response?.relations?.coverage.omitted_count).toBe(0)
    expect(response?.relations?.limitations).not.toContain('RELATIONS_CONTRACT_REJECTED')
    expect(response?.limitations).not.toContain('RELATIONS_CONTRACT_REJECTED')
    for (const entry of response?.relations?.entries ?? []) {
      if (entry.unit_id !== null) expect(entry.unit_id).toMatch(UUID_PATTERN)
      if (entry.related_unit_id !== null) expect(entry.related_unit_id).toMatch(UUID_PATTERN)
      if (entry.related_object_ref_id !== null) {
        expect(entry.related_object_ref_id).toMatch(UUID_PATTERN)
      }
      expect(Number.isNaN(Date.parse(entry.observed_at))).toBe(false)
    }

    const v1 = await service.read({
      tenant_id: tenantId,
      user_id: randomUUID(),
      object_ref_id: fixture.subject.objectRefId,
      limit: 20,
    })
    expect(v1).not.toHaveProperty('relations')
    expect(v1?.limitations).toContain('RELATIONS_NOT_INCLUDED_IN_V1')
  })

  it('carries completeness and relations through the production context service', async () => {
    const response = await createAtomicContextService(db).readV2({
      tenant_id: tenantId,
      user_id: randomUUID(),
      object_ref_id: fixture.subject.objectRefId,
      limit: 20,
    })

    expect(response?.schema).toBe('sara.atomic-context-result.v2')
    expect(response?.completeness).toBeDefined()
    expect(response?.completeness?.state).not.toBe('unavailable')
    expect(response?.relations).toBeDefined()
    expect(response?.relations?.limitations).not.toContain('RELATION_VIEW_UNAVAILABLE')
    // No current units are published for this subject, so the object-scoped inferred relation is
    // the one class the production wiring can still resolve.
    expect(response?.relations?.entries.map((entry) => entry.relation_class)).toContain(
      'inferred_business_relation'
    )
  })
})

function stubView(fixture: RelationFixture): AtomicContextViewReader {
  return {
    currentContext: async () => currentContextResult(fixture),
  }
}

function stubRepository(fixture: RelationFixture): AtomicContextRepository {
  return {
    resolveReadableSubject: async () => ({
      ref: fixture.subject,
      sourceHash: fixture.subjectSourceHash,
      sourceVersion: '1',
      updatedAt: PAST,
    }),
    readPreparedRequirements: async () => ({ records: [], totalCount: 0 }),
    readActorEmailSourceAccess: async ({ refs }) => ({
      activeMailboxCount: 1,
      readable: new Set(refs.map((ref) => `${ref.objectType}:${ref.objectId.toLowerCase()}`)),
    }),
  }
}

/**
 * Minimal published units so the service asks the relation view about the same unit set the
 * direct call uses. Only the unit identity is fixture data; every relation the assertions check
 * comes from the database.
 */
function currentContextResult(fixture: RelationFixture): AtomicUnitCurrentContextResult {
  const source = {
    object: {
      objectRefId: fixture.sourceObjectRefId,
      objectType: 'email_message' as const,
      objectId: 'relation-source',
    },
    sourceVersion: '1',
    sourceHash: hex(),
    addressHash: hex(),
    role: 'origin',
    policyVersion: 1,
    sensitivity: 'internal',
    observedAt: PAST,
    policySnapshot: { policy_version: 1 },
    noAiUsage: false,
  }
  const entry = (unitId: string, cardinalityKey: string) => {
    const unit = {
      id: unitId,
      tenantId: 'fixture',
      workspaceKey: TENANT_WORKSPACE_KEY,
      schemaVersion: 1,
      semanticFingerprint: hex(),
      canonicalMeaningHash: hex(),
      subject: fixture.subject,
      primaryScope: fixture.subject,
      unitType: 'observation',
      labelKey: 'initiative.integration_probe',
      labelSchemaVersion: 1,
      valueType: 'string',
      value: 'relation integration probe',
      qualifierSchemaVersion: 1,
      qualifiers: {},
      fingerprintContractVersion: 1,
      originKind: 'candidate',
      originRef: 'relation-integration',
      creationOperationId: randomUUID(),
      sensitivity: 'internal',
      retentionClass: 'object_bound',
      observedAt: PAST,
      createdAt: PAST,
    }
    const assessment = {
      id: randomUUID(),
      unitId: unit.id,
      tenantId: 'fixture',
      workspaceKey: TENANT_WORKSPACE_KEY,
      supportState: 'supported',
      confirmationState: 'system_confirmed',
      authorityClass: 'source_explicit',
      confidenceKind: 'deterministic',
      calibratedScore: 1,
      limitations: [],
      sourceSetHash: hex(),
      evidenceSetHash: hex(),
      authorityPolicyVersion: 'authority-v1',
      labelPolicyVersion: 'label-v1',
      assessorKind: 'deterministic_runtime',
      assessorVersion: 'v1',
      operationId: randomUUID(),
      createdAt: PAST,
    }
    return {
      head: {
        key: {
          tenantId: 'fixture',
          workspaceKey: TENANT_WORKSPACE_KEY,
          subject: fixture.subject,
          primaryScope: fixture.subject,
          labelKey: unit.labelKey,
          labelMajorVersion: 1,
          cardinalityKey,
          headKeyHash: hex(),
        },
        exposureState: 'active',
        headVersion: 1,
        winningOperationId: randomUUID(),
        updatedAt: PAST,
        currentUnitId: unit.id,
        currentAssessmentId: assessment.id,
      },
      unit,
      assessment,
      sources: [source],
      evidence: [],
      contestedAssertions: [],
      contestedUnits: [],
      contestedOmittedCount: 0,
    }
  }
  return {
    schema: 'sara.atomic-unit-view-result.v1',
    units: [
      entry(fixture.supersededUnitId, 'singleton-superseded'),
      entry(fixture.supersedingUnitId, 'singleton-superseding'),
    ],
    omittedCount: 0,
    continuationRef: undefined,
    unitSetHash: hex(),
    coverage: {
      state: 'complete',
      scannedHeadCount: 2,
      returnedHeadCount: 2,
      omittedHeadCount: 0,
      contestedAssertionOmittedCount: 0,
      sourcePolicyFilteredCount: 0,
      missingSourceCount: 0,
      lineageBoundExceededCount: 0,
      incompleteHeadCount: 0,
      invalidContradictionCount: 0,
      scanBoundReached: false,
    },
    freshness: {
      state: 'current',
      basis: 'current_source_policy_and_version',
      latestHeadUpdatedAt: PAST,
      oldestSourceObservedAt: PAST,
    },
    missingSourceState: 'none',
    limitations: [],
  } as AtomicUnitCurrentContextResult
}

async function seedRelationFixture(
  db: Kysely<Database>,
  tenantId: string
): Promise<RelationFixture> {
  const subject = await seedObjectRef(db, { tenantId })
  const source = await seedObjectRef(db, { tenantId, objectType: 'email_message' })
  const evidence = await seedObjectRef(db, { tenantId, objectType: 'document' })
  const target = await seedObjectRef(db, { tenantId, objectType: 'contact' })

  const supersededUnitId = await insertAtomicUnit(db, {
    tenantId,
    objectRefId: subject.objectRefId,
    observedAt: PAST,
  })
  const supersedingUnitId = await insertAtomicUnit(db, {
    tenantId,
    objectRefId: subject.objectRefId,
    observedAt: PAST,
  })

  await insertTransition(db, {
    tenantId,
    unitId: supersededUnitId,
    previousState: 'active',
    nextState: 'superseded',
    transitionType: 'superseded_by_unit',
    reasonCode: 'NEWER_ASSERTION_WON',
    supersedingUnitId,
  })
  await insertTransition(db, {
    tenantId,
    unitId: supersedingUnitId,
    previousState: 'active',
    nextState: 'invalidated',
    transitionType: 'source_invalidated',
    reasonCode: 'SOURCE_REMOVED',
    supersedingUnitId: null,
  })

  await db
    .insertInto('atomic_unit_derivation_source')
    .values({
      tenant_id: tenantId,
      unit_id: supersededUnitId,
      source_object_ref_id: source.objectRefId,
      source_version: '1',
      source_hash: bytes(),
      canonical_address_hash: bytes(),
      consumption_role: 'origin',
      observed_at: PAST,
      policy_snapshot_json: emptyJsonObject as never,
      sensitivity: 'internal',
      origin_operation_id: randomUUID(),
    })
    .execute()

  await insertEvidence(db, {
    tenantId,
    unitId: supersededUnitId,
    evidenceObjectRefId: evidence.objectRefId,
    evidenceRole: 'supporting',
  })
  await insertEvidence(db, {
    tenantId,
    unitId: supersededUnitId,
    evidenceObjectRefId: evidence.objectRefId,
    evidenceRole: 'contradicting',
  })

  await insertRelationCandidate(db, {
    tenantId,
    sourceObjectRefId: subject.objectRefId,
    targetObjectRefId: target.objectRefId,
    invalidated: false,
  })

  return {
    subject: {
      objectRefId: subject.objectRefId,
      objectType: 'initiative',
      objectId: `relation-subject-${subject.objectRefId}`,
    },
    subjectSourceHash: subject.sourceHash,
    sourceObjectRefId: source.objectRefId,
    evidenceObjectRefId: evidence.objectRefId,
    targetObjectRefId: target.objectRefId,
    supersededUnitId,
    supersedingUnitId,
  }
}

async function insertTransition(
  db: Kysely<Database>,
  input: {
    tenantId: string
    unitId: string
    previousState: 'active'
    nextState: 'superseded' | 'invalidated'
    transitionType: string
    reasonCode: string
    supersedingUnitId: string | null
  }
): Promise<void> {
  await db
    .insertInto('atomic_unit_transition')
    .values({
      tenant_id: input.tenantId,
      unit_id: input.unitId,
      unit_sequence: 1,
      previous_state: input.previousState,
      next_state: input.nextState,
      transition_type: input.transitionType,
      reason_code: input.reasonCode,
      actor_type: 'system',
      superseding_unit_id: input.supersedingUnitId,
      transition_operation_id: randomUUID(),
      effective_at: PAST,
    })
    .execute()
}

async function insertEvidence(
  db: Kysely<Database>,
  input: {
    tenantId: string
    unitId: string
    evidenceObjectRefId: string
    evidenceRole: 'supporting' | 'contradicting' | 'contextual' | 'independent_confirmation'
  }
): Promise<void> {
  await db
    .insertInto('atomic_unit_evidence')
    .values({
      tenant_id: input.tenantId,
      unit_id: input.unitId,
      evidence_object_ref_id: input.evidenceObjectRefId,
      source_version: '1',
      source_hash: bytes(),
      locator_type: 'whole_object',
      locator_json: emptyJsonObject as never,
      evidence_role: input.evidenceRole,
      visibility_scope: 'tenant',
      sensitivity: 'internal',
      trust_tier: 'source_explicit',
      observed_at: PAST,
      policy_snapshot_json: emptyJsonObject as never,
      canonical_address_hash: bytes(),
      origin_operation_id: randomUUID(),
    })
    .execute()
}

async function insertRelationCandidate(
  db: Kysely<Database>,
  input: {
    tenantId: string
    sourceObjectRefId: string
    targetObjectRefId: string
    invalidated: boolean
  }
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('prepared_object_relation_candidate')
    .values({
      id: randomUUID(),
      tenant_id: input.tenantId,
      source_object_ref_id: input.sourceObjectRefId,
      target_object_ref_id: input.targetObjectRefId,
      target_object_type: null,
      target_object_id: null,
      relation_type: 'works_with',
      relation_label: 'Works with',
      confidence_score: 0.9,
      candidate_status: 'candidate',
      candidate_source: 'sara_inferred',
      evidence: emptyJsonObject as never,
      promoted_relationship_id: null,
      target_label: null,
      verified_snippet_ids: [],
      conflict_flags: emptyJsonArray as never,
      reasoning_summary: null,
      schema_version: 'sara.identity-candidate.v1',
      resolution_tier: 'contextual_link',
      source_hash: hex(),
      idempotency_key: `au4-relation:${randomUUID()}`,
      policy_state: 'review_required',
      reviewed_by: null,
      reviewed_at: null,
      rejection_reason: null,
      supersedes_candidate_id: null,
      invalidated_at: input.invalidated ? now : null,
      expires_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute()
}
