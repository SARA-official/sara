import { createHmac } from 'node:crypto'

export const ATOMIC_UNIT_COMPATIBILITY_PROJECTION_SCHEMA =
  'sara.ai-knowledge-compatibility-projection.v1' as const

export type AtomicUnitCompatibilityProjectionState =
  | 'shadow_ready'
  | 'stale'
  | 'unavailable'
  | 'policy_blocked'

export type AtomicUnitCompatibilityFallbackState =
  | 'not_applicable'
  | 'legacy_available'
  | 'legacy_unavailable'
  | 'prohibited_policy_denial'

export type AtomicUnitCompatibilitySection =
  | 'fact'
  | 'decision'
  | 'action_item'
  | 'risk'
  | 'opportunity'
  | 'status'
  | 'contradiction'
  | 'limitation'

export interface AtomicUnitCompatibilityProjectionUnit {
  unit_id: string
  semantic_fingerprint: string
  source_set_hash: string
  evidence_set_hash: string
  source_origin: 'canonical_source' | 'current_typed_evidence'
  source_current: true
  label_key: string
  label_schema_version: string
  lifecycle_state: 'active' | 'contradicted'
  contradiction_group_id?: string | null
  section: AtomicUnitCompatibilitySection
  rendered_value: string
  stale_after?: string | null
}

export interface AtomicUnitCompatibilityProjectionInput {
  tenant_scope_hash: string
  record_type: string
  primary_entity_type: string
  primary_entity_id_hash: string
  projection_contract_version: string
  selection_revision: string
  language: string
  label_registry_version: string
  renderer_version: string
  model: Readonly<{
    provider: string
    name: string
    version: string
  }> | null
  prompt_version: string | null
  title: string | null
  availability: 'current' | 'stale' | 'unavailable' | 'policy_denied'
  stale_after: string | null
  coverage: Readonly<{
    status: 'complete' | 'partial' | 'unavailable'
    limitations: readonly string[]
  }>
  omissions: Readonly<{
    count: number
    reasons: readonly string[]
    continuation_ref: string | null
  }>
  selected_units: readonly AtomicUnitCompatibilityProjectionUnit[]
  legacy_fallback_record_id: string | null
}

export interface AtomicUnitCompatibilityProjectionItem {
  text: string
  unit_ids: readonly string[]
  label_key: string
  label_schema_version: string
  contradicted: boolean
  contradiction_group_id: string | null
}

export interface AtomicUnitCompatibilityProjection {
  schema: typeof ATOMIC_UNIT_COMPATIBILITY_PROJECTION_SCHEMA
  projection_key: string
  projection_id: string
  projection_origin: 'atomic_units'
  projection_state: AtomicUnitCompatibilityProjectionState
  tenant_scope_hash: string
  record_type: string
  primary_entity_type: string
  primary_entity_id_hash: string
  projection_contract_version: string
  language: string
  title: string | null
  summary_short: null
  summary_long: null
  status_text: null
  sections: Readonly<
    Record<AtomicUnitCompatibilitySection, readonly AtomicUnitCompatibilityProjectionItem[]>
  >
  contradictions: readonly Readonly<{
    contradiction_group_id: string
    unit_ids: readonly string[]
    sides: readonly string[]
  }>[]
  lineage: Readonly<{
    complete: true
    selection_revision: string
    included_unit_ids: readonly string[]
    unit_set_hash: string
    source_set_hash: string
    evidence_set_hash: string
    label_registry_version: string
    renderer_version: string
    model_provider: string | null
    model_name: string | null
    model_version: string | null
    prompt_version: string | null
  }>
  coverage: Readonly<{
    status: 'complete' | 'partial' | 'unavailable'
    coverage_hash: string
    limitations: readonly string[]
  }>
  omissions: Readonly<{
    count: number
    reasons: readonly string[]
    continuation_ref: string | null
  }>
  staleness: Readonly<{
    state: 'current' | 'stale' | 'unavailable' | 'policy_blocked'
    stale_after: string | null
    reason: string
  }>
  fallback: Readonly<{
    state: AtomicUnitCompatibilityFallbackState
    legacy_record_id: string | null
  }>
  generated_at: string
}

export interface AtomicUnitCompatibilityProjectionBounds {
  max_units: number
  max_rendered_characters: number
  max_limitations: number
  max_omission_reasons: number
}

const DEFAULT_BOUNDS: AtomicUnitCompatibilityProjectionBounds = {
  max_units: 64,
  max_rendered_characters: 16_384,
  max_limitations: 32,
  max_omission_reasons: 16,
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Canonical JSON cannot contain non-finite numbers.')
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Canonical JSON cannot contain undefined or non-JSON values.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function requiredString(name: string, value: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`${name} is required.`)
  return normalized
}

function optionalString(value: string | null | undefined): string | null {
  return value?.trim() || null
}

function normalizedUniqueStrings(values: readonly string[], field: string): string[] {
  return [...new Set(values.map((value) => requiredString(field, value)))].sort()
}

function normalizedTimestamp(value: string | null | undefined, field: string): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error(`${field} must be a valid timestamp.`)
  return date.toISOString()
}

function earliestTimestamp(values: readonly (string | null)[]): string | null {
  return (
    values
      .filter((value): value is string => Boolean(value))
      .sort((left, right) => left.localeCompare(right))[0] ?? null
  )
}

function fallbackState(
  state: AtomicUnitCompatibilityProjectionState,
  legacyFallbackRecordId: string | null
): AtomicUnitCompatibilityFallbackState {
  if (state === 'shadow_ready') return 'not_applicable'
  if (state === 'policy_blocked') return 'prohibited_policy_denial'
  return legacyFallbackRecordId ? 'legacy_available' : 'legacy_unavailable'
}

function emptySections(): Record<
  AtomicUnitCompatibilitySection,
  AtomicUnitCompatibilityProjectionItem[]
> {
  return {
    fact: [],
    decision: [],
    action_item: [],
    risk: [],
    opportunity: [],
    status: [],
    contradiction: [],
    limitation: [],
  }
}

export class AtomicUnitCompatibilityProjectionService {
  private readonly hashKey: Buffer
  private readonly now: () => Date
  private readonly bounds: AtomicUnitCompatibilityProjectionBounds

  constructor(
    hashKey: string | Buffer,
    options?: {
      now?: () => Date
      bounds?: Partial<AtomicUnitCompatibilityProjectionBounds>
    }
  ) {
    this.hashKey = Buffer.isBuffer(hashKey) ? Buffer.from(hashKey) : Buffer.from(hashKey, 'utf8')
    if (this.hashKey.byteLength < 32) {
      throw new Error(
        'Compatibility projection hashing requires at least 32 bytes of key material.'
      )
    }
    this.now = options?.now ?? (() => new Date())
    this.bounds = { ...DEFAULT_BOUNDS, ...options?.bounds }
    for (const [name, value] of Object.entries(this.bounds)) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError(`${name} must be a positive integer.`)
      }
    }
  }

  private hash(domain: string, value: unknown): string {
    return createHmac('sha256', this.hashKey)
      .update(domain)
      .update('\u0000')
      .update(canonicalJson(value))
      .digest('hex')
  }

  build(input: AtomicUnitCompatibilityProjectionInput): AtomicUnitCompatibilityProjection {
    const generatedAt = this.now().toISOString()
    const limitations = normalizedUniqueStrings(input.coverage.limitations, 'coverage limitation')
    const omissionReasons = normalizedUniqueStrings(input.omissions.reasons, 'omission reason')
    if (!Number.isSafeInteger(input.omissions.count) || input.omissions.count < 0) {
      throw new RangeError('Omission count must be a non-negative integer.')
    }
    if (limitations.length > this.bounds.max_limitations) {
      throw new RangeError('Compatibility projection exceeds the limitation bound.')
    }
    if (omissionReasons.length > this.bounds.max_omission_reasons) {
      throw new RangeError('Compatibility projection exceeds the omission-reason bound.')
    }
    if (input.coverage.status === 'complete' && input.omissions.count > 0) {
      throw new Error('Complete coverage cannot report omitted Atomic Units.')
    }
    if (input.omissions.count > 0 && omissionReasons.length === 0) {
      throw new Error('Omitted Atomic Units require at least one explicit omission reason.')
    }

    const units = [...input.selected_units]
      .map((unit) => ({
        ...unit,
        unit_id: requiredString('unit_id', unit.unit_id),
        semantic_fingerprint: requiredString('semantic_fingerprint', unit.semantic_fingerprint),
        source_set_hash: requiredString('source_set_hash', unit.source_set_hash),
        evidence_set_hash: requiredString('evidence_set_hash', unit.evidence_set_hash),
        label_key: requiredString('label_key', unit.label_key),
        label_schema_version: requiredString('label_schema_version', unit.label_schema_version),
        rendered_value: requiredString('rendered_value', unit.rendered_value),
        contradiction_group_id: optionalString(unit.contradiction_group_id),
        stale_after: normalizedTimestamp(unit.stale_after, 'unit stale_after'),
      }))
      .sort((left, right) => left.unit_id.localeCompare(right.unit_id))

    if (units.length > this.bounds.max_units) {
      throw new RangeError(
        `Compatibility projection selected ${units.length} units; the bound is ${this.bounds.max_units}.`
      )
    }

    const unitIds = new Set<string>()
    const contradictionGroups = new Map<string, typeof units>()
    for (const unit of units) {
      if (unitIds.has(unit.unit_id)) throw new Error(`Duplicate selected unit: ${unit.unit_id}.`)
      unitIds.add(unit.unit_id)
      if (unit.source_current !== true) {
        throw new Error('Compatibility projections accept only current source replay inputs.')
      }
      if (!['canonical_source', 'current_typed_evidence'].includes(unit.source_origin)) {
        throw new Error(
          'Compatibility projections accept canonical sources or current typed evidence only.'
        )
      }
      if (unit.lifecycle_state === 'contradicted') {
        if (unit.section !== 'contradiction' || !unit.contradiction_group_id) {
          throw new Error(
            'Contradicted units require an explicit contradiction section and group id.'
          )
        }
        contradictionGroups.set(unit.contradiction_group_id, [
          ...(contradictionGroups.get(unit.contradiction_group_id) ?? []),
          unit,
        ])
      } else if (unit.section === 'contradiction') {
        throw new Error('Only contradicted units may be rendered in the contradiction section.')
      }
    }

    for (const group of contradictionGroups.values()) {
      if (
        group.length < 2 &&
        !(
          input.coverage.status !== 'complete' &&
          omissionReasons.includes('contradiction_side_omitted')
        )
      ) {
        throw new Error(
          'A partial contradiction requires incomplete coverage and contradiction_side_omitted.'
        )
      }
    }

    if (input.availability === 'current' && units.length === 0) {
      throw new Error('A current compatibility projection requires at least one selected unit.')
    }
    const legacyFallbackRecordId = optionalString(input.legacy_fallback_record_id)
    if (input.availability === 'policy_denied' && legacyFallbackRecordId) {
      throw new Error('A policy denial cannot fall back to a legacy record.')
    }

    const renderedCharacters = [
      optionalString(input.title) ?? '',
      ...units.map((unit) => unit.rendered_value),
      ...limitations,
      ...omissionReasons,
    ].reduce((total, value) => total + value.length, 0)
    if (renderedCharacters > this.bounds.max_rendered_characters) {
      throw new RangeError('Compatibility projection exceeds the rendered-character bound.')
    }

    const staleAfter = earliestTimestamp([
      normalizedTimestamp(input.stale_after, 'projection stale_after'),
      ...units.map((unit) => unit.stale_after),
    ])
    const timeExpired = Boolean(staleAfter && staleAfter <= generatedAt)
    const projectionState: AtomicUnitCompatibilityProjectionState =
      input.availability === 'policy_denied'
        ? 'policy_blocked'
        : input.availability === 'unavailable'
          ? 'unavailable'
          : input.availability === 'stale' || timeExpired
            ? 'stale'
            : 'shadow_ready'

    const sections = emptySections()
    if (projectionState === 'shadow_ready') {
      for (const unit of units) {
        sections[unit.section].push({
          text: unit.rendered_value,
          unit_ids: [unit.unit_id],
          label_key: unit.label_key,
          label_schema_version: unit.label_schema_version,
          contradicted: unit.lifecycle_state === 'contradicted',
          contradiction_group_id: unit.contradiction_group_id,
        })
      }
    }

    const includedUnitIds = units.map((unit) => unit.unit_id)
    const unitSet = units.map((unit) => ({
      unit_id: unit.unit_id,
      semantic_fingerprint: unit.semantic_fingerprint,
      source_set_hash: unit.source_set_hash,
      evidence_set_hash: unit.evidence_set_hash,
      label_key: unit.label_key,
      label_schema_version: unit.label_schema_version,
      lifecycle_state: unit.lifecycle_state,
      contradiction_group_id: unit.contradiction_group_id,
    }))
    const sourceSet = [...new Set(units.map((unit) => unit.source_set_hash))].sort()
    const evidenceSet = [...new Set(units.map((unit) => unit.evidence_set_hash))].sort()
    const coverage = {
      status: input.coverage.status,
      limitations,
      omissions: {
        count: input.omissions.count,
        reasons: omissionReasons,
        continuation_ref: optionalString(input.omissions.continuation_ref),
      },
    }
    const coverageHash = this.hash('coverage', coverage)
    const model = input.model
      ? {
          provider: requiredString('model provider', input.model.provider),
          name: requiredString('model name', input.model.name),
          version: requiredString('model version', input.model.version),
        }
      : null
    const promptVersion = optionalString(input.prompt_version)
    const projectionIdentity = {
      tenant_scope_hash: requiredString('tenant_scope_hash', input.tenant_scope_hash),
      record_type: requiredString('record_type', input.record_type),
      primary_entity_type: requiredString('primary_entity_type', input.primary_entity_type),
      primary_entity_id_hash: requiredString(
        'primary_entity_id_hash',
        input.primary_entity_id_hash
      ),
      projection_contract_version: requiredString(
        'projection_contract_version',
        input.projection_contract_version
      ),
    }
    const projectionKey = this.hash('projection-key', projectionIdentity)
    const unitSetHash = this.hash('unit-set', unitSet)
    const projectionId = this.hash('projection-revision', {
      projection_key: projectionKey,
      unit_set_hash: unitSetHash,
      coverage_hash: coverageHash,
      availability: projectionState,
      stale_after: staleAfter,
      language: requiredString('language', input.language),
      label_registry_version: requiredString(
        'label_registry_version',
        input.label_registry_version
      ),
      renderer_version: requiredString('renderer_version', input.renderer_version),
      model,
      prompt_version: promptVersion,
    })

    return deepFreeze({
      schema: ATOMIC_UNIT_COMPATIBILITY_PROJECTION_SCHEMA,
      projection_key: projectionKey,
      projection_id: projectionId,
      projection_origin: 'atomic_units',
      projection_state: projectionState,
      ...projectionIdentity,
      language: requiredString('language', input.language),
      title: optionalString(input.title),
      summary_short: null,
      summary_long: null,
      status_text: null,
      sections,
      contradictions: [...contradictionGroups.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([contradictionGroupId, group]) => ({
          contradiction_group_id: contradictionGroupId,
          unit_ids: group.map((unit) => unit.unit_id),
          sides: group.map((unit) => unit.rendered_value),
        })),
      lineage: {
        complete: true,
        selection_revision: requiredString('selection_revision', input.selection_revision),
        included_unit_ids: includedUnitIds,
        unit_set_hash: unitSetHash,
        source_set_hash: this.hash('source-set', sourceSet),
        evidence_set_hash: this.hash('evidence-set', evidenceSet),
        label_registry_version: requiredString(
          'label_registry_version',
          input.label_registry_version
        ),
        renderer_version: requiredString('renderer_version', input.renderer_version),
        model_provider: model?.provider ?? null,
        model_name: model?.name ?? null,
        model_version: model?.version ?? null,
        prompt_version: promptVersion,
      },
      coverage: {
        status: coverage.status,
        coverage_hash: coverageHash,
        limitations,
      },
      omissions: coverage.omissions,
      staleness: {
        state:
          projectionState === 'shadow_ready'
            ? 'current'
            : projectionState === 'policy_blocked'
              ? 'policy_blocked'
              : projectionState,
        stale_after: staleAfter,
        reason:
          projectionState === 'shadow_ready'
            ? staleAfter
              ? 'current_before_earliest_freshness_boundary'
              : 'current_without_expiry_boundary'
            : timeExpired
              ? 'earliest_freshness_boundary_reached'
              : `input_${input.availability}`,
      },
      fallback: {
        state: fallbackState(projectionState, legacyFallbackRecordId),
        legacy_record_id:
          projectionState === 'policy_blocked' || projectionState === 'shadow_ready'
            ? null
            : legacyFallbackRecordId,
      },
      generated_at: generatedAt,
    })
  }
}
