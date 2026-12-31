import { describe, expect, it } from 'vitest'

import {
  initiativeVirtualFields,
  initiativeVirtualMeaning,
  type InitiativeCanonicalSnapshot,
} from './InitiativeVirtualUnitMapping'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const INITIATIVE_ID = '34f7676a-1336-42a6-937e-8f3862c6383d'

function snapshot(
  overrides: Partial<InitiativeCanonicalSnapshot> = {}
): InitiativeCanonicalSnapshot {
  return {
    tenant_id: TENANT_ID,
    initiative_id: INITIATIVE_ID,
    name: 'SARA Soft-Launch',
    status: 'active',
    source_version: '7',
    source_hash: 'a'.repeat(64),
    observed_at: '2026-09-01T10:00:00.000Z',
    current: true,
    visible: true,
    deleted: false,
    no_ai_usage: false,
    ...overrides,
  }
}

const SPEC_FIELDS = [
  'name',
  'code',
  'definition',
  'status',
  'type',
  'owner_person_id',
  'lead_agent_id',
  'strategic_theme',
  'start_date',
  'target_date',
  'budget_planned',
  'risk_level',
  'priority',
  'goals',
  'milestone',
  'deliverables',
  'stakeholders',
  'dependencies',
]

describe('initiativeVirtualFields', () => {
  it('maps a pilot-shaped snapshot to the four units the pilot always emitted, in order', () => {
    const mapped = initiativeVirtualFields(
      snapshot({
        owner: { tenant_id: TENANT_ID, object_type: 'contact', object_id: 'p-1' },
        target_date: '2026-12-31',
      })
    )
    expect(mapped.fields.map((field) => [field.label, field.value.type])).toEqual([
      ['initiative.name', 'string'],
      ['initiative.current_status', 'enum'],
      ['initiative.owner', 'object_ref'],
      ['initiative.target_date', 'date'],
    ])
    expect(mapped.limitations).toEqual([])
  })

  it('names every spec field either as a unit or as an explicit absence', () => {
    const mapped = initiativeVirtualFields(snapshot())
    const covered = new Set([
      ...mapped.fields.map((field) => field.field_path[0]),
      ...mapped.absent.map((entry) => entry.field),
    ])
    for (const field of SPEC_FIELDS) expect(covered.has(field), field).toBe(true)
    expect(mapped.absent).toContainEqual({
      field: 'strategic_theme',
      reason: 'no_canonical_source',
    })
    expect(mapped.absent).toContainEqual({ field: 'milestone', reason: 'no_canonical_source' })
    expect(mapped.absent).toContainEqual({ field: 'code', reason: 'field_empty' })
    expect(mapped.absent).toContainEqual({ field: 'goals', reason: 'field_empty' })
  })

  it('renders the full §12.2 supply with readable values and child-record sources', () => {
    const mapped = initiativeVirtualFields(
      snapshot({
        code: 'SL-1',
        definition: 'Ship the beta to the first two testers.',
        type: 'standard',
        owner: { tenant_id: TENANT_ID, object_type: 'contact', object_id: 'p-1' },
        owner_display_name: 'Nora Sonntag',
        lead_agent: { agent_id: 'agent-1', display_name: 'SARA' },
        start_date: '2026-08-01',
        target_date: '2026-12-31T00:00:00.000Z',
        budget_planned: 12000,
        risk_level: 'medium',
        priority: 2,
        goals: [
          { id: 'g-1', title: 'Two testers onboarded', status: 'active', end_date: '2026-10-01' },
        ],
        deliverables: [{ id: 'd-1', title: 'Beta build', status: 'in_progress' }],
        stakeholders: [{ person_id: 'p-2', display_name: 'Winfred', role: 'sponsor' }],
        dependencies: [
          { depends_on_initiative_id: 'i-2', name: 'Billing v1', dependency_type: 'blocks' },
        ],
      })
    )
    expect(mapped.absent).toEqual([
      { field: 'strategic_theme', reason: 'no_canonical_source' },
      { field: 'milestone', reason: 'no_canonical_source' },
    ])
    const byLabel = Object.fromEntries(mapped.fields.map((field) => [field.label, field]))
    expect(byLabel['initiative.owner']?.value).toEqual({ type: 'string', value: 'Nora Sonntag' })
    expect(byLabel['initiative.lead_agent']?.value).toEqual({ type: 'string', value: 'SARA' })
    expect(byLabel['initiative.target_date']?.value).toEqual({ type: 'date', value: '2026-12-31' })
    expect(byLabel['initiative.budget_planned']?.value).toEqual({ type: 'number', value: 12000 })
    expect(byLabel['initiative.goal']).toMatchObject({
      unit_type: 'commitment',
      value: { type: 'string', value: 'Two testers onboarded (active, 2026-10-01)' },
      source: { object_type: 'initiative_goal', object_id: 'g-1' },
    })
    expect(byLabel['initiative.deliverable']).toMatchObject({
      value: { type: 'string', value: 'Beta build (in_progress)' },
      source: { object_type: 'initiative_deliverable', object_id: 'd-1' },
    })
    expect(byLabel['initiative.stakeholder']).toMatchObject({
      unit_type: 'relationship',
      value: { type: 'string', value: 'Winfred (sponsor)' },
      source: { object_type: 'contact', object_id: 'p-2' },
    })
    expect(byLabel['initiative.dependency']).toMatchObject({
      value: { type: 'string', value: 'Billing v1 (blocks)' },
      source: { object_type: 'initiative', object_id: 'i-2' },
    })
    expect(mapped.fields).toHaveLength(16)
  })

  it('reports an archived status as a value the closed label has no member for', () => {
    const mapped = initiativeVirtualFields(snapshot({ status: 'archived' }))
    expect(mapped.fields.map((field) => field.label)).not.toContain('initiative.current_status')
    expect(mapped.absent).toContainEqual({ field: 'status', reason: 'value_not_registered' })
    expect(mapped.limitations).toEqual(['ARCHIVED_STATUS_LABEL_NOT_REGISTERED'])
  })

  it('is deterministic: the same snapshot maps to the same fields', () => {
    const input = snapshot({ goals: [{ id: 'g-1', title: 'Goal', status: 'active' }] })
    expect(initiativeVirtualFields(input)).toEqual(initiativeVirtualFields(input))
  })
})

describe('initiativeVirtualMeaning', () => {
  it('cites the initiative for its own row and a registered child object for a relation', () => {
    const mapped = initiativeVirtualFields(
      snapshot({
        stakeholders: [{ person_id: 'p-2', display_name: 'Winfred' }],
        goals: [{ id: 'g-1', title: 'Goal', status: 'active' }],
      })
    )
    const name = mapped.fields.find((field) => field.label === 'initiative.name')!
    const stakeholder = mapped.fields.find((field) => field.label === 'initiative.stakeholder')!
    const goal = mapped.fields.find((field) => field.label === 'initiative.goal')!
    const input = snapshot()
    expect(initiativeVirtualMeaning(input, name).source_ref.object.object_id).toBe(INITIATIVE_ID)
    expect(initiativeVirtualMeaning(input, stakeholder).source_ref.object).toEqual({
      tenant_id: TENANT_ID,
      object_type: 'contact',
      object_id: 'p-2',
    })
    // A goal row is not a registered object type: the evidence ref cites the initiative.
    expect(initiativeVirtualMeaning(input, goal).source_ref).toMatchObject({
      object: { object_type: 'initiative', object_id: INITIATIVE_ID },
      locator: { type: 'structured_field', field_path: ['goals', 'title'] },
    })
    expect(initiativeVirtualMeaning(input, name).meaning.observed_at).toBe(input.observed_at)
  })
})
