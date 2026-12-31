import type { ObjectWikiObjectType, WikiItemAction, WikiRevision } from '@sara/contracts'
import { z } from 'zod'

import { wikiRevisionIdFor, wikiRevisionSourceRefIdFor } from '../ObjectWikiItemActionContracts'
import { TENANT_WIDE_WIKI_WORKSPACE_KEY } from '../ObjectWikiRevisionContracts'
import type { InitialObjectWikiRevisionRequest } from '../ObjectWikiRevisionContracts'

/** Domain semantics of a compensating revision, independent of its eventual AU7 action label. */
export type ObjectWikiCompensationKind = 'revert_confirm' | 'revert_correct' | 'reinstate'

export interface ObjectWikiCompensationPlan {
  readonly kind: ObjectWikiCompensationKind
  readonly sourceAction: WikiItemAction
  readonly sourceRevisionId: string
  readonly sourceUnitId: string
  readonly tenantId: string
  readonly actorUserId: string
  readonly requestId: string
  readonly expectedHeadVersions: Readonly<Record<string, number>>
}

export interface ObjectWikiCompensatingRevisionInput {
  readonly tenantId: string
  readonly actorUserId: string
  readonly requestId: string
  readonly sourceRevision: Pick<WikiRevision, 'revision_id' | 'action' | 'unit_id' | 'item_key'>
  readonly objectType: ObjectWikiObjectType
  readonly objectId: string
  readonly objectRefId: string
  readonly projectionId: string
  readonly headVersion: number
  readonly unitSetHash: string
  readonly expectedHeadVersions: Readonly<Record<string, number>>
  readonly unitHeadKeyHash: string
  readonly unitHeadVersion: number
}

const CompensationIdentitySchema = z
  .object({
    tenantId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    requestId: z.string().min(1).max(128),
    sourceRevisionId: z.string().uuid(),
    sourceUnitId: z.string().uuid(),
    objectType: z.string().min(1),
    objectId: z.string().uuid(),
    objectRefId: z.string().uuid(),
    projectionId: z.string().uuid(),
    unitSetHash: z.string().regex(/^[a-f0-9]{64}$/),
    unitHeadKeyHash: z.string().regex(/^[a-f0-9]{64}$/),
    headVersion: z.number().int().nonnegative(),
    unitHeadVersion: z.number().int().positive(),
  })
  .strict()

export function compensationKindFor(action: WikiItemAction): ObjectWikiCompensationKind {
  switch (action) {
    case 'confirm':
      return 'revert_confirm'
    case 'correct':
      return 'revert_correct'
    case 'withdraw':
      return 'reinstate'
  }
}

export function buildObjectWikiCompensationPlan(input: {
  readonly tenantId: string
  readonly actorUserId: string
  readonly requestId: string
  readonly sourceRevision: Pick<WikiRevision, 'revision_id' | 'action' | 'unit_id'>
  readonly expectedHeadVersions: Readonly<Record<string, number>>
}): ObjectWikiCompensationPlan {
  if (!input.sourceRevision.unit_id) {
    throw new Error('WIKI_COMPENSATION_UNIT_REQUIRED')
  }
  if (Object.keys(input.expectedHeadVersions).length === 0) {
    throw new Error('WIKI_COMPENSATION_HEAD_REQUIRED')
  }
  if (input.sourceRevision.action === 'revert') {
    throw new Error('WIKI_COMPENSATION_CHAIN_NOT_ALLOWED')
  }
  const identity = CompensationIdentitySchema.pick({
    tenantId: true,
    actorUserId: true,
    requestId: true,
    sourceRevisionId: true,
    sourceUnitId: true,
  }).safeParse({
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    requestId: input.requestId,
    sourceRevisionId: input.sourceRevision.revision_id,
    sourceUnitId: input.sourceRevision.unit_id,
  })
  if (!identity.success) throw new Error('WIKI_COMPENSATION_IDENTITY_INVALID')
  return {
    kind: compensationKindFor(input.sourceRevision.action),
    sourceAction: input.sourceRevision.action,
    sourceRevisionId: input.sourceRevision.revision_id,
    sourceUnitId: input.sourceRevision.unit_id,
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    requestId: input.requestId,
    expectedHeadVersions: Object.freeze({ ...input.expectedHeadVersions }),
  }
}

/**
 * Build the immutable Wiki revision envelope before the AU7 semantic operation is selected.
 * The payload records both the source revision and the current head fence; retries with the same
 * tenant/request identity therefore resolve to the same revision id and cannot silently retarget.
 */
export function buildObjectWikiCompensatingRevision(
  input: ObjectWikiCompensatingRevisionInput
): InitialObjectWikiRevisionRequest {
  const identity = CompensationIdentitySchema.parse({
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    requestId: input.requestId,
    sourceRevisionId: input.sourceRevision.revision_id,
    sourceUnitId: input.sourceRevision.unit_id,
    objectType: input.objectType,
    objectId: input.objectId,
    objectRefId: input.objectRefId,
    projectionId: input.projectionId,
    headVersion: input.headVersion,
    unitSetHash: input.unitSetHash,
    unitHeadKeyHash: input.unitHeadKeyHash,
    unitHeadVersion: input.unitHeadVersion,
  })
  const plan = buildObjectWikiCompensationPlan({
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    requestId: input.requestId,
    sourceRevision: input.sourceRevision,
    expectedHeadVersions: input.expectedHeadVersions,
  })
  return {
    revisionId: wikiRevisionIdFor(input.tenantId, input.requestId),
    workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
    targetObjectRefId: identity.objectRefId,
    sourceObjectRefId: wikiRevisionSourceRefIdFor(input.tenantId, input.requestId),
    objectType: input.objectType,
    objectId: identity.objectId,
    clientRevisionId: input.requestId,
    baseProjectionId: identity.projectionId,
    baseHeadVersion: String(identity.headVersion),
    baseUnitSetHash: identity.unitSetHash,
    operationKind: 'semantic_item',
    contentSensitivity: plan.sourceAction === 'correct' ? 'restricted' : 'internal',
    itemKey: input.sourceRevision.item_key,
    atomicUnitId: plan.sourceUnitId,
    domainBindingJson: null,
    editMode: 'revert',
    submitted: {
      contentJson: {
        schema: 'sara.object-wiki-compensation.v1',
        action: 'revert',
        compensation: plan.kind,
        source_revision_id: plan.sourceRevisionId,
        source_action: plan.sourceAction,
        source_unit_id: plan.sourceUnitId,
        tenant_id: plan.tenantId,
        actor_user_id: plan.actorUserId,
        request_id: plan.requestId,
        expected_head_versions: plan.expectedHeadVersions,
        unit_head: {
          head_key_hash: identity.unitHeadKeyHash,
          head_version: identity.unitHeadVersion,
        },
      },
      markdown: null,
    },
    revertsRevisionId: plan.sourceRevisionId,
  }
}

export function isObjectWikiCompensationKind(value: unknown): value is ObjectWikiCompensationKind {
  return value === 'revert_confirm' || value === 'revert_correct' || value === 'reinstate'
}
