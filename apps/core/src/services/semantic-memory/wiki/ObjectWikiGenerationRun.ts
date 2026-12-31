import type { ObjectWikiPage } from '@sara/contracts'

import { objectWikiPageSources, type ObjectWikiSourceAccess } from './ObjectWikiReaderSources'
import type { AtomicUnitEffectiveRollout } from '../../atomic-units/AtomicUnitRolloutService'
import { validateObjectWikiGeneration } from './ObjectWikiGenerationValidator'
import type { ObjectWikiReadInput } from './ObjectWikiInputAssembler'
import { computeObjectWikiGenerationIdentity } from './ObjectWikiIdentity'
import {
  ObjectWikiSourceWithdrawnError,
  type ObjectWikiGenerationAttempt,
  type ObjectWikiProjectionGenerator,
} from './ObjectWikiProjectionGenerator'
import {
  OBJECT_WIKI_MAX_GENERATION_UNITS,
  OBJECT_WIKI_MODEL_MAX_TOKENS,
  objectWikiPromptVersionFor,
  OBJECT_WIKI_RENDERER_VERSION,
  type ObjectWikiFamilyVocabulary,
  type ObjectWikiInput,
  type ObjectWikiPersistedContent,
  type ObjectWikiSourceAdmissionCertification,
  type ObjectWikiSubject,
} from './ObjectWikiProjectionContracts'
import type {
  ObjectWikiProjectionPersistence,
  ObjectWikiStoredProjection,
} from './ObjectWikiProjectionPersistence'
import {
  SETTLED_REGENERATION,
  assembleObjectWikiPage,
} from './ObjectWikiPageAssembler'
import { renderObjectWikiContent } from './ObjectWikiRenderer'
import {
  ObjectWikiSemanticReviewError,
  objectWikiSemanticReviewCandidates,
  type ObjectWikiSemanticReviewEvidence,
  type ObjectWikiSemanticReviewUnitEvidence,
  type ObjectWikiSemanticReviewDiagnostics,
  type ObjectWikiSemanticReviewer,
} from './ObjectWikiSemanticReview'
import type { WikiEvidencePeekReader } from './evidence-peek/WikiEvidencePeekReader'

/**
 * The generating half of the object wiki: one provider call, validation, deterministic render, and
 * the governed commit. Everything on the far side of the queue.
 *
 * Split out of `ObjectWikiProjectionService` when the 0851 read-path rewrite pushed that module past
 * the 600-line bound, and the seam is the one the ruling itself draws: this file is the only place
 * a page is WRITTEN, and nothing a request touches may call it. It returns an outcome rather than a
 * page, because turning an outcome into a page is the serving half's job.
 */

/**
 * The stored reason of a page that was written without a provider call because there was nothing
 * to narrate (findings register F13, 2026-10-08).
 *
 * The writer's own rule 6 already says "Leave it empty only when there are no units at all", so a
 * call with an empty unit list asks the model to return nothing — and was paid for: nine contact
 * pages on Demo had no unit and a model name. An empty unit list now renders deterministically.
 *
 * The page is stored as `current`, not `deterministic`, and that is a statement about the page,
 * not a relabelling: `deterministic` means "generation failed, a rewrite is owed", and the served
 * read re-enqueues such a page on every read (`DETERMINISTIC_RETRY`). Nothing failed here and
 * nothing is owed — the page says everything the units say. What marks it as not model-written is
 * `generation.model: null` together with this reason.
 */
export const OBJECT_WIKI_NO_UNITS_REASON = 'NO_UNITS' as const

/** A failed replacement must not overwrite an already validated profile (DM 28.10., 20:52Z). */
export class ObjectWikiGenerationPreservedError extends Error {
  readonly code = 'OBJECT_WIKI_GENERATION_PRESERVED'
  constructor(
    readonly feedback: { readonly reason: string; readonly detail: string },
    readonly terminal: boolean
  ) {
    super('Die neue Profilfassung wurde nicht gespeichert. Die bisherige Seite bleibt erhalten.')
  }
}

export interface ObjectWikiGenerationRunDeps {
  readonly sourceAccess?: ObjectWikiSourceAccess
  readonly generator: Pick<ObjectWikiProjectionGenerator, 'generate'>
  readonly reviewer: Pick<ObjectWikiSemanticReviewer, 'review'>
  readonly evidence: Pick<WikiEvidencePeekReader, 'read'> & Partial<Pick<WikiEvidencePeekReader, 'forReview'>>
  readonly persistReviewDiagnostics?: (input: {
    tenantId: string; jobId: string; generation: number
    diagnostics: ObjectWikiSemanticReviewDiagnostics
  }) => Promise<void>
  readonly persistence: ObjectWikiProjectionPersistence
  readonly revalidateSourceAdmission: () => Promise<{
    readonly expectedEpoch: number
    readonly certification: ObjectWikiSourceAdmissionCertification
  }>
  readonly labelRegistryVersion: string
}

export interface ObjectWikiGenerationOutcome {
  readonly content: ObjectWikiPersistedContent
  /** Set only when a head conflict made another writer's record the one to serve. */
  readonly served: ObjectWikiStoredProjection | null
  readonly projection: ObjectWikiPage['projection']
  readonly state: ObjectWikiPage['generation']['state']
  readonly reason: string | null
}

export async function runObjectWikiGeneration(
  deps: ObjectWikiGenerationRunDeps,
  args: {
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
  }
): Promise<ObjectWikiGenerationOutcome> {
  let attempt: ObjectWikiGenerationAttempt | null = null
  let reason: string | null = null
  const recheckSource = async () => {
    if (!(await deps.revalidateSourceAdmission()).certification.admitted) throw new ObjectWikiSourceWithdrawnError()
  }
  // Admitted units, stored and virtual alike: a page with one canonical fact is not empty.
  const nothingToNarrate = args.wikiInput.units.length === 0
  // The page is shared. Somebody who cannot open all it rests on would build a poorer one over it.
  if (deps.sourceAccess) {
    const current = await deps.persistence.readServable({ tenantId: args.input.tenantId, headKeyHash: args.headKeyHash })
    if (current) {
      const closed = await deps.sourceAccess({
        tenantId: args.input.tenantId, userId: args.input.userId, ...objectWikiPageSources(current.content),
      })
      if (closed.units.size > 0 || closed.refs.size > 0) {
        throw new ObjectWikiGenerationPreservedError({ reason: 'REQUESTER_LACKS_SOURCES',
          detail: 'The stored page rests on sources this requester cannot open.' }, true)
      }
    }
  }
  if (!args.rollout.enabled) {
    reason = 'ROLLOUT_EMERGENCY_DISABLED'
  } else if (nothingToNarrate) {
    reason = OBJECT_WIKI_NO_UNITS_REASON
  } else {
    attempt = await deps.generator.generate(args.wikiInput, args.vocabulary, {
      tenantId: args.input.tenantId,
      userId: args.input.userId,
      recheckSource,
    })
  }
  const validation =
    attempt?.status === 'ok' ? validateObjectWikiGeneration(attempt.raw, args.wikiInput) : null
  if (attempt && attempt.status !== 'ok') reason = attempt.reason
  if (validation?.status === 'rejected') reason = 'GENERATION_REJECTED'
  // Read through the canonical persistence/rights checks. No fallback render, review call or
  // commit is allowed to replace the last validated contact page after a failed generation.
  const prior = args.subject.object_type === 'contact' && attempt
    ? await deps.persistence.readServable({ tenantId: args.input.tenantId, headKeyHash: args.headKeyHash })
    : null
  const preservePrior = prior?.content.generation.state === 'current'
  if (preservePrior && validation?.status === 'rejected') {
    throw new ObjectWikiGenerationPreservedError({ reason: validation.reason, detail: validation.detail }, true)
  }
  if (preservePrior && attempt?.status === 'unavailable') {
    throw new ObjectWikiGenerationPreservedError({ reason: attempt.reason, detail: attempt.detail }, false)
  }
  const state =
    validation?.status === 'accepted' || reason === OBJECT_WIKI_NO_UNITS_REASON
      ? 'current'
      : 'deterministic'

  let content = renderObjectWikiContent({
    input: args.wikiInput,
    validation,
    vocabulary: args.vocabulary,
    now: args.now,
    fingerprint: args.fingerprint,
    generation: {
      state,
      reason,
      model: attempt?.model ?? null,
      prompt_version: attempt?.prompt_version ?? null,
    },
  })
  if (args.subject.object_type === 'contact' && content.coverage.unit_count > 0) {
    const reviewReader = deps.evidence.forReview?.(args.wikiInput.units.map((unit) => unit.unit_id)) ?? deps.evidence
    const evidence = await collectSemanticReviewEvidence(reviewReader, {
      input: args.input,
      wikiInput: args.wikiInput,
      content,
      editRollout: args.editRollout,
    })
    const reviewedAt = args.now.toISOString()
    let reviewed: Awaited<ReturnType<ObjectWikiSemanticReviewer['review']>>
    try {
      reviewed = await deps.reviewer.review({
        recheckSource,
        tenantId: args.input.tenantId,
        userId: args.input.userId,
        now: reviewedAt,
        content,
        evidence,
        onDiagnostics: deps.persistReviewDiagnostics && args.assessmentRevision && args.assessmentGeneration
          ? (diagnostics) => deps.persistReviewDiagnostics!({
              tenantId: args.input.tenantId, jobId: args.assessmentRevision!,
              generation: args.assessmentGeneration!, diagnostics,
            })
          : undefined,
      })
    } catch (error) {
      console.info('[object-wiki] semantic review coverage', JSON.stringify({
        event: 'failed',
        job_id: args.assessmentRevision ?? null,
        generation: args.assessmentGeneration ?? null,
        fingerprint: args.fingerprint,
        reviewed_at: reviewedAt,
        candidate_ids: objectWikiSemanticReviewCandidates(content)
          .map((candidate) => candidate.candidate_id),
        failure_code: error instanceof ObjectWikiSemanticReviewError
          ? error.code
          : 'UNCLASSIFIED',
      }))
      throw error
    }
    if (reviewed.audit) {
      console.info('[object-wiki] semantic review coverage', JSON.stringify({
        event: 'completed',
        job_id: args.assessmentRevision ?? null,
        generation: args.assessmentGeneration ?? null,
        fingerprint: args.fingerprint,
        reviewed_at: reviewed.review.reviewed_at,
        ...reviewed.audit,
      }))
    }
    content = {
      ...reviewed.content,
      generation: {
        ...reviewed.content.generation,
        semantic_review: reviewed.review,
      },
    }
  }
  if (preservePrior && prior?.content.summary && !content.summary && !nothingToNarrate) {
    throw new ObjectWikiGenerationPreservedError({ reason: 'SUMMARY_REMOVED',
      detail: 'The replacement has no accepted summary; the prior validated profile has one.' }, true)
  }
  const decisionId = args.rollout.decision_id
  const decisionRevision = args.rollout.scorecard_input_hash ?? args.rollout.decision_revision
  if (!decisionId || !decisionRevision) {
    return {
      content,
      served: null,
      projection: null,
      state: 'unavailable',
      reason: 'ROLLOUT_DECISION_INCOMPLETE',
    }
  }
  const unitSections = new Map<string, string>()
  for (const section of content.sections) {
    if (section.key === 'recent_changes' || section.key === 'sources') continue
    for (const item of section.items) {
      for (const unitId of item.unit_ids) {
        if (!unitSections.has(unitId)) unitSections.set(unitId, section.key)
      }
    }
  }
  // The two fields the served read compares instead of recomputing the fingerprint. They are
  // written here, by the only path that generates, so a page always carries the identity it was
  // actually written under and the refs it actually covered.
  const persisted: ObjectWikiPersistedContent = {
    ...content,
    generation_identity: computeObjectWikiGenerationIdentity({
      language: args.input.language,
      prompt_version: objectWikiPromptVersionFor(args.subject.object_type),
      renderer_version: OBJECT_WIKI_RENDERER_VERSION,
      family_schema: args.vocabulary.content_schema,
      model_output_budget: OBJECT_WIKI_MODEL_MAX_TOKENS,
      generation_unit_budget: OBJECT_WIKI_MAX_GENERATION_UNITS,
    }),
    included_object_refs: [...new Set([args.subject.object_ref_id, ...args.participantThreadRefs])],
  }
  // Pair a fresh tenant epoch with a fresh certification of this page's exact sources. The
  // commit's unchanged epoch fence closes the short certification-to-commit race, while unrelated
  // tenant churn before this point no longer invalidates a multi-minute provider run.
  const sourceAdmission = await deps.revalidateSourceAdmission()
  if (!sourceAdmission.certification.admitted) {
    throw new Error('OBJECT_WIKI_SOURCE_ADMISSION_REJECTED')
  }
  const commit = await deps.persistence.commit({
    tenantId: args.input.tenantId,
    objectRefId: args.subject.object_ref_id,
    objectType: args.subject.object_type,
    objectId: args.subject.object_id,
    userId: args.input.userId,
    language: args.input.language,
    headKeyHash: args.headKeyHash,
    fingerprint: args.fingerprint,
    unitSetHash: args.wikiInput.unit_set_hash,
    decision: { id: decisionId, revision: decisionRevision },
    content: persisted,
    units: args.wikiInput.units,
    unitSections,
    sensitivity: 'internal',
    labelRegistryVersion: deps.labelRegistryVersion,
    sourceAdmissionEpoch: sourceAdmission.expectedEpoch,
    sourceAdmissionManifest: sourceAdmission.certification.manifest,
    ...(args.assessmentRevision ? { assessmentRevision: args.assessmentRevision } : {}),
    ...(args.assessmentGeneration !== undefined ? { assessmentGeneration: args.assessmentGeneration } : {}),
  })
  if (commit.status === 'admission_epoch_conflict') {
    // A source/policy mutation committed after this run took its snapshot. Retrying makes the
    // worker re-admit against the new epoch; publishing this page would certify an obsolete view.
    throw new Error('OBJECT_WIKI_SOURCE_ADMISSION_EPOCH_CONFLICT')
  }
  if (commit.status === 'head_conflict') {
    // Never overwrite: another writer won the head; serve whatever it exposes now.
    const current = await deps.persistence.readCurrent({
      tenantId: args.input.tenantId,
      headKeyHash: args.headKeyHash,
    })
    if (current) {
      return {
        content: current.content,
        served: current,
        projection: null,
        state:
          current.fingerprint === args.fingerprint ? current.content.generation.state : 'stale',
        reason: current.fingerprint === args.fingerprint ? null : 'HEAD_CONFLICT',
      }
    }
    return {
      content,
      served: null,
      projection: null,
      state: 'unavailable',
      reason: 'HEAD_CONFLICT',
    }
  }
  return {
    content: persisted,
    served: null,
    projection: {
      projection_id: commit.projection_id,
      head_version: commit.head_version,
      unit_set_hash: args.wikiInput.unit_set_hash,
    },
    state,
    reason,
  }
}

const SEMANTIC_REVIEW_TRANSIENT_PROJECTION_ID = '00000000-0000-4000-8000-000000000121'

async function collectSemanticReviewEvidence(
  reader: Pick<WikiEvidencePeekReader, 'read'>,
  args: {
    readonly input: ObjectWikiReadInput
    readonly wikiInput: ObjectWikiInput
    readonly content: ObjectWikiPersistedContent
    readonly editRollout: AtomicUnitEffectiveRollout
  }
): Promise<ObjectWikiSemanticReviewEvidence[]> {
  const page = await assembleObjectWikiPage({
    revisions: undefined,
    content: args.content,
    projection: {
      projection_id: SEMANTIC_REVIEW_TRANSIENT_PROJECTION_ID,
      head_version: 1,
      unit_set_hash: args.wikiInput.unit_set_hash,
    },
    editRollout: args.editRollout,
    options: {
      state: args.content.generation.state,
      in_progress: false,
      reason: args.content.generation.reason,
      regeneration: SETTLED_REGENERATION,
    },
  })
  const units = new Map(args.wikiInput.units.map((unit) => [unit.unit_id, unit]))
  const homeItems = page.sections
    .filter((section) => section.key !== 'recent_changes' && section.key !== 'sources')
    .flatMap((section) => section.items)
  const passageCache = new Map<string, ReturnType<WikiEvidencePeekReader['read']>>()

  const passage = async (unitId: string, sourceRef: string, preferredItemKey: string | null) => {
    const item =
      (preferredItemKey
        ? homeItems.find(
            (candidate) =>
              candidate.item_key === preferredItemKey &&
              candidate.unit_ids.includes(unitId) &&
              candidate.sources.some((source) => source.source_ref === sourceRef)
          )
        : undefined) ??
      homeItems.find(
        (candidate) =>
          candidate.unit_ids.includes(unitId) &&
          candidate.sources.some((source) => source.source_ref === sourceRef)
      )
    if (!item) return { status: 'unavailable' as const, reason: 'not_cited' }
    const key = `${unitId}\0${sourceRef}`
    let pending = passageCache.get(key)
    if (!pending) {
      // The evidence reader deliberately accepts a page item and queries every unit id on it. A
      // generated item may merge two units that cite the same message; narrowing the transient
      // item makes the governed store select the passage for THIS unit instead of whichever row
      // sorts first. The real page and its lineage remain untouched.
      const narrowedPage: ObjectWikiPage = {
        ...page,
        sections: page.sections.map((section) => ({
          ...section,
          items: section.items.map((candidate) =>
            candidate.item_key === item.item_key
              ? {
                  ...candidate,
                  unit_ids: [unitId],
                  sources: candidate.sources.filter((source) => source.source_ref === sourceRef),
                }
              : candidate
          ),
        })),
      }
      pending = reader.read({
        page: narrowedPage,
        tenantId: args.input.tenantId,
        userId: args.input.userId,
        projectionId: SEMANTIC_REVIEW_TRANSIENT_PROJECTION_ID,
        itemKey: item.item_key,
        sourceRef,
        includeSourceContext: true,
      })
      passageCache.set(key, pending)
    }
    return pending
  }

  return Promise.all(
    objectWikiSemanticReviewCandidates(args.content).map(async (candidate) => {
      const evidenceUnits: ObjectWikiSemanticReviewUnitEvidence[] = await Promise.all(
        candidate.unit_ids.map(async (unitId) => {
          const unit = units.get(unitId)
          if (!unit) throw new Error(`OBJECT_WIKI_SEMANTIC_REVIEW_UNIT_MISSING:${unitId}`)
          const sourceRefs = [...new Set(unit.sources.map((source) => source.source_ref))]
          return {
            unit_id: unit.unit_id,
            value: unit.value_text,
            qualifiers: unit.qualifiers_text,
            observed_at: unit.observed_at,
            valid_from: unit.valid_from,
            valid_until: unit.valid_until,
            source_refs: sourceRefs,
            sources: await Promise.all(
              sourceRefs.map(async (sourceRef) => {
                const result = await passage(unitId, sourceRef, candidate.item_key)
                return result.status === 'ok'
                  ? {
                      source_ref: sourceRef,
                      status: 'ok' as const,
                      passage: result.evidence.original_passage,
                      source_context: result.source_context ?? null,
                      observed_at: result.evidence.observed_at,
                      content_hash: result.evidence.source_hash,
                    }
                  : {
                      source_ref: sourceRef,
                      status: 'unavailable' as const,
                      reason: result.reason,
                    }
              })
            ),
          }
        })
      )
      if (candidate.kind !== 'summary_sentence') {
        return { candidate_id: candidate.candidate_id, units: evidenceUnits }
      }
      const available = evidenceUnits.filter(
        (unit) => unit.sources.length > 0 && unit.sources.every((source) => source.status === 'ok')
      )
      // A summary sentence is reviewed against authentic readable support only. Its original
      // lineage remains on the candidate, and every omitted unit is named with the governed read
      // failure that excluded it. If none is readable, retain the original evidence so the
      // reviewer's unchanged source-unavailable guard rejects the sentence.
      if (available.length === 0) {
        return { candidate_id: candidate.candidate_id, units: evidenceUnits }
      }
      const availableIds = new Set(available.map((unit) => unit.unit_id))
      const omitted = evidenceUnits
        .filter((unit) => !availableIds.has(unit.unit_id))
        .map((unit) => ({
          unit_id: unit.unit_id,
          reasons: unit.sources.length === 0
            ? [{ source_ref: null, reason: 'no_source_refs' }]
            : unit.sources.flatMap((source) => source.status === 'unavailable'
                ? [{ source_ref: source.source_ref, reason: source.reason }]
                : []),
        }))
      return {
        candidate_id: candidate.candidate_id,
        units: available,
        ...(omitted.length > 0 ? { omitted_summary_support: omitted } : {}),
      }
    })
  )
}
