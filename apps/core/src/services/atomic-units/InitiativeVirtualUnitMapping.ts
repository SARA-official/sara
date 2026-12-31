/**
 * The canonical initiative snapshot → virtual-unit field mapping (Wave-1 spec §12.2).
 *
 * Shared by two readers on purpose: the AU2 hybrid-shadow pilot (`AtomicUnitInitiativePilotService`,
 * keyed fingerprints, rollout-gated) and the AU6 wiki provider (`InitiativeWikiVirtualUnitProvider`,
 * unkeyed deterministic fingerprints, behind the wiki-projection cell). One field table means an
 * initiative fact cannot reach the wiki page with a label the pilot never emits, or vice versa.
 *
 * Everything here is pure: no database, no rollout, no fingerprint runtime. A snapshot in, a
 * deterministic ordered field list out, with every spec field either present or named absent with
 * a reason — an empty initiative is a page that says what it could not find, never a blank one.
 */

import { requireAtomicLabelDefinition } from './AtomicLabelRegistry'
import type {
  AssertionMeaning,
  AtomicEvidenceRefV1,
  ObjectRef,
  ScopeSet,
  TypedValue,
} from './AtomicUnitTypes'

/** A child record of the initiative that a virtual unit cites as its own canonical source. */
export interface InitiativeChildSource {
  /** The canonical table the record lives in, as the wiki citation resolver names it. */
  readonly object_type: 'initiative_goal' | 'initiative_deliverable' | 'contact' | 'initiative'
  readonly object_id: string
}

export interface InitiativeGoalSnapshot {
  readonly id: string
  readonly title: string
  readonly status: string
  readonly end_date?: string
}

export interface InitiativeDeliverableSnapshot {
  readonly id: string
  readonly title: string
  readonly status: string
  readonly due_date?: string
}

export interface InitiativeStakeholderSnapshot {
  readonly person_id?: string
  readonly display_name: string
  readonly role?: string
}

export interface InitiativeDependencySnapshot {
  readonly depends_on_initiative_id: string
  readonly name: string
  readonly dependency_type: string
}

/**
 * What the canonical `initiative` row and its child tables say about one initiative.
 *
 * The first block is the AU2 pilot's snapshot and stays exactly as it was; the optional fields
 * after it are the §12.2 supply the wiki provider reads. A pilot snapshot without them maps to the
 * same four units it always did.
 */
export interface InitiativeCanonicalSnapshot {
  readonly tenant_id: string
  readonly initiative_id: string
  readonly name: string
  readonly status: 'active' | 'paused' | 'completed' | 'archived'
  readonly owner?: ObjectRef
  readonly target_date?: string
  readonly source_version: string
  readonly source_hash: string
  readonly observed_at: string
  readonly current: boolean
  readonly visible: boolean
  readonly deleted: boolean
  readonly no_ai_usage: boolean
  // --- §12.2 supply (wiki provider) ---
  /** The owner's display name; when present the owner unit is a readable string, not a ref. */
  readonly owner_display_name?: string
  readonly code?: string
  readonly definition?: string
  readonly type?: string
  readonly lead_agent?: { readonly agent_id: string; readonly display_name: string }
  readonly start_date?: string
  readonly budget_planned?: number
  readonly risk_level?: string
  readonly priority?: number
  readonly goals?: readonly InitiativeGoalSnapshot[]
  readonly deliverables?: readonly InitiativeDeliverableSnapshot[]
  readonly stakeholders?: readonly InitiativeStakeholderSnapshot[]
  readonly dependencies?: readonly InitiativeDependencySnapshot[]
}

export interface InitiativeVirtualField {
  readonly label: string
  readonly unit_type: AssertionMeaning['unit_type']
  readonly value: TypedValue
  /** Locator inside the initiative record; the cited child record is named by `source`. */
  readonly field_path: readonly string[]
  /** The record the unit cites; the initiative row itself when the field is on that row. */
  readonly source: InitiativeChildSource
}

export const INITIATIVE_VIRTUAL_ABSENCE_REASONS = [
  /** The canonical column or child table exists and holds nothing for this initiative. */
  'field_empty',
  /** The spec names the field but no canonical table carries it in this repository. */
  'no_canonical_source',
  /** The value exists but the closed label vocabulary has no member for it. */
  'value_not_registered',
] as const
export type InitiativeVirtualAbsenceReason = (typeof INITIATIVE_VIRTUAL_ABSENCE_REASONS)[number]

export interface InitiativeVirtualAbsence {
  readonly field: string
  readonly reason: InitiativeVirtualAbsenceReason
}

export interface InitiativeVirtualFieldSet {
  readonly fields: readonly InitiativeVirtualField[]
  /** Every §12.2 field that produced no unit, with the reason. Deterministic order. */
  readonly absent: readonly InitiativeVirtualAbsence[]
  readonly limitations: readonly string[]
}

/** The §12.2 fields that have no canonical table in this repository (measured 2026-09-06). */
const FIELDS_WITHOUT_CANONICAL_SOURCE = ['strategic_theme', 'milestone'] as const

export function initiativeRef(snapshot: Readonly<InitiativeCanonicalSnapshot>): ObjectRef {
  return {
    tenant_id: snapshot.tenant_id,
    object_type: 'initiative',
    object_id: snapshot.initiative_id,
  }
}

export function initiativeSourceIsEligible(
  snapshot: Readonly<InitiativeCanonicalSnapshot>
): boolean {
  return snapshot.current && snapshot.visible && !snapshot.deleted && !snapshot.no_ai_usage
}

function text(value: string | undefined | null): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : null
}

/**
 * The ordered field list for one snapshot. Order is part of the contract: a unit's fingerprint
 * does not depend on it, but the page's deterministic fallback and the tests do.
 */
export function initiativeVirtualFields(
  snapshot: Readonly<InitiativeCanonicalSnapshot>
): InitiativeVirtualFieldSet {
  const self: InitiativeChildSource = {
    object_type: 'initiative',
    object_id: snapshot.initiative_id,
  }
  const fields: InitiativeVirtualField[] = []
  const absent: InitiativeVirtualAbsence[] = []
  const limitations: string[] = []
  const row = (
    field: string,
    label: string,
    unit_type: AssertionMeaning['unit_type'],
    value: TypedValue | null
  ): void => {
    if (value === null) absent.push({ field, reason: 'field_empty' })
    else fields.push({ label, unit_type, value, field_path: [field], source: self })
  }

  row('name', 'initiative.name', 'fact', { type: 'string', value: snapshot.name })
  row('code', 'initiative.code', 'fact', str(snapshot.code))
  row('definition', 'initiative.definition', 'fact', str(snapshot.definition))
  if (snapshot.status === 'archived') {
    // `initiative.current_status` is a closed enum without `archived`; the pilot has always said so.
    absent.push({ field: 'status', reason: 'value_not_registered' })
    limitations.push('ARCHIVED_STATUS_LABEL_NOT_REGISTERED')
  } else {
    row('status', 'initiative.current_status', 'state', { type: 'enum', value: snapshot.status })
  }
  row('type', 'initiative.type', 'fact', str(snapshot.type))
  const ownerName = text(snapshot.owner_display_name)
  row(
    'owner_person_id',
    'initiative.owner',
    'relationship',
    ownerName
      ? { type: 'string', value: ownerName }
      : snapshot.owner
        ? { type: 'object_ref', value: snapshot.owner }
        : null
  )
  row(
    'lead_agent_id',
    'initiative.lead_agent',
    'relationship',
    str(snapshot.lead_agent?.display_name)
  )
  absent.push({ field: 'strategic_theme', reason: 'no_canonical_source' })
  row('start_date', 'initiative.start_date', 'state', date(snapshot.start_date))
  row('target_date', 'initiative.target_date', 'state', date(snapshot.target_date))
  row(
    'budget_planned',
    'initiative.budget_planned',
    'metric',
    typeof snapshot.budget_planned === 'number' && Number.isFinite(snapshot.budget_planned)
      ? { type: 'number', value: snapshot.budget_planned }
      : null
  )
  row('risk_level', 'initiative.risk_level', 'risk', str(snapshot.risk_level))
  row(
    'priority',
    'initiative.priority',
    'state',
    typeof snapshot.priority === 'number' && Number.isFinite(snapshot.priority)
      ? { type: 'number', value: snapshot.priority }
      : null
  )

  const goals = snapshot.goals ?? []
  if (goals.length === 0) absent.push({ field: 'goals', reason: 'field_empty' })
  for (const goal of goals) {
    const title = text(goal.title)
    if (!title) continue
    fields.push({
      label: 'initiative.goal',
      unit_type: 'commitment',
      value: { type: 'string', value: describe(title, [goal.status, goal.end_date]) },
      field_path: ['goals', 'title'],
      source: { object_type: 'initiative_goal', object_id: goal.id },
    })
  }
  absent.push({ field: 'milestone', reason: 'no_canonical_source' })
  const deliverables = snapshot.deliverables ?? []
  if (deliverables.length === 0) absent.push({ field: 'deliverables', reason: 'field_empty' })
  for (const deliverable of deliverables) {
    const title = text(deliverable.title)
    if (!title) continue
    fields.push({
      label: 'initiative.deliverable',
      unit_type: 'commitment',
      value: {
        type: 'string',
        value: describe(title, [deliverable.status, deliverable.due_date]),
      },
      field_path: ['deliverables', 'title'],
      source: { object_type: 'initiative_deliverable', object_id: deliverable.id },
    })
  }
  const stakeholders = snapshot.stakeholders ?? []
  if (stakeholders.length === 0) absent.push({ field: 'stakeholders', reason: 'field_empty' })
  for (const stakeholder of stakeholders) {
    const name = text(stakeholder.display_name)
    if (!name) continue
    fields.push({
      label: 'initiative.stakeholder',
      unit_type: 'relationship',
      value: { type: 'string', value: describe(name, [stakeholder.role]) },
      field_path: ['stakeholders', 'person_id'],
      source: stakeholder.person_id
        ? { object_type: 'contact', object_id: stakeholder.person_id }
        : self,
    })
  }
  const dependencies = snapshot.dependencies ?? []
  if (dependencies.length === 0) absent.push({ field: 'dependencies', reason: 'field_empty' })
  for (const dependency of dependencies) {
    const name = text(dependency.name)
    if (!name) continue
    fields.push({
      label: 'initiative.dependency',
      unit_type: 'relationship',
      value: { type: 'string', value: describe(name, [dependency.dependency_type]) },
      field_path: ['dependencies', 'depends_on_initiative_id'],
      source: { object_type: 'initiative', object_id: dependency.depends_on_initiative_id },
    })
  }

  for (const field of fields) {
    const definition = requireAtomicLabelDefinition(field.label, 1)
    definition.value_schema.parse(field.value)
    if (definition.persistence_policy !== 'virtual_only') {
      throw new Error(`Virtual provider cannot emit stored label ${field.label}.`)
    }
  }
  for (const field of FIELDS_WITHOUT_CANONICAL_SOURCE) {
    if (!absent.some((entry) => entry.field === field)) {
      throw new Error(`Spec field ${field} must be reported absent.`)
    }
  }
  return { fields, absent, limitations }
}

function str(value: string | undefined | null): TypedValue | null {
  const trimmed = text(value)
  return trimmed ? { type: 'string', value: trimmed.slice(0, 8192) } : null
}

function date(value: string | undefined | null): TypedValue | null {
  const trimmed = text(value)
  if (!trimmed) return null
  const day = trimmed.slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/u.test(day) ? { type: 'date', value: day } : null
}

/** "Title (status, 2026-10-01)": the human line a child record becomes; empty details drop out. */
function describe(title: string, details: readonly (string | undefined)[]): string {
  const kept = details.map((detail) => text(detail)).filter((detail): detail is string => !!detail)
  return kept.length > 0 ? `${title} (${kept.join(', ')})` : title
}

/** The assertion meaning, scope set and evidence ref the pilot has always built for one field. */
export function initiativeVirtualMeaning(
  snapshot: Readonly<InitiativeCanonicalSnapshot>,
  field: InitiativeVirtualField
): {
  readonly meaning: AssertionMeaning
  readonly scopes: ScopeSet
  readonly source_ref: AtomicEvidenceRefV1
} {
  const subject = initiativeRef(snapshot)
  // A goal or deliverable row is not a registered object type, so the evidence ref cites the
  // initiative it belongs to; the wiki provider names the child record in the unit's lineage.
  const cited: ObjectRef =
    field.source.object_type === 'contact' || field.source.object_type === 'initiative'
      ? {
          tenant_id: snapshot.tenant_id,
          object_type: field.source.object_type,
          object_id: field.source.object_id,
        }
      : subject
  return {
    meaning: {
      subject,
      label: { key: field.label, version: 1 },
      unit_type: field.unit_type,
      value: field.value,
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: snapshot.observed_at,
    },
    scopes: { primary: { class: 'object', ref: subject }, additional: [] },
    source_ref: {
      object: cited,
      source_version: snapshot.source_version,
      source_hash: snapshot.source_hash,
      locator: { type: 'structured_field', field_path: [...field.field_path] },
      role: 'supporting',
      observed_at: snapshot.observed_at,
      visibility_scope: 'tenant',
      sensitivity: 'normal',
      trust_tier: 'tenant_internal',
      allowed_use: ['context', 'retrieval', 'projection', 'audit', 'model_exposure'],
    },
  }
}
