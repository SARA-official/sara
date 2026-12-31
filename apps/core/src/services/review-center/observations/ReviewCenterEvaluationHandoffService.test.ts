import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import { hashRepresentativeEvidence } from '../../atomic-units/promotion/RepresentativeEvidenceContracts'
import { TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA } from '../../../toolbroker/rollout/ToolBrokerRepresentativeSuite'
import type { ReviewCenterRepository } from '../ReviewCenterRepository'
import type { ReviewCenterDecisionSigner } from '../ReviewCenterSigner'

const bridgeMocks = vi.hoisted(() => ({
  mapRepresentative: vi.fn(),
  mapM13: vi.fn(),
  parseM13Report: vi.fn(),
}))

vi.mock(
  '../../atomic-units/promotion/RepresentativeEvidenceAdjudicationV2',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../atomic-units/promotion/RepresentativeEvidenceAdjudicationV2')
      >()
    const identitySchema = { parse: vi.fn((value: unknown) => value) }
    return {
      ...actual,
      representativeBlindReviewPacketSchemaV2: identitySchema,
      representativeInternalPacketSchemaV2: identitySchema,
      signedRepresentativeDispositionSchemaV2: identitySchema,
    }
  }
)

vi.mock(
  '../../atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts')
      >()
    return {
      ...actual,
      representativeReviewPolicySchema: { parse: vi.fn((value: unknown) => value) },
    }
  }
)

vi.mock('../../../toolbroker/rollout/ToolBrokerRepresentativeSuite', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../toolbroker/rollout/ToolBrokerRepresentativeSuite')>()
  return { ...actual, parseToolBrokerRepresentativeSuiteReport: bridgeMocks.parseM13Report }
})

vi.mock('./EvaluationToReviewBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EvaluationToReviewBridge')>()
  return {
    ...actual,
    mapFinalizedRepresentativeV2Decisions: bridgeMocks.mapRepresentative,
    mapFinalizedToolBrokerM13Decisions: bridgeMocks.mapM13,
  }
})

import { ReviewCenterEvaluationHandoffService } from './ReviewCenterEvaluationHandoffService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const BATCH_ID = '22222222-2222-4222-8222-222222222222'
const HANDOFF_ID = '33333333-3333-4333-8333-333333333333'
const REVIEWER_ID = '44444444-4444-4444-8444-444444444444'
const SECOND_REVIEWER_ID = '55555555-5555-4555-8555-555555555555'
const ITEM_ID = '66666666-6666-4666-8666-666666666666'
const SECOND_ITEM_ID = '77777777-7777-4777-8777-777777777777'
const FORM_ID = '88888888-8888-4888-8888-888888888888'
const INTERNAL_ARTIFACT_ID = '99999999-9999-4999-8999-999999999999'
const REVIEWER_ARTIFACT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const POLICY_ARTIFACT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const KEY_ID = 'synthetic-reviewer-key-v1'
const NOW = new Date('2026-07-15T12:00:00.000Z')
const FINALIZED_AT = new Date('2026-07-15T11:00:00.000Z')
const SOURCE_ITEM_REF = '1'.repeat(64)
const SECOND_SOURCE_ITEM_REF = '2'.repeat(64)
const PACKET_HASH = '3'.repeat(64)
const REVIEWER_PACKET_HASH = '4'.repeat(64)
const FORM_HASH = '5'.repeat(64)
const OBSERVATION_HASH = '6'.repeat(64)

type HandoffStatus = 'pending' | 'processing' | 'materialized' | 'blocked' | 'error'
type SourceKind = 'au3_representative_v2' | 'tool_broker_m13_ambiguous_diffs'

interface SyntheticHandoffRow extends Record<string, unknown> {
  id: string
  tenant_id: string
  batch_id: string
  source_kind: SourceKind
  status: HandoffStatus
  attempt_count: number
  artifact_schema: string | null
  artifact_json: Record<string, unknown> | null
  artifact_hash: string | null
  last_error_code: string | null
  last_error_message: string | null
  updated_at: Date
  materialized_at: Date | null
}

interface SyntheticState {
  handoff: SyntheticHandoffRow | null
  batch: Record<string, unknown>
  decisions: Array<Record<string, unknown>>
  items: Array<Record<string, unknown>>
  observations: Array<Record<string, unknown>>
  artifacts: Array<Record<string, unknown>>
  events: Array<Record<string, unknown>>
}

type Filter = { column: string; operator: string; value: unknown }

class SyntheticQuery {
  private readonly filters: Filter[] = []
  private changes: Record<string, unknown> = {}

  constructor(
    private readonly owner: SyntheticDatabase,
    private readonly operation: 'select' | 'update',
    readonly table: string
  ) {}

  set(changes: Record<string, unknown>) {
    this.changes = changes
    return this
  }

  select() {
    return this
  }

  selectAll() {
    return this
  }

  returning() {
    return this
  }

  where(column: string, operator: string, value: unknown) {
    this.filters.push({ column, operator, value })
    return this
  }

  orderBy() {
    return this
  }

  async execute() {
    if (this.operation === 'update') {
      this.owner.update(this.table, this.filters, this.changes)
      return []
    }
    return this.owner.select(this.table, this.filters)
  }

  async executeTakeFirst() {
    if (this.operation === 'update') {
      return this.owner.update(this.table, this.filters, this.changes)
    }
    return this.owner.select(this.table, this.filters)[0]
  }

  async executeTakeFirstOrThrow() {
    const result = await this.executeTakeFirst()
    if (!result) throw new Error('Synthetic query unexpectedly matched no row.')
    return result
  }
}

class SyntheticInsert {
  private row: Record<string, unknown> | null = null

  constructor(
    private readonly owner: SyntheticDatabase,
    private readonly table: string
  ) {}

  values(row: Record<string, unknown>) {
    this.row = row
    return this
  }

  async execute() {
    if (!this.row) throw new Error('Synthetic insert requires values.')
    this.owner.insert(this.table, this.row)
    return []
  }
}

class SyntheticDatabase {
  auditInsertCount = 0
  failAuditFrom = Number.POSITIVE_INFINITY

  constructor(readonly state: SyntheticState) {}

  transaction() {
    return {
      execute: async <T>(callback: (trx: SyntheticDatabase) => Promise<T>): Promise<T> => {
        const handoff = this.state.handoff ? { ...this.state.handoff } : null
        const events = [...this.state.events]
        const auditInsertCount = this.auditInsertCount
        try {
          return await callback(this)
        } catch (error) {
          this.state.handoff = handoff
          this.state.events = events
          this.auditInsertCount = auditInsertCount
          throw error
        }
      },
    }
  }

  insertInto(table: string) {
    return new SyntheticInsert(this, table)
  }

  updateTable(table: string) {
    return new SyntheticQuery(this, 'update', table)
  }

  selectFrom(table: string) {
    return new SyntheticQuery(this, 'select', table)
  }

  insert(table: string, row: Record<string, unknown>): void {
    if (table !== 'review_event') throw new Error(`Unexpected synthetic insert table: ${table}`)
    this.auditInsertCount += 1
    if (this.auditInsertCount >= this.failAuditFrom) {
      throw new Error('Synthetic audit insert failed.')
    }
    this.state.events.push(row)
  }

  select(table: string, filters: readonly Filter[]): Array<Record<string, unknown>> {
    if (table === 'review_evaluation_handoff') {
      return this.state.handoff && matches(this.state.handoff, filters) ? [this.state.handoff] : []
    }
    if (table === 'review_batch') {
      return matches(this.state.batch, filters) ? [this.state.batch] : []
    }
    if (table === 'review_decision') {
      return this.state.decisions.filter((row) => matches(row, filters))
    }
    if (table === 'review_item') {
      return this.state.items.filter((row) => matches(row, filters))
    }
    if (table === 'review_observation_form') {
      return this.state.observations.filter((row) => matches(row, filters))
    }
    if (table === 'tool_broker_evaluation_artifact') {
      return this.state.artifacts.filter((row) => matches(row, filters))
    }
    throw new Error(`Unexpected synthetic select table: ${table}`)
  }

  update(
    table: string,
    filters: readonly Filter[],
    changes: Record<string, unknown>
  ): Record<string, unknown> | undefined {
    if (table !== 'review_evaluation_handoff') {
      throw new Error(`Unexpected synthetic update table: ${table}`)
    }
    const handoff = this.state.handoff
    if (!handoff || !matches(handoff, filters)) return undefined
    if (changes.status === 'processing') {
      handoff.attempt_count += 1
      const { attempt_count: ignored, ...claimChanges } = changes
      void ignored
      Object.assign(handoff, claimChanges)
    } else {
      Object.assign(handoff, changes)
    }
    return handoff
  }
}

function matches(row: Record<string, unknown>, filters: readonly Filter[]): boolean {
  return filters.every(({ column, operator, value }) => {
    const field = column.includes('.') ? column.slice(column.lastIndexOf('.') + 1) : column
    if (operator === '=') return row[field] === value
    if (operator === 'in') return Array.isArray(value) && value.includes(row[field])
    throw new Error(`Unexpected synthetic operator: ${operator}`)
  })
}

function artifactRow(input: {
  id: string
  payload: Record<string, unknown>
  schemaVersion: string
}): Record<string, unknown> {
  return {
    id: input.id,
    tenant_id: TENANT_ID,
    artifact_json: input.payload,
    artifact_hash: hashRepresentativeEvidence(input.payload),
    schema_version: input.schemaVersion,
    capability_id: 'synthetic.capability',
    capability_version: '0.0.0-test',
    created_at: new Date('2026-07-15T10:00:00.000Z'),
  }
}

function syntheticState(
  input: {
    sourceKind?: SourceKind
    handoffStatus?: HandoffStatus
    batchStatus?: 'open' | 'finalized'
    positiveDecision?: boolean
  } = {}
): SyntheticState {
  const sourceKind = input.sourceKind ?? 'au3_representative_v2'
  const reviewerPayload = { schema: 'synthetic.reviewer-packet.v1', fixture: true }
  const m13Payload = {
    schema: TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
    artifact_hash: '7'.repeat(64),
    synthetic: true,
  }
  return {
    handoff: {
      id: HANDOFF_ID,
      tenant_id: TENANT_ID,
      batch_id: BATCH_ID,
      source_kind: sourceKind,
      status: input.handoffStatus ?? 'pending',
      attempt_count: 0,
      artifact_schema: null,
      artifact_json: null,
      artifact_hash: null,
      last_error_code: null,
      last_error_message: null,
      updated_at: new Date('2026-07-15T11:30:00.000Z'),
      materialized_at: null,
    },
    batch: {
      id: BATCH_ID,
      tenant_id: TENANT_ID,
      source_kind: sourceKind,
      status: input.batchStatus ?? 'finalized',
      packet_source_ref: `tool-broker-artifact:${INTERNAL_ARTIFACT_ID}`,
      reviewer_packet_source_ref: `tool-broker-artifact:${REVIEWER_ARTIFACT_ID}`,
      policy_source_ref: `tool-broker-artifact:${POLICY_ARTIFACT_ID}`,
      packet_hash: PACKET_HASH,
      reviewer_packet_hash: REVIEWER_PACKET_HASH,
    },
    decisions: [
      {
        tenant_id: TENANT_ID,
        batch_id: BATCH_ID,
        item_id: ITEM_ID,
        source_hash: '8'.repeat(64),
        reviewer_user_id: REVIEWER_ID,
        human_decision: input.positiveDecision ? 'correct_as_shown' : 'incorrect',
        reason_code: 'synthetic_human_review',
        reviewer_packet_hash: REVIEWER_PACKET_HASH,
        finalized_at: FINALIZED_AT,
        decision_artifact_hash: '9'.repeat(64),
      },
    ],
    items: [
      {
        id: ITEM_ID,
        tenant_id: TENANT_ID,
        batch_id: BATCH_ID,
        source_item_ref: SOURCE_ITEM_REF,
      },
    ],
    observations: input.positiveDecision
      ? [
          {
            id: FORM_ID,
            tenant_id: TENANT_ID,
            batch_id: BATCH_ID,
            item_id: ITEM_ID,
            form_revision: 1,
            form_hash: FORM_HASH,
            observation_hash: OBSERVATION_HASH,
            form_schema: 'sara.synthetic-review-form.v1',
            lane: 'au3',
            source_item_ref: SOURCE_ITEM_REF,
            reviewer_packet_hash: REVIEWER_PACKET_HASH,
          },
        ]
      : [],
    artifacts:
      sourceKind === 'tool_broker_m13_ambiguous_diffs'
        ? [
            artifactRow({
              id: INTERNAL_ARTIFACT_ID,
              payload: m13Payload,
              schemaVersion: TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
            }),
          ]
        : [
            artifactRow({
              id: INTERNAL_ARTIFACT_ID,
              payload: { schema: 'synthetic.internal-packet.v1', fixture: true },
              schemaVersion: 'synthetic.internal-packet.v1',
            }),
            artifactRow({
              id: REVIEWER_ARTIFACT_ID,
              payload: reviewerPayload,
              schemaVersion: 'synthetic.reviewer-packet.v1',
            }),
            artifactRow({
              id: POLICY_ARTIFACT_ID,
              payload: { schema: 'synthetic.review-policy.v1', fixture: true },
              schemaVersion: 'synthetic.review-policy.v1',
            }),
          ],
    events: [],
  }
}

function repository(
  input: {
    activeKey?: boolean
    persistedSourceItemRef?: string
  } = {}
): ReviewCenterRepository {
  return {
    getActiveReviewerKey: vi.fn(async () =>
      input.activeKey === false
        ? null
        : {
            keyId: KEY_ID,
          }
    ),
    getObservationForm: vi.fn(async () => ({
      formRef: {
        formId: FORM_ID,
        formRevision: 1,
        formHash: FORM_HASH,
        observationHash: OBSERVATION_HASH,
        formSchema: 'sara.synthetic-review-form.v1',
        lane: 'au3',
        sourceItemRef: input.persistedSourceItemRef ?? SOURCE_ITEM_REF,
        reviewerPacketHash: REVIEWER_PACKET_HASH,
      },
      form: { schema: 'sara.synthetic-review-form.v1', synthetic: true },
      observation: { schema: 'sara.synthetic-observation.v1', synthetic: true },
    })),
  } as unknown as ReviewCenterRepository
}

function signer(): ReviewCenterDecisionSigner {
  return {
    sign: vi.fn(async () => ({
      keyEnvelopeId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      keyId: KEY_ID,
      publicKeyFingerprint: 'a'.repeat(64),
      signatureBase64: Buffer.from('synthetic-signature').toString('base64'),
    })),
  }
}

function service(
  state: SyntheticState,
  reviewRepository = repository(),
  decisionSigner = signer()
) {
  const database = new SyntheticDatabase(state)
  return {
    database,
    repository: reviewRepository,
    signer: decisionSigner,
    service: new ReviewCenterEvaluationHandoffService(
      reviewRepository,
      decisionSigner,
      database as unknown as Kysely<Database>,
      () => NOW
    ),
  }
}

beforeEach(() => {
  bridgeMocks.mapRepresentative.mockReset()
  bridgeMocks.mapM13.mockReset()
  bridgeMocks.parseM13Report.mockReset()

  bridgeMocks.mapRepresentative.mockImplementation(async (input) => {
    const formRef = input.decisions[0]?.observationFormRef
    if (formRef) {
      await input.observationFormResolver.resolve({
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        formRef,
        sourceBinding: {
          itemId: input.decisions[0].sourceItemRef,
          lane: 'au3',
          sourceHash: '8'.repeat(64),
          fixtureKey: 'synthetic-fixture',
          fixtureVersion: '0.0.0-test',
        },
      })
    }
    return {
      contract: {
        schema: 'sara.synthetic-representative-disposition.v1',
        signature: { algorithm: 'ed25519', key_id: input.signingKeyId },
      },
      canonicalPayload: 'synthetic-canonical-disposition-payload',
    }
  })
  bridgeMocks.mapM13.mockReturnValue([
    {
      reviewKey: 'synthetic-review-1',
      diffKey: SOURCE_ITEM_REF,
      disposition: 'rejected',
      synthetic: true,
    },
  ])
  bridgeMocks.parseM13Report.mockImplementation((value: unknown) => value)
})

describe('ReviewCenterEvaluationHandoffService', () => {
  it('materializes a signed AU3 handoff from its source-bound persisted observation form', async () => {
    const state = syntheticState({ positiveDecision: true })
    const reviewRepository = repository()
    const decisionSigner = signer()
    const subject = service(state, reviewRepository, decisionSigner)

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'materialized' })

    expect(reviewRepository.getObservationForm).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      formId: FORM_ID,
    })
    expect(bridgeMocks.mapRepresentative).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        workspaceId: TENANT_ID,
        signingKeyId: KEY_ID,
        decisions: [
          expect.objectContaining({
            sourceItemRef: SOURCE_ITEM_REF,
            revisionHash: REVIEWER_PACKET_HASH,
            disposition: 'correct_as_shown',
            observationFormRef: expect.objectContaining({
              formId: FORM_ID,
              sourceItemRef: SOURCE_ITEM_REF,
              lane: 'au3',
            }),
          }),
        ],
      })
    )
    expect(decisionSigner.sign).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      reviewerUserId: REVIEWER_ID,
      canonicalPayload: 'synthetic-canonical-disposition-payload',
    })
    expect(state.handoff).toMatchObject({
      status: 'materialized',
      attempt_count: 1,
      artifact_schema: 'sara.review-center.evaluation-handoff.v1',
      last_error_code: null,
      materialized_at: NOW,
    })
    expect(state.handoff?.artifact_json).toMatchObject({
      schema: 'sara.review-center.evaluation-handoff.v1',
      sourceKind: 'au3_representative_v2',
      sourceBatchId: BATCH_ID,
      decisionArtifactHashes: ['9'.repeat(64)],
      materializedArtifact: {
        signature: {
          algorithm: 'ed25519',
          key_id: KEY_ID,
          value_base64: Buffer.from('synthetic-signature').toString('base64'),
        },
      },
    })
    expect(state.handoff?.artifact_hash).toBe(
      hashRepresentativeEvidence(state.handoff?.artifact_json)
    )

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'materialized' })
    expect(state.handoff?.attempt_count).toBe(1)
    expect(bridgeMocks.mapRepresentative).toHaveBeenCalledTimes(1)
    expect(decisionSigner.sign).toHaveBeenCalledTimes(1)
  })

  it('materializes the M13 review overlay without invoking the AU3 signer', async () => {
    const state = syntheticState({ sourceKind: 'tool_broker_m13_ambiguous_diffs' })
    const decisionSigner = signer()
    const subject = service(state, repository(), decisionSigner)

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'materialized' })

    expect(bridgeMocks.parseM13Report).toHaveBeenCalledOnce()
    expect(bridgeMocks.mapM13).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        workspaceId: TENANT_ID,
        reviewerRef: `reviewer:${hashRepresentativeEvidence(REVIEWER_ID)}`,
        decisions: [expect.objectContaining({ sourceItemRef: SOURCE_ITEM_REF })],
      })
    )
    expect(decisionSigner.sign).not.toHaveBeenCalled()
    expect(state.handoff?.artifact_json).toMatchObject({
      sourceKind: 'tool_broker_m13_ambiguous_diffs',
      materializedArtifact: {
        schema: 'sara.review-center.tool-broker-m13-review-overlay.v1',
        reviews: [{ reviewKey: 'synthetic-review-1', synthetic: true }],
      },
    })
  })

  it('persists platform claim and terminal evidence with the exact handoff mutations', async () => {
    const state = syntheticState({ sourceKind: 'tool_broker_m13_ambiguous_diffs' })
    const subject = service(state)
    const platformAudit = {
      actorUserId: REVIEWER_ID,
      targetTenantId: TENANT_ID,
      requestId: 'platform-handoff-request-1',
      reason: 'Retry the incomplete canonical handoff.',
      operation: 'review_center.evaluation_handoffs.process' as const,
    }

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID, platformAudit })
    ).resolves.toEqual({ status: 'materialized' })

    expect(state.events).toHaveLength(2)
    expect(state.events.map((event) => event.event_type)).toEqual([
      'platform_review_handoff_claimed',
      'platform_review_handoff_materialized',
    ])
    expect(state.events[1]?.event_json).toMatchObject({
      schema: 'sara.review-center.platform-tenant-mutation.v1',
      actor_kind: 'platform_admin',
      target_tenant_id: TENANT_ID,
      operation: 'review_center.evaluation_handoffs.process',
      request_id: 'platform-handoff-request-1',
      reason: 'Retry the incomplete canonical handoff.',
      result: { status: 'succeeded', transition: 'processing->materialized' },
    })
  })

  it('rolls back a platform claim when its audit event cannot be inserted', async () => {
    const state = syntheticState({ sourceKind: 'tool_broker_m13_ambiguous_diffs' })
    const subject = service(state)
    subject.database.failAuditFrom = 1

    await expect(
      subject.service.processBatch({
        tenantId: TENANT_ID,
        batchId: BATCH_ID,
        platformAudit: {
          actorUserId: REVIEWER_ID,
          targetTenantId: TENANT_ID,
          requestId: 'platform-handoff-request-rollback',
          reason: 'Prove claim and audit atomicity.',
          operation: 'review_center.evaluation_handoffs.process',
        },
      })
    ).rejects.toThrow('Synthetic audit insert failed.')

    expect(state.handoff).toMatchObject({ status: 'pending', attempt_count: 0 })
    expect(state.events).toEqual([])
  })

  it('rolls back terminal materialization when terminal audit insertion fails', async () => {
    const state = syntheticState({ sourceKind: 'tool_broker_m13_ambiguous_diffs' })
    const subject = service(state)
    subject.database.failAuditFrom = 2

    await expect(
      subject.service.processBatch({
        tenantId: TENANT_ID,
        batchId: BATCH_ID,
        platformAudit: {
          actorUserId: REVIEWER_ID,
          targetTenantId: TENANT_ID,
          requestId: 'platform-handoff-terminal-rollback',
          reason: 'Prove terminal state and audit atomicity.',
          operation: 'review_center.evaluation_handoffs.process',
        },
      })
    ).rejects.toThrow('Synthetic audit insert failed.')

    expect(state.handoff).toMatchObject({
      status: 'processing',
      attempt_count: 1,
      artifact_json: null,
      materialized_at: null,
    })
    expect(state.events.map((event) => event.event_type)).toEqual([
      'platform_review_handoff_claimed',
    ])
  })

  it('keeps a blocked handoff terminal when the final reviewer has no active key', async () => {
    const state = syntheticState()
    const reviewRepository = repository({ activeKey: false })
    const subject = service(state, reviewRepository)

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'blocked' })
    expect(state.handoff).toMatchObject({
      status: 'blocked',
      attempt_count: 1,
      last_error_code: 'REVIEWER_KEY_UNAVAILABLE',
    })

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'blocked' })
    expect(state.handoff?.attempt_count).toBe(1)
    expect(reviewRepository.getActiveReviewerKey).toHaveBeenCalledTimes(1)
    expect(bridgeMocks.mapRepresentative).not.toHaveBeenCalled()
  })

  it('blocks a batch whose immutable decisions have multiple reviewers', async () => {
    const state = syntheticState()
    state.items.push({
      id: SECOND_ITEM_ID,
      tenant_id: TENANT_ID,
      batch_id: BATCH_ID,
      source_item_ref: SECOND_SOURCE_ITEM_REF,
    })
    state.decisions.push({
      ...state.decisions[0],
      item_id: SECOND_ITEM_ID,
      reviewer_user_id: SECOND_REVIEWER_ID,
      decision_artifact_hash: 'a'.repeat(64),
    })
    const reviewRepository = repository()
    const subject = service(state, reviewRepository)

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'blocked' })
    expect(state.handoff).toMatchObject({
      status: 'blocked',
      last_error_code: 'REVIEW_BATCH_REVIEWER_MISMATCH',
    })
    expect(reviewRepository.getActiveReviewerKey).not.toHaveBeenCalled()
    expect(bridgeMocks.mapRepresentative).not.toHaveBeenCalled()
  })

  it('persists a retryable error and successfully reclaims it after finalization', async () => {
    const state = syntheticState({ batchStatus: 'open' })
    const subject = service(state)

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'error' })
    expect(state.handoff).toMatchObject({
      status: 'error',
      attempt_count: 1,
      last_error_code: 'REVIEW_BATCH_NOT_FINALIZED',
    })
    expect(bridgeMocks.mapRepresentative).not.toHaveBeenCalled()

    state.batch.status = 'finalized'
    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'materialized' })
    expect(state.handoff).toMatchObject({
      status: 'materialized',
      attempt_count: 2,
      last_error_code: null,
      last_error_message: null,
    })
    expect(bridgeMocks.mapRepresentative).toHaveBeenCalledOnce()
  })

  it('rejects a substituted persisted form outside the immutable source-item binding', async () => {
    const state = syntheticState({ positiveDecision: true })
    const reviewRepository = repository({ persistedSourceItemRef: SECOND_SOURCE_ITEM_REF })
    const decisionSigner = signer()
    const subject = service(state, reviewRepository, decisionSigner)

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'error' })
    expect(state.handoff).toMatchObject({
      status: 'error',
      last_error_code: 'TAMPERED_SOURCE',
      last_error_message:
        'The finalized reviewer observation form is missing or outside its source binding.',
    })
    expect(decisionSigner.sign).not.toHaveBeenCalled()
  })

  it('rejects a source artifact whose persisted payload no longer matches its hash', async () => {
    const state = syntheticState()
    state.artifacts[0].artifact_json = {
      ...(state.artifacts[0].artifact_json as Record<string, unknown>),
      tamperedAfterHashing: true,
    }
    const decisionSigner = signer()
    const subject = service(state, repository(), decisionSigner)

    await expect(
      subject.service.processBatch({ tenantId: TENANT_ID, batchId: BATCH_ID })
    ).resolves.toEqual({ status: 'error' })
    expect(state.handoff).toMatchObject({
      status: 'error',
      attempt_count: 1,
      last_error_code: 'TAMPERED_SOURCE',
      artifact_json: null,
      artifact_hash: null,
    })
    expect(bridgeMocks.mapRepresentative).not.toHaveBeenCalled()
    expect(decisionSigner.sign).not.toHaveBeenCalled()
  })
})
