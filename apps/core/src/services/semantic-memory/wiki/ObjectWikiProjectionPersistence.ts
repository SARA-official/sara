import { createHash, randomUUID } from 'node:crypto'

import type { WikiLanguage } from '@sara/contracts'

import type {
  AtomicUnitProjectionHeadContext,
  AtomicUnitProjectionRecordPersistence,
  ObjectProjectionSourceAdmissionManifest,
  ObjectProjectionRecordSensitivity,
} from '../../atomic-units/AtomicUnitProjectionContracts'
import {
  OBJECT_WIKI_STORED_CONTENT_MAX_BYTES,
  compactObjectWikiContent,
  expandObjectWikiContent,
  objectWikiStoredContentBytes,
} from './ObjectWikiPayloadCompaction'
import {
  OBJECT_WIKI_PROJECTION_TYPE,
  OBJECT_WIKI_RECORD_TYPE,
  OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION,
  OBJECT_WIKI_WORKSPACE_KEY,
  canonicalJson,
  sha256Hex,
  type ObjectWikiInputUnit,
  type ObjectWikiPersistedContent,
} from './ObjectWikiProjectionContracts'

/**
 * The wiki's persistence over the AU6 foundation tables. It drives the same advisory lock, head
 * lock, transition log, and head CAS as the legacy compatibility writer through
 * `KyselyAtomicUnitProjectionPersistence`, and uses the generic ciphertext-always record insert
 * because the wiki page is not the seven-bucket compatibility projection. It never calls
 * `AtomicUnitProjectionService.materialize` and never touches writer-control stages.
 */
export interface ObjectWikiStoredProjection {
  readonly projection_id: string
  readonly head_version: number
  readonly unit_set_hash: string
  readonly selection_revision: string
  readonly fingerprint: string
  readonly generated_at: string
  readonly writer_decision_id: string
  readonly content: ObjectWikiPersistedContent
  /**
   * Whether the head still points at this record. `readCurrent` only ever returns `true`;
   * `readLastKnown` returns `false` for a record the projection lifecycle trigger superseded and
   * that is being served anyway, so the caller cannot mistake it for the exposed page.
   */
  readonly exposed: boolean
  readonly source_admission_certified: boolean
  /** A source changed without making the stored page unsafe; serve it while its refresh runs. */
  readonly source_refresh_pending: boolean
}

export interface ObjectWikiCommitInput {
  readonly tenantId: string
  readonly objectRefId: string
  readonly objectType: string
  readonly objectId: string
  readonly userId: string
  readonly language: WikiLanguage
  readonly headKeyHash: string
  readonly fingerprint: string
  readonly unitSetHash: string
  readonly decision: { readonly id: string; readonly revision: string }
  readonly content: ObjectWikiPersistedContent
  readonly units: readonly ObjectWikiInputUnit[]
  readonly unitSections: ReadonlyMap<string, string>
  readonly sensitivity: ObjectProjectionRecordSensitivity
  readonly labelRegistryVersion: string
  readonly sourceAdmissionEpoch: number
  readonly sourceAdmissionManifest: ObjectProjectionSourceAdmissionManifest
  /** Stable for one explicit assessment job; absent for ordinary source-driven generations. */
  readonly assessmentRevision?: string
  readonly assessmentGeneration?: number
  readonly restoredFrom?: { readonly projectionId: string; readonly requestId: string; readonly preparedJobId: string }
}

export type ObjectWikiCommitResult =
  | {
      readonly status: 'committed' | 'exact_retry'
      readonly projection_id: string
      readonly head_version: number
    }
  | { readonly status: 'head_conflict' | 'admission_epoch_conflict' }

export interface ObjectWikiProjectionPersistence {
  readVersion?(input: {
    readonly tenantId: string; readonly objectRefId: string
    readonly language: WikiLanguage; readonly projectionId: string
  }): Promise<{ readonly projectionId: string; readonly unitSetHash: string; readonly content: ObjectWikiPersistedContent } | null>
  readCurrent(input: {
    readonly tenantId: string
    readonly headKeyHash: string
  }): Promise<ObjectWikiStoredProjection | null>
  /**
   * The page a READER should be served: the exposed one, or the last one written when the head
   * points at nothing.
   *
   * Decided 2026-09-05 (successor): a cached page is
   * instantly available and stays valid until its successor is finished and retrievable. The
   * projection lifecycle trigger NULLs `object_projection_head.current_projection_id` on every unit
   * head change, so `readCurrent` alone leaves a hole exactly when the page matters most -- during
   * a harvest -- and the old code filled that hole with a synchronous 100-300 s generation.
   *
   * Two ways to close it were open. Changing the trigger to keep the pointer while marking the head
   * stale would need `object_projection_head_shape_check` relaxed (it enforces
   * `exposure_state='current' XOR current_projection_id IS NULL`), and it would change what the
   * commit CAS means: `commit` treats a head that is `current` with a matching `selection_revision`
   * as an exact retry, so a stale head still carrying a pointer would start answering that question
   * differently. This is the other way: leave the trigger, the CHECK and the CAS untouched, and read
   * the superseded record here. The successor still swaps in atomically at commit, and nothing that
   * fences on the head sees a different answer than before.
   */
  readServable(input: {
    readonly tenantId: string
    readonly headKeyHash: string
  }): Promise<ObjectWikiStoredProjection | null>
  beginSourceAdmissionCertification(tenantId: string): Promise<number>
  certifyCurrent(input: {
    readonly tenantId: string
    readonly projectionId: string
    readonly expectedEpoch: number
    readonly objectRefId: string
    readonly objectType: string
    readonly objectId: string
    readonly language: WikiLanguage
    readonly userId: string
    readonly manifest: ObjectProjectionSourceAdmissionManifest
  }): Promise<'certified' | 'admission_epoch_conflict' | 'head_conflict'>
  commit(input: ObjectWikiCommitInput): Promise<ObjectWikiCommitResult>
}

export type ObjectWikiPersistenceErrorCode =
  | 'WIKI_PROJECTION_CONTENT_INVALID'
  | 'WIKI_PROJECTION_TOO_LARGE'

export class ObjectWikiPersistenceError extends Error {
  constructor(
    readonly code: ObjectWikiPersistenceErrorCode,
    /**
     * Bytes and bound, never content. It is what the worker's failure line and the page's own
     * `regeneration.last_error_reason` say, so a reader learns the page is too big to store
     * instead of learning nothing.
     */
    readonly detail: { readonly bytes: number; readonly bound: number } | null = null
  ) {
    super(detail ? `${code}: ${detail.bytes} B exceeds the ${detail.bound} B bound` : code)
    this.name = 'ObjectWikiPersistenceError'
  }
}

/** The same input rendered as an LLM page and as a deterministic page are two records. */
export function objectWikiSelectionRevision(
  fingerprint: string,
  state: ObjectWikiPersistedContent['generation']['state'],
  assessmentRevision?: string
): string {
  return assessmentRevision
    ? `${fingerprint}/${state}/assessment:${assessmentRevision}`
    : `${fingerprint}/${state}`
}

export class KyselyObjectWikiProjectionPersistence implements ObjectWikiProjectionPersistence {
  constructor(private readonly store: AtomicUnitProjectionRecordPersistence) {}

  async readVersion(input: {
    readonly tenantId: string; readonly objectRefId: string
    readonly language: WikiLanguage; readonly projectionId: string
  }) {
    if (!this.store.readProjectionRecordVersion) throw new Error('OBJECT_WIKI_RESTORE_UNAVAILABLE')
    const record = await this.store.readProjectionRecordVersion({ ...input, workspaceKey: OBJECT_WIKI_WORKSPACE_KEY })
    if (!record || record.recordType !== OBJECT_WIKI_RECORD_TYPE || record.projectionType !== OBJECT_WIKI_PROJECTION_TYPE) return null
    return { projectionId: record.id, unitSetHash: record.unitSetHash,
      content: parseObjectWikiPersistedContent(record.content) }
  }

  async readCurrent(input: {
    readonly tenantId: string
    readonly headKeyHash: string
  }): Promise<ObjectWikiStoredProjection | null> {
    const current = await this.store.readCurrentProjectionRecord({
      tenantId: input.tenantId,
      workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
      headKeyHash: input.headKeyHash,
    })
    if (!current?.record || current.head.exposureState !== 'current') return null
    return this.decodeCertifiedStored(current.record, current.head.headVersion, true, input.tenantId)
  }

  async readServable(input: {
    readonly tenantId: string
    readonly headKeyHash: string
  }): Promise<ObjectWikiStoredProjection | null> {
    const servable = await this.store.readServableProjectionRecord({
      tenantId: input.tenantId,
      workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
      headKeyHash: input.headKeyHash,
    })
    if (!servable?.record) return null
    return this.decodeCertifiedStored(
      servable.record,
      servable.head.headVersion,
      servable.head.exposureState === 'current' && servable.head.projectionId === servable.record.id,
      input.tenantId
    )
  }

  beginSourceAdmissionCertification(tenantId: string): Promise<number> {
    return this.store.beginProjectionSourceAdmission(tenantId)
  }

  certifyCurrent(input: {
    readonly tenantId: string
    readonly projectionId: string
    readonly expectedEpoch: number
    readonly objectRefId: string
    readonly objectType: string
    readonly objectId: string
    readonly language: WikiLanguage
    readonly userId: string
    readonly manifest: ObjectProjectionSourceAdmissionManifest
  }): Promise<'certified' | 'admission_epoch_conflict' | 'head_conflict'> {
    return this.store.certifyCurrentProjectionSourceAdmission({
      tenantId: input.tenantId,
      workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
      projectionId: input.projectionId,
      expectedEpoch: input.expectedEpoch,
      contractRevision: OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION,
      objectRefId: input.objectRefId,
      objectType: input.objectType,
      objectId: input.objectId,
      language: input.language,
      lastAuthorizedUserId: input.userId,
      manifest: input.manifest,
    })
  }

  async commit(input: ObjectWikiCommitInput): Promise<ObjectWikiCommitResult> {
    const selectionRevision = objectWikiSelectionRevision(
      input.fingerprint,
      input.content.generation.state,
      input.assessmentRevision
    )
    const context: AtomicUnitProjectionHeadContext = {
      tenantId: input.tenantId,
      workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
      objectRefId: input.objectRefId,
      projectionType: OBJECT_WIKI_PROJECTION_TYPE,
      language: input.language,
      operationId: uuidV5(`object-wiki-generation:${input.objectRefId}:${selectionRevision}`),
      expectedDecisionId: input.decision.id,
      expectedDecisionRevision: input.decision.revision,
    }
    const identityHash = sha256Hex(
      canonicalJson({
        schema: 'sara.object-wiki-projection-identity.v2',
        object_ref_id: input.objectRefId,
        selection_revision: selectionRevision,
        writer_decision_id: input.decision.id,
      })
    )
    // One transition attempt keeps one operation id across the store's transaction retries. Do
    // not derive it from `prior`: content RLS can honestly hide the current head, in which case
    // `prior` is null even though the database primitive will advance a later head version. A
    // selection that was current before that hidden predecessor may therefore be selected again;
    // reusing its old `selectionRevision:0` id would collide with the immutable transition log.
    const transitionOperationId = randomUUID()

    if (input.restoredFrom && (!input.assessmentRevision || input.assessmentGeneration === undefined)) {
      throw new Error('OBJECT_WIKI_RESTORE_ASSESSMENT_REQUIRED')
    }
    return this.store.recordTransaction(async (transaction) => {
      if (
        !(await transaction.lockProjectionSourceAdmissionEpoch(
          input.tenantId,
          input.sourceAdmissionEpoch
        ))
      ) {
        return { status: 'admission_epoch_conflict' }
      }
      // Cancellation and a late generator commit share this row lock. A restore can therefore
      // supersede a normal job without that job publishing over the restored page later.
      if (input.assessmentRevision && input.assessmentGeneration !== undefined) {
        if (!transaction.lockObjectWikiAssessment || !await transaction.lockObjectWikiAssessment({
          tenantId: input.tenantId, objectRefId: input.objectRefId, language: input.language,
          preparedJobId: input.assessmentRevision, leaseGeneration: input.assessmentGeneration,
        })) throw new Error('OBJECT_WIKI_ASSESSMENT_FENCE_MOVED')
      }
      await transaction.lockProjection(input.headKeyHash)
      const prior = await transaction.lockProjectionHead(input.headKeyHash)
      const existing = await transaction.findProjectionRecordByIdentity(context, identityHash)
      if (
        prior?.exposureState === 'current' &&
        prior.projectionId &&
        prior.selectionRevision === selectionRevision &&
        existing?.id === prior.projectionId
      ) {
        const certification = await transaction.certifyCurrentProjectionSourceAdmission({
          tenantId: input.tenantId,
          workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
          projectionId: prior.projectionId,
          expectedEpoch: input.sourceAdmissionEpoch,
          contractRevision: OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION,
          objectRefId: input.objectRefId,
          objectType: input.objectType,
          objectId: input.objectId,
          language: input.language,
          lastAuthorizedUserId: input.userId,
          manifest: input.sourceAdmissionManifest,
        })
        if (certification !== 'certified') return { status: certification }
        return {
          status: 'exact_retry',
          projection_id: prior.projectionId,
          head_version: prior.headVersion,
        }
      }

      const projectionId = existing?.id ?? randomUUID()
      if (!existing) {
        // Stored compacted: the served page is unchanged, but the citation
        // table, the unit-head table and every `recent_changes` copy are written once instead of
        // once per item. See `ObjectWikiPayloadCompaction` for what that is worth in bytes.
        const stored = compactObjectWikiContent(input.content)
        const bytes = objectWikiStoredContentBytes(stored)
        if (bytes > OBJECT_WIKI_STORED_CONTENT_MAX_BYTES) {
          // One line, before the throw, because the database's own rejection names neither the page
          // nor the size and the transaction that carries it is already rolling back.
          console.error(
            `object wiki projection too large to store: object_ref=${input.objectRefId} ` +
              `language=${input.language} reason=WIKI_PROJECTION_TOO_LARGE ` +
              `bytes=${bytes} bound=${OBJECT_WIKI_STORED_CONTENT_MAX_BYTES} ` +
              `units=${input.units.length}`
          )
          throw new ObjectWikiPersistenceError('WIKI_PROJECTION_TOO_LARGE', {
            bytes,
            bound: OBJECT_WIKI_STORED_CONTENT_MAX_BYTES,
          })
        }
        const sortedUnits = [...input.units].sort((left, right) =>
          left.unit_id < right.unit_id ? -1 : left.unit_id > right.unit_id ? 1 : 0
        )
        const sourceRefs = [
          ...new Set(
            sortedUnits.flatMap((unit) => unit.sources.map((source) => source.source_ref))
          ),
        ].sort()
        await transaction.insertProjectionRecord({
          id: projectionId,
          context,
          recordType: OBJECT_WIKI_RECORD_TYPE,
          contentSchema: input.content.schema,
          content: stored,
          projectionIdentityHash: identityHash,
          unitSetHash: input.unitSetHash,
          coverageHash: sha256Hex(canonicalJson(input.content.coverage)),
          sourceSetHash: sha256Hex(canonicalJson(sourceRefs)),
          evidenceSetHash: sha256Hex(
            canonicalJson(sortedUnits.map((unit) => unit.evidence_set_hash))
          ),
          coverageJson: {
            ...input.content.coverage,
            llm_items_accepted: input.content.generation.llm_items_accepted,
            llm_items_dropped: input.content.generation.llm_items_dropped,
            deterministic_items: input.content.generation.deterministic_items,
          },
          omissionsJson: {
            count: input.content.coverage.omitted.reduce((sum, entry) => sum + entry.count, 0),
            reasons: input.content.coverage.omitted.map((entry) => entry.reason),
          },
          contradictionsJson: contradictionGroups(sortedUnits),
          stalenessJson: {
            state: 'current',
            fingerprint: input.fingerprint,
            generation_state: input.content.generation.state,
            stale_after: null,
          },
          sourceLineageJson: sortedUnits.map((unit) => ({
            unit_id: unit.unit_id,
            source_set_hash: unit.source_set_hash,
            evidence_set_hash: unit.evidence_set_hash,
          })),
          selectionRevision,
          labelRegistryVersion: input.labelRegistryVersion,
          rendererVersion: input.content.generation.renderer_version,
          model: input.content.generation.model
            ? {
                provider: input.content.generation.model.provider,
                name: input.content.generation.model.name,
                version: input.content.generation.model.name,
              }
            : null,
          promptVersion: input.content.generation.prompt_version,
          sensitivity: input.sensitivity,
          staleAfter: null,
          generatedAt: input.content.generation.generated_at,
          // Virtual units (AU6.initiative-wiki) have no `atomic_unit` row to reference: the
          // lineage table's FK and its RLS insert policy (`atomic_unit_visible_v1`) both reject
          // them, measured live as "new row violates row-level security policy for table
          // object_projection_unit". They stay in `source_lineage_json`, in the content and in
          // `coverage.virtual_sources`; the per-row lineage is of stored units only.
          units: sortedUnits
            .filter((unit) => !unit.virtual)
            .map((unit, rank) => ({
              unitId: unit.unit_id,
              sectionKey: input.unitSections.get(unit.unit_id) ?? 'current',
              rank,
              inclusionReason: 'object_wiki_current_selection',
              semanticFingerprint: unit.semantic_fingerprint,
              sourceSetHash: unit.source_set_hash,
              evidenceSetHash: unit.evidence_set_hash,
            })),
        })
      }

      const transition = {
        request: {
          ...context,
          operationId: transitionOperationId,
        },
        headKeyHash: input.headKeyHash,
        projectionId,
        prior,
        selectionRevision,
      }
      const headCommit = await transaction.commitObjectWikiProjectionHead(transition, {
        tenantId: input.tenantId,
        workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
        projectionId,
        expectedEpoch: input.sourceAdmissionEpoch,
        contractRevision: OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION,
        objectRefId: input.objectRefId,
        objectType: input.objectType,
        objectId: input.objectId,
        language: input.language,
        lastAuthorizedUserId: input.userId,
        manifest: input.sourceAdmissionManifest,
      })
      if (
        headCommit.status === 'head_conflict' ||
        headCommit.status === 'admission_epoch_conflict'
      ) {
        return { status: headCommit.status }
      }
      if (input.restoredFrom && headCommit.status === 'committed') {
        if (!transaction.recordObjectWikiRestore) throw new Error('OBJECT_WIKI_RESTORE_AUDIT_UNAVAILABLE')
        await transaction.recordObjectWikiRestore({
          tenantId: input.tenantId, userId: input.userId, objectId: input.objectId,
          headKeyHash: input.headKeyHash, beforeProjectionId: prior?.projectionId ?? null,
          beforeHeadVersion: prior?.headVersion ?? null, projectionId,
          headVersion: headCommit.headVersion, restoredFromProjectionId: input.restoredFrom.projectionId,
          requestId: input.restoredFrom.requestId, preparedJobId: input.restoredFrom.preparedJobId,
          operationId: transitionOperationId,
        })
      }
      return {
        status: headCommit.status,
        projection_id: projectionId,
        head_version: headCommit.headVersion,
      }
    })
  }

  private async decodeCertifiedStored(
    record: NonNullable<
      Awaited<ReturnType<AtomicUnitProjectionRecordPersistence['readServableProjectionRecord']>>
    >['record'],
    headVersion: number,
    exposed: boolean,
    tenantId: string
  ): Promise<ObjectWikiStoredProjection> {
    const state = await this.store.readProjectionSourceAdmissionState({
      tenantId,
      workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
      projectionId: record!.id,
      contractRevision: OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION,
    })
    return decodeStored(record, headVersion, exposed, state.certified, state.refreshPending)
  }
}

function decodeStored(
  record: NonNullable<
    Awaited<ReturnType<AtomicUnitProjectionRecordPersistence['readServableProjectionRecord']>>
  >['record'],
  headVersion: number,
  exposed: boolean,
  sourceAdmissionCertified: boolean,
  sourceRefreshPending: boolean
): ObjectWikiStoredProjection {
  const row = record!
  const content = parseObjectWikiPersistedContent(row.content)
  return {
    projection_id: row.id,
    head_version: headVersion,
    unit_set_hash: row.unitSetHash,
    selection_revision: row.selectionRevision,
    fingerprint: content.generation.fingerprint,
    generated_at: row.generatedAt,
    writer_decision_id: row.writerDecisionId,
    content,
    exposed,
    source_admission_certified: sourceAdmissionCertified,
    source_refresh_pending: sourceRefreshPending,
  }
}

function contradictionGroups(units: readonly ObjectWikiInputUnit[]) {
  const groups = new Map<string, string[]>()
  for (const unit of units) {
    if (!unit.contradiction_group_id) continue
    groups.set(unit.contradiction_group_id, [
      ...(groups.get(unit.contradiction_group_id) ?? []),
      unit.unit_id,
    ])
  }
  return [...groups.entries()]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([contradiction_group_id, unit_ids]) => ({ contradiction_group_id, unit_ids }))
}

export function parseObjectWikiPersistedContent(value: unknown): ObjectWikiPersistedContent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail()
  // A page stored before an internal task carries no `payload_compaction` key and comes back
  // unchanged; one stored after it is expanded here, at the single point that decodes a record.
  const expanded = expand(value)
  const content = expanded as Record<string, unknown>
  const generation = content.generation as Record<string, unknown> | undefined
  if (
    content.record_type !== OBJECT_WIKI_RECORD_TYPE ||
    typeof content.schema !== 'string' ||
    !Array.isArray(content.sections) ||
    !generation ||
    typeof generation.fingerprint !== 'string' ||
    (generation.state !== 'current' && generation.state !== 'deterministic')
  ) {
    fail()
  }
  return expanded as ObjectWikiPersistedContent
}

/** A stored payload whose compaction cannot be resolved is invalid content, not a partial page. */
function expand(value: unknown): unknown {
  try {
    return expandObjectWikiContent(value)
  } catch {
    return fail()
  }
}

function fail(): never {
  throw new ObjectWikiPersistenceError('WIKI_PROJECTION_CONTENT_INVALID')
}

const OBJECT_WIKI_UUID_NAMESPACE = '6f5c2c9e-4c1e-5b6a-9b5d-0d4a7e2f9c11'

/** RFC 4122 v5 (SHA-1) name-based UUID; Node has no built-in. */
export function uuidV5(name: string): string {
  const namespace = Buffer.from(OBJECT_WIKI_UUID_NAMESPACE.replace(/-/gu, ''), 'hex')
  const hash = createHash('sha1').update(namespace).update(name, 'utf8').digest()
  hash[6] = (hash[6]! & 0x0f) | 0x50
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}
