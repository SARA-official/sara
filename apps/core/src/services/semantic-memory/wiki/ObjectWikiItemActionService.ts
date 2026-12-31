import type {
  ObjectWikiObjectType,
  WikiChangeReport,
  WikiItem,
  WikiRevision,
} from '@sara/contracts'

import type { ObjectWikiSourceAccess } from './ObjectWikiReaderSources'
import {
  ObjectWikiItemActionError,
  WIKI_GOVERNED_ACTION,
  WIKI_ITEM_ACTION_CONSUMER_ID,
  WIKI_ITEM_ACTION_PROFILE_ID,
  WIKI_ITEM_ACTION_SOURCE_CLASS,
  buildWikiChangeReport,
  mapWikiGovernedActionError,
  mapWikiRevisionPersistenceError,
  wikiActionReasonCode,
  wikiItemHeadsFor,
  wikiProjectionCurrent,
  wikiRevisionIdFor,
  wikiRevisionSourceRefIdFor,
  type ObjectWikiItemActionRequest,
} from './ObjectWikiItemActionContracts'
import {
  OBJECT_WIKI_EDIT_CAPABILITY_ID,
  OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
  OBJECT_WIKI_WORKSPACE_KEY,
  computeObjectWikiHeadKeyHash,
  type ObjectWikiSubject,
} from './ObjectWikiProjectionContracts'
import type { ObjectWikiReadInput } from './ObjectWikiInputAssembler'
import type { ObjectWikiStoredProjection } from './ObjectWikiProjectionPersistence'
import type {
  InitialObjectWikiRevisionRequest,
  ObjectWikiRevisionSensitivity,
  PersistedInitialObjectWikiRevision,
} from './ObjectWikiRevisionContracts'
import { revertObjectWikiRevision, type ObjectWikiRevertInput } from './ObjectWikiRevertService'

/**
 * Confirm / Correct / Withdraw for one wiki item (design section E).
 *
 * The write path is four ordered steps and nothing else: fence the page the user acted on against
 * the persisted head, insert one immutable `object_wiki_revision` whose base fence the database
 * trigger re-checks, run the AU7 governed action that owns the semantic mutation, then settle the
 * revision with its change report. Regeneration is triggered last and is never allowed to fail the
 * request -- the revision is already durable and the next read would regenerate anyway.
 *
 * This service owns no SQL, no capability activation, and no canonical (CoreEngine) mutation: AU0
 * forbids a unit action from writing canonical business state, so `canonicalUpdate` is never sent.
 */
const UUIDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu

export interface ObjectWikiActionSubjectResolver {
  resolve(input: {
    readonly tenantId: string
    readonly userId: string
    readonly objectType: ObjectWikiObjectType
    readonly objectId: string
  }): Promise<ObjectWikiSubject | null>
}

export interface ObjectWikiActionRolloutPort {
  getEffectiveRollout(input: {
    readonly tenant_id: string
    readonly capability_id: string
    readonly capability_version: string
  }): Promise<{
    readonly enabled: boolean
    readonly stage: string
    readonly state: string
    readonly reason?: string | null
  }>
}

export interface ObjectWikiActionProjectionReader {
  readCurrent(input: {
    readonly tenantId: string
    readonly headKeyHash: string
  }): Promise<ObjectWikiStoredProjection | null>
}

/**
 * The AU7 policy fence and the unit's registry label, read outside the governed transaction. The
 * adapter re-reads and re-compares both inside it under row locks, so this narrows the race window
 * rather than replacing the fence: a source that moves in between still fails closed.
 */
export interface ObjectWikiUnitFencePort {
  readUnitFence(input: { readonly tenantId: string; readonly unitId: string }): Promise<{
    readonly labelKey: string
    readonly policyRevision: string
  } | null>
}

export interface ObjectWikiGovernedActionPort {
  execute(input: {
    readonly action:
      | 'confirm'
      | 'correct'
      | 'retract'
      | 'revert_confirm'
      | 'revert_correct'
      | 'reinstate'
    readonly scope: {
      readonly tenantId: string
      readonly consumerId: string
      readonly objectFamily: string
      readonly profileId: string
      readonly labelKey: string
      readonly sourceClass: string
      readonly capabilityId: string
      readonly capabilityVersion: string
    }
    readonly tenantId: string
    readonly actorUserId: string
    readonly targetKind: 'unit'
    readonly targetId: string
    readonly requestId: string
    readonly reasonCode: string
    readonly expectedRevision: null
    readonly expectedPolicyRevision: string
    readonly expectedHeadVersions: Readonly<Record<string, number>>
    readonly correctionText: string | null
    readonly proposedScope: null
    readonly canonicalUpdate: null
  }): Promise<{
    readonly actionId: string
    readonly operationId: string
    readonly semantic: {
      readonly status: string
      readonly staleReadsBlocked: boolean
      readonly details: Readonly<Record<string, unknown>>
    }
    readonly exactRetry: boolean
  }>
}

export interface ObjectWikiRevisionWritePort {
  persistInitial(
    authority: { readonly tenantId: string; readonly editorUserId: string },
    request: InitialObjectWikiRevisionRequest
  ): Promise<PersistedInitialObjectWikiRevision>
  settle(input: {
    readonly tenantId: string
    readonly revisionId: string
    readonly status: 'applied' | 'rejected' | 'conflicted'
    readonly operationId: string | null
    readonly report: WikiChangeReport | null
    readonly errorCode: string | null
    readonly sensitivity: ObjectWikiRevisionSensitivity
  }): Promise<void>
  listRevisions(input: {
    readonly tenantId: string
    readonly objectRefId: string
    readonly itemKey: string | null
    readonly limit: number
  }): Promise<readonly WikiRevision[]>
  findRevision(input: {
    readonly tenantId: string
    readonly revisionId: string
  }): Promise<(WikiRevision & { readonly object_ref_id: string }) | null>
}

/**
 * Regeneration after an applied revision is a REQUEST, not a call.
 *
 * This used to be `regenerate`, awaited inside the item-action POST: a Confirm added the full
 * 100-300 s writer run to a gesture the user had already been told succeeded. Owner ruling
 * 2026-09-05: nobody waits, in chat or on the page. The action applies, the
 * page is enqueued, and the client's next read serves the previous rendering marked `regenerating`.
 */
export interface ObjectWikiRegenerationPort {
  enqueueRegeneration(input: ObjectWikiReadInput): Promise<unknown>
}

export interface ObjectWikiItemActionServiceDependencies {
  readonly sourceAccess?: ObjectWikiSourceAccess
  readonly subjects: ObjectWikiActionSubjectResolver
  readonly rollout: ObjectWikiActionRolloutPort
  readonly projections: ObjectWikiActionProjectionReader
  readonly fences: ObjectWikiUnitFencePort
  readonly governedActions: ObjectWikiGovernedActionPort
  readonly revisions: ObjectWikiRevisionWritePort
  readonly regeneration?: ObjectWikiRegenerationPort
  readonly onRegenerationError?: (error: unknown) => void
}

export interface ObjectWikiItemActionInput extends ObjectWikiReadInput {
  readonly itemKey: string
  readonly request: ObjectWikiItemActionRequest
}

export class ObjectWikiItemActionService {
  constructor(private readonly deps: ObjectWikiItemActionServiceDependencies) {}

  async submit(input: ObjectWikiItemActionInput): Promise<WikiChangeReport> {
    const subject = await this.requireSubject(input)
    await this.requireEditRollout(input.tenantId)
    const { stored, item } = await this.requireFencedItem(input, subject)
    const unitHeads = wikiItemHeadsFor(item, input.request.unit_id)
    // The item cites this unit but publishes no head for it: it is an append-only historical
    // occurrence, which a `historical_event` label may not have a head for at all
    // (AtomicUnitReconciler.ts:704,725). AU7 fences every unit action on a head
    // version and throws its own stale error for an empty `expectedHeadVersions`
    // (AtomicUnitGovernedSemanticAdapter.ts:198), so there is no action to attempt — but the reason
    // is a missing CAPABILITY, not a page that went stale, and telling the user to reload would
    // send them round a loop that can never succeed. Refused here, named, and 409 so the client's
    // existing conflict mapping still renders it. `requireFencedItem` has already established that
    // the item cites this unit, so an empty head list can only mean this.
    if (unitHeads.length === 0) {
      throw new ObjectWikiItemActionError(
        'WIKI_STALE_HEAD',
        'This statement is an append-only historical event with no current head, so it carries no head to fence an action against. Confirm, Correct and Withdraw need an AU7 action that does not require a head (HISTORICAL_UNIT_NOT_ACTIONABLE).',
        409,
        wikiProjectionCurrent(stored)
      )
    }
    if (
      !unitHeads.some(
        (head) =>
          head.head_key_hash === input.request.expected.unit_head.head_key_hash &&
          head.head_version === input.request.expected.unit_head.head_version
      )
    ) {
      throw new ObjectWikiItemActionError(
        'WIKI_STALE_HEAD',
        'The unit head the action was fenced against is not the one this page exposes.',
        409,
        wikiProjectionCurrent(stored)
      )
    }
    const fence = await this.deps.fences.readUnitFence({
      tenantId: input.tenantId,
      unitId: input.request.unit_id,
    })
    if (!fence) {
      throw new ObjectWikiItemActionError(
        'WIKI_STALE_HEAD',
        'The unit this action targets no longer carries a readable policy fence.',
        409,
        wikiProjectionCurrent(stored)
      )
    }

    const sensitivity = input.request.action === 'correct' ? 'restricted' : 'internal'
    const revisionId = wikiRevisionIdFor(input.tenantId, input.request.request_id)
    const persisted = await this.persistRevision({
      input,
      subject,
      stored,
      revisionId,
      sensitivity,
    })

    let result: Awaited<ReturnType<ObjectWikiGovernedActionPort['execute']>>
    try {
      result = await this.deps.governedActions.execute({
        action: WIKI_GOVERNED_ACTION[input.request.action],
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
        targetId: input.request.unit_id,
        requestId: input.request.request_id,
        reasonCode: wikiActionReasonCode(input.request.action, input.request.reason_code),
        expectedRevision: null,
        expectedPolicyRevision: fence.policyRevision,
        expectedHeadVersions: Object.fromEntries(
          unitHeads.map((head) => [head.head_key_hash, head.head_version])
        ),
        correctionText: input.request.correction_text ?? null,
        proposedScope: null,
        canonicalUpdate: null,
      })
    } catch (error) {
      const mapped = mapWikiGovernedActionError(error, wikiProjectionCurrent(stored))
      await this.settleQuietly({
        tenantId: input.tenantId,
        revisionId,
        status: mapped.statusCode === 409 ? 'conflicted' : 'rejected',
        operationId: null,
        report: null,
        errorCode: mapped.code,
        sensitivity,
      })
      throw mapped
    }

    const report = buildWikiChangeReport({
      revisionId,
      action: input.request.action,
      unitId: input.request.unit_id,
      item,
      beforeHeadVersion: input.request.expected.unit_head.head_version,
      governedActionId: result.actionId,
      operationId: result.operationId,
      exactRetry: persisted.exactRetry || result.exactRetry,
      semanticDetails: result.semantic.details,
    })
    await this.deps.revisions.settle({
      tenantId: input.tenantId,
      revisionId,
      status: 'applied',
      operationId: result.operationId,
      report,
      errorCode: null,
      sensitivity,
    })
    await this.regenerate(input)
    return report
  }

  /**
   * History for one item, or for the whole object when no item key is given. Read-only, so it
   * needs no edit rollout: a tenant that cannot act may still see what was done.
   */
  async listRevisions(input: {
    readonly tenantId: string
    readonly userId: string
    readonly objectType: ObjectWikiObjectType
    readonly objectId: string
    readonly itemKey: string | null
    readonly limit: number
  }): Promise<readonly WikiRevision[]> {
    const subject = await this.requireSubject(input)
    const history = await this.deps.revisions.listRevisions({
      tenantId: input.tenantId,
      objectRefId: subject.object_ref_id,
      itemKey: input.itemKey,
      limit: input.limit,
    })
    const access = this.deps.sourceAccess
    if (!access || history.length === 0) return history
    // A revision and its report quote entries. Any entry named in it that rests on a closed source closes it.
    const named = history.map((revision) => JSON.stringify(revision).match(UUIDS) ?? [])
    const { units } = await access({ tenantId: input.tenantId, userId: input.userId,
      unitIds: named.flat(), sourceRefs: [] })
    return units.size === 0 ? history : history.filter((_, index) => !named[index]!.some((id) => units.has(id)))
  }

  /** A revert is its own immutable revision and AU7 action, fenced against the current page/head. */
  async revert(input: ObjectWikiRevertInput): Promise<WikiChangeReport> {
    return revertObjectWikiRevision(this.deps, input, {
      requireSubject: (subjectInput) => this.requireSubject(subjectInput),
      requireEditRollout: (tenantId) => this.requireEditRollout(tenantId),
      settleQuietly: (settlement) => this.settleQuietly(settlement),
      regenerate: (readInput) => this.regenerate(readInput),
    })
  }

  private async requireSubject(input: {
    readonly tenantId: string
    readonly userId: string
    readonly objectType: ObjectWikiObjectType
    readonly objectId: string
  }): Promise<ObjectWikiSubject> {
    const subject = await this.deps.subjects.resolve(input)
    if (!subject) {
      throw new ObjectWikiItemActionError(
        'INVALID_REQUEST',
        'No readable subject (SUBJECT_UNKNOWN).',
        404
      )
    }
    return subject
  }

  /**
   * Fail-closed on the exact `semantics.wiki.edit@1.0.0` cell, with the same honest reason shape
   * the read route uses: a missing decision is not the same as an operator switching it off.
   */
  private async requireEditRollout(tenantId: string): Promise<void> {
    const rollout = await this.deps.rollout.getEffectiveRollout({
      tenant_id: tenantId,
      capability_id: OBJECT_WIKI_EDIT_CAPABILITY_ID,
      capability_version: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
    })
    if (rollout.state === 'decision_applied' && rollout.enabled) return
    const detail = `${rollout.state}, ${rollout.stage}${rollout.reason ? `: ${rollout.reason}` : ''}`
    if (rollout.state === 'decision_applied' || rollout.state === 'emergency_disabled') {
      throw new ObjectWikiItemActionError(
        'WIKI_ACTIONS_DISABLED',
        `Wiki item actions are switched off for this tenant (${detail}).`,
        403
      )
    }
    throw new ObjectWikiItemActionError(
      'AU7_DECISION_MISSING',
      `Wiki item actions have no applied governed decision for this tenant (${detail}).`,
      403
    )
  }

  private async requireFencedItem(
    input: ObjectWikiItemActionInput,
    subject: ObjectWikiSubject
  ): Promise<{ readonly stored: ObjectWikiStoredProjection; readonly item: WikiItem }> {
    const stored = await this.deps.projections.readCurrent({
      tenantId: input.tenantId,
      headKeyHash: computeObjectWikiHeadKeyHash({
        tenantId: input.tenantId,
        workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
        objectRefId: subject.object_ref_id,
        language: input.language,
      }),
    })
    if (!stored) {
      throw new ObjectWikiItemActionError(
        'WIKI_STALE_HEAD',
        'This object has no current wiki projection to act on.',
        409
      )
    }
    const expected = input.request.expected
    if (
      stored.projection_id !== expected.projection_id ||
      stored.head_version !== expected.head_version ||
      stored.unit_set_hash !== expected.unit_set_hash
    ) {
      throw new ObjectWikiItemActionError(
        'WIKI_STALE_HEAD',
        'The page this action was made on is no longer the current one.',
        409,
        wikiProjectionCurrent(stored)
      )
    }
    const item = stored.content.sections
      .flatMap((section) => section.items)
      .find((candidate) => candidate.item_key === input.itemKey)
    if (!item) {
      throw new ObjectWikiItemActionError(
        'INVALID_REQUEST',
        'This page has no item with that key.',
        404,
        wikiProjectionCurrent(stored)
      )
    }
    if (!item.unit_ids.includes(input.request.unit_id)) {
      throw new ObjectWikiItemActionError(
        'INVALID_REQUEST',
        'The unit this action targets is not cited by that item.',
        400,
        wikiProjectionCurrent(stored)
      )
    }
    return { stored, item }
  }

  private async persistRevision(args: {
    readonly input: ObjectWikiItemActionInput
    readonly subject: ObjectWikiSubject
    readonly stored: ObjectWikiStoredProjection
    readonly revisionId: string
    readonly sensitivity: ObjectWikiRevisionSensitivity
  }): Promise<PersistedInitialObjectWikiRevision> {
    const request = args.input.request
    try {
      return await this.deps.revisions.persistInitial(
        { tenantId: args.input.tenantId, editorUserId: args.input.userId },
        {
          revisionId: args.revisionId,
          workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
          targetObjectRefId: args.subject.object_ref_id,
          sourceObjectRefId: wikiRevisionSourceRefIdFor(args.input.tenantId, request.request_id),
          objectType: args.subject.object_type,
          objectId: args.subject.object_id,
          clientRevisionId: request.request_id,
          baseProjectionId: request.expected.projection_id,
          baseHeadVersion: String(request.expected.head_version),
          baseUnitSetHash: request.expected.unit_set_hash,
          operationKind: 'semantic_item',
          contentSensitivity: args.sensitivity,
          itemKey: args.input.itemKey,
          atomicUnitId: request.unit_id,
          domainBindingJson: null,
          editMode: 'structured',
          submitted: {
            contentJson: {
              schema: 'sara.object-wiki-item-action.v1',
              action: request.action,
              unit_id: request.unit_id,
              unit_head: {
                head_key_hash: request.expected.unit_head.head_key_hash,
                head_version: request.expected.unit_head.head_version,
              },
              reason_code: wikiActionReasonCode(request.action, request.reason_code),
            },
            markdown: request.correction_text ?? null,
          },
          revertsRevisionId: null,
        }
      )
    } catch (error) {
      throw mapWikiRevisionPersistenceError(error, wikiProjectionCurrent(args.stored))
    }
  }

  /**
   * The revision is durable and the head has already moved, so a queue failure must not turn a
   * successful action into an error the user sees. The next read enqueues again regardless.
   */
  private async regenerate(input: ObjectWikiReadInput): Promise<void> {
    if (!this.deps.regeneration) return
    try {
      await this.deps.regeneration.enqueueRegeneration({
        tenantId: input.tenantId,
        userId: input.userId,
        objectType: input.objectType,
        objectId: input.objectId,
        language: input.language,
      })
    } catch (error) {
      this.deps.onRegenerationError?.(error)
    }
  }

  private async settleQuietly(
    input: Parameters<ObjectWikiRevisionWritePort['settle']>[0]
  ): Promise<void> {
    try {
      await this.deps.revisions.settle(input)
    } catch {
      // The governed failure is the answer the caller needs; a failed status write must not
      // replace it with a different, less true one. The row stays `interpreting` and is visible.
    }
  }
}
