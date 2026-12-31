import type { ObjectWikiObjectType, WikiChangeReport } from '@sara/contracts'

import {
  ObjectWikiItemActionError,
  WIKI_ITEM_ACTION_CONSUMER_ID,
  WIKI_ITEM_ACTION_PROFILE_ID,
  WIKI_ITEM_ACTION_SOURCE_CLASS,
  mapWikiGovernedActionError,
  mapWikiRevisionPersistenceError,
  wikiActionReasonCode,
  wikiProjectionCurrent,
  wikiRevisionIdFor,
} from './ObjectWikiItemActionContracts'
import {
  OBJECT_WIKI_EDIT_CAPABILITY_ID,
  OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
  OBJECT_WIKI_WORKSPACE_KEY,
  computeObjectWikiHeadKeyHash,
  type ObjectWikiSubject,
} from './ObjectWikiProjectionContracts'
import type { ObjectWikiReadInput } from './ObjectWikiInputAssembler'
import type {
  ObjectWikiGovernedActionPort,
  ObjectWikiItemActionServiceDependencies,
  ObjectWikiRevisionWritePort,
} from './ObjectWikiItemActionService'
import type { PersistedInitialObjectWikiRevision } from './ObjectWikiRevisionContracts'
import {
  buildObjectWikiCompensatingRevision,
  compensationKindFor,
} from './compensation/ObjectWikiCompensation'

export interface ObjectWikiRevertInput {
  readonly tenantId: string
  readonly userId?: string
  readonly objectType: ObjectWikiObjectType
  readonly objectId: string
  readonly revisionId: string
  readonly requestId?: string
  readonly expected?: {
    readonly projection_id: string
    readonly head_version: number
    readonly unit_set_hash: string
    readonly unit_head: { readonly head_key_hash: string; readonly head_version: number }
  }
}

interface RevertSupport {
  readonly requireSubject: (input: ObjectWikiRevertInput) => Promise<ObjectWikiSubject>
  readonly requireEditRollout: (tenantId: string) => Promise<void>
  readonly settleQuietly: (
    input: Parameters<ObjectWikiRevisionWritePort['settle']>[0]
  ) => Promise<void>
  readonly regenerate: (input: ObjectWikiReadInput) => Promise<void>
}

/** Orchestrates one compensating revision through the existing wiki ports and shared safeguards. */
export async function revertObjectWikiRevision(
  deps: ObjectWikiItemActionServiceDependencies,
  input: ObjectWikiRevertInput,
  support: RevertSupport
): Promise<WikiChangeReport> {
  const subject = await support.requireSubject(input)
  const revision = await deps.revisions.findRevision({
    tenantId: input.tenantId,
    revisionId: input.revisionId,
  })
  if (!revision || revision.object_ref_id !== subject.object_ref_id) {
    throw new ObjectWikiItemActionError(
      'WIKI_REVERT_UNAVAILABLE',
      'No revision of this object carries that id.',
      404
    )
  }
  if (revision.status !== 'applied') {
    throw new ObjectWikiItemActionError(
      'WIKI_REVERT_UNAVAILABLE',
      `Only an applied revision can be reverted (${revision.status}).`,
      409
    )
  }
  if (!input.userId || !input.requestId || !input.expected) {
    throw new ObjectWikiItemActionError(
      'WIKI_REVERT_UNAVAILABLE',
      'Revert needs the authenticated actor, request id, and current head (REINSTATE_ACTION_NOT_AVAILABLE).',
      409
    )
  }
  if (revision.action === 'revert' || !revision.unit_id || !revision.report) {
    throw new ObjectWikiItemActionError(
      'WIKI_REVERT_UNAVAILABLE',
      'This revision has no reversible semantic result.',
      409
    )
  }
  await support.requireEditRollout(input.tenantId)
  const revisionId = wikiRevisionIdFor(input.tenantId, input.requestId)
  const priorAttempt = await deps.revisions.findRevision({
    tenantId: input.tenantId,
    revisionId,
  })
  if (priorAttempt) {
    if (
      priorAttempt.reverts_revision_id !== revision.revision_id ||
      priorAttempt.editor_user_id !== input.userId ||
      priorAttempt.object_ref_id !== subject.object_ref_id
    ) {
      throw new ObjectWikiItemActionError(
        'AU7_IDEMPOTENCY_CONFLICT',
        'That request id already belongs to a different revision.',
        409
      )
    }
    if (priorAttempt.status === 'applied' && priorAttempt.report) {
      return { ...priorAttempt.report, exact_retry: true }
    }
  }

  const projections = await Promise.all(
    (['de', 'en'] as const).map(async (language) => ({
      language,
      stored: await deps.projections.readCurrent({
        tenantId: input.tenantId,
        headKeyHash: computeObjectWikiHeadKeyHash({
          tenantId: input.tenantId,
          workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
          objectRefId: subject.object_ref_id,
          language,
        }),
      }),
    }))
  )
  const selected = projections.find(
    ({ stored }) => stored?.projection_id === input.expected!.projection_id
  )
  const stored = selected?.stored
  if (
    !stored ||
    stored.head_version !== input.expected.head_version ||
    stored.unit_set_hash !== input.expected.unit_set_hash ||
    input.expected.unit_head.head_version !== revision.report.after.head_version
  ) {
    throw new ObjectWikiItemActionError(
      'WIKI_STALE_HEAD',
      'The page or semantic head moved since the revision being reverted.',
      409,
      stored ? wikiProjectionCurrent(stored) : null
    )
  }
  const fence = await deps.fences.readUnitFence({
    tenantId: input.tenantId,
    unitId: revision.unit_id,
  })
  if (!fence) {
    throw new ObjectWikiItemActionError(
      'WIKI_STALE_HEAD',
      'The source unit no longer has a readable policy fence.',
      409,
      wikiProjectionCurrent(stored)
    )
  }
  const expectedHeadVersions = {
    [input.expected.unit_head.head_key_hash]: input.expected.unit_head.head_version,
  }
  const initial = buildObjectWikiCompensatingRevision({
    tenantId: input.tenantId,
    actorUserId: input.userId,
    requestId: input.requestId,
    sourceRevision: revision,
    objectType: input.objectType,
    objectId: input.objectId,
    objectRefId: subject.object_ref_id,
    projectionId: stored.projection_id,
    headVersion: stored.head_version,
    unitSetHash: stored.unit_set_hash,
    expectedHeadVersions,
    unitHeadKeyHash: input.expected.unit_head.head_key_hash,
    unitHeadVersion: input.expected.unit_head.head_version,
  })
  const current = wikiProjectionCurrent(stored)
  let persisted: PersistedInitialObjectWikiRevision
  try {
    persisted = await deps.revisions.persistInitial(
      { tenantId: input.tenantId, editorUserId: input.userId },
      initial
    )
  } catch (error) {
    throw mapWikiRevisionPersistenceError(error, current)
  }
  let result: Awaited<ReturnType<ObjectWikiGovernedActionPort['execute']>>
  try {
    result = await deps.governedActions.execute({
      action: compensationKindFor(revision.action),
      scope: {
        tenantId: input.tenantId,
        consumerId: WIKI_ITEM_ACTION_CONSUMER_ID,
        objectFamily: subject.object_type,
        profileId: WIKI_ITEM_ACTION_PROFILE_ID,
        labelKey: fence.labelKey,
        sourceClass: WIKI_ITEM_ACTION_SOURCE_CLASS,
        capabilityId: OBJECT_WIKI_EDIT_CAPABILITY_ID,
        capabilityVersion: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
      },
      tenantId: input.tenantId,
      actorUserId: input.userId,
      targetKind: 'unit',
      targetId: revision.unit_id,
      requestId: input.requestId,
      reasonCode: wikiActionReasonCode('revert'),
      expectedRevision: null,
      expectedPolicyRevision: fence.policyRevision,
      expectedHeadVersions,
      correctionText: null,
      proposedScope: null,
      canonicalUpdate: null,
    })
  } catch (error) {
    const mapped = mapWikiGovernedActionError(error, current)
    await support.settleQuietly({
      tenantId: input.tenantId,
      revisionId,
      status: mapped.statusCode === 409 ? 'conflicted' : 'rejected',
      operationId: null,
      report: null,
      errorCode: mapped.code,
      sensitivity: initial.contentSensitivity,
    })
    throw mapped
  }
  const report: WikiChangeReport = {
    schema: revision.report.schema,
    revision_id: revisionId,
    action: 'revert',
    unit_id: revision.unit_id,
    before: { ...revision.report.after, head_version: input.expected.unit_head.head_version },
    after: {
      ...revision.report.before,
      head_version: input.expected.unit_head.head_version + 1,
      superseding_unit_id: null,
    },
    governed_action_id: result.actionId,
    operation_id: result.operationId,
    projection_regeneration: 'queued_in_background',
    exact_retry: persisted.exactRetry || result.exactRetry,
  }
  await deps.revisions.settle({
    tenantId: input.tenantId,
    revisionId,
    status: 'applied',
    operationId: result.operationId,
    report,
    errorCode: null,
    sensitivity: initial.contentSensitivity,
  })
  await support.regenerate({
    tenantId: input.tenantId,
    userId: input.userId,
    objectType: input.objectType,
    objectId: input.objectId,
    language: selected!.language,
  })
  return report
}
