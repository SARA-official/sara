import { readRelationTransitions, readRelationDerivations, readRelationEvidence } from '../../db/repositories/atomicUnitRelationLists'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { AtomicUnitObjectLinkStore } from './AtomicUnitObjectLinkStore'
import { withPointParents } from '../../db/repositories/knowledgeRead'
import { TENANT_WORKSPACE_KEY } from './AtomicUnitStore'

/**
 * Derived semantic relation reads (AU4.object-context, C4).
 *
 * SemanticUnitRelationView normalizes read-only relationships from their existing canonical
 * owners (SARA-Semantic-Memory-Wave-1-Production-Spec §11.3): supersession and invalidation from
 * AU transitions, derivation from atomic_unit_derivation_source, support and contradiction from
 * AU evidence rows, and inferred business relationships from the Memory-Firewall-governed
 * relation candidates. It stores no second edge and never writes — Wave 1 explicitly rejects a
 * generic writable relation ledger.
 *
 * Two vocabulary constraints the code cannot show:
 * - `withdraws`/`corrects` have no transition_type producer today; their semantics live in
 *   superseding_unit_id, next_state='invalidated' and unit_type='correction', so this view
 *   exposes only the derivable classes and defers the rest (spec: refines/narrows/broadens are
 *   deferred until a concrete case proves the transitions cannot represent them).
 * - Current-unit pagination belongs to Atomic Context; this view reads every relation for the
 *   units on the requested page and reports an unknown state if a source read fails.
 */

export type SemanticUnitRelationClass =
  | 'supersedes'
  | 'superseded_by'
  | 'invalidated'
  | 'derived_from'
  | 'supports'
  | 'contradicts'
  | 'inferred_business_relation'
  | 'object_link'

export interface SemanticUnitRelationEntry {
  readonly relationClass: SemanticUnitRelationClass
  readonly owner: 'transition' | 'derivation_source' | 'evidence' | 'relation_candidate' | 'object_link'
  readonly unitId: string | null
  readonly relatedUnitId: string | null
  readonly relatedObjectRefId: string | null
  readonly reasonCode: string
  readonly observedAt: Date
}

export interface SemanticUnitRelationCoverage {
  readonly state: 'complete' | 'partial' | 'unknown'
  readonly scannedCount: number
  readonly returnedCount: number
  readonly omittedCount: number
}

export interface SemanticUnitRelationResult {
  readonly schema: 'sara.semantic-unit-relation-view-result.v1'
  readonly entries: readonly SemanticUnitRelationEntry[]
  readonly coverage: SemanticUnitRelationCoverage
  readonly limitations: readonly string[]
}

export interface SemanticUnitRelationTransitionRecord {
  readonly unitId: string
  readonly nextState: string
  readonly transitionType: string
  readonly reasonCode: string
  readonly supersedingUnitId: string | null
  readonly createdAt: Date
}

export interface SemanticUnitRelationDerivationRecord {
  readonly unitId: string
  readonly sourceObjectRefId: string
  readonly consumptionRole: string
  readonly observedAt: Date
}

export interface SemanticUnitRelationEvidenceRecord {
  readonly unitId: string
  readonly evidenceObjectRefId: string
  readonly evidenceRole: string
  readonly observedAt: Date
}

export interface SemanticUnitRelationCandidateRecord {
  readonly sourceObjectRefId: string
  readonly targetObjectRefId: string | null
  readonly relationType: string
  readonly candidateStatus: string
  readonly policyState: string
  readonly updatedAt: Date
}

export interface SemanticUnitObjectLinkRecord {
  readonly unitId: string
  readonly objectRefId: string
  readonly role: string
  readonly origin: string
  readonly createdAt: Date
}

export interface SemanticUnitRelationRepository {
  /** Links only for the already admitted page; objectRefId supports the reverse view. */
  readObjectLinks?(input: { tenantId: string; unitIds: readonly string[]; objectRefId?: string }):
    Promise<readonly SemanticUnitObjectLinkRecord[]>

  readTransitions(input: {
    tenantId: string
    unitIds: readonly string[]
  }): Promise<readonly SemanticUnitRelationTransitionRecord[]>
  readDerivationSources(input: {
    tenantId: string
    unitIds: readonly string[]
  }): Promise<readonly SemanticUnitRelationDerivationRecord[]>
  readEvidence(input: {
    tenantId: string
    unitIds: readonly string[]
  }): Promise<readonly SemanticUnitRelationEvidenceRecord[]>
  readInferredCandidates(input: {
    tenantId: string
    objectRefId: string | readonly string[]
  }): Promise<readonly SemanticUnitRelationCandidateRecord[]>
}

type RelationTransitionRead = readonly SemanticUnitRelationTransitionRecord[] | null

function transitionsForUnits(rows: readonly SemanticUnitRelationTransitionRecord[], ids: ReadonlySet<string>) {
  return rows.filter(row => ids.has(row.unitId) ||
    (row.supersedingUnitId !== null && ids.has(row.supersedingUnitId)))
}

function rethrowTransactionError(error: unknown) {
  // A transaction abort must reach the caller instead of continuing into 25P02.
  if (error && typeof error === 'object' && 'code' in error &&
      ['40001', '40P01', '25P02'].includes(String(error.code))) throw error
}

function unavailableResult(): SemanticUnitRelationResult {
  return {
    schema: 'sara.semantic-unit-relation-view-result.v1',
    entries: [],
    coverage: { state: 'unknown', scannedCount: 0, returnedCount: 0, omittedCount: 0 },
    limitations: ['RELATION_VIEW_UNAVAILABLE'],
  }
}

const SUPPORTING_EVIDENCE_ROLES = new Set(['supporting', 'independent_confirmation'])

export class SemanticUnitRelationView {
  constructor(private readonly repository: SemanticUnitRelationRepository) {}

  async readTransitions(input: { tenantId: string; unitIds: readonly string[] }, bundled?: RelationTransitionRead): Promise<RelationTransitionRead> {
    const unitIds = [...new Set(input.unitIds)]
    if (unitIds.length === 0) return []
    if (bundled !== undefined) {
      return bundled === null ? null : transitionsForUnits(bundled, new Set(unitIds))
    }
    try {
      return await this.repository.readTransitions({ tenantId: input.tenantId, unitIds })
    } catch (error) {
      rethrowTransactionError(error)
      return null
    }
  }

  private async readRows(input: {
    tenantId: string
    unitIds: readonly string[]
    objectRefId?: string | readonly string[]
    limitationsOnly?: boolean
    transitions?: RelationTransitionRead
  }) {
    const unitIds = [...new Set(input.unitIds)]
    if (unitIds.length === 0 && !input.objectRefId) return undefined

    if (unitIds.length > 0 && input.transitions === null) return null
    const selectedTransitions = input.transitions
      ? transitionsForUnits(input.transitions, new Set(unitIds)) : undefined
    let transitions: readonly SemanticUnitRelationTransitionRecord[] = []
    let derivations: readonly SemanticUnitRelationDerivationRecord[] = []
    let evidence: readonly SemanticUnitRelationEvidenceRecord[] = []
    let candidates: readonly SemanticUnitRelationCandidateRecord[] = []
    let objectLinks: readonly SemanticUnitObjectLinkRecord[] = []
    try {
      const reads = [
        selectedTransitions ?? (unitIds.length > 0
          ? this.repository.readTransitions({ tenantId: input.tenantId, unitIds })
          : []),
        unitIds.length > 0 && !input.limitationsOnly
          ? this.repository.readDerivationSources({
              tenantId: input.tenantId,
              unitIds,
            })
          : [],
        unitIds.length > 0 && !input.limitationsOnly
          ? this.repository.readEvidence({ tenantId: input.tenantId, unitIds })
          : [],
        input.objectRefId && !input.limitationsOnly
          ? this.repository.readInferredCandidates({
              tenantId: input.tenantId,
              objectRefId: input.objectRefId,
            })
          : [],
        input.limitationsOnly ? [] : this.repository.readObjectLinks?.({ tenantId: input.tenantId, unitIds,
          objectRefId: typeof input.objectRefId === 'string' ? input.objectRefId : undefined }) ?? [],
      ] as const
      ;[transitions, derivations, evidence, candidates, objectLinks] = await Promise.all(reads).catch(async error => {
        // A sibling may still have the transaction in point mode when the first read rejects.
        await Promise.allSettled(reads)
        throw error
      })
    } catch (error) {
      rethrowTransactionError(error)
      return null
    }

    return { transitions, derivations, evidence, candidates, objectLinks }
  }

  async relations(input: {
    tenantId: string
    unitIds: readonly string[]
    objectRefId?: string
    limitationsOnly?: boolean
    transitions?: RelationTransitionRead
  }): Promise<SemanticUnitRelationResult> {
    const rows = await this.readRows(input)
    return rows ? this.project(rows) : rows === null ? unavailableResult() : emptyResult()
  }

  async relationsByPage(tenantId: string, objectRefId: string | readonly string[], pages: readonly string[][], limitationsOnly: boolean,
    transitions?: RelationTransitionRead) {
    const rows = await this.readRows({ tenantId, objectRefId, unitIds: pages.flat(), limitationsOnly, transitions })
    return pages.map((page, index) => {
      if (!rows) return unavailableResult()
      const subject = typeof objectRefId === 'string' ? objectRefId : objectRefId[index]
      const ids = new Set(page)
      return this.project({
        transitions: transitionsForUnits(rows.transitions, ids),
        derivations: rows.derivations.filter(row => ids.has(row.unitId)),
        evidence: rows.evidence.filter(row => ids.has(row.unitId)),
        candidates: typeof objectRefId === 'string' ? rows.candidates : rows.candidates.filter(row =>
          row.sourceObjectRefId === subject || row.targetObjectRefId === subject),
        objectLinks: rows.objectLinks.filter(row => ids.has(row.unitId)),
      })
    })
  }

  private project({ transitions, derivations, evidence, candidates, objectLinks }:
    NonNullable<Awaited<ReturnType<SemanticUnitRelationView['readRows']>>>): SemanticUnitRelationResult {
    const entries: SemanticUnitRelationEntry[] = []
    let provenanceOnlyCount = 0

    for (const transition of transitions) {
      if (transition.transitionType === 'evidence_changed' && transition.reasonCode === 'OWNER_CORRECTION_EVIDENCE') {
        // Unit provenance pointers are not supersession assertions. The knowledge notice
        // projects these separately, after current admission of the referenced owner facts.
        provenanceOnlyCount++
        continue
      }
      if (transition.supersedingUnitId) {
        entries.push({
          relationClass: 'superseded_by',
          owner: 'transition',
          unitId: transition.unitId,
          relatedUnitId: transition.supersedingUnitId,
          relatedObjectRefId: null,
          reasonCode: transition.reasonCode,
          observedAt: transition.createdAt,
        })
        entries.push({
          relationClass: 'supersedes',
          owner: 'transition',
          unitId: transition.supersedingUnitId,
          relatedUnitId: transition.unitId,
          relatedObjectRefId: null,
          reasonCode: transition.reasonCode,
          observedAt: transition.createdAt,
        })
      } else if (transition.nextState === 'invalidated') {
        entries.push({
          relationClass: 'invalidated',
          owner: 'transition',
          unitId: transition.unitId,
          relatedUnitId: null,
          relatedObjectRefId: null,
          reasonCode: transition.reasonCode,
          observedAt: transition.createdAt,
        })
      }
    }

    for (const derivation of derivations) {
      entries.push({
        relationClass: 'derived_from',
        owner: 'derivation_source',
        unitId: derivation.unitId,
        relatedUnitId: null,
        relatedObjectRefId: derivation.sourceObjectRefId,
        reasonCode: derivation.consumptionRole,
        observedAt: derivation.observedAt,
      })
    }

    for (const record of evidence) {
      const supporting = SUPPORTING_EVIDENCE_ROLES.has(record.evidenceRole)
      if (!supporting && record.evidenceRole !== 'contradicting') continue
      entries.push({
        relationClass: supporting ? 'supports' : 'contradicts',
        owner: 'evidence',
        unitId: record.unitId,
        relatedUnitId: null,
        relatedObjectRefId: record.evidenceObjectRefId,
        reasonCode: record.evidenceRole,
        observedAt: record.observedAt,
      })
    }

    for (const candidate of candidates) {
      entries.push({
        relationClass: 'inferred_business_relation',
        owner: 'relation_candidate',
        unitId: null,
        relatedUnitId: null,
        relatedObjectRefId: candidate.targetObjectRefId ?? candidate.sourceObjectRefId,
        reasonCode: `${candidate.relationType}:${candidate.candidateStatus}:${candidate.policyState}`,
        observedAt: candidate.updatedAt,
      })
    }

    for (const link of objectLinks) {
      entries.push({ relationClass: 'object_link', owner: 'object_link', unitId: link.unitId,
        relatedUnitId: null, relatedObjectRefId: link.objectRefId,
        reasonCode: `${link.role}:${link.origin}`, observedAt: link.createdAt })
    }

    const scanned = transitions.length + derivations.length + evidence.length + candidates.length + objectLinks.length
    return {
      schema: 'sara.semantic-unit-relation-view-result.v1',
      entries,
      coverage: {
        state: provenanceOnlyCount ? 'partial' : 'complete',
        scannedCount: scanned,
        returnedCount: entries.length,
        omittedCount: provenanceOnlyCount,
      },
      limitations: provenanceOnlyCount ? ['OWNER_CORRECTION_EVIDENCE_LINKS_ARE_PROVENANCE_NOT_SUPERSESSION'] : [],
    }
  }
}

function emptyResult(): SemanticUnitRelationResult {
  return {
    schema: 'sara.semantic-unit-relation-view-result.v1',
    entries: [],
    coverage: { state: 'complete', scannedCount: 0, returnedCount: 0, omittedCount: 0 },
    limitations: [],
  }
}

export function createSemanticUnitRelationView(db: Kysely<Database>): SemanticUnitRelationView {
  return new SemanticUnitRelationView({
    async readObjectLinks(input) {
      // Atomic Context supplies only admitted unit ids. Do not expose other units through a
      // relation lookup just because they share the object. As sara_app the link policies already
      // hide links of invisible units; the per-row definer check cost ~0.85 ms a row.
      // The units of one page: each link asks for its own unit (withPointParents).
      const links = await withPointParents(db, reader => new AtomicUnitObjectLinkStore(reader).objectsForUnits({
        tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY, unitIds: input.unitIds, rlsEnforced: true }))
      return links.filter(link => link.object_ref_id !== null).map(link => ({
        unitId: link.unit_id, objectRefId: link.object_ref_id!, role: link.role,
        origin: link.origin, createdAt: new Date(link.created_at),
      }))
    },
    async readTransitions(input) {
      if (input.unitIds.length === 0) return []
      const rows = await readRelationTransitions(db, input)
      return rows.map((row) => ({
        unitId: row.unit_id,
        nextState: row.next_state,
        transitionType: row.transition_type,
        reasonCode: row.reason_code,
        supersedingUnitId: row.superseding_unit_id,
        createdAt: row.created_at,
      }))
    },
    async readDerivationSources(input) {
      if (input.unitIds.length === 0) return []
      const rows = await readRelationDerivations(db, input)
      return rows.map((row) => ({
        unitId: row.unit_id,
        sourceObjectRefId: row.source_object_ref_id,
        consumptionRole: row.consumption_role,
        observedAt: row.observed_at,
      }))
    },
    async readEvidence(input) {
      if (input.unitIds.length === 0) return []
      const rows = await readRelationEvidence(db, input)
      return rows.map((row) => ({
        unitId: row.unit_id,
        evidenceObjectRefId: row.evidence_object_ref_id,
        evidenceRole: row.evidence_role,
        observedAt: row.observed_at,
      }))
    },
    async readInferredCandidates(input) {
      const ids = typeof input.objectRefId === 'string' ? [input.objectRefId] : [...input.objectRefId]
      const rows = await db
        .selectFrom('prepared_object_relation_candidate')
        .select([
          'source_object_ref_id',
          'target_object_ref_id',
          'relation_type',
          'candidate_status',
          'policy_state',
          'updated_at',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where((expression) =>
          expression.or([
            expression('source_object_ref_id', 'in', ids),
            expression('target_object_ref_id', 'in', ids),
          ])
        )
        .where('invalidated_at', 'is', null)
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'asc')
        .execute()
      return rows.map((row) => ({
        sourceObjectRefId: row.source_object_ref_id,
        targetObjectRefId: row.target_object_ref_id,
        relationType: row.relation_type,
        candidateStatus: row.candidate_status,
        policyState: row.policy_state,
        updatedAt: row.updated_at,
      }))
    },
  })
}
