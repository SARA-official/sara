import type { ObjectWikiRestoreRequest } from './ObjectWikiRegenerationQueue'
import type { ObjectWikiGenerationRunDeps, runObjectWikiGeneration } from './ObjectWikiGenerationRun'
import { computeObjectWikiGenerationIdentity, OBJECT_WIKI_RENDERER_VERSION,
  OBJECT_WIKI_MODEL_MAX_TOKENS, OBJECT_WIKI_MAX_GENERATION_UNITS,
  objectWikiPromptVersionFor } from './ObjectWikiProjectionContracts'

export class ObjectWikiRestoreError extends Error {
  constructor(readonly code: string, readonly statusCode: number) { super(code) }
}

/** The profile page displays this job failure directly; keep its new restore reasons German. */
export function objectWikiRestoreFailureMessage(code: string): string {
  const messages: Readonly<Record<string, string>> = {
    WIKI_RESTORE_UNIT_SET_CHANGED: 'Der Wissensstand hat sich geändert. Diese Profilversion wurde nicht wiederhergestellt.',
    WIKI_RESTORE_FORBIDDEN: 'Die Berechtigung zur Wiederherstellung fehlt.',
    WIKI_RESTORE_VERSION_NOT_FOUND: 'Diese frühere Profilversion ist nicht verfügbar.',
    WIKI_RESTORE_SOURCE_DENIED: 'Eine Quelle darf nicht mehr gelesen werden. Das Profil wurde nicht wiederhergestellt.',
    WIKI_RESTORE_ROLLOUT_DENIED: 'Die Wiederherstellung ist derzeit nicht freigegeben.',
    WIKI_RESTORE_CONCURRENT_CHANGE: 'Die Seite hat sich während der Wiederherstellung geändert. Bitte versuche es erneut.',
  }
  return messages[code] ?? 'Die Profilversion konnte nicht wiederhergestellt werden. Bitte versuche es erneut.'
}

/** Called only by the canonical runner, inside its complete SERIALIZABLE restore transaction. */
export async function restoreObjectWikiProjection(
  deps: Pick<ObjectWikiGenerationRunDeps, 'persistence' | 'revalidateSourceAdmission' | 'labelRegistryVersion'> & {
    readonly authorizeRestore?: (tenantId: string, userId: string) => Promise<boolean>
  },
  args: Parameters<typeof runObjectWikiGeneration>[1],
  restore: ObjectWikiRestoreRequest
) {
  if (!args.assessmentRevision || args.assessmentGeneration === undefined || args.subject.object_type !== 'contact' ||
    !deps.authorizeRestore || !await deps.authorizeRestore(args.input.tenantId, args.input.userId)) {
    throw new ObjectWikiRestoreError('WIKI_RESTORE_FORBIDDEN', 403)
  }
  if (!deps.persistence.readVersion) throw new ObjectWikiRestoreError('WIKI_RESTORE_UNAVAILABLE', 503)
  const selected = await deps.persistence.readVersion({ tenantId: args.input.tenantId,
    objectRefId: args.subject.object_ref_id, language: args.input.language,
    projectionId: restore.projection_id })
  if (!selected || selected.content.generation.state !== 'current') {
    throw new ObjectWikiRestoreError('WIKI_RESTORE_VERSION_NOT_FOUND', 404)
  }
  if (selected.unitSetHash !== args.wikiInput.unit_set_hash) {
    throw new ObjectWikiRestoreError('WIKI_RESTORE_UNIT_SET_CHANGED', 409)
  }
  const decision = args.rollout
  const revision = decision.scorecard_input_hash ?? decision.decision_revision
  if (!decision.enabled || !decision.decision_id || !revision) {
    throw new ObjectWikiRestoreError('WIKI_RESTORE_ROLLOUT_DENIED', 403)
  }
  // Narrative, citations, semantic review and original generation time stay identical. Only the
  // serving identity describes the CURRENT configuration, so a read cannot undo this restoration.
  const content = { ...selected.content,
    included_object_refs: [...new Set([args.subject.object_ref_id, ...args.participantThreadRefs])],
    generation: { ...selected.content.generation, fingerprint: args.fingerprint },
    generation_identity: computeObjectWikiGenerationIdentity({ language: args.input.language,
      prompt_version: objectWikiPromptVersionFor(args.subject.object_type),
      renderer_version: OBJECT_WIKI_RENDERER_VERSION, family_schema: args.vocabulary.content_schema,
      model_output_budget: OBJECT_WIKI_MODEL_MAX_TOKENS,
      generation_unit_budget: OBJECT_WIKI_MAX_GENERATION_UNITS }) }
  const sourceAdmission = await deps.revalidateSourceAdmission()
  if (!sourceAdmission.certification.admitted) throw new ObjectWikiRestoreError('WIKI_RESTORE_SOURCE_DENIED', 403)
  const unitSections = new Map<string, string>()
  for (const section of content.sections) if (section.key !== 'sources' && section.key !== 'recent_changes') {
    for (const item of section.items) for (const unitId of item.unit_ids) {
      if (!unitSections.has(unitId)) unitSections.set(unitId, section.key)
    }
  }
  const commit = await deps.persistence.commit({ tenantId: args.input.tenantId,
    objectRefId: args.subject.object_ref_id, objectType: 'contact', objectId: args.subject.object_id,
    userId: args.input.userId, language: args.input.language, headKeyHash: args.headKeyHash,
    fingerprint: args.fingerprint, unitSetHash: args.wikiInput.unit_set_hash,
    decision: { id: decision.decision_id, revision }, content, units: args.wikiInput.units,
    unitSections, sensitivity: 'internal', labelRegistryVersion: deps.labelRegistryVersion,
    sourceAdmissionEpoch: sourceAdmission.expectedEpoch,
    sourceAdmissionManifest: sourceAdmission.certification.manifest,
    assessmentRevision: args.assessmentRevision, assessmentGeneration: args.assessmentGeneration,
    restoredFrom: { projectionId: selected.projectionId, requestId: restore.request_id,
      preparedJobId: args.assessmentRevision } })
  if (commit.status === 'head_conflict' || commit.status === 'admission_epoch_conflict') {
    throw new ObjectWikiRestoreError('WIKI_RESTORE_CONCURRENT_CHANGE', 409)
  }
  return { content, served: null, projection: { projection_id: commit.projection_id,
    head_version: commit.head_version, unit_set_hash: args.wikiInput.unit_set_hash }, state: 'current' as const, reason: null }
}
