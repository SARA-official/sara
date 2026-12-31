import { createHash } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { KyselyAtomicContextRepository, type AtomicContextResponse } from './AtomicContextService'
import { TENANT_WORKSPACE_KEY } from './AtomicUnitStore'
import {
  initiativeSourceIsEligible,
  initiativeVirtualFields,
  initiativeVirtualMeaning,
  type InitiativeCanonicalSnapshot,
  type InitiativeVirtualAbsence,
  type InitiativeVirtualField,
} from './InitiativeVirtualUnitMapping'

/**
 * Initiative unit supply v1 for the object wiki (AU6.initiative-wiki, Wave-1 spec §12.1/§12.2).
 *
 * An initiative page has no stored supply: contact pages are fed by participant-thread fan-in and
 * an initiative has no thread link. So this provider reads the canonical `initiative` row and its
 * child tables and returns virtual units in the exact shape the AU4 context read returns, so the
 * wiki admits, budgets, cites and renders them on the SAME path as stored units.
 *
 * Virtual means: computed on read, deterministic ids and fingerprints, never inserted into
 * `atomic_unit`. The fingerprints are UNKEYED sha256 digests (`sara.virtual-unit-fingerprint.v1`)
 * over the same field set the keyed `AtomicUnitFingerprintService` digests — deliberately: the
 * read path must not depend on the tenant KEK runtime (absent from the production Core's
 * environment, measured 2026-09-06) and must never write a tenant key. Ids are UUID-formatted
 * from the digest so every `z.string().uuid()` consumer of a unit id accepts them.
 *
 * This module does not import `semantic-memory`: it satisfies the wiki's provider port
 * structurally and is wired in `ObjectWikiProjectionRuntime` (the reviewed composition root).
 */

export const INITIATIVE_WIKI_VIRTUAL_UNIT_PROVIDER_KEY = 'virtual_unit.initiative.v1' as const
export const VIRTUAL_UNIT_FINGERPRINT_SCHEMA = 'sara.virtual-unit-fingerprint.v1' as const

type ContextUnit = AtomicContextResponse['units'][number]

export interface InitiativeWikiVirtualUnit {
  readonly assertion: ContextUnit['assertion']
  readonly head: ContextUnit['head']
  readonly contested: false
  readonly contradiction_group_id: null
}

export interface InitiativeWikiVirtualUnitReadInput {
  readonly tenantId: string
  readonly userId: string
  readonly subject: {
    readonly object_type: string
    readonly object_id: string
    readonly object_ref_id: string
  }
}

export interface InitiativeWikiVirtualUnitReadResult {
  readonly units: readonly InitiativeWikiVirtualUnit[]
  readonly absent: readonly InitiativeVirtualAbsence[]
  readonly limitations: readonly string[]
}

/** How the provider gets its snapshot; the Kysely reader below is the production one. */
export interface InitiativeCanonicalSnapshotReader {
  read(input: InitiativeWikiVirtualUnitReadInput): Promise<InitiativeCanonicalSnapshot | null>
}

export class InitiativeWikiVirtualUnitProvider {
  readonly provider_key = INITIATIVE_WIKI_VIRTUAL_UNIT_PROVIDER_KEY

  constructor(private readonly snapshots: InitiativeCanonicalSnapshotReader) {}

  async read(
    input: InitiativeWikiVirtualUnitReadInput
  ): Promise<InitiativeWikiVirtualUnitReadResult> {
    if (input.subject.object_type !== 'initiative') {
      throw new Error(`Initiative virtual units cannot be read for ${input.subject.object_type}.`)
    }
    const snapshot = await this.snapshots.read(input)
    if (!snapshot) {
      return { units: [], absent: [], limitations: ['INITIATIVE_RECORD_NOT_FOUND'] }
    }
    if (!initiativeSourceIsEligible(snapshot)) {
      return { units: [], absent: [], limitations: ['CANONICAL_SOURCE_NOT_CURRENT_OR_VISIBLE'] }
    }
    const mapped = initiativeVirtualFields(snapshot)
    return {
      units: mapped.fields.map((field) =>
        virtualUnit(snapshot, field, input.subject.object_ref_id)
      ),
      absent: mapped.absent,
      limitations: mapped.limitations,
    }
  }
}

export function virtualUnit(
  snapshot: Readonly<InitiativeCanonicalSnapshot>,
  field: InitiativeVirtualField,
  subjectObjectRefId: string
): InitiativeWikiVirtualUnit {
  const { meaning, scopes, source_ref: evidence } = initiativeVirtualMeaning(snapshot, field)
  const fieldPath = field.field_path.join('.')
  const sourceKey = `${field.source.object_type}:${field.source.object_id}`
  // The same field set the keyed digest covers (`AtomicUnitFingerprintService.semanticFingerprint`),
  // minus the key: subject, scope, label, value. `observed_at` stays out so a re-read of an
  // unchanged value keeps its identity.
  const semanticFingerprint = digest({
    contract_version: VIRTUAL_UNIT_FINGERPRINT_SCHEMA,
    tenant: snapshot.tenant_id,
    workspace_key: TENANT_WORKSPACE_KEY,
    subject: meaning.subject,
    primary_scope: scopes.primary,
    unit_type: meaning.unit_type,
    label: { key: meaning.label.key, semantic_major_version: meaning.label.version },
    value_type: meaning.value.type,
    normalized_value: meaning.value,
    normalized_qualifiers: meaning.qualifiers,
    source: sourceKey,
    field_path: fieldPath,
  })
  const unitId = uuidFromDigest(semanticFingerprint)
  const addressHash = digest({ source: sourceKey, field_path: fieldPath })
  const source = {
    // A goal or deliverable has no `object_ref` row of its own; it belongs to this page's ref.
    object_ref_id: subjectObjectRefId,
    object_type: field.source.object_type,
    object_id: field.source.object_id,
    role: 'supporting',
    source_version: snapshot.source_version,
    source_hash: snapshot.source_hash,
    address_hash: addressHash,
    observed_at: snapshot.observed_at,
  }
  const cardinalityKey =
    field.label === 'initiative.goal' ||
    field.label === 'initiative.deliverable' ||
    field.label === 'initiative.stakeholder' ||
    field.label === 'initiative.dependency'
      ? `value:${unitId}`
      : 'current'
  return {
    assertion: {
      unit_id: unitId,
      unit_type: meaning.unit_type,
      label_key: meaning.label.key,
      label_schema_version: meaning.label.version,
      value_type: meaning.value.type,
      // The whole typed value, as `AtomicContextService.mapAssertion` serves a stored unit's; the
      // assembler parses it back through `TypedValueSchema` to render the statement text.
      value: meaning.value as ContextUnit['assertion']['value'],
      qualifier_schema_version: meaning.qualifiers.schema_version,
      qualifiers: {},
      observed_at: snapshot.observed_at,
      assessment: {
        assessment_id: uuidFromDigest(digest({ kind: 'assessment', unit_id: unitId })),
        support_state: 'supported',
        confirmation_state: 'system_confirmed',
        authority_class: 'canonical_source',
        confidence_kind: 'deterministic',
        limitations: [],
        assessed_at: snapshot.observed_at,
      },
      lineage: {
        semantic_fingerprint: semanticFingerprint,
        canonical_meaning_hash: digest({ meaning, scopes }),
        source_set_hash: digest([source]),
        evidence_set_hash: digest([evidence]),
        // The domain binding (spec §12.1): provider, record and field, so an edit can be routed
        // back to the canonical table instead of to a stored unit.
        origin_kind: 'virtual',
        origin_ref: `${INITIATIVE_WIKI_VIRTUAL_UNIT_PROVIDER_KEY}:${sourceKey}#${fieldPath}`,
        creation_operation_id: uuidFromDigest(
          digest({
            kind: 'operation',
            tenant: snapshot.tenant_id,
            initiative: snapshot.initiative_id,
            source_version: snapshot.source_version,
          })
        ),
        sources: [source],
        evidence_refs: [
          {
            ...source,
            locator_type: evidence.locator.type,
            visibility_scope: evidence.visibility_scope,
            trust_tier: evidence.trust_tier,
          },
        ],
      },
    },
    // A synthetic head puts the unit in the page's CURRENT pool (`ObjectWikiAdmission`): a
    // canonical field is current state by definition, never a historical occurrence.
    head: {
      head_key_hash: digest({
        tenant: snapshot.tenant_id,
        subject: meaning.subject,
        label: meaning.label.key,
        cardinality_key: cardinalityKey,
      }),
      head_version: 1,
      label_key: meaning.label.key,
      label_major_version: meaning.label.version,
      cardinality_key: cardinalityKey,
      exposure_state: 'active',
      updated_at: snapshot.observed_at,
    },
    contested: false,
    contradiction_group_id: null,
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

/** A RFC 4122-shaped id from a digest: version nibble 5, variant 8 — accepted by `z.string().uuid()`. */
export function uuidFromDigest(hex: string): string {
  const h = hex.toLowerCase()
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * The production snapshot: the canonical `initiative` row plus goals, deliverables, stakeholders
 * and dependencies, with display names resolved so the page reads "Nora Sonntag", not a uuid.
 * SELECT only. `source_hash` is a digest of the rows read, `source_version` the row's update time.
 */
export class KyselyInitiativeCanonicalSnapshotReader implements InitiativeCanonicalSnapshotReader {
  constructor(private readonly db: Kysely<Database>) {}

  async read(
    input: InitiativeWikiVirtualUnitReadInput
  ): Promise<InitiativeCanonicalSnapshot | null> {
    if (input.subject.object_type !== 'initiative') return null
    const subjects = new KyselyAtomicContextRepository(this.db)
    const authorizationInput = {
      tenantId: input.tenantId,
      userId: input.userId,
      objectRefId: input.subject.object_ref_id,
    }
    const admittedSubject = await subjects.resolveReadableSubject(authorizationInput)
    if (
      !admittedSubject ||
      admittedSubject.ref.objectType !== input.subject.object_type ||
      admittedSubject.ref.objectId !== input.subject.object_id
    ) {
      return null
    }

    const initiative = await this.db
      .selectFrom('initiative')
      .leftJoin('contact as owner', 'owner.id', 'initiative.owner_person_id')
      .leftJoin('agent as lead', 'lead.id', 'initiative.lead_agent_id')
      .select([
        'initiative.id',
        'initiative.tenant_id',
        'initiative.name',
        'initiative.code',
        'initiative.definition',
        'initiative.status',
        'initiative.type',
        'initiative.owner_person_id',
        'initiative.lead_agent_id',
        sql<string | null>`initiative.start_date::text`.as('start_date'),
        sql<string | null>`initiative.target_date::text`.as('target_date'),
        sql<string | null>`initiative.budget_planned::text`.as('budget_planned'),
        'initiative.risk_level',
        'initiative.priority',
        'initiative.updated_at',
        'initiative.archived_at',
        'owner.first_name as owner_first_name',
        'owner.last_name as owner_last_name',
        'lead.display_name as lead_display_name',
        'lead.name as lead_name',
      ])
      .where('initiative.tenant_id', '=', input.tenantId)
      .where('initiative.id', '=', input.subject.object_id)
      .executeTakeFirst()
    if (!initiative) return null

    const [goals, deliverables, stakeholders, dependencies] = await Promise.all([
      this.db
        .selectFrom('initiative_goal')
        .select(['id', 'title', 'status', sql<string | null>`end_date::text`.as('end_date')])
        .where('tenant_id', '=', input.tenantId)
        .where('initiative_id', '=', initiative.id)
        .where('archived_at', 'is', null)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(64)
        .execute(),
      this.db
        .selectFrom('initiative_deliverable')
        .select(['id', 'title', 'status', sql<string | null>`due_date::text`.as('due_date')])
        .where('tenant_id', '=', input.tenantId)
        .where('initiative_id', '=', initiative.id)
        .orderBy('sort_order', 'asc')
        .orderBy('id', 'asc')
        .limit(64)
        .execute(),
      this.db
        .selectFrom('initiative_stakeholder')
        .leftJoin('contact', 'contact.id', 'initiative_stakeholder.person_id')
        .leftJoin('agent', 'agent.id', 'initiative_stakeholder.agent_id')
        .select([
          'initiative_stakeholder.person_id',
          'initiative_stakeholder.role',
          'contact.first_name',
          'contact.last_name',
          'agent.display_name as agent_display_name',
          'agent.name as agent_name',
        ])
        .where('initiative_stakeholder.initiative_id', '=', initiative.id)
        .orderBy('initiative_stakeholder.person_id', 'asc')
        .orderBy('initiative_stakeholder.agent_id', 'asc')
        .limit(64)
        .execute(),
      this.db
        .selectFrom('initiative_dependency')
        .innerJoin(
          'initiative as other',
          'other.id',
          'initiative_dependency.depends_on_initiative_id'
        )
        .select([
          'initiative_dependency.depends_on_initiative_id',
          'initiative_dependency.dependency_type',
          'other.name as name',
        ])
        .where('initiative_dependency.tenant_id', '=', input.tenantId)
        .where('initiative_dependency.initiative_id', '=', initiative.id)
        .orderBy('initiative_dependency.depends_on_initiative_id', 'asc')
        .limit(64)
        .execute(),
    ])

    // Match AtomicContextService's source recheck: a concurrent deletion, no-AI change, visibility
    // change, or identity change must make this read fail closed before its snapshot is returned.
    const confirmedSubject = await subjects.resolveReadableSubject(authorizationInput)
    if (
      !confirmedSubject ||
      confirmedSubject.ref.objectType !== input.subject.object_type ||
      confirmedSubject.ref.objectId !== input.subject.object_id ||
      confirmedSubject.sourceVersion !== admittedSubject.sourceVersion ||
      confirmedSubject.sourceHash !== admittedSubject.sourceHash
    ) {
      return null
    }

    const ownerName = contactName(initiative.owner_first_name, initiative.owner_last_name)
    const leadName = initiative.lead_display_name?.trim() || initiative.lead_name?.trim() || null
    const budget = initiative.budget_planned === null ? NaN : Number(initiative.budget_planned)
    const rows = { initiative, goals, deliverables, stakeholders, dependencies }
    return {
      tenant_id: initiative.tenant_id,
      initiative_id: initiative.id,
      name: initiative.name,
      status: initiative.status,
      ...(initiative.owner_person_id
        ? {
            owner: {
              tenant_id: initiative.tenant_id,
              object_type: 'contact' as const,
              object_id: initiative.owner_person_id,
            },
          }
        : {}),
      ...(ownerName ? { owner_display_name: ownerName } : {}),
      ...(initiative.code ? { code: initiative.code } : {}),
      ...(initiative.definition ? { definition: initiative.definition } : {}),
      ...(initiative.type ? { type: initiative.type } : {}),
      ...(initiative.lead_agent_id && leadName
        ? { lead_agent: { agent_id: initiative.lead_agent_id, display_name: leadName } }
        : {}),
      ...(initiative.start_date ? { start_date: initiative.start_date } : {}),
      ...(initiative.target_date ? { target_date: initiative.target_date } : {}),
      ...(Number.isFinite(budget) ? { budget_planned: budget } : {}),
      ...(initiative.risk_level ? { risk_level: initiative.risk_level } : {}),
      ...(typeof initiative.priority === 'number' ? { priority: initiative.priority } : {}),
      goals: goals.map((goal) => ({
        id: goal.id,
        title: goal.title,
        status: goal.status,
        ...(goal.end_date ? { end_date: goal.end_date } : {}),
      })),
      deliverables: deliverables.map((deliverable) => ({
        id: deliverable.id,
        title: deliverable.title,
        status: deliverable.status,
        ...(deliverable.due_date ? { due_date: deliverable.due_date } : {}),
      })),
      stakeholders: stakeholders.flatMap((stakeholder) => {
        const name =
          contactName(stakeholder.first_name, stakeholder.last_name) ??
          stakeholder.agent_display_name?.trim() ??
          stakeholder.agent_name?.trim() ??
          null
        if (!name) return []
        return [
          {
            ...(stakeholder.person_id ? { person_id: stakeholder.person_id } : {}),
            display_name: name,
            ...(stakeholder.role ? { role: stakeholder.role } : {}),
          },
        ]
      }),
      dependencies: dependencies.map((dependency) => ({
        depends_on_initiative_id: dependency.depends_on_initiative_id,
        name: dependency.name,
        dependency_type: dependency.dependency_type,
      })),
      source_version: String(initiative.updated_at.getTime()),
      source_hash: digest(rows),
      observed_at: initiative.updated_at.toISOString(),
      current: initiative.archived_at === null,
      // These are the admitted object_ref state, not assumptions about initiative columns: the
      // existing AtomicContext repository checked tenant, visibility_scope, deleted_at and
      // no_ai_usage both before and after the canonical source reads above.
      visible: Boolean(confirmedSubject),
      deleted: false,
      no_ai_usage: false,
    }
  }
}

function contactName(
  first: string | null | undefined,
  last: string | null | undefined
): string | null {
  const name = [first?.trim(), last?.trim()].filter(Boolean).join(' ')
  return name.length > 0 ? name : null
}
