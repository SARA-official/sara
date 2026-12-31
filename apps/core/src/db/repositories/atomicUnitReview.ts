import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

import type { Database } from '../../config/database'
import {
  deriveRelationRolloutScope,
  KyselyAtomicUnitRelationObjectMetadataStore,
} from '../../services/atomic-units/AtomicUnitRelationCandidateService'
import type { AtomicUnitAu7Scope } from '../../services/atomic-units/AtomicUnitAu7Governance'
import { stableHash, TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStore'

const RELATION_CANDIDATE_COLUMNS = ["id", "tenant_id", "source_object_ref_id", "target_object_ref_id", "target_object_type", "target_object_id", "relation_type", "relation_label", "confidence_score", "candidate_status", "candidate_source", "evidence", "promoted_relationship_id", "target_label", "verified_snippet_ids", "conflict_flags", "reasoning_summary", "schema_version", "resolution_tier", "source_hash", "idempotency_key", "policy_state", "reviewed_by", "reviewed_at", "rejection_reason", "supersedes_candidate_id", "invalidated_at", "expires_at", "created_at", "updated_at"] as const

const REVIEW_EVENT_COLUMNS = ["id", "tenant_id", "candidate_kind", "candidate_id", "action", "actor_user_id", "reason", "decision_json", "created_at"] as const

const MAX_SEARCH_LIMIT = 50
export const ATOMIC_REVIEW_TRANSITIONS_PER_TARGET = 20
const MAX_TRANSITIONS_PER_TARGET = ATOMIC_REVIEW_TRANSITIONS_PER_TARGET
const MAX_RELATION_CANDIDATES = 20

export interface AtomicUnitReviewObjectRecord {
  readonly objectRefId: string
  readonly objectType: string
  readonly objectId: string
  readonly name: string
  readonly description: string | null
  readonly assertionCount: number
  readonly visibilityScope: string
  readonly updatedAt: Date
}

export interface AtomicUnitReviewTransitionRecord {
  readonly id: string
  readonly targetId: string
  readonly sequence: number | null
  readonly transitionType: string
  readonly previousState: string | null
  readonly nextState: string
  readonly reason: string | null
  readonly actorType: string
  readonly operationId: string | null
  readonly effectiveAt: Date
}

export interface AtomicUnitReviewRelationCandidateRecord {
  readonly id: string
  readonly sourceObjectRefId: string
  readonly targetObjectRefId: string | null
  readonly targetObjectType: string | null
  readonly targetLabel: string | null
  readonly relationType: string
  readonly relationLabel: string
  readonly confidenceScore: number
  readonly candidateStatus: string
  readonly candidateSource: string
  readonly policyState: string
  readonly sourceHash: string
  readonly evidenceRefs: readonly string[]
  readonly conflictFlags: readonly string[]
  readonly reasoningSummary: string | null
  readonly revision: number
  readonly expiresAt: Date | null
  readonly updatedAt: Date
  readonly transitions: readonly AtomicUnitReviewTransitionRecord[]
}

export interface AtomicUnitReviewActionSnapshot {
  readonly targetKind: 'unit' | 'candidate'
  readonly targetId: string
  readonly targetName: string
  readonly targetState: string
  readonly scope: AtomicUnitAu7Scope
  readonly expectedRevision: number | null
  readonly expectedPolicyRevision: string | null
  readonly expectedHeadVersions: Readonly<Record<string, number>>
}

export type AtomicUnitReviewActionSnapshotResult =
  | { readonly available: true; readonly snapshot: AtomicUnitReviewActionSnapshot }
  | { readonly available: false; readonly code: string; readonly reason: string }

export interface AtomicUnitReviewRepository {
  searchObjects(input: {
    readonly tenantId: string
    readonly query: string
    readonly offset: number
    readonly limit: number
  }): Promise<{
    readonly items: readonly AtomicUnitReviewObjectRecord[]
    readonly hasMore: boolean
  }>
  getObject(input: {
    readonly tenantId: string
    readonly objectRefId: string
  }): Promise<AtomicUnitReviewObjectRecord | null>
  getObjectLabels(input: {
    readonly tenantId: string
    readonly objectRefIds: readonly string[]
  }): Promise<ReadonlyMap<string, AtomicUnitReviewObjectRecord>>
  listUnitTransitions(input: {
    readonly tenantId: string
    readonly unitIds: readonly string[]
  }): Promise<ReadonlyMap<string, readonly AtomicUnitReviewTransitionRecord[]>>
  listRelationCandidates(input: {
    readonly tenantId: string
    readonly objectRefId: string
  }): Promise<{
    readonly items: readonly AtomicUnitReviewRelationCandidateRecord[]
    readonly omittedCount: number
  }>
  resolveUnitAction(input: {
    readonly tenantId: string
    readonly unitId: string
  }): Promise<AtomicUnitReviewActionSnapshotResult>
  resolveRelationAction(input: {
    readonly tenantId: string
    readonly candidateId: string
  }): Promise<AtomicUnitReviewActionSnapshotResult>
}

interface ObjectQueryRow {
  object_ref_id: string
  object_type: string
  object_id: string
  human_name: string
  description: string | null
  assertion_count: string
  visibility_scope: string
  updated_at: Date
}

interface GovernanceScopeRow {
  consumer_id: string
  object_family: string
  profile_id: string
  label_key: string
  source_class: string
  capability_id: string
  capability_version: string
}

export class AtomicUnitReviewDataRepository {
  private readonly relationMetadata: KyselyAtomicUnitRelationObjectMetadataStore

  constructor(private readonly db: Kysely<Database>) {
    this.relationMetadata = new KyselyAtomicUnitRelationObjectMetadataStore(db)
  }

  private connection(tenantId: string) {
    return this.db.isTransaction ? this.db : resolveTenantConnection(tenantId)
  }

  async searchObjectsPage(input: {
    readonly tenantId: string
    readonly query: string
    readonly after?: string | null
    readonly offset: number
    readonly limit: number
  }): Promise<{
    readonly rows: readonly AtomicUnitReviewObjectRecord[]
    readonly next: string | null
  }> {
    const limit = Math.min(Math.max(input.limit, 1), MAX_SEARCH_LIMIT)
    const pattern = `%${escapeLike(input.query.trim())}%`
    const query = this.connection(input.tenantId).selectFrom(sql<ObjectQueryRow>`(
      SELECT ref.id AS object_ref_id, ref.object_type, ref.object_id,
        COALESCE(
          NULLIF(metadata.title, ''),
          NULLIF(BTRIM(CONCAT_WS(' ', contact.first_name, contact.last_name)), ''),
          NULLIF(company.name, ''), NULLIF(initiative.name, ''), NULLIF(task.title, ''),
          NULLIF(asset.title, ''), NULLIF(asset.original_filename, ''),
          NULLIF(message.subject, ''),
          INITCAP(REPLACE(ref.object_type, '_', ' '))
        ) AS human_name,
        NULLIF(metadata.short_summary, '') AS description,
        (SELECT COUNT(*)::text ${readKnowledge('head').from} head
          WHERE head.tenant_id = ref.tenant_id
            AND head.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND head.subject_object_ref_id = ref.id
            AND head.exposure_state IN ('active', 'contested')) AS assertion_count,
        ref.visibility_scope,
        GREATEST(ref.updated_at, COALESCE(metadata.updated_at, ref.updated_at)) AS updated_at
      FROM public.object_ref ref
      LEFT JOIN LATERAL (
        SELECT item.title, item.short_summary, item.updated_at
        FROM public.prepared_object_metadata item
        WHERE item.tenant_id = ref.tenant_id AND item.object_ref_id = ref.id
        ORDER BY item.updated_at DESC, item.id DESC LIMIT 1
      ) metadata ON TRUE
      LEFT JOIN public.contact contact ON ref.object_type = 'contact'
        AND contact.tenant_id = ref.tenant_id AND contact.id = ref.object_id
      LEFT JOIN public.company company ON ref.object_type = 'company'
        AND company.tenant_id = ref.tenant_id AND company.id = ref.object_id
      LEFT JOIN public.initiative initiative ON ref.object_type = 'initiative'
        AND initiative.tenant_id = ref.tenant_id AND initiative.id = ref.object_id
      LEFT JOIN public.task task ON ref.object_type = 'task'
        AND task.tenant_id = ref.tenant_id AND task.id = ref.object_id
      LEFT JOIN public.assets asset ON ref.object_type IN ('asset', 'document')
        AND asset.tenant_id = ref.tenant_id AND asset.id = ref.object_id
      LEFT JOIN public.email_message message ON ref.object_type = 'email_message'
        AND message.tenant_id = ref.tenant_id AND message.id = ref.object_id
      WHERE ref.tenant_id = ${input.tenantId}::uuid
        AND ref.deleted_at IS NULL AND ref.no_ai_usage = FALSE
        AND ref.visibility_scope IN ('tenant', 'scope')
        AND EXISTS (
          SELECT 1 ${readKnowledge('head').from} head
          WHERE head.tenant_id = ref.tenant_id
            AND head.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND head.subject_object_ref_id = ref.id
            AND head.exposure_state IN ('active', 'contested')
          UNION ALL
          SELECT 1 FROM public.prepared_object_relation_candidate relation
          WHERE relation.tenant_id = ref.tenant_id
            AND (relation.source_object_ref_id = ref.id OR relation.target_object_ref_id = ref.id)
            AND relation.invalidated_at IS NULL
        )
        AND (
          ${input.query.trim() === ''}
          OR COALESCE(metadata.title, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(metadata.short_summary, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(contact.first_name, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(contact.last_name, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(company.name, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(initiative.name, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(task.title, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(asset.title, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(asset.original_filename, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(message.subject, '') ILIKE ${pattern} ESCAPE '\\'
          OR REPLACE(ref.object_type, '_', ' ') ILIKE ${pattern} ESCAPE '\\'
        )
      ORDER BY human_name, object_ref_id
      OFFSET ${Math.max(input.offset, 0)}
    
)`.as('objects'))
      .select(['object_ref_id', 'object_type', 'object_id', 'human_name', 'description',
        'assertion_count', 'visibility_scope', 'updated_at'])
    const result = await keysetPage({ query, key: ['human_name', 'object_ref_id'], size: limit, after: input.after })
    return {
      rows: result.rows.map(mapObjectRow),
      next: result.next,
    }
  }

  async getObject(input: {
    readonly tenantId: string
    readonly objectRefId: string
  }): Promise<AtomicUnitReviewObjectRecord | null> {
    const labels = await this.getObjectLabels({
      tenantId: input.tenantId,
      objectRefIds: [input.objectRefId],
    })
    return labels.get(input.objectRefId) ?? null
  }

  async getObjectLabels(input: {
    readonly tenantId: string
    readonly objectRefIds: readonly string[]
  }): Promise<ReadonlyMap<string, AtomicUnitReviewObjectRecord>> {
    const ids = unique(input.objectRefIds).slice(0, 500)
    if (ids.length === 0) return new Map()
    const rows = await this.connection(input.tenantId)
      .selectFrom('object_ref as ref')
      .leftJoin('prepared_object_metadata as metadata', (join) =>
        join
          .onRef('metadata.tenant_id', '=', 'ref.tenant_id')
          .onRef('metadata.object_ref_id', '=', 'ref.id')
      )
      .leftJoin('contact as contact', (join) =>
        join
          .onRef('contact.tenant_id', '=', 'ref.tenant_id')
          .onRef('contact.id', '=', 'ref.object_id')
          .on('ref.object_type', '=', 'contact')
      )
      .leftJoin('company as company', (join) =>
        join
          .onRef('company.tenant_id', '=', 'ref.tenant_id')
          .onRef('company.id', '=', 'ref.object_id')
          .on('ref.object_type', '=', 'company')
      )
      .leftJoin('initiative as initiative', (join) =>
        join
          .onRef('initiative.tenant_id', '=', 'ref.tenant_id')
          .onRef('initiative.id', '=', 'ref.object_id')
          .on('ref.object_type', '=', 'initiative')
      )
      .leftJoin('task as task', (join) =>
        join
          .onRef('task.tenant_id', '=', 'ref.tenant_id')
          .onRef('task.id', '=', 'ref.object_id')
          .on('ref.object_type', '=', 'task')
      )
      .leftJoin('assets as asset', (join) =>
        join
          .onRef('asset.tenant_id', '=', 'ref.tenant_id')
          .onRef('asset.id', '=', 'ref.object_id')
          .on('ref.object_type', 'in', ['asset', 'document'])
      )
      .leftJoin('email_message as message', (join) =>
        join
          .onRef('message.tenant_id', '=', 'ref.tenant_id')
          .onRef('message.id', '=', 'ref.object_id')
          .on('ref.object_type', '=', 'email_message')
      )
      .select([
        'ref.id as object_ref_id',
        'ref.object_type',
        'ref.object_id',
        'ref.visibility_scope',
        'ref.updated_at',
        'metadata.title',
        'metadata.short_summary',
        'contact.first_name as contact_first_name',
        'contact.last_name as contact_last_name',
        'company.name as company_name',
        'initiative.name as initiative_name',
        'task.title as task_title',
        'asset.title as asset_title',
        'asset.original_filename as asset_filename',
        'message.subject as message_subject',
      ])
      .where('ref.tenant_id', '=', input.tenantId)
      .where('ref.id', 'in', ids)
      .where('ref.deleted_at', 'is', null)
      .where('ref.no_ai_usage', '=', false)
      .where('ref.visibility_scope', 'in', ['tenant', 'scope'])
      .orderBy('metadata.updated_at', 'desc')
      .execute()
    const labels = new Map<string, AtomicUnitReviewObjectRecord>()
    for (const row of rows) {
      if (labels.has(row.object_ref_id)) continue
      labels.set(row.object_ref_id, {
        objectRefId: row.object_ref_id,
        objectType: row.object_type,
        objectId: row.object_id,
        name:
          boundedText(row.title) ??
          boundedText([row.contact_first_name, row.contact_last_name].filter(Boolean).join(' ')) ??
          boundedText(row.company_name) ??
          boundedText(row.initiative_name) ??
          boundedText(row.task_title) ??
          boundedText(row.asset_title) ??
          boundedText(row.asset_filename) ??
          boundedText(row.message_subject) ??
          humanize(row.object_type),
        description: boundedText(row.short_summary, 1_000),
        assertionCount: 0,
        visibilityScope: row.visibility_scope,
        updatedAt: row.updated_at,
      })
    }
    return labels
  }

  async listUnitTransitionsPage(input: {
    readonly tenantId: string
    readonly unitIds: readonly string[]
    readonly after?: string | null
    readonly size?: number
  }) {
    const ids = unique(input.unitIds)
    if (!ids.length) return { rows: [], next: null }
    const query = readKnowledge('transition').select(this.connection(input.tenantId))
      .select([
        'id',
        'unit_id',
        'unit_sequence',
        'transition_type',
        'previous_state',
        'next_state',
        'reason_code',
        'actor_type',
        'transition_operation_id',
        'effective_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('unit_id', 'in', ids)
      .orderBy('unit_id', 'asc')
      .orderBy('unit_sequence', 'desc')

    return keysetPage({ query,
      key: ['unit_id', { column: 'unit_sequence', direction: 'desc' }, 'id'],
      after: input.after, size: input.size })
  }

  async listRelationCandidatesPage(input: {
    readonly tenantId: string
    readonly objectRefId: string
    readonly after?: string | null
  }): Promise<{
    readonly rows: readonly AtomicUnitReviewRelationCandidateRecord[]
    readonly next: string | null
  }> {
    const query = this.connection(input.tenantId)
      .selectFrom('prepared_object_relation_candidate')
      .select(RELATION_CANDIDATE_COLUMNS)
      .where('tenant_id', '=', input.tenantId)
      .where((expression) =>
        expression.or([
          expression('source_object_ref_id', '=', input.objectRefId),
          expression('target_object_ref_id', '=', input.objectRefId),
        ])
      )
      .where('invalidated_at', 'is', null)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'asc')

    const page = await keysetPage({ query, key: [{ column: 'updated_at', direction: 'desc' }, 'id'],
      after: input.after, size: MAX_RELATION_CANDIDATES })
    const visible = page.rows
    if (visible.length === 0) return { rows: [], next: null }
    const ids = visible.map((candidate) => candidate.id)
    const [events, revisionRows] = await Promise.all([
      this.connection(input.tenantId)
        .selectFrom('prepared_candidate_review_event')
        .select(REVIEW_EVENT_COLUMNS)
        .where('tenant_id', '=', input.tenantId)
        .where('candidate_kind', '=', 'relation')
        .where('candidate_id', 'in', ids)
        .orderBy('candidate_id', 'asc')
        .orderBy('created_at', 'desc')
        .limit(ids.length * (MAX_TRANSITIONS_PER_TARGET + 1))
        .execute(),
      this.connection(input.tenantId)
        .selectFrom('prepared_candidate_review_event')
        .select(['candidate_id', ({ fn }) => fn.countAll<string>().as('revision')])
        .where('tenant_id', '=', input.tenantId)
        .where('candidate_kind', '=', 'relation')
        .where('candidate_id', 'in', ids)
        .where('action', 'in', ['accepted', 'rejected'])
        .groupBy('candidate_id')
        .execute(),
    ])
    const revisions = new Map(revisionRows.map((row) => [row.candidate_id, Number(row.revision)]))
    const byCandidate = new Map<string, typeof events>()
    for (const event of events) {
      const values = byCandidate.get(event.candidate_id) ?? []
      if (values.length < MAX_TRANSITIONS_PER_TARGET) values.push(event)
      byCandidate.set(event.candidate_id, values)
    }
    return {
      rows: visible.map((candidate) => {
        const candidateEvents = byCandidate.get(candidate.id) ?? []
        return {
          id: candidate.id,
          sourceObjectRefId: candidate.source_object_ref_id,
          targetObjectRefId: candidate.target_object_ref_id,
          targetObjectType: candidate.target_object_type,
          targetLabel: boundedText(candidate.target_label),
          relationType: candidate.relation_type,
          relationLabel: boundedText(candidate.relation_label) ?? humanize(candidate.relation_type),
          confidenceScore: candidate.confidence_score,
          candidateStatus: candidate.candidate_status,
          candidateSource: candidate.candidate_source,
          policyState: candidate.policy_state,
          sourceHash: candidate.source_hash,
          evidenceRefs: evidenceRefs(candidate.evidence),
          conflictFlags: stringList(candidate.conflict_flags, 50),
          reasoningSummary: boundedText(candidate.reasoning_summary, 2_000),
          revision: revisions.get(candidate.id) ?? 0,
          expiresAt: candidate.expires_at,
          updatedAt: candidate.updated_at,
          transitions: candidateEvents.map((event) => ({
            id: event.id,
            targetId: candidate.id,
            sequence: null,
            transitionType: event.action,
            previousState: null,
            nextState: event.action,
            reason: event.reason,
            actorType: event.actor_user_id ? 'user' : 'system',
            operationId:
              typeof event.decision_json?.['governed_operation_id'] === 'string'
                ? event.decision_json['governed_operation_id']
                : null,
            effectiveAt: event.created_at,
          })),
        }
      }),
      next: page.next,
    }
  }

  async resolveUnitAction(input: {
    readonly tenantId: string
    readonly unitId: string
  }): Promise<AtomicUnitReviewActionSnapshotResult> {
    const unit = await readKnowledge('unit').selectAs(this.connection(input.tenantId), 'unit')
      .innerJoin('object_ref as subject', (join) =>
        join
          .onRef('subject.tenant_id', '=', 'unit.tenant_id')
          .onRef('subject.id', '=', 'unit.subject_object_ref_id')
      )
      .select([
        'unit.id',
        'unit.label_key',
        'subject.object_type',
        'subject.id as subject_ref_id',
        'subject.deleted_at',
        'subject.no_ai_usage',
        'subject.visibility_scope',
      ])
      .where('unit.tenant_id', '=', input.tenantId)
      .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('unit.id', '=', input.unitId)
      .executeTakeFirst()
    if (
      !unit ||
      unit.deleted_at ||
      unit.no_ai_usage ||
      !['tenant', 'scope'].includes(unit.visibility_scope)
    ) {
      return unavailable('TARGET_NOT_AVAILABLE', 'The Atomic Unit is not available in this tenant.')
    }
    const headsPage = await keysetPage({ query: readKnowledge('head').select(this.connection(input.tenantId))
      .innerJoin(readKnowledge('assessment').as('assessment'), (join) =>
        join
          .onRef('assessment.tenant_id', '=', 'atomic_unit_head.tenant_id')
          .onRef('assessment.id', '=', 'atomic_unit_head.current_assessment_id')
      )
      .select([
        'head_key_hash',
        'head_version',
        'exposure_state',
        'assessment.resolved_authority_class as authority_class',
      ])
      .where('atomic_unit_head.tenant_id', '=', input.tenantId)
      .where('atomic_unit_head.workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('atomic_unit_head.current_unit_id', '=', input.unitId)
      .orderBy('head_key_hash', 'asc')
, key: 'head_key_hash', size: 33 })
    const heads = headsPage.rows
    if (
      heads.length === 0 ||
      heads.length > 32 ||
      heads.some((head) => head.exposure_state !== 'active')
    ) {
      return unavailable(
        'TARGET_NOT_CURRENT',
        'The existing AU owner can only prepare actions for a current active head.'
      )
    }
    const authorityClasses = unique(heads.map((head) => head.authority_class))
    if (authorityClasses.length !== 1) {
      return unavailable(
        'POLICY_SCOPE_AMBIGUOUS',
        'The Atomic Unit has more than one authoritative source class.'
      )
    }
    const sourceQuery = readKnowledge('source').selectAs(this.connection(input.tenantId), 'source')
      .innerJoin('object_ref as current', (join) =>
        join
          .onRef('current.tenant_id', '=', 'source.tenant_id')
          .onRef('current.id', '=', 'source.source_object_ref_id')
      )
      .select([
        'source.source_object_ref_id',
        'source.source_version',
        'source.source_hash',
        'source.id as source_id',
        'current.source_version as current_source_version',
        'current.source_hash as current_source_hash',
        'current.deleted_at',
        'current.no_ai_usage',
      ])
      .where('source.tenant_id', '=', input.tenantId)
      .where('source.workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('source.unit_id', '=', input.unitId)
      .orderBy('source.source_object_ref_id', 'asc')
      .orderBy('source.source_version', 'asc')
      .orderBy('source.id', 'asc')

    const pagedSources = this.connection(input.tenantId).selectFrom(sourceQuery.as('unit_sources'))
      .select(['source_id', 'source_object_ref_id', 'source_version', 'source_hash',
        'current_source_version', 'current_source_hash', 'deleted_at', 'no_ai_usage'])
    const sourcePage = await keysetPage({ query: pagedSources,
      key: ['source_object_ref_id', 'source_version', 'source_id'], size: 101 })
    const sources = sourcePage.rows
    if (sources.length === 0 || sources.length > 100) {
      return unavailable(
        'SOURCE_FENCE_UNAVAILABLE',
        'The source-policy revision cannot be bounded safely for this Atomic Unit.'
      )
    }
    // Detail hydration is restricted to the exact narrow source population above.
    const policies = await readKnowledge('source').select(this.connection(input.tenantId))
      .where('tenant_id', '=', input.tenantId)
      .select(['id', 'policy_snapshot_json'])
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('unit_id', '=', input.unitId)
      .where('id', 'in', sources.map(source => source.source_id)).execute()
    const policyById = new Map(policies.map(row => [row.id, row.policy_snapshot_json]))
    const sourceFences = sources.map((source) => ({
      source_object_ref_id: source.source_object_ref_id,
      source_version: source.source_version,
      source_hash: source.source_hash.toString('hex'),
      current_source_version: source.current_source_version,
      current_source_hash: source.current_source_hash,
      deleted: source.deleted_at !== null,
      no_ai_usage: source.no_ai_usage,
      policy_snapshot_json: policyById.get(source.source_id),
    }))
    if (
      sourceFences.some(
        (source) =>
          source.deleted ||
          source.no_ai_usage ||
          String(source.current_source_version) !== source.source_version ||
          source.current_source_hash.toLowerCase() !== source.source_hash
      )
    ) {
      return unavailable(
        'SOURCE_POLICY_NOT_CURRENT',
        'A source is stale, deleted, hidden from AI, or no longer policy-current.'
      )
    }
    const scopes = await this.findUnitGovernanceScopes({
      tenantId: input.tenantId,
      objectFamily: unit.object_type,
      labelKey: unit.label_key,
      sourceClass: authorityClasses[0]!,
    })
    if (scopes.length !== 1) {
      return unavailable(
        scopes.length === 0 ? 'POLICY_SCOPE_UNAVAILABLE' : 'POLICY_SCOPE_AMBIGUOUS',
        scopes.length === 0
          ? 'No authoritative AU7 governed-action scope exists for this Atomic Unit.'
          : 'More than one AU7 governed-action scope matches this Atomic Unit.'
      )
    }
    const object = await this.getObject({
      tenantId: input.tenantId,
      objectRefId: unit.subject_ref_id,
    })
    return {
      available: true,
      snapshot: {
        targetKind: 'unit',
        targetId: unit.id,
        targetName: object?.name ?? humanize(unit.label_key),
        targetState: 'active',
        scope: { tenantId: input.tenantId, ...mapGovernanceScope(scopes[0]!) },
        expectedRevision: null,
        expectedPolicyRevision: stableHash('atomic-unit-governed-policy-fence-v1', sourceFences),
        expectedHeadVersions: Object.fromEntries(
          heads.map((head) => [head.head_key_hash.toString('hex'), Number(head.head_version)])
        ),
      },
    }
  }

  async resolveRelationAction(input: {
    readonly tenantId: string
    readonly candidateId: string
  }): Promise<AtomicUnitReviewActionSnapshotResult> {
    const candidate = await this.connection(input.tenantId)
      .selectFrom('prepared_object_relation_candidate')
      .select(RELATION_CANDIDATE_COLUMNS)
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst()
    if (
      !candidate ||
      candidate.invalidated_at ||
      !['pending', 'candidate'].includes(candidate.candidate_status) ||
      candidate.policy_state === 'blocked' ||
      !candidate.source_hash
    ) {
      return unavailable(
        'RELATION_NOT_REVIEWABLE',
        'The canonical Memory Firewall candidate is no longer reviewable.'
      )
    }
    if (!candidate.target_object_ref_id) {
      return unavailable(
        'RELATION_TARGET_UNRESOLVED',
        'The existing relation owner cannot safely prepare this action without a resolved target.'
      )
    }
    const [source, target, revisionRow] = await Promise.all([
      this.relationMetadata.resolve({
        tenantId: input.tenantId,
        objectRefId: candidate.source_object_ref_id,
      }),
      this.relationMetadata.resolve({
        tenantId: input.tenantId,
        objectRefId: candidate.target_object_ref_id,
      }),
      this.connection(input.tenantId)
        .selectFrom('prepared_candidate_review_event')
        .select(({ fn }) => fn.countAll<string>().as('revision'))
        .where('tenant_id', '=', input.tenantId)
        .where('candidate_kind', '=', 'relation')
        .where('candidate_id', '=', input.candidateId)
        .where('action', 'in', ['accepted', 'rejected'])
        .executeTakeFirst(),
    ])
    if (
      !source ||
      !target ||
      source.tenantId !== input.tenantId ||
      target.tenantId !== input.tenantId
    ) {
      return unavailable(
        'RELATION_SCOPE_UNAVAILABLE',
        'Authoritative relation source or target metadata is unavailable.'
      )
    }
    const scope = deriveRelationRolloutScope(
      { tenantId: input.tenantId, relationType: candidate.relation_type },
      source,
      target
    )
    const revision = Number(revisionRow?.revision ?? 0)
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > 1) {
      return unavailable(
        'RELATION_REVISION_INVALID',
        'The canonical candidate review history cannot produce a safe revision.'
      )
    }
    const labels = await this.getObjectLabels({
      tenantId: input.tenantId,
      objectRefIds: [candidate.source_object_ref_id, candidate.target_object_ref_id],
    })
    const sourceLabel = labels.get(candidate.source_object_ref_id)
    const targetLabel = labels.get(candidate.target_object_ref_id)
    return {
      available: true,
      snapshot: {
        targetKind: 'candidate',
        targetId: candidate.id,
        targetName: `${sourceLabel?.name ?? humanize(source.objectType)} ${candidate.relation_label} ${targetLabel?.name ?? humanize(target.objectType)}`,
        targetState: candidate.candidate_status,
        scope,
        expectedRevision: revision,
        expectedPolicyRevision: null,
        expectedHeadVersions: {},
      },
    }
  }

  private async findUnitGovernanceScopes(input: {
    readonly tenantId: string
    readonly objectFamily: string
    readonly labelKey: string
    readonly sourceClass: string
  }): Promise<readonly GovernanceScopeRow[]> {
    const result = await sql<GovernanceScopeRow>`
      WITH latest AS (
        SELECT DISTINCT ON (
          tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
          capability_id, capability_version
        ) consumer_id, object_family, profile_id, label_key, source_class,
          capability_id, capability_version, enabled, stage, allowed_operations
        FROM public.atomic_unit_au7_governance_decision
        WHERE tenant_id = ${input.tenantId}::uuid
          AND object_family = ${input.objectFamily}
          AND label_key = ${input.labelKey}
          AND source_class = ${input.sourceClass}
        ORDER BY tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
          capability_id, capability_version, decision_sequence DESC
      )
      SELECT consumer_id, object_family, profile_id, label_key, source_class,
        capability_id, capability_version
      FROM latest
      WHERE enabled = TRUE AND stage IN ('canary', 'default')
        AND 'governed_update' = ANY(allowed_operations)
      ORDER BY consumer_id, profile_id, capability_id, capability_version
      LIMIT 2
    `.execute(this.connection(input.tenantId))
    return result.rows
  }
}

function mapObjectRow(row: ObjectQueryRow): AtomicUnitReviewObjectRecord {
  return {
    objectRefId: row.object_ref_id,
    objectType: row.object_type,
    objectId: row.object_id,
    name: boundedText(row.human_name) ?? humanize(row.object_type),
    description: boundedText(row.description, 1_000),
    assertionCount: Number(row.assertion_count),
    visibilityScope: row.visibility_scope,
    updatedAt: row.updated_at,
  }
}

function mapGovernanceScope(row: GovernanceScopeRow): Omit<AtomicUnitAu7Scope, 'tenantId'> {
  return {
    consumerId: row.consumer_id,
    objectFamily: row.object_family,
    profileId: row.profile_id,
    labelKey: row.label_key,
    sourceClass: row.source_class,
    capabilityId: row.capability_id,
    capabilityVersion: row.capability_version,
  }
}

function unavailable(code: string, reason: string): AtomicUnitReviewActionSnapshotResult {
  return { available: false, code, reason }
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

function boundedText(value: unknown, max = 240): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/\s+/g, ' ')
  if (!normalized) return null
  return normalized.slice(0, max)
}

function humanize(value: string): string {
  const normalized = value.replace(/[._-]+/g, ' ').trim()
  return normalized ? normalized.replace(/\b\w/g, (character) => character.toUpperCase()) : 'Record'
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

function stringList(value: unknown, max: number): string[] {
  return Array.isArray(value)
    ? unique(value.filter((item): item is string => typeof item === 'string')).slice(0, max)
    : []
}

function evidenceRefs(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  return stringList((value as Record<string, unknown>)['evidence_refs'], 100)
}
