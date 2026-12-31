import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import type {
  AtomicContextReader,
  AtomicContextResponse,
} from '../../atomic-units/AtomicContextService'
import {
  ATOMIC_UNIT_GOVERNED_ACTIONS,
  type AtomicUnitGovernedActionInput,
} from '../../atomic-units/AtomicUnitGovernedActionCoordinator'
import {
  AtomicUnitAu7GovernanceError,
  requireAtomicUnitAu7Decision,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
} from '../../atomic-units/AtomicUnitAu7Governance'
import { canonicalJson, stableHash } from '../../atomic-units/AtomicUnitStore'
import type { AtomicUnitReviewActionTokenStore } from './AtomicUnitReviewActionTokenStore'
import type {
  AtomicUnitReviewActionSnapshot,
  AtomicUnitReviewObjectRecord,
  AtomicUnitReviewRelationCandidateRecord,
  AtomicUnitReviewRepository,
  AtomicUnitReviewTransitionRecord,
} from './AtomicUnitReviewRepository'
import {
  ATOMIC_UNIT_REVIEW_ACTION_PREVIEW_SCHEMA,
  ATOMIC_UNIT_REVIEW_PRESENTATION_SCHEMA,
  ATOMIC_UNIT_REVIEW_SEARCH_SCHEMA,
  type AtomicUnitReviewAction,
  type AtomicUnitReviewAllowedAction,
  type AtomicUnitReviewAssertion,
  type AtomicUnitReviewAssertionValue,
  type AtomicUnitReviewCenterAtomicUnitsApi,
  type AtomicUnitReviewContradiction,
  type AtomicUnitReviewEvidence,
  type AtomicUnitReviewFreshness,
  type AtomicUnitReviewObjectSummary,
  type AtomicUnitReviewPrepareActionInput,
  type AtomicUnitReviewPrepareActionResult,
  type AtomicUnitReviewPresentation,
  type AtomicUnitReviewPresentationInput,
  type AtomicUnitReviewRelationCandidate,
  type AtomicUnitReviewResolvedAction,
  type AtomicUnitReviewSearchInput,
  type AtomicUnitReviewSearchResult,
  type AtomicUnitReviewSupport,
  type AtomicUnitReviewTransition,
  type HumanLabel,
} from './contracts'

const DEFAULT_PAGE_LIMIT = 25
const MAX_PAGE_LIMIT = 50
const DEFAULT_TOKEN_TTL_SECONDS = 300
const MAX_LIMITATIONS = 50
const MAX_EVIDENCE = 100
const MAX_ACTION_PREPARATION_TEXT = 4_000
const ACTION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

const searchInputSchema = z
  .object({
    tenantId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    query: z.string().trim().max(160),
    cursor: z.string().trim().min(1).max(1_000).optional(),
    limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
  })
  .strict()

const presentationInputSchema = z
  .object({
    tenantId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    objectRefId: z.string().uuid(),
    cursor: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .optional(),
    limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
  })
  .strict()

const actionTargetSchema = z
  .object({
    kind: z.enum(['unit', 'relation_candidate']),
    technical: z.object({ targetId: z.string().uuid() }).strict(),
  })
  .strict()

const prepareActionInputSchema = z
  .object({
    tenantId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    action: z.enum(ATOMIC_UNIT_GOVERNED_ACTIONS),
    target: actionTargetSchema,
    correctionText: z.string().trim().min(1).max(MAX_ACTION_PREPARATION_TEXT).nullable().optional(),
    proposedScope: z
      .record(z.string().trim().min(1).max(80), z.string().trim().min(1).max(240))
      .refine((value) => Object.keys(value).length <= 16, 'Proposed scope is too large.')
      .nullable()
      .optional(),
  })
  .strict()

const actionScopeSchema = z
  .object({
    tenantId: z.string().uuid(),
    consumerId: z.string().min(1).max(160),
    objectFamily: z.string().min(1).max(160),
    profileId: z.string().min(1).max(160),
    labelKey: z.string().min(1).max(200),
    sourceClass: z.string().min(1).max(160),
    capabilityId: z.string().min(1).max(160),
    capabilityVersion: z.string().min(1).max(80),
  })
  .strict()

const governedInputSchema = z
  .object({
    action: z.enum(ATOMIC_UNIT_GOVERNED_ACTIONS),
    scope: actionScopeSchema,
    tenantId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    targetKind: z.enum(['candidate', 'unit', 'legacy_family']),
    targetId: z.string().uuid(),
    requestId: z.string().min(1).max(200),
    reasonCode: z.string().regex(/^[A-Z0-9_]{1,80}$/),
    expectedRevision: z.number().int().nonnegative().nullable(),
    expectedPolicyRevision: z.string().min(1).max(200).nullable(),
    expectedHeadVersions: z.record(z.string().regex(/^[a-f0-9]{64}$/), z.number().int().positive()),
    correctionText: z.string().max(MAX_ACTION_PREPARATION_TEXT).nullable(),
    proposedScope: z.record(z.string(), z.string()).nullable(),
    canonicalUpdate: z.null(),
  })
  .strict()

const decisionSchema = z
  .object({
    schema: z.literal('sara.atomic-unit-au7-decision.v1'),
    scope: actionScopeSchema,
    stage: z.enum(['disabled', 'shadow', 'canary', 'default']),
    enabled: z.boolean(),
    decisionId: z.string().uuid().nullable(),
    decisionRevision: z.string().min(1).nullable(),
    evidenceHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    allowedOperations: z.array(
      z.enum(['durable_memory', 'relation_candidate', 'governed_update', 'logical_retirement'])
    ),
    decidedBy: z.enum(['operator', 'policy']),
  })
  .strict()

const tokenRecordSchema = z
  .object({
    schema: z.literal('sara.review-center.atomic-unit-action-token.v1'),
    tenantId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    actionInput: governedInputSchema,
    policyDecision: decisionSchema,
    bindingHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()

type AtomicAssertion = AtomicContextResponse['units'][number]['assertion']
type AtomicHead = AtomicContextResponse['units'][number]['head']

export class AtomicUnitReviewActionTokenError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: 401 | 403 | 409
  ) {
    super(message)
    this.name = 'AtomicUnitReviewActionTokenError'
  }
}

export class AtomicUnitReviewService implements AtomicUnitReviewCenterAtomicUnitsApi {
  constructor(
    private readonly context: AtomicContextReader,
    private readonly repository: AtomicUnitReviewRepository,
    private readonly governance: AtomicUnitAu7GovernanceGate,
    private readonly tokens: AtomicUnitReviewActionTokenStore,
    private readonly now: () => Date = () => new Date(),
    private readonly tokenTtlSeconds = DEFAULT_TOKEN_TTL_SECONDS
  ) {
    if (!Number.isSafeInteger(tokenTtlSeconds) || tokenTtlSeconds < 30 || tokenTtlSeconds > 600) {
      throw new RangeError(
        'Atomic Unit review action token TTL must be between 30 and 600 seconds.'
      )
    }
  }

  async search(input: AtomicUnitReviewSearchInput): Promise<AtomicUnitReviewSearchResult> {
    const parsed = searchInputSchema.parse(input)
    const limit = parsed.limit ?? DEFAULT_PAGE_LIMIT
    const offset = parsed.cursor
      ? decodeSearchCursor(parsed.cursor, parsed.tenantId, parsed.query)
      : 0
    const page = await this.repository.searchObjects({
      tenantId: parsed.tenantId,
      query: parsed.query,
      offset,
      limit,
    })
    return {
      schema: ATOMIC_UNIT_REVIEW_SEARCH_SCHEMA,
      query: parsed.query,
      items: page.items.map(objectSummary),
      page: {
        nextCursor: page.hasMore
          ? encodeSearchCursor(offset + page.items.length, parsed.tenantId, parsed.query)
          : null,
        limit,
      },
      limitations: [],
    }
  }

  async present(
    input: AtomicUnitReviewPresentationInput
  ): Promise<AtomicUnitReviewPresentation | null> {
    const parsed = presentationInputSchema.parse(input)
    const limit = parsed.limit ?? DEFAULT_PAGE_LIMIT
    const [object, context, relations] = await Promise.all([
      this.repository.getObject({
        tenantId: parsed.tenantId,
        objectRefId: parsed.objectRefId,
      }),
      this.context.read({
        tenant_id: parsed.tenantId,
        user_id: parsed.actorUserId,
        object_ref_id: parsed.objectRefId,
        profile: 'current',
        limit,
        after: parsed.cursor,
      }),
      this.repository.listRelationCandidates({
        tenantId: parsed.tenantId,
        objectRefId: parsed.objectRefId,
      }),
    ])
    if (!object || !context) return null

    const unitIds = [
      ...context.units.map((entry) => entry.assertion.unit_id),
      ...context.contradictions.flatMap((group) =>
        group.assertions.map((assertion) => assertion.unit_id)
      ),
    ]
    const referencedObjectIds = collectReferencedObjectIds(context, relations.items)
    const [labels, transitionMap] = await Promise.all([
      this.repository.getObjectLabels({
        tenantId: parsed.tenantId,
        objectRefIds: referencedObjectIds,
      }),
      this.repository.listUnitTransitions({ tenantId: parsed.tenantId, unitIds }),
    ])

    const assertions: AtomicUnitReviewAssertion[] = []
    for (const entry of context.units) {
      assertions.push(
        await this.presentCurrentAssertion(
          parsed.tenantId,
          entry.head,
          entry.assertion,
          transitionMap.get(entry.assertion.unit_id) ?? [],
          labels,
          context.freshness.state
        )
      )
    }
    for (const group of context.contradictions) {
      assertions.push(
        presentContradictionGroup(group, transitionMap, labels, context.freshness.state, this.now())
      )
    }

    const relationCandidates: AtomicUnitReviewRelationCandidate[] = []
    for (const relation of relations.items) {
      relationCandidates.push(
        await this.presentRelationCandidate(parsed.tenantId, relation, labels)
      )
    }
    const limitations = boundedUnique([
      ...context.limitations.map(humanize),
      ...(relations.omittedCount > 0
        ? [`${relations.omittedCount} additional relation candidates were omitted.`]
        : []),
    ])
    const supportStates = context.units.map((entry) => entry.assertion.assessment.support_state)
    const state = context.contradictions.length > 0 ? 'contested' : context.status
    const visibility = object.visibilityScope

    return {
      schema: ATOMIC_UNIT_REVIEW_PRESENTATION_SCHEMA,
      object: {
        ...objectSummary(object),
        assertionCount: assertions.length,
        freshness: label(context.freshness.state),
      },
      state: label(state),
      support: label(summarySupport(supportStates, context.contradictions.length)),
      freshness: label(context.freshness.state),
      assertions,
      relationCandidates,
      coverage: {
        state: label(context.coverage.status),
        returnedAssertions: assertions.length,
        omittedCount: context.omitted_count + relations.omittedCount,
        nextCursor: context.continuation_ref,
      },
      visibility: label(visibility),
      limitations,
    }
  }

  async prepareAction(
    input: AtomicUnitReviewPrepareActionInput
  ): Promise<AtomicUnitReviewPrepareActionResult> {
    const parsed = prepareActionInputSchema.parse(input)
    const shapeError = validateActionShape(parsed)
    if (shapeError) return unavailableAction(shapeError.code, shapeError.reason)

    const resolved =
      parsed.target.kind === 'unit'
        ? await this.repository.resolveUnitAction({
            tenantId: parsed.tenantId,
            unitId: parsed.target.technical.targetId,
          })
        : await this.repository.resolveRelationAction({
            tenantId: parsed.tenantId,
            candidateId: parsed.target.technical.targetId,
          })
    if (!resolved.available) return unavailableAction(resolved.code, resolved.reason)

    const decision = await this.resolveGovernance(resolved.snapshot)
    if (!decision.available) return unavailableAction(decision.code, decision.reason)

    const actionInput = governedInput(parsed, resolved.snapshot)
    const issuedAt = this.now()
    const expiresAt = new Date(issuedAt.getTime() + this.tokenTtlSeconds * 1_000)
    const binding = {
      tenantId: parsed.tenantId,
      actorUserId: parsed.actorUserId,
      actionInput,
      policyDecision: decision.decision,
      expiresAt: expiresAt.toISOString(),
    }
    const record = {
      schema: 'sara.review-center.atomic-unit-action-token.v1' as const,
      ...binding,
      issuedAt: issuedAt.toISOString(),
      bindingHash: stableHash('review-center-atomic-unit-action-token-v1', binding),
    }
    const serialized = JSON.stringify(tokenRecordSchema.parse(record))
    const actionToken = await this.tokens.issue(serialized, this.tokenTtlSeconds)
    return {
      schema: ATOMIC_UNIT_REVIEW_ACTION_PREVIEW_SCHEMA,
      status: 'prepared',
      actionToken,
      expiresAt: expiresAt.toISOString(),
      preview: {
        action: label(parsed.action),
        target: {
          name: bounded(resolved.snapshot.targetName, 240),
          type: label(parsed.target.kind),
          state: label(resolved.snapshot.targetState),
        },
        effect: actionEffect(parsed.action),
        confirmationRequired: true,
        policy: {
          status: { value: 'allowed', label: 'Allowed by current policy' },
          stage: label(decision.decision.stage),
        },
        warnings: actionWarnings(parsed.action),
        // This field is reserved for facts that make confirmation unavailable.
        // Informational CoreEngine boundaries belong in warnings so a permitted
        // governed action remains confirmable through its canonical owner.
        limitations: [],
        technical: {
          targetId: resolved.snapshot.targetId,
          targetRevision: resolved.snapshot.expectedRevision,
          policyDecisionId: decision.decision.decisionId!,
          policyDecisionRevision: decision.decision.decisionRevision!,
          policyEvidenceHash: decision.decision.evidenceHash!,
          expectedPolicyRevision: resolved.snapshot.expectedPolicyRevision,
          expectedHeadVersions: resolved.snapshot.expectedHeadVersions,
        },
      },
    }
  }

  async resolveActionToken(input: {
    readonly token: string
    readonly tenantId: string
    readonly actorUserId: string
  }): Promise<AtomicUnitReviewResolvedAction> {
    const scope = z
      .object({
        token: z.string().regex(ACTION_TOKEN_PATTERN),
        tenantId: z.string().uuid(),
        actorUserId: z.string().uuid(),
      })
      .strict()
      .parse(input)
    const serialized = await this.tokens.read(scope.token)
    if (!serialized)
      throw tokenError('ACTION_TOKEN_INVALID', 'The action token is invalid or expired.', 401)
    let record: z.infer<typeof tokenRecordSchema>
    try {
      record = tokenRecordSchema.parse(JSON.parse(serialized))
    } catch {
      await this.tokens.revoke(scope.token)
      throw tokenError('ACTION_TOKEN_INVALID', 'The action token is invalid or expired.', 401)
    }
    const binding = {
      tenantId: record.tenantId,
      actorUserId: record.actorUserId,
      actionInput: record.actionInput,
      policyDecision: record.policyDecision,
      expiresAt: record.expiresAt,
    }
    if (
      stableHash('review-center-atomic-unit-action-token-v1', binding) !== record.bindingHash ||
      new Date(record.expiresAt).getTime() <= this.now().getTime()
    ) {
      await this.tokens.revoke(scope.token)
      throw tokenError('ACTION_TOKEN_INVALID', 'The action token is invalid or expired.', 401)
    }
    if (
      record.tenantId !== scope.tenantId ||
      record.actorUserId !== scope.actorUserId ||
      record.actionInput.tenantId !== scope.tenantId ||
      record.actionInput.scope.tenantId !== scope.tenantId
    ) {
      throw tokenError(
        'ACTION_TOKEN_SCOPE_MISMATCH',
        'The action token does not belong to this authenticated tenant and reviewer.',
        403
      )
    }
    let currentDecision: AtomicUnitAu7Decision
    try {
      currentDecision = await requireAtomicUnitAu7Decision({
        gate: this.governance,
        scope: record.actionInput.scope,
        operation: 'governed_update',
        minimumStage: 'canary',
      })
    } catch {
      await this.tokens.revoke(scope.token)
      throw tokenError(
        'ACTION_TOKEN_POLICY_CHANGED',
        'The governing policy changed after preview. Prepare the action again.',
        409
      )
    }
    if (canonicalJson(currentDecision) !== canonicalJson(record.policyDecision)) {
      await this.tokens.revoke(scope.token)
      throw tokenError(
        'ACTION_TOKEN_POLICY_CHANGED',
        'The governing policy changed after preview. Prepare the action again.',
        409
      )
    }
    return { input: record.actionInput, expiresAt: record.expiresAt }
  }

  private async presentCurrentAssertion(
    tenantId: string,
    head: AtomicHead,
    assertion: AtomicAssertion,
    transitions: readonly AtomicUnitReviewTransitionRecord[],
    labels: ReadonlyMap<string, AtomicUnitReviewObjectRecord>,
    contextFreshness: AtomicContextResponse['freshness']['state']
  ): Promise<AtomicUnitReviewAssertion> {
    return {
      label: { value: assertion.label_key, label: humanize(assertion.label_key) },
      state: label(head.exposure_state),
      assertion: assertionValue(assertion, labels),
      support: support(assertion),
      freshness: freshness(assertion, head, contextFreshness, this.now()),
      evidence: assertion.lineage.evidence_refs
        .slice(0, MAX_EVIDENCE)
        .map((evidence) => presentEvidence(evidence, labels)),
      contradictions: [],
      transitions: transitions.map(presentTransition),
      visibility: assertionVisibility(assertion),
      limitations: boundedUnique(assertion.assessment.limitations.map(humanize)),
      allowedActions: await this.unitAllowedActions(tenantId, assertion.unit_id),
      technical: {
        unitId: assertion.unit_id,
        assessmentId: assertion.assessment.assessment_id,
        headKeyHash: head.head_key_hash,
        headVersion: head.head_version,
        semanticFingerprint: assertion.lineage.semantic_fingerprint,
        canonicalMeaningHash: assertion.lineage.canonical_meaning_hash,
        contradictionGroupId: null,
      },
    }
  }

  private async presentRelationCandidate(
    tenantId: string,
    relation: AtomicUnitReviewRelationCandidateRecord,
    labels: ReadonlyMap<string, AtomicUnitReviewObjectRecord>
  ): Promise<AtomicUnitReviewRelationCandidate> {
    const source = labels.get(relation.sourceObjectRefId)
    const target = relation.targetObjectRefId ? labels.get(relation.targetObjectRefId) : null
    const limitations = boundedUnique([
      ...relation.conflictFlags.map(humanize),
      ...(relation.reasoningSummary ? [bounded(relation.reasoningSummary, 500)] : []),
      ...(target ? [] : ['The relation target is not resolved to a visible object.']),
      ...(relation.policyState === 'blocked'
        ? ['The relation policy currently blocks review.']
        : []),
    ])
    return {
      relation: { value: relation.relationType, label: relation.relationLabel },
      source: {
        name: source?.name ?? 'Source object',
        type: label(source?.objectType ?? 'source'),
      },
      target: {
        name: target?.name ?? relation.targetLabel ?? 'Unresolved target',
        type: label(target?.objectType ?? relation.targetObjectType ?? 'target'),
      },
      state: label(relation.candidateStatus),
      support: {
        confidence: clampScore(relation.confidenceScore),
        source: label(relation.candidateSource),
        policy: label(relation.policyState),
      },
      freshness: {
        updatedAt: relation.updatedAt.toISOString(),
        expiresAt: relation.expiresAt?.toISOString() ?? null,
      },
      evidence: relation.evidenceRefs
        .slice(0, MAX_EVIDENCE)
        .map((reference) => presentCandidateEvidence(reference, labels)),
      contradictions: relation.conflictFlags.map(humanize),
      transitions: relation.transitions.map(presentTransition),
      visibility: label(source?.visibilityScope ?? 'tenant'),
      limitations,
      allowedActions: await this.relationAllowedActions(tenantId, relation.id),
      technical: {
        candidateId: relation.id,
        revision: relation.revision,
        sourceHash: relation.sourceHash,
      },
    }
  }

  private async unitAllowedActions(
    tenantId: string,
    unitId: string
  ): Promise<readonly AtomicUnitReviewAllowedAction[]> {
    const resolved = await this.repository.resolveUnitAction({ tenantId, unitId })
    const actions: AtomicUnitReviewAction[] = [
      'correct',
      'invalidate',
      'retract',
      'forget',
      'promote_scope',
    ]
    return this.allowedActions(actions, resolved)
  }

  private async relationAllowedActions(
    tenantId: string,
    candidateId: string
  ): Promise<readonly AtomicUnitReviewAllowedAction[]> {
    const resolved = await this.repository.resolveRelationAction({ tenantId, candidateId })
    return this.allowedActions(['confirm', 'reject'], resolved)
  }

  private async allowedActions(
    actions: readonly AtomicUnitReviewAction[],
    resolved: Awaited<ReturnType<AtomicUnitReviewRepository['resolveUnitAction']>>
  ): Promise<readonly AtomicUnitReviewAllowedAction[]> {
    if (!resolved.available) {
      return actions.map((action) => unavailableAllowedAction(action, resolved.reason))
    }
    const governance = await this.resolveGovernance(resolved.snapshot)
    if (!governance.available) {
      return actions.map((action) => unavailableAllowedAction(action, governance.reason))
    }
    return actions.map((action) => ({
      action: label(action),
      status: 'available',
      description: actionEffect(action),
      unavailableReason: null,
    }))
  }

  private async resolveGovernance(
    snapshot: AtomicUnitReviewActionSnapshot
  ): Promise<
    | { readonly available: true; readonly decision: AtomicUnitAu7Decision }
    | { readonly available: false; readonly code: string; readonly reason: string }
  > {
    try {
      return {
        available: true,
        decision: await requireAtomicUnitAu7Decision({
          gate: this.governance,
          scope: snapshot.scope,
          operation: 'governed_update',
          minimumStage: 'canary',
        }),
      }
    } catch (error) {
      return {
        available: false,
        code: error instanceof AtomicUnitAu7GovernanceError ? error.code : 'POLICY_UNAVAILABLE',
        reason:
          'The existing AU7 owner has not enabled governed updates for this exact policy scope.',
      }
    }
  }
}

function governedInput(
  input: z.infer<typeof prepareActionInputSchema>,
  snapshot: AtomicUnitReviewActionSnapshot
): AtomicUnitGovernedActionInput {
  return {
    action: input.action,
    scope: snapshot.scope,
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    targetKind: snapshot.targetKind,
    targetId: snapshot.targetId,
    requestId: `review-center-${randomUUID()}`,
    reasonCode: reasonCode(input.action),
    expectedRevision: snapshot.expectedRevision,
    expectedPolicyRevision: snapshot.expectedPolicyRevision,
    expectedHeadVersions: snapshot.expectedHeadVersions,
    correctionText: input.correctionText?.trim() ?? null,
    proposedScope: input.proposedScope ?? null,
    canonicalUpdate: null,
  }
}

function validateActionShape(
  input: z.infer<typeof prepareActionInputSchema>
): { readonly code: string; readonly reason: string } | null {
  const candidateAction = input.action === 'confirm' || input.action === 'reject'
  if (candidateAction && input.target.kind !== 'relation_candidate') {
    return {
      code: 'ACTION_TARGET_UNSUPPORTED',
      reason: 'Confirm and reject are available only for canonical relation candidates here.',
    }
  }
  if (!candidateAction && input.target.kind !== 'unit') {
    return {
      code: 'ACTION_TARGET_UNSUPPORTED',
      reason: 'This action requires a current Atomic Unit target.',
    }
  }
  if (input.action === 'correct' && !input.correctionText?.trim()) {
    return { code: 'CORRECTION_REQUIRED', reason: 'Correction requires replacement content.' }
  }
  if (input.action !== 'correct' && input.correctionText) {
    return {
      code: 'CORRECTION_NOT_SUPPORTED',
      reason: 'Replacement content is not accepted for this governed action.',
    }
  }
  if (input.action === 'promote_scope' && !input.proposedScope) {
    return { code: 'SCOPE_REQUIRED', reason: 'Scope promotion requires a proposed scope.' }
  }
  if (input.action !== 'promote_scope' && input.proposedScope) {
    return {
      code: 'SCOPE_NOT_SUPPORTED',
      reason: 'A proposed scope is not accepted for this governed action.',
    }
  }
  return null
}

function presentContradictionGroup(
  group: AtomicContextResponse['contradictions'][number],
  transitions: ReadonlyMap<string, readonly AtomicUnitReviewTransitionRecord[]>,
  labels: ReadonlyMap<string, AtomicUnitReviewObjectRecord>,
  contextFreshness: AtomicContextResponse['freshness']['state'],
  now: Date
): AtomicUnitReviewAssertion {
  const contradictions: AtomicUnitReviewContradiction[] = group.assertions.map((assertion) => ({
    assertion: assertionValue(assertion, labels),
    support: support(assertion),
    evidence: assertion.lineage.evidence_refs
      .slice(0, MAX_EVIDENCE)
      .map((evidence) => presentEvidence(evidence, labels)),
    limitations: boundedUnique(assertion.assessment.limitations.map(humanize)),
    technical: {
      unitId: assertion.unit_id,
      assessmentId: assertion.assessment.assessment_id,
    },
  }))
  const transitionItems = group.assertions.flatMap(
    (assertion) => transitions.get(assertion.unit_id) ?? []
  )
  return {
    label: { value: group.head.label_key, label: humanize(group.head.label_key) },
    state: label('contested'),
    assertion: null,
    support: null,
    freshness: {
      state: label(contextFreshness),
      observedAt: earliest(group.assertions.map((assertion) => assertion.observed_at)),
      headUpdatedAt: group.head.updated_at,
      validFrom: null,
      validUntil: null,
    },
    evidence: [],
    contradictions,
    transitions: transitionItems
      .sort((left, right) => right.effectiveAt.getTime() - left.effectiveAt.getTime())
      .slice(0, 20)
      .map(presentTransition),
    visibility: mostRestrictiveVisibility(group.assertions.map(assertionVisibility)),
    limitations: boundedUnique([
      'This assertion is contested and has no single current value.',
      ...(group.omitted_assertion_count > 0
        ? [`${group.omitted_assertion_count} contradictory assertions were omitted.`]
        : []),
      ...(new Date(group.head.updated_at).getTime() > now.getTime()
        ? ['The recorded head update time is in the future.']
        : []),
    ]),
    allowedActions: [
      unavailableAllowedAction(
        'correct',
        'The existing AU owner cannot safely mutate a contested assertion without a current head.'
      ),
      unavailableAllowedAction(
        'invalidate',
        'The existing AU owner cannot safely mutate a contested assertion without a current head.'
      ),
    ],
    technical: {
      unitId: null,
      assessmentId: null,
      headKeyHash: group.head.head_key_hash,
      headVersion: group.head.head_version,
      semanticFingerprint: null,
      canonicalMeaningHash: null,
      contradictionGroupId: group.contradiction_group_id,
    },
  }
}

function support(assertion: AtomicAssertion): AtomicUnitReviewSupport {
  return {
    state: label(assertion.assessment.support_state),
    confirmation: label(assertion.assessment.confirmation_state),
    authority: label(assertion.assessment.authority_class),
    confidence: {
      kind: label(assertion.assessment.confidence_kind),
      score: assertion.assessment.calibrated_score ?? null,
    },
  }
}

function freshness(
  assertion: AtomicAssertion,
  head: AtomicHead,
  contextState: AtomicContextResponse['freshness']['state'],
  now: Date
): AtomicUnitReviewFreshness {
  const expired = assertion.valid_until
    ? new Date(assertion.valid_until).getTime() <= now.getTime()
    : false
  return {
    state: label(expired ? 'expired' : contextState),
    observedAt: assertion.observed_at,
    headUpdatedAt: head.updated_at,
    validFrom: assertion.valid_from ?? null,
    validUntil: assertion.valid_until ?? null,
  }
}

function assertionValue(
  assertion: AtomicAssertion,
  labels: ReadonlyMap<string, AtomicUnitReviewObjectRecord>
): AtomicUnitReviewAssertionValue {
  if (assertion.value_object_ref) {
    const object = labels.get(assertion.value_object_ref.object_ref_id)
    return {
      text: object?.name ?? humanize(assertion.value_object_ref.object_type),
      kind: label('object reference'),
    }
  }
  return { text: renderValue(assertion.value), kind: label(assertion.value_type) }
}

function renderValue(value: unknown): string {
  if (value === null || value === undefined) return 'Not available'
  if (typeof value === 'string') return bounded(value, 1_000)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value !== 'object' || Array.isArray(value)) return 'Structured value'
  const record = value as Record<string, unknown>
  if (typeof record['value'] === 'string' || typeof record['value'] === 'number') {
    return bounded(String(record['value']), 1_000)
  }
  if (record['type'] === 'quantity' && typeof record['amount'] === 'number') {
    return `${record['amount']} ${humanize(String(record['unit'] ?? ''))}`.trim()
  }
  const fields = record['fields']
  if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
    const values = fields as Record<string, unknown>
    for (const key of ['summary', 'action', 'preference', 'outcome']) {
      if (typeof values[key] === 'string') return bounded(values[key] as string, 1_000)
    }
  }
  return humanize(String(record['schema_id'] ?? record['type'] ?? 'structured value'))
}

function presentEvidence(
  evidence: AtomicAssertion['lineage']['evidence_refs'][number],
  labels: ReadonlyMap<string, AtomicUnitReviewObjectRecord>
): AtomicUnitReviewEvidence {
  const source = labels.get(evidence.object_ref_id)
  return {
    label: `${humanize(evidence.role)} from ${source?.name ?? humanize(evidence.object_type)}`,
    source: {
      name: source?.name ?? humanize(evidence.object_type),
      type: label(evidence.object_type),
    },
    role: label(evidence.role),
    observedAt: evidence.observed_at,
    visibility: label(evidence.visibility_scope),
    trust: label(evidence.trust_tier),
    locator: humanize(evidence.locator_type),
    technical: {
      objectRefId: evidence.object_ref_id,
      reference: null,
      addressHash: evidence.address_hash,
      sourceHash: evidence.source_hash,
    },
  }
}

function presentCandidateEvidence(
  reference: string,
  labels: ReadonlyMap<string, AtomicUnitReviewObjectRecord>
): AtomicUnitReviewEvidence {
  const objectRefId = reference.match(/^object_ref:([0-9a-f-]{36})$/i)?.[1] ?? null
  const source = objectRefId ? labels.get(objectRefId) : null
  return {
    label: source ? `Evidence from ${source.name}` : 'Supporting evidence',
    source: {
      name: source?.name ?? 'Evidence source',
      type: label(source?.objectType ?? 'source'),
    },
    role: label('supporting'),
    observedAt: source?.updatedAt.toISOString() ?? null,
    visibility: label(source?.visibilityScope ?? 'tenant'),
    trust: label('policy reviewed'),
    locator: null,
    technical: {
      objectRefId,
      reference,
      addressHash: null,
      sourceHash: null,
    },
  }
}

function presentTransition(
  transition: AtomicUnitReviewTransitionRecord
): AtomicUnitReviewTransition {
  return {
    transition: label(transition.transitionType),
    from: transition.previousState ? label(transition.previousState) : null,
    to: label(transition.nextState),
    reason: humanize(transition.reason ?? 'No reason recorded'),
    actor: humanize(transition.actorType),
    effectiveAt: transition.effectiveAt.toISOString(),
    technical: {
      transitionId: transition.id,
      operationId: transition.operationId,
      sequence: transition.sequence,
    },
  }
}

function objectSummary(object: AtomicUnitReviewObjectRecord): AtomicUnitReviewObjectSummary {
  return {
    name: bounded(object.name, 240),
    type: label(object.objectType),
    description: object.description ? bounded(object.description, 1_000) : null,
    assertionCount: Math.max(0, object.assertionCount),
    freshness: label('unknown'),
    visibility: label(object.visibilityScope),
    updatedAt: object.updatedAt.toISOString(),
    technical: { objectRefId: object.objectRefId, objectId: object.objectId },
  }
}

function assertionVisibility(assertion: AtomicAssertion): HumanLabel {
  const values = assertion.lineage.evidence_refs.map((evidence) => evidence.visibility_scope)
  return mostRestrictiveVisibility(values.map(label))
}

function mostRestrictiveVisibility(values: readonly HumanLabel[]): HumanLabel {
  const order = ['audit_only', 'restricted', 'scope', 'tenant']
  return (
    [...values].sort((left, right) => order.indexOf(left.value) - order.indexOf(right.value))[0] ??
    label('unknown')
  )
}

function unavailableAllowedAction(
  action: AtomicUnitReviewAction,
  reason: string
): AtomicUnitReviewAllowedAction {
  return {
    action: label(action),
    status: 'unavailable',
    description: actionEffect(action),
    unavailableReason: reason,
  }
}

function unavailableAction(code: string, reason: string): AtomicUnitReviewPrepareActionResult {
  return {
    schema: ATOMIC_UNIT_REVIEW_ACTION_PREVIEW_SCHEMA,
    status: 'unavailable',
    unavailable: { code, reason },
  }
}

function reasonCode(action: AtomicUnitReviewAction): string {
  // AU7 compensation verbs remain unavailable until Atomic Units reviews and applies
  // database/migrations/V20260918000000__wiki_au7_compensation_actions.sql.
  const codes: Record<AtomicUnitReviewAction, string> = {
    confirm: 'HUMAN_REVIEW_CONFIRMED',
    reject: 'HUMAN_REVIEW_REJECTED',
    correct: 'HUMAN_REVIEW_CORRECTION',
    promote_scope: 'HUMAN_REVIEW_SCOPE_PROMOTION',
    invalidate: 'HUMAN_REVIEW_INVALIDATION',
    retract: 'HUMAN_REVIEW_RETRACTION',
    forget: 'HUMAN_REVIEW_FORGET',
    revert_confirm: 'ATOMIC_UNITS_AU7_REVERT_CONFIRM_REVIEW_REQUIRED',
    revert_correct: 'ATOMIC_UNITS_AU7_REVERT_CORRECT_REVIEW_REQUIRED',
    reinstate: 'ATOMIC_UNITS_AU7_REINSTATE_REVIEW_REQUIRED',
  }
  return codes[action]
}

function actionEffect(action: AtomicUnitReviewAction): string {
  // These entries keep the shared action union exhaustive without exposing actions
  // whose database contract is intentionally withheld pending Atomic Units review.
  const effects: Record<AtomicUnitReviewAction, string> = {
    confirm: 'Accept this canonical relation candidate through the Memory Firewall owner.',
    reject: 'Reject this canonical relation candidate through the Memory Firewall owner.',
    correct: 'Block the current assertion and create a correction candidate for governed review.',
    invalidate: 'Invalidate the current assertion and block stale reads.',
    retract: 'Retract the current assertion and block stale reads.',
    forget: 'Hide the current assertion and block stale reads.',
    promote_scope: 'Create a governed scope-promotion candidate; it is not promoted immediately.',
    revert_confirm: 'Revert a confirmation after the AU7 compensation contract is reviewed.',
    revert_correct: 'Revert a correction after the AU7 compensation contract is reviewed.',
    reinstate: 'Reinstate a unit after the AU7 compensation contract is reviewed.',
  }
  return effects[action]
}

function actionWarnings(action: AtomicUnitReviewAction): string[] {
  if (action === 'correct') {
    return [
      'This corrects semantic memory only; it does not invent a canonical business command.',
      'Canonical business-field execution requires a separate validated CoreEngine command owner.',
    ]
  }
  if (action === 'promote_scope') {
    return [
      'Scope promotion remains pending review until the canonical lifecycle completes.',
      'Canonical business-field execution requires a separate validated CoreEngine command owner.',
    ]
  }
  return []
}

function summarySupport(values: readonly string[], contradictions: number): string {
  if (contradictions > 0) return 'contested'
  const distinct = new Set(values)
  if (distinct.size === 0) return 'unknown'
  return distinct.size === 1 ? values[0]! : 'mixed'
}

function collectReferencedObjectIds(
  context: AtomicContextResponse,
  relations: readonly AtomicUnitReviewRelationCandidateRecord[]
): string[] {
  const assertions = [
    ...context.units.map((entry) => entry.assertion),
    ...context.contradictions.flatMap((group) => group.assertions),
  ]
  return [
    ...new Set([
      ...context.subject_refs.map((subject) => subject.object_ref_id),
      ...assertions.flatMap((assertion) => [
        ...(assertion.value_object_ref ? [assertion.value_object_ref.object_ref_id] : []),
        ...assertion.lineage.sources.map((source) => source.object_ref_id),
        ...assertion.lineage.evidence_refs.map((evidence) => evidence.object_ref_id),
      ]),
      ...relations.flatMap((relation) => [
        relation.sourceObjectRefId,
        ...(relation.targetObjectRefId ? [relation.targetObjectRefId] : []),
        ...relation.evidenceRefs.flatMap((reference) => {
          const match = reference.match(/^object_ref:([0-9a-f-]{36})$/i)
          return match?.[1] ? [match[1]] : []
        }),
      ]),
    ]),
  ].slice(0, 500)
}

function encodeSearchCursor(offset: number, tenantId: string, query: string): string {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      offset,
      binding: stableHash('review-center-atomic-unit-search-cursor-v1', {
        tenantId,
        query: query.trim(),
      }),
    }),
    'utf8'
  ).toString('base64url')
}

function decodeSearchCursor(cursor: string, tenantId: string, query: string): number {
  try {
    const parsed = z
      .object({
        version: z.literal(1),
        offset: z.number().int().nonnegative().max(1_000_000),
        binding: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')))
    const binding = stableHash('review-center-atomic-unit-search-cursor-v1', {
      tenantId,
      query: query.trim(),
    })
    if (parsed.binding !== binding) throw new Error('binding mismatch')
    return parsed.offset
  } catch {
    throw new RangeError('Atomic Unit review search cursor is invalid for this tenant and query.')
  }
}

function label<T extends string>(value: T): HumanLabel<T> {
  return { value, label: humanize(value) }
}

function humanize(value: string): string {
  const normalized = value.replace(/[._-]+/g, ' ').trim()
  return normalized
    ? normalized.replace(/\b\w/g, (character) => character.toUpperCase())
    : 'Not available'
}

function bounded(value: string, max: number): string {
  const normalized = value.trim().replace(/\s+/g, ' ')
  if (normalized.length <= max) return normalized
  return `${normalized.slice(0, Math.max(0, max - 3))}...`
}

function boundedUnique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => bounded(value, 500)).filter(Boolean))].slice(
    0,
    MAX_LIMITATIONS
  )
}

function clampScore(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

function earliest(values: readonly string[]): string {
  if (values.length === 0) return new Date(0).toISOString()
  return new Date(Math.min(...values.map((value) => new Date(value).getTime()))).toISOString()
}

function tokenError(
  code: string,
  message: string,
  statusCode: 401 | 403 | 409
): AtomicUnitReviewActionTokenError {
  return new AtomicUnitReviewActionTokenError(code, message, statusCode)
}
