import { restoreObjectWikiProjection, ObjectWikiRestoreError } from './ObjectWikiProjectionRestore'
import type { ObjectWikiObjectType, ObjectWikiPage } from '@sara/contracts'

import type {
  AtomicUnitEffectiveRollout,
  AtomicUnitRolloutService,
} from '../../atomic-units/AtomicUnitRolloutService'
import {
  buildObjectWikiInput,
  ObjectWikiSubjectNotFoundError,
  type ObjectWikiContextReadPort,
  type ObjectWikiReadInput,
} from './ObjectWikiInputAssembler'
import {
  NO_PARTICIPANT_THREADS,
  type ObjectWikiParticipantThreadResolver,
  type ObjectWikiSubjectAddressResolver,
} from './ObjectWikiParticipation'
import { objectWikiVocabularyFor } from './ObjectWikiFamilyVocabularies'
import type { ObjectWikiProjectionGenerator } from './ObjectWikiProjectionGenerator'
import type { ObjectWikiSemanticReviewer } from './ObjectWikiSemanticReview'
import type { WikiEvidencePeekReader } from './evidence-peek/WikiEvidencePeekReader'
import {
  OBJECT_WIKI_EDIT_CAPABILITY_ID,
  OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
  OBJECT_WIKI_MAX_GENERATION_UNITS,
  OBJECT_WIKI_MODEL_MAX_TOKENS,
  OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
  OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION,
  objectWikiPromptVersionFor,
  OBJECT_WIKI_RENDERER_VERSION,
  OBJECT_WIKI_WORKSPACE_KEY,
  computeObjectWikiFingerprint,
  computeObjectWikiGenerationIdentity,
  computeObjectWikiHeadKeyHash,
  type ObjectWikiCachedSourceAdmission,
  type ObjectWikiFamilyVocabulary,
  type ObjectWikiInput,
  type ObjectWikiPersistedContent,
  type ObjectWikiSubject,
} from './ObjectWikiProjectionContracts'
import type {
  ObjectWikiProjectionPersistence,
  ObjectWikiStoredProjection,
} from './ObjectWikiProjectionPersistence'
import { runObjectWikiGeneration, type ObjectWikiGenerationRunDeps } from './ObjectWikiGenerationRun'
import {
  SETTLED_REGENERATION,
  assembleObjectWikiPage,
  type ObjectWikiRevisionReader,
  type ObjectWikiRevisionScope as RevisionScope,
  type ServeOptions,
} from './ObjectWikiPageAssembler'
import { objectWikiPageSources, pageForReader, type ObjectWikiSourceAccess } from './ObjectWikiReaderSources'
import type { ObjectWikiStalenessProbe } from './ObjectWikiStalenessProbe'
import {
  countUnitsBehindSignal,
  enqueueRegenerationSignal,
  peekRegenerationSignal,
  withoutFailureOvertakenByPage,
  type ObjectWikiPageRef,
  type ObjectWikiSignalPorts,
} from './ObjectWikiStalenessSignals'
import {
  OBJECT_WIKI_REGENERATION_IDLE,
  type ObjectWikiRegenerationJobState,
  type ObjectWikiRegenerationQueuePort,
  type ObjectWikiRestoreRequest,
} from './ObjectWikiRegenerationQueue'
import { renderObjectWikiContent } from './ObjectWikiRenderer'
import type { ObjectWikiSourceCitationResolver } from './ObjectWikiSourceCitationResolver'
import {
  readObjectWikiContextWithVirtualUnits,
  type ObjectWikiVirtualUnitProviders,
} from './ObjectWikiVirtualUnits'

export {
  computeObjectWikiFingerprint,
  computeObjectWikiHeadKeyHash,
} from './ObjectWikiProjectionContracts'
export {
  ObjectWikiRolloutDeniedError,
  ObjectWikiSubjectNotFoundError,
  type ObjectWikiContextReadPort,
  type ObjectWikiReadInput,
} from './ObjectWikiInputAssembler'
export {
  NO_PARTICIPANT_THREADS,
  type ObjectWikiParticipantThreadResolver,
  type ObjectWikiParticipantThreads,
  type ObjectWikiSubjectAddressResolver,
} from './ObjectWikiParticipation'

/**
 * A read never generates, and never reads a unit (owner ruling
 * and its 2026-09-05 successor).
 *
 * Two costs were removed. `readOrGenerate` awaited a 100-300 s provider call inside the HTTP route
 * and the chat `workspace_read` -- measured 128 s on the owner's own turn -- and the projection
 * lifecycle trigger made that the NORMAL path, not the rare one. Then the fingerprint that decided
 * staleness needed the whole unit context: 2.4 s to resolve participating threads plus 57.7 s to
 * read them at 106 threads, per page view, for a page that had not changed.
 *
 * So `read` serves the stored page from cheap signals alone and enqueues. `regenerate` is the
 * synchronous path and stays: the worker runner and the operator script call it, past the queue.
 */
export interface ObjectWikiSubjectResolver {
  resolve(input: {
    readonly tenantId: string
    readonly userId: string
    readonly objectType: ObjectWikiObjectType
    readonly objectId: string
  }): Promise<ObjectWikiSubject | null>
}

export type { ObjectWikiRevisionReader } from './ObjectWikiPageAssembler'

export interface ObjectWikiProjectionServiceDependencies {
  readonly authorizeRestore?: (tenantId: string, userId: string) => Promise<boolean>
  readonly cachedSourceAdmission: ObjectWikiCachedSourceAdmission
  readonly contextRead: ObjectWikiContextReadPort
  readonly rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
  readonly persistence: ObjectWikiProjectionPersistence
  readonly generator: Pick<ObjectWikiProjectionGenerator, 'generate'>
  readonly reviewer: Pick<ObjectWikiSemanticReviewer, 'review'>
  readonly evidence: ObjectWikiGenerationRunDeps['evidence']
  readonly persistReviewDiagnostics?: ObjectWikiGenerationRunDeps['persistReviewDiagnostics']
  readonly citations: ObjectWikiSourceCitationResolver
  readonly subjects: ObjectWikiSubjectResolver
  /**
   * Optional so tests and family projections without a participation model compose without it;
   * production wires the Kysely resolver, and an absent port only narrows the page back to the
   * subject's own units (the pre-inclusion behavior), never to an error.
   */
  readonly participantThreads?: ObjectWikiParticipantThreadResolver
  /** The subject's own addresses; see `ObjectWikiSubjectAddressResolver`. */
  readonly subjectAddresses?: ObjectWikiSubjectAddressResolver
  /** Virtual-unit providers by registry key; see `ObjectWikiVirtualUnits` for the seam and policy. */
  readonly virtualUnits?: ObjectWikiVirtualUnitProviders
  readonly onVirtualUnitError?: (error: unknown, providerKey: string) => void
  readonly revisions?: ObjectWikiRevisionReader
  /** Which sources of a page are private to somebody else than the reader. */
  readonly sourceAccess?: ObjectWikiSourceAccess
  /**
   * Required, not optional: a composition without a queue would have no way to say "this page is
   * behind" and the temptation would be to generate here instead. Every caller must decide.
   */
  readonly queue: ObjectWikiRegenerationQueuePort
  /**
   * How the served read decides a page is behind, without reading a unit. Required for the same
   * reason `queue` is: a composition without it would have to fall back to the fingerprint, which
   * is the 22-82 s context read this change exists to remove.
   */
  readonly staleness: ObjectWikiStalenessProbe
  /** Observability for an enqueue that threw; the page reports the failure either way. */
  readonly onQueueError?: (error: unknown) => void
  readonly labelRegistryVersion: string
  readonly clock?: () => Date
}

export { objectWikiVocabularyFor } from './ObjectWikiFamilyVocabularies'

export type ObjectWikiSafePageUnavailableReason =
  | 'NO_SAFE_STORED_PAGE'
  | 'SOURCE_ADMISSION_CHANGED'

/**
 * No stored page may be served under the request's current source policy, so a replacement is
 * requested through the existing queue. A normal read must not synchronously assemble the
 * complete unit context: that work belongs to `regenerate`, on the far side of the queue.
 */
export class ObjectWikiSafePageUnavailableError extends Error {
  readonly code = 'WIKI_SAFE_PAGE_UNAVAILABLE' as const

  constructor(
    readonly reason: ObjectWikiSafePageUnavailableReason,
    readonly regeneration: ObjectWikiRegenerationJobState
  ) {
    super(`No safely readable wiki page is available (${reason})`)
    this.name = 'ObjectWikiSafePageUnavailableError'
  }
}

export class ObjectWikiProjectionService {
  private readonly inFlight = new Map<string, Promise<ObjectWikiPage>>()
  private readonly clock: () => Date
  private readonly signals: ObjectWikiSignalPorts

  constructor(private readonly deps: ObjectWikiProjectionServiceDependencies) {
    this.clock = deps.clock ?? (() => new Date())
    this.signals = { queue: deps.queue, staleness: deps.staleness, onError: deps.onQueueError }
  }

  /** Serve the page. Never generates, never reads a unit. Named `read`, not `readOrGenerate`. */
  async read(input: ObjectWikiReadInput): Promise<ObjectWikiPage> {
    const page = await this.resolve(input, false)
    if (!this.deps.sourceAccess) return page
    // Every way that gives out a page reads it here, so this one check per page covers them all.
    return pageForReader(page, await this.deps.sourceAccess({
      tenantId: input.tenantId, userId: input.userId, ...objectWikiPageSources(page),
    }))
  }

  /**
   * Generate synchronously and persist. The ONLY synchronous generation left in the product (owner
   * ruling 2026-09-05): the worker runner on the far side of the queue calls it, and so does the
   * operator `--live` verification script. A route, a read adapter or an item action must not.
   */
  regenerate(
    input: ObjectWikiReadInput,
    options?: {
      readonly assessmentRevision?: string
      readonly assessmentGeneration?: number
      readonly restore?: ObjectWikiRestoreRequest
    }
  ): Promise<ObjectWikiPage> {
    return this.resolve(input, true, options)
  }

  /** Queue a rewrite after an item revision, without assembling a page the action will not return. */
  async enqueueRegeneration(
    input: ObjectWikiReadInput,
    origin: 'item_action' | 'manual' = 'item_action'
  ): Promise<ObjectWikiRegenerationJobState> {
    const subject = await this.deps.subjects.resolve(input)
    if (!subject) throw new ObjectWikiSubjectNotFoundError('SUBJECT_UNKNOWN')
    const ref = pageRef(subject, input)
    return enqueueRegenerationSignal(this.signals, ref, null, origin, this.clock())
  }

  /** Owner/Admin restore requests only queue work; only the canonical runner writes a head. */
  async enqueueRestore(input: ObjectWikiReadInput, restore: ObjectWikiRestoreRequest) {
    if (input.objectType !== 'contact' || !this.deps.authorizeRestore ||
      !await this.deps.authorizeRestore(input.tenantId, input.userId)) {
      throw new ObjectWikiRestoreError('WIKI_RESTORE_FORBIDDEN', 403)
    }
    const subject = await this.deps.subjects.resolve(input)
    if (!subject || !this.deps.persistence.readVersion) throw new ObjectWikiRestoreError('WIKI_RESTORE_VERSION_NOT_FOUND', 404)
    const version = await this.deps.persistence.readVersion({ tenantId: input.tenantId,
      objectRefId: subject.object_ref_id, language: input.language, projectionId: restore.projection_id })
    if (!version || version.content.generation.state !== 'current') {
      throw new ObjectWikiRestoreError('WIKI_RESTORE_VERSION_NOT_FOUND', 404)
    }
    const current = await this.deps.persistence.readCurrent({ tenantId: input.tenantId,
      headKeyHash: computeObjectWikiHeadKeyHash({ tenantId: input.tenantId,
        workspaceKey: OBJECT_WIKI_WORKSPACE_KEY, objectRefId: subject.object_ref_id, language: input.language }) })
    if (current && current.unit_set_hash !== version.unitSetHash) {
      throw new ObjectWikiRestoreError('WIKI_RESTORE_UNIT_SET_CHANGED', 409)
    }
    return this.deps.queue.enqueue({ ...pageRef(subject, input), fingerprint: null,
      origin: 'restore', restore })
  }

  private async resolve(
    input: ObjectWikiReadInput,
    force: boolean,
    options?: {
      readonly assessmentRevision?: string
      readonly assessmentGeneration?: number
      readonly restore?: ObjectWikiRestoreRequest
    }
  ): Promise<ObjectWikiPage> {
    const subject = await this.deps.subjects.resolve(input)
    if (!subject) throw new ObjectWikiSubjectNotFoundError('SUBJECT_UNKNOWN')
    const vocabulary = objectWikiVocabularyFor(subject.object_type)
    const headKeyHash = computeObjectWikiHeadKeyHash({
      tenantId: input.tenantId,
      workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
      objectRefId: subject.object_ref_id,
      language: input.language,
    })
    const now = this.clock()
    const [rollout, editRollout] = await Promise.all([
      this.deps.rollout.getEffectiveRollout({
        tenant_id: input.tenantId,
        capability_id: OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
        capability_version: OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION,
      }),
      this.deps.rollout.getEffectiveRollout({
        tenant_id: input.tenantId,
        capability_id: OBJECT_WIKI_EDIT_CAPABILITY_ID,
        capability_version: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
      }),
    ])
    const scope: RevisionScope = { tenantId: input.tenantId, objectRefId: subject.object_ref_id }
    const generationAllowed = rollout.enabled
    const rolloutApplied =
      rollout.state === 'decision_applied' || rollout.state === 'emergency_disabled'

    // Serve cached content after source-admission metadata checks, without decrypting/rebuilding
    // unit context. Staleness uses stored identity and cheap count/queue signals: full context
    // previously measured 2.4s thread resolution +57.7s context reads for106 unchanged threads.
    let cachedAdmissionChanged = false
    if (!force && rolloutApplied) {
      const stored = await this.deps.persistence.readServable({
        tenantId: input.tenantId,
        headKeyHash,
      })
      if (stored?.source_admission_certified) {
        return this.serveStored({
          input,
          subject,
          scope,
          stored,
          editRollout,
          generationAllowed,
          now,
        })
      }
      cachedAdmissionChanged = stored !== null
    }

    // Certification belongs on the worker side. A legacy current page can be admitted and stamped
    // without paying for a provider call; a stale head still follows the normal regeneration path.
    if (force && rolloutApplied && !options?.restore) {
      const current = await this.deps.persistence.readCurrent({
        tenantId: input.tenantId,
        headKeyHash,
      })
      if (
        current &&
        !current.source_admission_certified &&
        (await this.canReuseForCertification(current, input, subject))
      ) {
        const sourceAdmissionEpoch =
          await this.deps.persistence.beginSourceAdmissionCertification(input.tenantId)
        const certification = await this.deps.cachedSourceAdmission.certifyProjection({
          tenantId: input.tenantId,
          userId: input.userId,
          objectRefId: subject.object_ref_id,
          projectionId: current.projection_id,
          scopeObjectRefIds: current.content.included_object_refs,
        })
        if (certification.admitted) {
          const status = await this.deps.persistence.certifyCurrent({
            tenantId: input.tenantId,
            projectionId: current.projection_id,
            expectedEpoch: sourceAdmissionEpoch,
            objectRefId: subject.object_ref_id,
            objectType: subject.object_type,
            objectId: subject.object_id,
            language: input.language,
            userId: input.userId,
            manifest: certification.manifest,
          })
          if (status === 'admission_epoch_conflict') {
            throw new Error('OBJECT_WIKI_SOURCE_ADMISSION_EPOCH_CONFLICT')
          }
          if (status === 'certified') {
            return this.serveStored({
              input,
              subject,
              scope,
              stored: {
                ...current,
                source_admission_certified: true,
                source_refresh_pending: false,
              },
              editRollout,
              generationAllowed,
              now,
            })
          }
        }
      }
    }

    // A governed read with no admitted stored page must stay on the queue side of the read/write
    // boundary. In particular, an RLS-hidden head is deliberately indistinguishable from an absent
    // head here: neither may be served, and neither justifies rebuilding as part of the request.
    // The worker's `regenerate` path below owns the complete context read and publishes the next
    // safe head. A null fingerprint is intentional; item actions already use the same signal, and
    // the worker computes the authoritative fingerprint from the complete admitted context.
    if (!force && rolloutApplied && generationAllowed) {
      const reason: ObjectWikiSafePageUnavailableReason = cachedAdmissionChanged
        ? 'SOURCE_ADMISSION_CHANGED'
        : 'NO_SAFE_STORED_PAGE'
      const regeneration = await enqueueRegenerationSignal(
        this.signals,
        pageRef(subject, input),
        null,
        'read',
        now
      )
      throw new ObjectWikiSafePageUnavailableError(reason, regeneration)
    }

    // Everything below reads the whole context: forced regeneration, or a first-ever page for a
    // tenant without an enabled, applied rollout decision (which renders units verbatim because no
    // worker is allowed to persist a replacement).
    const participantThreads = this.deps.participantThreads
      ? await this.deps.participantThreads.resolveThreadRefs({
          tenantId: input.tenantId,
          subject,
        })
      : NO_PARTICIPANT_THREADS
    // The subject's own addresses, on the same trip as its threads. Read-time identity only: it
    // decides who a statement is about and is never written to the page.
    const subjectAddresses = this.deps.subjectAddresses
      ? await this.deps.subjectAddresses.resolveSubjectAddresses({
          tenantId: input.tenantId,
          subject,
        })
      : []
    const context = await readObjectWikiContextWithVirtualUnits(
      this.deps,
      input,
      subject,
      participantThreads
    )
    const assembled = await buildObjectWikiInput(
      this.deps.citations,
      input,
      subject,
      vocabulary,
      context,
      subjectAddresses
    )
    const wikiInput: ObjectWikiInput =
      subjectAddresses.length > 0
        ? { ...assembled, subject_addresses: subjectAddresses }
        : assembled
    const sourceAdmission = force
      ? await this.deps.cachedSourceAdmission.certifySourceRefs({
          tenantId: input.tenantId,
          userId: input.userId,
          sourceObjectRefIds: [
            subject.object_ref_id,
            ...wikiInput.units.flatMap((unit) =>
              unit.sources.map((source) => source.object_ref_id)
            ),
          ],
          scopeObjectRefIds: participantThreads.refs,
        })
      : null
    if (sourceAdmission && !sourceAdmission.admitted) {
      throw new Error('OBJECT_WIKI_SOURCE_ADMISSION_REJECTED')
    }
    const fingerprint = computeObjectWikiFingerprint({
      unit_set_hash: wikiInput.unit_set_hash,
      assessment_ids: wikiInput.assessment_ids,
      heads: wikiInput.heads,
      language: input.language,
      prompt_version: objectWikiPromptVersionFor(subject.object_type),
      renderer_version: OBJECT_WIKI_RENDERER_VERSION,
      family_schema: vocabulary.content_schema,
      model_output_budget: OBJECT_WIKI_MODEL_MAX_TOKENS,
      generation_unit_budget: OBJECT_WIKI_MAX_GENERATION_UNITS,
    })

    // No governed decision for this exact tenant and version: nothing may be persisted, so the
    // units the AU4 read allowed are shown deterministically and the page says why it is disabled.
    if (!rolloutApplied) {
      const content = renderObjectWikiContent({
        input: wikiInput,
        validation: null,
        vocabulary,
        now,
        fingerprint,
        generation: {
          state: 'deterministic',
          reason: `ROLLOUT_${rollout.state.toUpperCase()}`,
          model: null,
          prompt_version: null,
        },
      })
      return this.assemble(content, null, editRollout, {
        state: 'disabled',
        in_progress: false,
        reason: `ROLLOUT_DENIED:${rollout.state}`,
        detail: rollout.reason,
      })
    }

    if (!force) {
      return this.serveFirstPage({
        input,
        subject,
        scope,
        vocabulary,
        wikiInput,
        fingerprint,
        editRollout,
        generationAllowed,
        now,
        reason: cachedAdmissionChanged ? 'SOURCE_ADMISSION_CHANGED' : undefined,
      })
    }

    // Forced generation uses in-process single flight; cross-process exclusion remains the
    // queue's one-job-per-page rule and the commit advisory lock, preventing duplicate calls/CAS.
    const inFlight = this.inFlight.get(headKeyHash)
    if (inFlight) return inFlight

    const generation = this.generate({
      input,
      subject,
      vocabulary,
      wikiInput,
      participantThreadRefs: participantThreads.refs,
      fingerprint,
      headKeyHash,
      rollout,
      editRollout,
      now,
      ...(options?.assessmentRevision
        ? { assessmentRevision: options.assessmentRevision }
        : {}),
      ...(options?.assessmentGeneration !== undefined
        ? { assessmentGeneration: options.assessmentGeneration }
        : {}),
      ...(options?.restore ? { restore: options.restore } : {}),
    }).finally(() => this.inFlight.delete(headKeyHash))
    this.inFlight.set(headKeyHash, generation)
    return generation
  }

  private async canReuseForCertification(
    stored: ObjectWikiStoredProjection,
    input: ObjectWikiReadInput,
    subject: ObjectWikiSubject
  ): Promise<boolean> {
    if (!stored.exposed || stored.content.generation.state === 'deterministic') return false
    const identity = computeObjectWikiGenerationIdentity({
      language: input.language,
      prompt_version: objectWikiPromptVersionFor(subject.object_type),
      renderer_version: OBJECT_WIKI_RENDERER_VERSION,
      family_schema: objectWikiVocabularyFor(subject.object_type).content_schema,
      model_output_budget: OBJECT_WIKI_MODEL_MAX_TOKENS,
      generation_unit_budget: OBJECT_WIKI_MAX_GENERATION_UNITS,
    })
    if (
      stored.content.generation_identity
        ? stored.content.generation_identity !== identity
        : stored.content.generation.renderer_version !== OBJECT_WIKI_RENDERER_VERSION ||
          stored.content.generation.prompt_version !== objectWikiPromptVersionFor(subject.object_type)
    ) {
      return false
    }
    const watched = stored.content.included_object_refs?.length
      ? stored.content.included_object_refs
      : [subject.object_ref_id]
    return (
      (await countUnitsBehindSignal(this.signals, this.deps.participantThreads, {
        tenantId: input.tenantId,
        subject,
        watched,
        since: stored.generated_at,
        empty: stored.content.coverage.unit_count === 0,
      })) === 0
    )
  }

  /**
   * A page that exists, served without reading a single unit.
   *
   * Stored certification and projection state replace per-read source revalidation:
   *
   *  - `stored.exposed` -- the projection lifecycle trigger NULLs the head pointer when a unit head
   *    it watches moves. Free: it arrives with the record.
   *  - the generation identity -- the half of the fingerprint that does not depend on the units
   *    (renderer, prompt, family schema, both budgets), hashed, so a version or budget bump still
   *    re-renders every stored page. Free: a string compare.
   * Source and admission-policy mutations invalidate the certification synchronously and the
   * prepared.advance lane discovers that stored marker. A read that reaches this method therefore
   * never re-reads source units. Contact pages also report manual updates from the queue.
   */
  private async serveStored(args: {
    readonly input: ObjectWikiReadInput
    readonly subject: ObjectWikiSubject
    readonly scope: RevisionScope
    readonly stored: ObjectWikiStoredProjection
    readonly editRollout: AtomicUnitEffectiveRollout
    readonly generationAllowed: boolean
    readonly now: Date
  }): Promise<ObjectWikiPage> {
    const { stored, input, subject } = args
    const identity = computeObjectWikiGenerationIdentity({
      language: input.language,
      prompt_version: objectWikiPromptVersionFor(subject.object_type),
      renderer_version: OBJECT_WIKI_RENDERER_VERSION,
      family_schema: objectWikiVocabularyFor(subject.object_type).content_schema,
      model_output_budget: OBJECT_WIKI_MODEL_MAX_TOKENS,
      generation_unit_budget: OBJECT_WIKI_MAX_GENERATION_UNITS,
    })
    // Pages written before 0851 carry no identity hash. Comparing the two versions they DO carry is
    // the honest fallback: it misses a pure budget change, and that heals on the next regeneration.
    const identityStale = stored.content.generation_identity
      ? stored.content.generation_identity !== identity
      : stored.content.generation.renderer_version !== OBJECT_WIKI_RENDERER_VERSION ||
        stored.content.generation.prompt_version !== objectWikiPromptVersionFor(subject.object_type)

    // A stored deterministic page is a page whose generation FAILED. While generation is allowed it
    // is still owed a rewrite, so it is not settled -- it just no longer blocks the reader.
    const deterministicRetry =
      args.generationAllowed && stored.content.generation.state === 'deterministic'
    const behind =
      !stored.exposed || stored.source_refresh_pending || identityStale || deterministicRetry

    const reason = !behind
      ? stored.content.generation.reason
      : !args.generationAllowed
        ? 'REGENERATION_DISABLED'
        : !stored.exposed
          ? 'PROJECTION_INVALIDATED'
          : stored.source_refresh_pending
            ? 'SOURCE_ADMISSION_CHANGED'
            : identityStale
              ? 'GENERATION_IDENTITY_CHANGED'
              : 'DETERMINISTIC_RETRY'

    // A manual contact refresh can fail even while the old certification remains current.
    const ref = pageRef(subject, input)
    const job = behind && args.generationAllowed
      ? await enqueueRegenerationSignal(this.signals, ref, null, 'read', args.now)
      : subject.object_type === 'contact' && args.generationAllowed
        ? await peekRegenerationSignal(this.signals, ref)
        : OBJECT_WIKI_REGENERATION_IDLE

    // A failure the page's own content has already overtaken is history, not state (issue 0909).
    // This is the only place both facts meet -- the queue sees jobs, the head record is here -- so
    // the comparison is made here and its policy lives with the other signal policies.
    const reported = withoutFailureOvertakenByPage(job, stored.generated_at)
    const pending = reported.status === 'queued' || reported.status === 'running'
    const regeneration: ObjectWikiPage['generation']['regeneration'] = {
      ...reported,
      units_newer_than_page: behind || reported.status === 'failed' ? null : 0,
    }
    if (!behind && reported.status === 'none') {
      return this.serve(stored, args.scope, args.editRollout, {
        state: stored.content.generation.state,
        in_progress: false,
        reason,
        regeneration,
      })
    }
    return this.serve(stored, args.scope, args.editRollout, {
      state: pending ? 'regenerating' : 'stale',
      in_progress: pending,
      reason,
      regeneration,
    })
  }

  /**
   * Complete deterministic fallback while generation is disabled. No worker may persist a page in
   * that state, so the request reads the admitted context rather than claiming an empty page. An
   * enabled rollout takes the queued fast-failure path before reaching this method.
   */
  private async serveFirstPage(args: {
    readonly input: ObjectWikiReadInput
    readonly subject: ObjectWikiSubject
    readonly scope: RevisionScope
    readonly vocabulary: ObjectWikiFamilyVocabulary
    readonly wikiInput: ObjectWikiInput
    readonly fingerprint: string
    readonly editRollout: AtomicUnitEffectiveRollout
    readonly generationAllowed: boolean
    readonly now: Date
    readonly reason?: string
  }): Promise<ObjectWikiPage> {
    const job = args.generationAllowed
      ? await enqueueRegenerationSignal(
          this.signals,
          pageRef(args.subject, args.input),
          args.fingerprint,
          'read',
          args.now
        )
      : OBJECT_WIKI_REGENERATION_IDLE
    const pending = job.status === 'queued' || job.status === 'running'
    const reason = args.reason ?? (args.generationAllowed ? 'NO_PAGE_YET' : 'REGENERATION_DISABLED')
    const content = renderObjectWikiContent({
      input: args.wikiInput,
      validation: null,
      vocabulary: args.vocabulary,
      now: args.now,
      fingerprint: args.fingerprint,
      generation: { state: 'deterministic', reason, model: null, prompt_version: null },
    })
    return this.assemble(content, null, args.editRollout, {
      state: pending ? 'regenerating' : 'deterministic',
      in_progress: pending,
      reason,
      // `null`, not 0: nothing is stored, so "behind by nothing" would be a different claim than
      // "there is no page to be behind".
      regeneration: { ...job, units_newer_than_page: null },
    })
  }

  /**
   * The generating path, and the only caller of it. Turns the outcome into a page; the generation
   * itself lives in `ObjectWikiGenerationRun`, on the far side of the queue from every request.
   */
  private async generate(args: {
    readonly input: ObjectWikiReadInput
    readonly subject: ObjectWikiSubject
    readonly vocabulary: ObjectWikiFamilyVocabulary
    readonly wikiInput: ObjectWikiInput
    readonly participantThreadRefs: readonly string[]
    readonly fingerprint: string
    readonly headKeyHash: string
    readonly rollout: AtomicUnitEffectiveRollout
    readonly editRollout: AtomicUnitEffectiveRollout
    readonly now: Date
    readonly assessmentRevision?: string
    readonly assessmentGeneration?: number
    readonly restore?: ObjectWikiRestoreRequest
  }): Promise<ObjectWikiPage> {
    const scope: RevisionScope = {
      tenantId: args.input.tenantId,
      objectRefId: args.subject.object_ref_id,
    }
    const generationDeps = {
        generator: this.deps.generator,
        reviewer: this.deps.reviewer,
        evidence: this.deps.evidence,
        persistReviewDiagnostics: this.deps.persistReviewDiagnostics,
        persistence: this.deps.persistence,
        sourceAccess: this.deps.sourceAccess,
        revalidateSourceAdmission: async () => {
          const expectedEpoch =
            await this.deps.persistence.beginSourceAdmissionCertification(args.input.tenantId)
          const certification = await this.deps.cachedSourceAdmission.certifySourceRefs({
            tenantId: args.input.tenantId,
            userId: args.input.userId,
            sourceObjectRefIds: [
              args.subject.object_ref_id,
              ...args.wikiInput.units.flatMap((unit) =>
                unit.sources.map((source) => source.object_ref_id)
              ),
            ],
            scopeObjectRefIds: args.participantThreadRefs,
          })
          return { expectedEpoch, certification }
        },
        labelRegistryVersion: this.deps.labelRegistryVersion,
    }
    const outcome = args.restore
      ? await restoreObjectWikiProjection({ ...generationDeps, authorizeRestore: this.deps.authorizeRestore }, args, args.restore)
      : await runObjectWikiGeneration(generationDeps, args)
    const options: ServeOptions = {
      state: outcome.state,
      in_progress: false,
      reason: outcome.reason,
      regeneration: SETTLED_REGENERATION,
    }
    if (outcome.served) return this.serve(outcome.served, scope, args.editRollout, options)
    return this.assemble(
      outcome.content,
      outcome.projection,
      args.editRollout,
      options,
      outcome.projection ? scope : undefined
    )
  }

  private serve(
    stored: ObjectWikiStoredProjection,
    scope: RevisionScope,
    editRollout: AtomicUnitEffectiveRollout,
    options: ServeOptions
  ): Promise<ObjectWikiPage> {
    return this.assemble(
      stored.content,
      {
        projection_id: stored.projection_id,
        head_version: stored.head_version,
        unit_set_hash: stored.unit_set_hash,
      },
      editRollout,
      options,
      scope
    )
  }

  private assemble(
    content: ObjectWikiPersistedContent,
    projection: ObjectWikiPage['projection'],
    editRollout: AtomicUnitEffectiveRollout,
    options: ServeOptions,
    scope?: RevisionScope
  ): Promise<ObjectWikiPage> {
    return assembleObjectWikiPage({
      revisions: this.deps.revisions,
      content,
      projection,
      editRollout,
      options,
      scope,
    })
  }
}

/** The page one signal is about, gathered from the subject and the read that asked for it. */
function pageRef(subject: ObjectWikiSubject, input: ObjectWikiReadInput): ObjectWikiPageRef {
  return {
    tenantId: input.tenantId,
    objectRefId: subject.object_ref_id,
    objectType: subject.object_type,
    objectId: subject.object_id,
    language: input.language,
    userId: input.userId,
  }
}
