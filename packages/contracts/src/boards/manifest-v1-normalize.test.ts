import { describe, expect, it } from 'vitest'

import { BOARD_ENTITY_FIELD_TYPES_V1 } from './entity-schema'
import { BOARD_MANIFEST_FIELD_TYPES_V1, parseBoardManifestV1 } from './manifest-v1'
import {
  BOARD_MANIFEST_LEGACY_RELATION_ALIASES_V1,
  BOARD_MANIFEST_V1_HASH_INPUT_VERSION,
  BOARD_MANIFEST_V1_LIMITS,
  BoardManifestNormalizationError,
  normalizeBoardManifestV1,
  safeNormalizeBoardManifestV1,
  stableStringifyPortable,
  toPortableBoardManifestV1,
  type BoardManifestIssueCode,
} from './manifest-v1-normalize'

type Json = Record<string, any>

function tableSavedView(overrides: Json = {}): Json {
  return {
    view_type: 'table',
    schema_version: 1,
    config_version: 1,
    query: {
      scope: { entity_type_key: 'opportunity' },
      filter: {
        kind: 'group',
        operator: 'and',
        filters: [
          {
            kind: 'condition',
            field_key: 'value',
            field_type: 'number',
            operator: 'gte',
            value: 0,
          },
        ],
      },
      sort: [{ field_key: 'expected_close', field_type: 'date', direction: 'asc', nulls: 'last' }],
    },
    order_mode: 'sorted',
    grouping: null,
    visible_fields: [
      { field_key: 'title', field_type: 'text' },
      { field_key: 'value', field_type: 'number' },
      { field_key: 'expected_close', field_type: 'date' },
    ],
    card_fields: [],
    column_layout: [
      {
        field: { field_key: 'title', field_type: 'text' },
        width_px: 240,
        order: 0,
        pinned: 'left',
        visible: true,
      },
    ],
    density: 'comfortable',
    metrics: [
      {
        key: 'amount',
        operation: 'sum',
        field: { field_key: 'value', field_type: 'number' },
        filter: null,
        label: 'Amount',
        format: null,
        placement: 'footer',
      },
    ],
    hidden_group_keys: [],
    show_empty_groups: true,
    ...overrides,
  }
}

/** A sales template exercising every section: custom + native types, aliases, views, seeds. */
function sales(): Json {
  return {
    schema: 'board-manifest.v1',
    board: { key: 'sales_pipeline', name: 'Sales Pipeline', default_view_key: 'table' },
    primary_entity_key: 'opportunity',
    scopes: [],
    entity_types: [
      {
        key: 'opportunity',
        name: 'Opportunity',
        title_field_key: 'title',
        config: { entity_kind: 'custom', name_plural: 'Opportunities' },
      },
      {
        key: 'company',
        name: 'Company',
        config: { entity_kind: 'system', backing_object_type: 'company' },
      },
    ],
    fields: [
      {
        key: 'title',
        entity_key: 'opportunity',
        name: 'Opportunity',
        field_type: 'text',
        scope: 'object',
        config: { required: true, unique: true },
      },
      {
        key: 'stage',
        entity_key: 'opportunity',
        name: 'Stage',
        field_type: 'status',
        scope: 'object',
        config: {
          required: true,
          default_option_key: 'new',
          options: [
            { key: 'new', label: 'New' },
            { key: 'won', label: 'Won', color: 'green' },
            { key: 'lost', label: 'Lost' },
          ],
        },
      },
      {
        key: 'priority',
        entity_key: 'opportunity',
        name: 'Priority',
        field_type: 'select',
        scope: 'object',
        config: {
          options: [
            { key: 'high', label: 'High' },
            { key: 'low', label: 'Low' },
          ],
        },
      },
      {
        key: 'value',
        entity_key: 'opportunity',
        name: 'Value',
        field_type: 'number',
        scope: 'object',
        config: {
          display: { kind: 'currency', currency: 'EUR', scale: 2 },
          number_storage: 'minor_units',
          minimum: '0',
        },
      },
      {
        key: 'probability',
        entity_key: 'opportunity',
        name: 'Probability',
        field_type: 'number',
        scope: 'object',
        config: {
          display: { kind: 'percentage' },
          number_storage: 'basis_points',
          minimum: '0',
          maximum: '10000',
        },
      },
      {
        key: 'assigned_user',
        entity_key: 'opportunity',
        name: 'Owner',
        field_type: 'user',
        scope: 'object',
      },
      {
        key: 'company_link',
        entity_key: 'opportunity',
        name: 'Company',
        field_type: 'relation',
        scope: 'object',
        config: { target_entity_type_keys: ['company'], cardinality: 'single' },
      },
      {
        key: 'contact_links',
        entity_key: 'opportunity',
        name: 'Contacts',
        field_type: 'contact',
        scope: 'object',
      },
      {
        key: 'expected_close',
        entity_key: 'opportunity',
        name: 'Expected Close',
        field_type: 'date',
        scope: 'object',
      },
      {
        key: 'website',
        entity_key: 'opportunity',
        name: 'Website',
        field_type: 'url',
        scope: 'object',
      },
      {
        key: 'last_activity',
        entity_key: 'opportunity',
        name: 'Last Activity',
        field_type: 'date',
        scope: 'object',
        config: {
          temporal_kind: 'instant',
          read_only_input: true,
          derived: { kind: 'last_linked_activity', coverage_required: true },
        },
      },
      {
        key: 'review_flag',
        entity_key: 'opportunity',
        name: 'Review flag',
        field_type: 'checkbox',
        scope: 'board_membership',
      },
    ],
    relations: [
      {
        key: 'company_link',
        name: 'Company',
        source_entity_key: 'opportunity',
        target_entity_key: 'company',
      },
    ],
    views: [
      {
        key: 'table',
        name: 'Opportunities',
        view_type: 'table',
        field_keys: ['title', 'value', 'expected_close'],
        is_default: true,
        config: {
          contract: 'sara.board-view-config.v1',
          state: 'active',
          saved_view: tableSavedView(),
        },
      },
      {
        key: 'pipeline',
        name: 'Sales Funnel',
        view_type: 'kanban',
        config: {
          contract: 'sara.board-view-config.v1',
          state: 'inactive',
          required_capabilities: ['option_field_refs'],
          pending_config: { group_by: 'stage' },
        },
      },
      {
        key: 'close_calendar',
        name: 'Expected Close Calendar',
        view_type: 'calendar',
        config: {
          contract: 'sara.board-view-config.v1',
          state: 'inactive',
          required_capabilities: ['calendar_view'],
          pending_config: { date_field_key: 'expected_close' },
        },
      },
    ],
    formulas: [],
    templates: [{ key: 'opportunity_core', name: 'Opportunity Core', entity_key: 'opportunity' }],
    canonical_records: [
      {
        key: 'acme-renewal',
        entity_key: 'opportunity',
        values: {
          entries: [
            { field_key: 'title', value: { text: 'ACME renewal' } },
            { field_key: 'priority', value: { option_key: 'high' } },
            { field_key: 'value', value: { number: 1250000 } },
            { field_key: 'expected_close', value: { date: '2026-10-31' } },
          ],
        },
      },
    ],
    sync: { source: 'sara.template.opportunity-core', revision: '2026-09-24' },
  }
}

/** The Development PM projection: native Tasks, custom context, Controlling-owned status. */
function developmentPm(): Json {
  return {
    schema: 'board-manifest.v1',
    board: { key: 'development_pm', name: 'Development PM' },
    primary_entity_key: 'task',
    scopes: [],
    entity_types: [
      {
        key: 'task',
        name: 'Task',
        config: { entity_kind: 'system', backing_object_type: 'task' },
      },
      {
        key: 'plan_reference',
        name: 'Plan Reference',
        title_field_key: 'title',
        config: { entity_kind: 'custom' },
      },
    ],
    fields: [
      {
        key: 'status',
        entity_key: 'task',
        name: 'Status',
        field_type: 'text',
        scope: 'object',
        config: { native_projection: true },
      },
      {
        key: 'estimate_hours',
        entity_key: 'task',
        name: 'Estimated Hours',
        field_type: 'human_hours',
        scope: 'object',
      },
      {
        key: 'plan_links',
        entity_key: 'task',
        name: 'Plans',
        field_type: 'relation',
        scope: 'object',
        config: { target_entity_type_keys: ['plan_reference'], cardinality: 'multi' },
      },
      {
        key: 'title',
        entity_key: 'plan_reference',
        name: 'Title',
        field_type: 'text',
        scope: 'object',
        config: { required: true },
      },
      {
        key: 'control_revision',
        entity_key: 'plan_reference',
        name: 'Control Revision',
        field_type: 'text',
        scope: 'object',
      },
    ],
    relations: [],
    views: [],
    formulas: [],
    templates: [],
    sync: {
      source: 'sara.template.development-pm',
      revision: '2026-09-24',
      config: {
        direction: 'read_projection',
        status_authority: 'controlling',
        read_only_fields: [{ entity_key: 'plan_reference', field_key: 'control_revision' }],
      },
    },
  }
}

function issuesOf(input: unknown) {
  const result = safeNormalizeBoardManifestV1(input)
  return result.success ? [] : result.issues
}

function codesOf(input: unknown): BoardManifestIssueCode[] {
  return issuesOf(input).map((issue) => issue.code)
}

function expectIssue(input: unknown, code: BoardManifestIssueCode, path?: (string | number)[]) {
  const issues = issuesOf(input)
  const match = issues.find(
    (issue) =>
      issue.code === code &&
      (path === undefined ||
        JSON.stringify(issue.path.slice(0, path.length)) === JSON.stringify(path))
  )
  expect(
    match,
    `expected ${code} at ${JSON.stringify(path)}; got ${JSON.stringify(issues)}`
  ).toBeDefined()
}

function field(manifest: Json, entityKey: string, key: string): Json {
  return manifest.fields.find((f: Json) => f.entity_key === entityKey && f.key === key)
}

function normalized(input: unknown) {
  const result = safeNormalizeBoardManifestV1(input)
  if (!result.success) throw new Error(JSON.stringify(result.issues, null, 2))
  return result
}

function reverseKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeysDeep)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Json)
        .reverse()
        .map(([key, member]) => [key, reverseKeysDeep(member)])
    )
  }
  return value
}

describe('board-manifest.v1 normalization — round trip', () => {
  it('normalizes the sales template into runtime descriptors', () => {
    const { manifest } = normalized(sales())

    expect(manifest.contract).toBe('board-manifest.v1.canonical')
    expect(manifest.board.primary_entity_type_key).toBe('opportunity')
    expect(manifest.entity_types.map((e) => [e.key, e.disposition])).toEqual([
      ['company', 'resolve_native'],
      ['contact', 'resolve_native'],
      ['opportunity', 'create'],
    ])
    expect(manifest.entity_types.find((e) => e.key === 'opportunity')?.name_plural).toBe(
      'Opportunities'
    )

    const byKey = new Map(manifest.fields.map((f) => [f.key, f]))
    expect(byKey.get('contact_links')).toMatchObject({
      field_type: 'relation',
      relation: { target_entity_type_keys: ['contact'], cardinality: 'multi' },
    })
    expect(byKey.get('company_link')?.relation).toEqual({
      target_entity_type_keys: ['company'],
      cardinality: 'single',
    })
    expect(byKey.get('last_activity')).toMatchObject({ field_type: 'datetime', is_read_only: true })
    expect(byKey.get('last_activity')?.config).toEqual({
      derived: { kind: 'last_linked_activity', coverage_required: true },
    })
    expect(byKey.get('stage')).toMatchObject({
      is_required: true,
      default_value: { option_key: 'new' },
    })
    expect(byKey.get('stage')?.options.map((o) => [o.key, o.sort_order, o.is_default])).toEqual([
      ['new', 0, true],
      ['won', 1, false],
      ['lost', 2, false],
    ])
    expect(manifest.fields.map((f) => f.key)).toEqual(sales().fields.map((f: Json) => f.key))

    expect(manifest.views.map((v) => [v.key, v.state])).toEqual([
      ['table', 'active'],
      ['pipeline', 'inactive'],
      ['close_calendar', 'inactive'],
    ])
    expect(manifest.views[0]?.saved_view?.query.scope).toEqual({ entity_type_key: 'opportunity' })
    expect(manifest.relations[0]?.field_key).toBe('company_link')

    expect(manifest.seed_records).toEqual([
      {
        entity_type_key: 'opportunity',
        canonical_key: 'acme-renewal',
        entries: [
          { field_key: 'expected_close', value: { date: '2026-10-31' } },
          { field_key: 'priority', value: { option_key: 'high' } },
          { field_key: 'title', value: { text: 'ACME renewal' } },
          { field_key: 'value', value: { number: 1250000 } },
        ],
      },
    ])
  })

  it('exports back to a portable manifest that the outer parser accepts', () => {
    const { manifest } = normalized(sales())
    const portable = toPortableBoardManifestV1(manifest)

    expect(() => parseBoardManifestV1(portable)).not.toThrow()
    expect(field(portable, 'opportunity', 'last_activity')).toMatchObject({
      field_type: 'date',
      config: { temporal_kind: 'instant' },
    })
    expect(field(portable, 'opportunity', 'contact_links')).toMatchObject({
      field_type: 'relation',
      config: { target_entity_type_keys: ['contact'] },
    })
  })

  it('is a fixed point: normalize ∘ export ∘ normalize yields the identical hash input', () => {
    for (const fixture of [sales(), developmentPm()]) {
      const first = normalized(fixture)
      const second = normalized(toPortableBoardManifestV1(first.manifest))
      expect(second.hash_input).toBe(first.hash_input)
      expect(second.manifest).toEqual(first.manifest)
    }
  })

  it('normalizeBoardManifestV1 returns the same value and throws a typed error on issues', () => {
    expect(normalizeBoardManifestV1(sales()).hash_input).toBe(normalized(sales()).hash_input)

    const bad = sales()
    bad.entity_types[0].config = {}
    expect(() => normalizeBoardManifestV1(bad)).toThrow(BoardManifestNormalizationError)
    try {
      normalizeBoardManifestV1(bad)
    } catch (error) {
      expect((error as BoardManifestNormalizationError).issues[0]?.code).toBe(
        'entity_kind_required'
      )
    }
  })
})

describe('board-manifest.v1 normalization — hash input', () => {
  it('is stable under member reordering at every depth and under keyed-section reordering', () => {
    const base = normalized(sales()).hash_input

    expect(normalized(reverseKeysDeep(sales())).hash_input).toBe(base)

    const reordered = sales()
    reordered.entity_types.reverse()
    reordered.canonical_records[0].values.entries.reverse()
    reordered.templates.reverse()
    expect(normalized(reordered).hash_input).toBe(base)
  })

  it('is identical for equivalent spellings of the same configuration', () => {
    const shorthand = normalized(sales()).hash_input

    const explicit = sales()
    const stage = field(explicit, 'opportunity', 'stage')
    delete stage.config.default_option_key
    stage.config.options[0].is_default = true
    expect(normalized(explicit).hash_input).toBe(shorthand)

    const valueForm = sales()
    const stage2 = field(valueForm, 'opportunity', 'stage')
    delete stage2.config.default_option_key
    stage2.config.default_value = { option_key: 'new', text: null }
    expect(normalized(valueForm).hash_input).toBe(shorthand)
  })

  it('treats a legacy alias and its explicit relation as the same manifest', () => {
    const legacy = normalized(sales()).hash_input

    const explicit = sales()
    explicit.entity_types.push({
      key: 'contact',
      name: 'contact',
      config: { entity_kind: 'system', backing_object_type: 'contact', name_plural: 'contact' },
    })
    Object.assign(field(explicit, 'opportunity', 'contact_links'), {
      field_type: 'relation',
      config: { target_entity_type_keys: ['contact'] },
    })
    expect(normalized(explicit).hash_input).toBe(legacy)
  })

  it('changes when content or display order changes', () => {
    const base = normalized(sales()).hash_input

    const renamed = sales()
    renamed.board.name = 'Pipeline'
    expect(normalized(renamed).hash_input).not.toBe(base)

    const fieldOrder = sales()
    fieldOrder.fields.reverse()
    expect(normalized(fieldOrder).hash_input).not.toBe(base)

    const optionOrder = sales()
    field(optionOrder, 'opportunity', 'stage').config.options.reverse()
    expect(normalized(optionOrder).hash_input).not.toBe(base)
  })

  it('is versioned and serialises with sorted keys', () => {
    expect(
      normalized(sales()).hash_input.startsWith(`${BOARD_MANIFEST_V1_HASH_INPUT_VERSION}\n`)
    ).toBe(true)
    expect(stableStringifyPortable({ b: 1, a: [{ d: null, c: 'x' }], u: undefined })).toBe(
      '{"a":[{"c":"x","d":null}],"b":1}'
    )
  })
})

describe('board-manifest.v1 normalization — entity types', () => {
  it('accepts custom creation and native resolve declarations', () => {
    const { manifest } = normalized(developmentPm())
    expect(manifest.entity_types).toEqual([
      expect.objectContaining({
        key: 'plan_reference',
        entity_kind: 'custom',
        disposition: 'create',
        backing_object_type: null,
      }),
      expect.objectContaining({
        key: 'task',
        entity_kind: 'system',
        disposition: 'resolve_native',
        backing_object_type: 'task',
      }),
    ])
  })

  it('never guesses a missing entity kind', () => {
    const noConfig = sales()
    delete noConfig.entity_types[1].config
    expectIssue(noConfig, 'entity_kind_required', ['entity_types', 1])
  })

  it('requires a native backing for system types and forbids it on custom types', () => {
    const system = sales()
    system.entity_types[1].config = { entity_kind: 'system' }
    expectIssue(system, 'entity_type_config_invalid', ['entity_types', 1, 'config'])

    const custom = sales()
    custom.entity_types[0].config = { entity_kind: 'custom', backing_object_type: 'task' }
    expectIssue(custom, 'entity_type_config_invalid', ['entity_types', 0, 'config'])

    const unknown = sales()
    unknown.entity_types[0].config.table = 'opportunities'
    expectIssue(unknown, 'entity_type_config_invalid', ['entity_types', 0, 'config'])
  })

  it('requires a created type to title itself with a text field', () => {
    const manifest = sales()
    manifest.entity_types[0].title_field_key = 'value'
    expectIssue(manifest, 'title_field_type', ['entity_types', 0, 'title_field_key'])
  })
})

describe('board-manifest.v1 normalization — fields', () => {
  it('resolves native fields and creates custom fields on native types', () => {
    const { manifest } = normalized(developmentPm())
    const status = manifest.fields.find((f) => f.key === 'status')
    const hours = manifest.fields.find((f) => f.key === 'estimate_hours')
    expect(status).toMatchObject({ disposition: 'resolve_native', entity_type_key: 'task' })
    expect(hours).toMatchObject({ disposition: 'create', entity_type_key: 'task' })
  })

  it('keeps native constraints with the native domain', () => {
    const constrained = developmentPm()
    field(constrained, 'task', 'status').config.required = true
    expectIssue(constrained, 'native_field_constraint', ['fields', 0, 'config', 'required'])

    const requiredOnNative = developmentPm()
    field(requiredOnNative, 'task', 'estimate_hours').config = { required: true }
    expectIssue(requiredOnNative, 'native_field_constraint', ['fields', 1, 'config', 'required'])

    const projectionOnCustom = developmentPm()
    field(projectionOnCustom, 'plan_reference', 'control_revision').config = {
      native_projection: true,
    }
    expectIssue(projectionOnCustom, 'native_projection_on_custom')
  })

  it('rejects duplicate option keys, options on non-option types and option-less status fields', () => {
    const duplicate = sales()
    field(duplicate, 'opportunity', 'stage').config.options.push({ key: 'won', label: 'Again' })
    expectIssue(duplicate, 'option_duplicate', ['fields', 1, 'config', 'options', 3, 'key'])

    const onText = sales()
    field(onText, 'opportunity', 'website').config = { options: [{ key: 'a', label: 'A' }] }
    expectIssue(onText, 'options_unsupported_for_field_type')

    const empty = sales()
    delete field(empty, 'opportunity', 'priority').config
    expectIssue(empty, 'options_required', ['fields', 2, 'config', 'options'])
  })

  it('applies the BRD3 field-definition rules to fields the manifest creates', () => {
    const boardRequired = sales()
    field(boardRequired, 'opportunity', 'review_flag').config = { required: true }
    expectIssue(boardRequired, 'board_local_field_cannot_be_required')

    const boardRelation = sales()
    Object.assign(field(boardRelation, 'opportunity', 'company_link'), {
      scope: 'board_membership',
    })
    boardRelation.relations = []
    expectIssue(boardRelation, 'board_local_field_cannot_be_relation')

    const uniqueSelect = sales()
    field(uniqueSelect, 'opportunity', 'priority').config.unique = true
    expectIssue(uniqueSelect, 'unique_unsupported_for_field_type')
  })

  it('validates defaults with the same value rules as seed values', () => {
    const unknownOption = sales()
    field(unknownOption, 'opportunity', 'stage').config.default_option_key = 'open'
    expectIssue(unknownOption, 'option_not_found_for_field', [
      'fields',
      1,
      'config',
      'default_value',
    ])

    const wrongColumn = sales()
    field(wrongColumn, 'opportunity', 'expected_close').config = { default_value: { text: 'soon' } }
    expectIssue(wrongColumn, 'value_column_missing_for_field_type')

    const identity = sales()
    field(identity, 'opportunity', 'assigned_user').config = { default_value: { text: 'fabian' } }
    expectIssue(identity, 'value_unportable')

    const both = sales()
    field(both, 'opportunity', 'stage').config.default_value = { option_key: 'won' }
    expectIssue(both, 'default_value_invalid', ['fields', 1, 'config', 'default_option_key'])

    const disagree = sales()
    field(disagree, 'opportunity', 'stage').config.options[1].is_default = true
    expectIssue(disagree, 'option_default_invalid')

    const outOfRange = sales()
    field(outOfRange, 'opportunity', 'probability').config.default_value = { number: 10001 }
    expectIssue(outOfRange, 'default_value_invalid', [
      'fields',
      4,
      'config',
      'default_value',
      'number',
    ])

    const derivedDefault = sales()
    field(derivedDefault, 'opportunity', 'last_activity').config.default_value = {
      datetime: '2026-09-01T00:00:00Z',
    }
    expectIssue(derivedDefault, 'field_config_invalid', ['fields', 10, 'config', 'derived'])
  })

  it('keeps number units consistent', () => {
    const currencyPlain = sales()
    field(currencyPlain, 'opportunity', 'value').config.number_storage = 'plain'
    expectIssue(currencyPlain, 'number_config_invalid', ['fields', 3, 'config', 'display'])

    const percentage = sales()
    field(percentage, 'opportunity', 'probability').config.number_storage = 'minor_units'
    expectIssue(percentage, 'number_config_invalid')

    const inverted = sales()
    field(inverted, 'opportunity', 'probability').config.minimum = '20000'
    expectIssue(inverted, 'number_config_invalid', ['fields', 4, 'config', 'minimum'])

    const notDecimal = sales()
    field(notDecimal, 'opportunity', 'probability').config.maximum = '1e4'
    expectIssue(notDecimal, 'field_config_invalid', ['fields', 4, 'config', 'maximum'])
  })

  it('rejects config members that do not belong to the resolved type', () => {
    const cardinalityOnText = sales()
    field(cardinalityOnText, 'opportunity', 'website').config = { cardinality: 'single' }
    expectIssue(cardinalityOnText, 'field_config_invalid', ['fields', 9, 'config', 'cardinality'])

    const unknownMember = sales()
    field(unknownMember, 'opportunity', 'website').config = { placeholder: 'https://' }
    expectIssue(unknownMember, 'field_config_invalid', ['fields', 9, 'config'])
  })
})

describe('board-manifest.v1 normalization — legacy aliases and temporal kind', () => {
  it('maps every manifest-only field type, and nothing else', () => {
    const manifestOnly = BOARD_MANIFEST_FIELD_TYPES_V1.filter(
      (type) => !(BOARD_ENTITY_FIELD_TYPES_V1 as readonly string[]).includes(type)
    ).sort()
    expect(Object.keys(BOARD_MANIFEST_LEGACY_RELATION_ALIASES_V1).sort()).toEqual(manifestOnly)
  })

  it.each([
    ['contact', 'contact'],
    ['company', 'company'],
    ['initiative', 'initiative'],
    ['goal', 'initiative_goal'],
    ['milestone', 'initiative_deliverable'],
    ['task', 'task'],
    ['asset', 'asset'],
  ])('normalizes field_type "%s" to a relation targeting "%s"', (alias, target) => {
    const manifest = sales()
    field(manifest, 'opportunity', 'contact_links').field_type = alias
    const { manifest: canonical } = normalized(manifest)

    expect(canonical.fields.find((f) => f.key === 'contact_links')).toMatchObject({
      field_type: 'relation',
      relation: { target_entity_type_keys: [target], cardinality: 'multi' },
    })
    expect(canonical.entity_types.find((e) => e.key === target)).toMatchObject({
      entity_kind: 'system',
      disposition: 'resolve_native',
    })
  })

  it.each(['project', 'hat'])('refuses to guess the native mapping of "%s"', (alias) => {
    const manifest = sales()
    field(manifest, 'opportunity', 'contact_links').field_type = alias
    expectIssue(manifest, 'native_mapping_required', ['fields', 7, 'field_type'])
  })

  it('rejects an alias whose explicit targets disagree or whose target is declared custom', () => {
    const disagree = sales()
    field(disagree, 'opportunity', 'contact_links').config = {
      target_entity_type_keys: ['company'],
    }
    expectIssue(disagree, 'alias_target_conflict')

    const agree = sales()
    field(agree, 'opportunity', 'contact_links').config = { target_entity_type_keys: ['contact'] }
    expect(codesOf(agree)).toEqual([])

    const custom = sales()
    custom.entity_types.push({ key: 'contact', name: 'Contact', config: { entity_kind: 'custom' } })
    expectIssue(custom, 'alias_target_conflict', ['fields', 7, 'field_type'])
  })

  it('decodes date + temporal_kind to date or datetime and rejects the marker elsewhere', () => {
    const table = [
      [undefined, 'date'],
      ['date', 'date'],
      ['instant', 'datetime'],
    ] as const
    for (const [temporalKind, expected] of table) {
      const manifest = sales()
      const target = field(manifest, 'opportunity', 'expected_close')
      if (temporalKind) target.config = { temporal_kind: temporalKind }
      if (expected === 'datetime') {
        manifest.views[0].config.saved_view.query.sort[0].field_type = 'datetime'
        manifest.views[0].config.saved_view.visible_fields[2].field_type = 'datetime'
        manifest.canonical_records[0].values.entries[3].value = { datetime: '2026-10-31T00:00:00Z' }
      }
      const canonical = normalized(manifest).manifest
      expect(canonical.fields.find((f) => f.key === 'expected_close')?.field_type).toBe(expected)
      expect(canonical.fields.find((f) => f.key === 'expected_close')?.config).toEqual({})
    }

    const onText = sales()
    field(onText, 'opportunity', 'website').config = { temporal_kind: 'instant' }
    expectIssue(onText, 'temporal_kind_invalid', ['fields', 9, 'config', 'temporal_kind'])
  })
})

describe('board-manifest.v1 normalization — relations', () => {
  it('requires every relation target to be a declared entity type', () => {
    const manifest = sales()
    field(manifest, 'opportunity', 'company_link').config.target_entity_type_keys = ['vendor']
    manifest.relations = []
    expectIssue(manifest, 'relation_target_unknown', [
      'fields',
      6,
      'config',
      'target_entity_type_keys',
      0,
    ])
  })

  it('keeps the relations section consistent with the relation field of the same key', () => {
    const mismatch = sales()
    mismatch.relations[0].target_entity_key = 'opportunity'
    expectIssue(mismatch, 'relation_mismatch', ['relations', 0, 'target_entity_key'])

    const notRelation = sales()
    notRelation.relations.push({
      key: 'title',
      name: 'Title',
      source_entity_key: 'opportunity',
      target_entity_key: 'company',
    })
    expectIssue(notRelation, 'relation_mismatch', ['relations', 1, 'key'])

    const standalone = sales()
    standalone.relations.push({
      key: 'partner',
      name: 'Partner',
      source_entity_key: 'opportunity',
      target_entity_key: 'company',
    })
    const canonical = normalized(standalone).manifest
    expect(canonical.relations.find((r) => r.key === 'partner')?.field_key).toBeNull()
  })
})

describe('board-manifest.v1 normalization — views', () => {
  it('validates active views with the saved-view contract itself', () => {
    const manual = sales()
    manual.views[0].config.saved_view.order_mode = 'manual'
    expectIssue(manual, 'view_config_invalid', [
      'views',
      0,
      'config',
      'saved_view',
      'query',
      'sort',
    ])

    const tooManyMetrics = sales()
    const metric = tooManyMetrics.views[0].config.saved_view.metrics[0]
    tooManyMetrics.views[0].config.saved_view.metrics = Array.from({ length: 7 }, (_, i) => ({
      ...metric,
      key: `m${i}`,
    }))
    expectIssue(tooManyMetrics, 'view_config_invalid', [
      'views',
      0,
      'config',
      'saved_view',
      'metrics',
    ])
  })

  it('keeps the Board binding out of portable views', () => {
    const boardId = sales()
    boardId.views[0].config.saved_view.query.scope.board_id = null
    expectIssue(boardId, 'runtime_identity_key', [
      'views',
      0,
      'config',
      'saved_view',
      'query',
      'scope',
      'board_id',
    ])

    const extra = sales()
    extra.views[0].config.saved_view.query.scope.board_key = 'sales'
    expectIssue(extra, 'view_config_invalid', [
      'views',
      0,
      'config',
      'saved_view',
      'query',
      'scope',
    ])
  })

  it('resolves every field reference by key against the primary entity type', () => {
    const unknown = sales()
    unknown.views[0].config.saved_view.query.filter.filters[0].field_key = 'amount'
    expectIssue(unknown, 'view_field_unknown', [
      'views',
      0,
      'config',
      'saved_view',
      'query',
      'filter',
      'filters',
      0,
    ])

    const wrongType = sales()
    wrongType.views[0].config.saved_view.metrics[0].field = {
      field_key: 'expected_close',
      field_type: 'number',
    }
    expectIssue(wrongType, 'view_field_type_mismatch', [
      'views',
      0,
      'config',
      'saved_view',
      'metrics',
      0,
      'field',
    ])

    const otherEntity = sales()
    otherEntity.views[0].config.saved_view.query.scope.entity_type_key = 'company'
    expectIssue(otherEntity, 'view_scope_mismatch')

    const keys = sales()
    keys.views[0].field_keys = ['value', 'title', 'expected_close']
    expectIssue(keys, 'view_field_keys_mismatch', ['views', 0, 'field_keys'])

    const type = sales()
    type.views[0].view_type = 'list'
    expectIssue(type, 'view_type_mismatch')
  })

  it('installs unsupported view kinds only as inactive, with their exact dependency', () => {
    const activeCalendar = sales()
    activeCalendar.views[2].config = {
      contract: 'sara.board-view-config.v1',
      state: 'active',
      saved_view: tableSavedView(),
    }
    expectIssue(activeCalendar, 'view_requires_inactive', ['views', 2, 'config', 'state'])

    const wrongCapability = sales()
    wrongCapability.views[2].config.required_capabilities = ['current_actor_binding']
    expectIssue(wrongCapability, 'view_requires_inactive')

    const unconfigured = sales()
    delete unconfigured.views[2].config
    expectIssue(unconfigured, 'view_requires_inactive', ['views', 2, 'config'])

    const unknownCapability = sales()
    unknownCapability.views[1].config.required_capabilities = ['magic']
    expectIssue(unknownCapability, 'view_config_invalid')

    const plainTable = sales()
    delete plainTable.views[0].config
    const view = normalized(plainTable).manifest.views[0]
    expect(view).toMatchObject({ state: 'unconfigured', saved_view: null })
  })
})

describe('board-manifest.v1 normalization — seed records', () => {
  it('carries field keys such as priority as entry data, not member names', () => {
    const legacyMap = sales()
    legacyMap.canonical_records[0].values = {
      title: { text: 'x' },
      priority: { option_key: 'high' },
    }
    expectIssue(legacyMap, 'runtime_identity_key', ['canonical_records', 0, 'values', 'priority'])

    const mapForm = sales()
    mapForm.canonical_records[0].values = { title: { text: 'x' } }
    expectIssue(mapForm, 'seed_entries_required', ['canonical_records', 0, 'values'])
  })

  it('never seeds native records', () => {
    const manifest = sales()
    manifest.canonical_records.push({
      key: 'acme',
      entity_key: 'company',
      values: { entries: [] },
    })
    expectIssue(manifest, 'seed_native_entity', ['canonical_records', 1, 'entity_key'])
  })

  it('enforces required, unique and option rules across seeds', () => {
    const missing = sales()
    missing.canonical_records[0].values.entries.shift()
    expectIssue(missing, 'seed_required_missing')

    const duplicateUnique = sales()
    duplicateUnique.canonical_records.push({
      key: 'acme-renewal-2',
      entity_key: 'opportunity',
      values: { entries: [{ field_key: 'title', value: { text: 'ACME renewal' } }] },
    })
    expectIssue(duplicateUnique, 'unique_value_already_used', [
      'canonical_records',
      1,
      'values',
      'entries',
      0,
      'value',
    ])

    const option = sales()
    option.canonical_records[0].values.entries[1].value = { option_key: 'urgent' }
    expectIssue(option, 'option_not_found_for_field')

    const duplicateEntry = sales()
    duplicateEntry.canonical_records[0].values.entries.push({
      field_key: 'title',
      value: { text: 'again' },
    })
    expectIssue(duplicateEntry, 'seed_field_duplicate')
  })

  it('applies the BRD3 value rules and the portability rules to each entry', () => {
    const cases: [Json, BoardManifestIssueCode][] = [
      [{ field_key: 'company_link', value: { text: 'acme' } }, 'relation_field_rejects_value_row'],
      [{ field_key: 'value', value: { number: 12.5 } }, 'seed_value_invalid'],
      [{ field_key: 'value', value: { text: '12' } }, 'value_column_missing_for_field_type'],
      [{ field_key: 'assigned_user', value: { text: 'fabian' } }, 'value_unportable'],
      [{ field_key: 'review_flag', value: { boolean: true } }, 'seed_field_scope'],
      [
        { field_key: 'last_activity', value: { datetime: '2026-09-01T00:00:00Z' } },
        'seed_value_invalid',
      ],
      [{ field_key: 'website', value: { text: 'ftp://example.test' } }, 'seed_value_invalid'],
      [{ field_key: 'expected_close', value: { date: '31.10.2026' } }, 'seed_value_invalid'],
    ]
    for (const [entry, code] of cases) {
      const manifest = sales()
      manifest.canonical_records[0].values.entries = [
        { field_key: 'title', value: { text: 'ACME renewal' } },
        entry,
      ]
      expectIssue(manifest, code, ['canonical_records', 0, 'values', 'entries', 1])
    }
  })

  it('treats projected fields as read-only', () => {
    const manifest = developmentPm()
    manifest.canonical_records = [
      {
        key: 'boards-rev0001',
        entity_key: 'plan_reference',
        values: {
          entries: [
            { field_key: 'title', value: { text: 'Boards' } },
            { field_key: 'control_revision', value: { text: 'rev0001' } },
          ],
        },
      },
    ]
    expectIssue(manifest, 'seed_value_invalid', ['canonical_records', 0, 'values', 'entries', 1])
  })

  it('accepts entries in the outer parser and rejects unknown entry field keys there', () => {
    expect(() => parseBoardManifestV1(sales())).not.toThrow()
    const manifest = sales()
    manifest.canonical_records[0].values.entries.push({ field_key: 'nope', value: { text: 'x' } })
    expectIssue(manifest, 'manifest_invalid', ['canonical_records', 0, 'values', 'entries', 4])
  })
})

describe('board-manifest.v1 normalization — Development PM projection', () => {
  it('declares a read-only projection whose status authority is Controlling', () => {
    const { manifest } = normalized(developmentPm())
    expect(manifest.sync.projection).toEqual({
      direction: 'read_projection',
      status_authority: 'controlling',
      read_only_fields: [{ entity_type_key: 'plan_reference', field_key: 'control_revision' }],
    })
    expect(manifest.fields.find((f) => f.key === 'control_revision')?.is_read_only).toBe(true)
  })

  it('never lets Controlling data become a writable import', () => {
    const importing = developmentPm()
    importing.sync.config.direction = 'one_way_import'
    expectIssue(importing, 'projection_invalid', ['sync', 'config', 'direction'])

    const unknownField = developmentPm()
    unknownField.sync.config.read_only_fields.push({ entity_key: 'task', field_key: 'nope' })
    expectIssue(unknownField, 'projection_invalid', ['sync', 'config', 'read_only_fields', 1])

    const hostPath = developmentPm()
    hostPath.sync.source = '/srv/sara/sara/docs/plan.md'
    expectIssue(hostPath, 'sync_source_invalid', ['sync', 'source'])
  })
})

describe('board-manifest.v1 normalization — safety', () => {
  it.each([
    [['fields', 3, 'config', 'display'], 'api_key'],
    [['views', 1, 'config', 'pending_config'], 'access_token'],
    [['views', 1, 'config', 'pending_config'], 'stripe_secret'],
    [['board', 'config'], 'assignee_id'],
    [['sync', 'config'], 'plan_uuid'],
  ])('rejects runtime-identity or secret member names nested at %j (%s)', (path, key) => {
    const manifest = path[0] === 'sync' ? developmentPm() : sales()
    let target: Json = manifest
    for (const part of path) {
      target[part as string] ??= {}
      target = target[part as string]
    }
    target[key] = 'x'
    expectIssue(manifest, 'runtime_identity_key', [...path, key])
  })

  it('rejects a secret member name inside a seed value', () => {
    const manifest = sales()
    manifest.canonical_records[0].values.entries[0].value.password = 'hunter2'
    expectIssue(manifest, 'runtime_identity_key')
  })

  it('rejects runtime UUID values', () => {
    const manifest = sales()
    manifest.views[1].config.pending_config.group_by = '7f0c7b8e-3c4d-4a1b-9f2e-1d2c3b4a5e6f'
    expectIssue(manifest, 'manifest_invalid', ['views', 1, 'config', 'pending_config', 'group_by'])
  })

  it('rejects anything that would execute or call out', () => {
    const scheme = sales()
    scheme.canonical_records[0].values.entries.push({
      field_key: 'website',
      value: { text: 'javascript:alert(1)' },
    })
    expectIssue(scheme, 'executable_content')

    const dataUrl = sales()
    dataUrl.board.description = 'data:text/html;base64,PHNjcmlwdD4='
    expectIssue(dataUrl, 'executable_content', ['board', 'description'])

    for (const key of ['webhook_url', 'script', 'onInstall', 'raw_sql']) {
      const manifest = sales()
      manifest.views[1].config.pending_config[key] = 'x'
      expectIssue(manifest, 'executable_content', ['views', 1, 'config', 'pending_config', key])
    }
  })

  it('rejects non-JSON values', () => {
    const fn = sales()
    fn.board.config = { render: () => 1 }
    expectIssue(fn, 'unportable_value', ['board', 'config', 'render'])

    const date = sales()
    date.board.config = { at: new Date(0) }
    expectIssue(date, 'unportable_value', ['board', 'config', 'at'])

    const nan = sales()
    nan.board.config = { ratio: Number.NaN }
    expectIssue(nan, 'unportable_value', ['board', 'config', 'ratio'])
  })

  it('bounds nesting depth, string length and key format', () => {
    const deep = sales()
    let cursor: Json = {}
    deep.views[1].config.pending_config = cursor
    for (let depth = 0; depth < BOARD_MANIFEST_V1_LIMITS.max_depth; depth += 1) {
      cursor.next = {}
      cursor = cursor.next
    }
    expectIssue(deep, 'manifest_too_deep')

    const long = sales()
    long.board.description = 'x'.repeat(BOARD_MANIFEST_V1_LIMITS.max_string_length + 1)
    expectIssue(long, 'string_too_long', ['board', 'description'])

    const upper = sales()
    field(upper, 'opportunity', 'website').key = 'Website'
    expectIssue(upper, 'key_format', ['fields', 9, 'key'])
  })

  it('bounds the node count before parsing', () => {
    const huge = sales()
    huge.views[1].config.pending_config.items = Array.from(
      { length: BOARD_MANIFEST_V1_LIMITS.max_nodes },
      () => 0
    )
    expect(codesOf(huge)).toEqual(['manifest_too_large'])
  })
})

describe('board-manifest.v1 normalization — section caps at the edge', () => {
  function withEntityTypes(count: number): Json {
    const manifest = sales()
    for (let i = manifest.entity_types.length; i < count; i += 1) {
      manifest.entity_types.push({
        key: `type_${i}`,
        name: `Type ${i}`,
        config: { entity_kind: 'custom' },
      })
    }
    return manifest
  }

  function withOptions(count: number): Json {
    const manifest = sales()
    manifest.canonical_records[0].values.entries.splice(1, 1)
    field(manifest, 'opportunity', 'priority').config.options = Array.from(
      { length: count },
      (_, i) => ({
        key: `o${i}`,
        label: `Option ${i}`,
      })
    )
    return manifest
  }

  function withViews(count: number): Json {
    const manifest = sales()
    for (let i = manifest.views.length; i < count; i += 1) {
      manifest.views.push({ key: `v${i}`, name: `View ${i}`, view_type: 'list' })
    }
    return manifest
  }

  function withFieldsOnOneEntity(count: number): Json {
    const manifest = sales()
    const existing = manifest.fields.length
    for (let i = existing; i < count; i += 1) {
      manifest.fields.push({
        key: `f${i}`,
        entity_key: 'opportunity',
        name: `F${i}`,
        field_type: 'text',
        scope: 'object',
      })
    }
    return manifest
  }

  function withSeeds(count: number): Json {
    const manifest = sales()
    manifest.canonical_records = Array.from({ length: count }, (_, i) => ({
      key: `seed-${i}`,
      entity_key: 'opportunity',
      values: { entries: [{ field_key: 'title', value: { text: `Seed ${i}` } }] },
    }))
    return manifest
  }

  it.each([
    ['entity types', withEntityTypes, BOARD_MANIFEST_V1_LIMITS.max_entity_types],
    ['options per field', withOptions, BOARD_MANIFEST_V1_LIMITS.max_options_per_field],
    ['views', withViews, BOARD_MANIFEST_V1_LIMITS.max_views],
    ['fields per entity', withFieldsOnOneEntity, BOARD_MANIFEST_V1_LIMITS.max_fields_per_entity],
    ['seed records', withSeeds, BOARD_MANIFEST_V1_LIMITS.max_seed_records],
  ])('accepts exactly the cap of %s and rejects one more', (_label, build, cap) => {
    expect(codesOf(build(cap))).toEqual([])
    expect(codesOf(build(cap + 1))).toContain('section_cap_exceeded')
  })
})

describe('board-manifest.v1 normalization — review fixes', () => {
  it('never throws on inherited member names, in formulas or anywhere else', () => {
    for (const memberName of ['toString', 'hasOwnProperty', 'valueOf', 'constructorName']) {
      const manifest = sales()
      manifest.fields.push({
        key: 'weighted_value',
        entity_key: 'opportunity',
        name: 'Weighted Value',
        field_type: 'formula',
        scope: 'object',
      })
      manifest.formulas.push({
        key: 'weighted',
        entity_key: 'opportunity',
        field_key: 'weighted_value',
        expression: { type: 'field', field_key: 'value', [memberName]: 'x' },
      })
      manifest.entity_types[0].config[memberName] = 'x'
      expect(() => safeNormalizeBoardManifestV1(manifest)).not.toThrow()
      expectIssue(manifest, 'entity_type_config_invalid', ['entity_types', 0, 'config'])
    }
  })

  describe('seed uniqueness uses the runtime comparison key', () => {
    it.each([
      [
        'text case and surrounding space',
        'title',
        { text: 'ACME renewal' },
        { text: '  acme RENEWAL ' },
      ],
      ['url case', 'website', { text: 'https://ACME.test' }, { text: 'https://acme.test' }],
      ['number via String()', 'value', { number: 100 }, { number: 100.0 }],
    ])('collides on %s', (_label, fieldKey, first, second) => {
      const manifest = sales()
      field(manifest, 'opportunity', fieldKey).config = {
        ...(field(manifest, 'opportunity', fieldKey).config ?? {}),
        unique: true,
      }
      manifest.canonical_records = [first, second].map((value, i) => ({
        key: `seed-${i}`,
        entity_key: 'opportunity',
        values: {
          entries:
            fieldKey === 'title'
              ? [{ field_key: 'title', value }]
              : [
                  { field_key: 'title', value: { text: `Title ${i}` } },
                  { field_key: fieldKey, value },
                ],
        },
      }))
      expectIssue(manifest, 'unique_value_already_used', ['canonical_records', 1])
    })

    it('does not collide on values the runtime keeps apart', () => {
      const manifest = sales()
      manifest.canonical_records = ['ACME renewal', 'ACME  renewal'].map((text, i) => ({
        key: `seed-${i}`,
        entity_key: 'opportunity',
        values: { entries: [{ field_key: 'title', value: { text } }] },
      }))
      expect(codesOf(manifest)).toEqual([])
    })

    it('rejects a default on a unique field at definition time', () => {
      const manifest = sales()
      field(manifest, 'opportunity', 'title').config.default_value = { text: 'Untitled' }
      expectIssue(manifest, 'unique_field_default_forbidden', [
        'fields',
        0,
        'config',
        'default_value',
      ])
    })
  })

  it('lets a resolve-only native field declare presentation and nothing else', () => {
    const presentation = developmentPm()
    field(presentation, 'task', 'status').config.display = { kind: 'plain' }
    expect(codesOf(presentation)).toEqual([])

    for (const [member, value] of [
      ['minimum', '0'],
      ['maximum', '10'],
      ['number_storage', 'plain'],
      ['cardinality', 'single'],
      ['target_entity_type_keys', ['plan_reference']],
      ['required', false],
      ['read_only_input', true],
    ] as const) {
      const manifest = developmentPm()
      field(manifest, 'task', 'status').config[member] = value
      expectIssue(manifest, 'native_field_constraint', ['fields', 0, 'config', member])
    }

    const boardLocal = developmentPm()
    field(boardLocal, 'task', 'status').scope = 'board_membership'
    expectIssue(boardLocal, 'native_field_constraint', ['fields', 0, 'scope'])
  })

  it('tests only URL-shaped strings, after stripping invisible characters', () => {
    for (const label of [
      'Data: quarterly numbers',
      'File: see attachment',
      'javascript: the book',
    ]) {
      const manifest = sales()
      manifest.board.description = label
      expect(codesOf(manifest)).toEqual([])
    }
    for (const payload of [
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      'java​script:alert(1)',
      'ｊａｖａｓｃｒｉｐｔ:alert(1)',
      'data:text/html,x',
    ]) {
      const manifest = sales()
      manifest.board.description = payload
      expectIssue(manifest, 'executable_content', ['board', 'description'])
    }
  })

  it.each([
    'custom_sql',
    'install_script',
    'on_create_hook',
    'onCreate',
    'postInstallHook',
    'shell-cmd',
    'x.handler',
    'errorHandler',
    'on_install',
    'on_change',
  ])('catches the behaviour member name %s by token', (key) => {
    const manifest = sales()
    manifest.views[1].config.pending_config[key] = 'x'
    expectIssue(manifest, 'executable_content', ['views', 1, 'config', 'pending_config', key])
  })

  it.each([
    'transcript_note',
    'hooked_label',
    'online_status',
    'sqlite_note',
    'on_hold',
    'on_call',
    'on_time',
    'onboarding_stage',
    'handler_name',
  ])(
    'does not flag %s, a configuration or business name that only resembles a behaviour word',
    (key) => {
      const manifest = sales()
      manifest.views[1].config.pending_config[key] = 'x'
      expect(codesOf(manifest)).toEqual([])
    }
  )

  it.each([
    ['zero-width space', 'pass​word'],
    ['zero-width joiner', 'api‍_key'],
    ['soft hyphen', 'se­cret'],
    ['fullwidth', 'ｐａｓｓｗｏｒｄ'],
    ['fullwidth camel', 'ａｐｉＫｅｙ'],
    ['C0 control', 'pass\u0000word'],
    ['secret_key', 'secret_key'],
    ['aws access key', 'awsAccessKey'],
    ['apikey', 'apikey'],
    ['passwd', 'db_passwd'],
    ['bearer', 'Bearer'],
  ])('rejects the %s variant of a secret member name', (_label, key) => {
    const manifest = sales()
    manifest.views[1].config.pending_config[key] = 'x'
    expectIssue(manifest, 'runtime_identity_key', ['views', 1, 'config', 'pending_config', key])
  })

  it('rejects non-ASCII member names, which closes Cyrillic confusables without guessing', () => {
    for (const key of ['раssword', 'tоken', 'étiquette']) {
      const manifest = sales()
      manifest.views[1].config.pending_config[key] = 'x'
      expectIssue(manifest, 'member_name_invalid', ['views', 1, 'config', 'pending_config', key])
    }
    const values = sales()
    values.board.description = 'Umsatz für раssword-freie Kunden'
    expect(codesOf(values)).toEqual([])
  })

  it('requires an alias target declaration to be backed by that native type', () => {
    const manifest = sales()
    manifest.entity_types.push({
      key: 'contact',
      name: 'Contact',
      config: { entity_kind: 'system', backing_object_type: 'company' },
    })
    expectIssue(manifest, 'alias_target_conflict', ['fields', 7, 'field_type'])
  })

  describe('hash invariance', () => {
    it('treats an empty relation config as absent', () => {
      const withEmpty = sales()
      withEmpty.relations[0].config = {}
      expect(normalized(withEmpty).hash_input).toBe(normalized(sales()).hash_input)
      expect(normalized(withEmpty).manifest.relations[0]?.config).toBeNull()
    })

    it('treats active-view field_keys equal to visible_fields as absent', () => {
      const without = sales()
      delete without.views[0].field_keys
      expect(normalized(without).hash_input).toBe(normalized(sales()).hash_input)
    })

    it('keeps multi_select option_keys order significant', () => {
      const build = (optionKeys: string[]) => {
        const manifest = sales()
        manifest.fields.push({
          key: 'tags',
          entity_key: 'opportunity',
          name: 'Tags',
          field_type: 'multi_select',
          scope: 'object',
          config: {
            options: [
              { key: 'a', label: 'A' },
              { key: 'b', label: 'B' },
            ],
          },
        })
        manifest.canonical_records[0].values.entries.push({
          field_key: 'tags',
          value: { option_keys: optionKeys },
        })
        return normalized(manifest)
      }
      const ab = build(['a', 'b'])
      const ba = build(['b', 'a'])
      expect(ab.hash_input).not.toBe(ba.hash_input)
      expect(
        ab.manifest.seed_records[0]?.entries.find((entry) => entry.field_key === 'tags')?.value
      ).toEqual({ option_keys: ['a', 'b'] })
      expect(normalized(toPortableBoardManifestV1(ba.manifest)).hash_input).toBe(ba.hash_input)
    })
  })

  it('documents max_nodes as the effective limit: within every section cap, still too large', () => {
    const manifest = sales()
    manifest.canonical_records = Array.from(
      { length: BOARD_MANIFEST_V1_LIMITS.max_seed_records },
      (_, i) => ({
        key: `seed-${i}`,
        entity_key: 'opportunity',
        values: {
          entries: Array.from({ length: 30 }, () => ({
            field_key: 'title',
            value: { text: `S${i}` },
          })),
        },
      })
    )
    expect(codesOf(manifest)).toEqual(['manifest_too_large'])
  })
})
