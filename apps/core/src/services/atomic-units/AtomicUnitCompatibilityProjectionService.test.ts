import { describe, expect, it } from 'vitest'

import {
  AtomicUnitCompatibilityProjectionService,
  type AtomicUnitCompatibilityProjectionInput,
  type AtomicUnitCompatibilityProjectionUnit,
} from './AtomicUnitCompatibilityProjectionService'

const hashKey = '0123456789abcdef0123456789abcdef'

function unit(
  overrides: Partial<AtomicUnitCompatibilityProjectionUnit> = {}
): AtomicUnitCompatibilityProjectionUnit {
  return {
    unit_id: 'unit-1',
    semantic_fingerprint: 'semantic-1',
    source_set_hash: 'source-1',
    evidence_set_hash: 'evidence-1',
    source_origin: 'current_typed_evidence',
    source_current: true,
    label_key: 'initiative.decision',
    label_schema_version: '1.0.0',
    lifecycle_state: 'active',
    section: 'decision',
    rendered_value: 'A registered decision is current.',
    stale_after: '2026-08-01T00:00:00.000Z',
    ...overrides,
  }
}

function input(
  overrides: Partial<AtomicUnitCompatibilityProjectionInput> = {}
): AtomicUnitCompatibilityProjectionInput {
  return {
    tenant_scope_hash: 'tenant-hash',
    record_type: 'initiative_context',
    primary_entity_type: 'initiative',
    primary_entity_id_hash: 'entity-hash',
    projection_contract_version: '1.0.0',
    selection_revision: 'selection-7',
    label_registry_version: '1.0.0',
    renderer_version: '1.0.0',
    model: null,
    prompt_version: null,
    language: 'en',
    title: 'Initiative context',
    availability: 'current',
    stale_after: '2026-09-01T00:00:00.000Z',
    coverage: {
      status: 'complete',
      limitations: [],
    },
    omissions: {
      count: 0,
      reasons: [],
      continuation_ref: null,
    },
    selected_units: [
      unit({
        unit_id: 'unit-2',
        semantic_fingerprint: 'semantic-2',
        source_set_hash: 'source-2',
        evidence_set_hash: 'evidence-2',
        label_key: 'initiative.risk',
        section: 'risk',
        rendered_value: 'A registered risk remains open.',
      }),
      unit(),
    ],
    legacy_fallback_record_id: 'legacy-1',
    ...overrides,
  }
}

describe('AtomicUnitCompatibilityProjectionService', () => {
  it('builds a bounded immutable projection with complete sorted lineage', () => {
    const service = new AtomicUnitCompatibilityProjectionService(hashKey, {
      now: () => new Date('2026-07-12T12:00:00.000Z'),
    })
    const projection = service.build(input())

    expect(projection).toMatchObject({
      projection_state: 'shadow_ready',
      projection_origin: 'atomic_units',
      summary_short: null,
      summary_long: null,
      fallback: { state: 'not_applicable', legacy_record_id: null },
      generated_at: '2026-07-12T12:00:00.000Z',
      staleness: {
        state: 'current',
        stale_after: '2026-08-01T00:00:00.000Z',
      },
      lineage: {
        complete: true,
        selection_revision: 'selection-7',
        included_unit_ids: ['unit-1', 'unit-2'],
      },
    })
    expect(projection.sections.decision[0]).toEqual({
      text: 'A registered decision is current.',
      unit_ids: ['unit-1'],
      label_key: 'initiative.decision',
      label_schema_version: '1.0.0',
      contradicted: false,
      contradiction_group_id: null,
    })
    expect(projection.lineage.unit_set_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(projection.coverage.coverage_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(Object.isFrozen(projection.lineage.included_unit_ids)).toBe(true)
  })

  it('uses deterministic projection identity and unit-set hashes for exact retry', () => {
    // Pinned clock. `generatedAt` comes from `this.now()`, which defaults to real time, and
    // `timeExpired = staleAfter <= generatedAt` gates whether `sections` are populated at all.
    // With no clock pinned, these assertions silently began failing the moment the wall clock
    // crossed the fixture's `stale_after` (2026-08-01) -- red for 16 days, unseen, because
    // affected-scoped validation never selects this file from `dev`. Matches the pinned siblings.
    const service = new AtomicUnitCompatibilityProjectionService(hashKey, {
      now: () => new Date('2026-07-12T12:00:00.000Z'),
    })
    const first = service.build(input())
    const second = service.build(
      input({
        selected_units: [...input().selected_units].reverse(),
      })
    )

    expect(second.projection_key).toBe(first.projection_key)
    expect(second.projection_id).toBe(first.projection_id)
    expect(second.lineage.unit_set_hash).toBe(first.lineage.unit_set_hash)
    expect(second.lineage.source_set_hash).toBe(first.lineage.source_set_hash)
    expect(second.lineage.evidence_set_hash).toBe(first.lineage.evidence_set_hash)
  })

  it('reports incomplete coverage and omissions without converting them to negatives', () => {
    // Pinned clock. `generatedAt` comes from `this.now()`, which defaults to real time, and
    // `timeExpired = staleAfter <= generatedAt` gates whether `sections` are populated at all.
    // With no clock pinned, these assertions silently began failing the moment the wall clock
    // crossed the fixture's `stale_after` (2026-08-01) -- red for 16 days, unseen, because
    // affected-scoped validation never selects this file from `dev`. Matches the pinned siblings.
    const service = new AtomicUnitCompatibilityProjectionService(hashKey, {
      now: () => new Date('2026-07-12T12:00:00.000Z'),
    })
    const projection = service.build(
      input({
        coverage: {
          status: 'partial',
          limitations: ['Required email evidence is not materialized.'],
        },
        omissions: {
          count: 3,
          reasons: ['source_coverage_incomplete'],
          continuation_ref: 'continuation-1',
        },
      })
    )

    expect(projection.coverage).toMatchObject({
      status: 'partial',
      limitations: ['Required email evidence is not materialized.'],
    })
    expect(projection.omissions).toEqual({
      count: 3,
      reasons: ['source_coverage_incomplete'],
      continuation_ref: 'continuation-1',
    })
    expect(projection.sections.fact).toEqual([])
    expect(() =>
      service.build(
        input({
          coverage: { status: 'partial', limitations: [] },
          omissions: { count: 1, reasons: [], continuation_ref: null },
        })
      )
    ).toThrow(/omission reason/)
  })

  it('preserves every side of a contradiction and rejects silent partial groups', () => {
    // Pinned clock. `generatedAt` comes from `this.now()`, which defaults to real time, and
    // `timeExpired = staleAfter <= generatedAt` gates whether `sections` are populated at all.
    // With no clock pinned, these assertions silently began failing the moment the wall clock
    // crossed the fixture's `stale_after` (2026-08-01) -- red for 16 days, unseen, because
    // affected-scoped validation never selects this file from `dev`. Matches the pinned siblings.
    const service = new AtomicUnitCompatibilityProjectionService(hashKey, {
      now: () => new Date('2026-07-12T12:00:00.000Z'),
    })
    const firstSide = unit({
      lifecycle_state: 'contradicted',
      section: 'contradiction',
      contradiction_group_id: 'group-1',
      rendered_value: 'Target date is 2026-08-01.',
    })
    const secondSide = unit({
      unit_id: 'unit-2',
      semantic_fingerprint: 'semantic-2',
      source_set_hash: 'source-2',
      evidence_set_hash: 'evidence-2',
      lifecycle_state: 'contradicted',
      section: 'contradiction',
      contradiction_group_id: 'group-1',
      rendered_value: 'Target date is 2026-08-15.',
    })

    const projection = service.build(input({ selected_units: [firstSide, secondSide] }))
    expect(projection.contradictions).toEqual([
      {
        contradiction_group_id: 'group-1',
        unit_ids: ['unit-1', 'unit-2'],
        sides: ['Target date is 2026-08-01.', 'Target date is 2026-08-15.'],
      },
    ])
    expect(projection.sections.contradiction).toHaveLength(2)
    expect(() => service.build(input({ selected_units: [firstSide] }))).toThrow(
      /partial contradiction/
    )
  })

  it('marks an expired selected source stale before rendering and keeps fallback separate', () => {
    const service = new AtomicUnitCompatibilityProjectionService(hashKey, {
      now: () => new Date('2026-08-02T00:00:00.000Z'),
    })
    const projection = service.build(input())

    expect(projection.projection_state).toBe('stale')
    expect(projection.staleness.reason).toBe('earliest_freshness_boundary_reached')
    expect(projection.sections.risk).toEqual([])
    expect(projection.fallback).toEqual({
      state: 'legacy_available',
      legacy_record_id: 'legacy-1',
    })
  })

  it('accepts only replay from canonical sources or current typed evidence', () => {
    // Pinned clock. `generatedAt` comes from `this.now()`, which defaults to real time, and
    // `timeExpired = staleAfter <= generatedAt` gates whether `sections` are populated at all.
    // With no clock pinned, these assertions silently began failing the moment the wall clock
    // crossed the fixture's `stale_after` (2026-08-01) -- red for 16 days, unseen, because
    // affected-scoped validation never selects this file from `dev`. Matches the pinned siblings.
    const service = new AtomicUnitCompatibilityProjectionService(hashKey, {
      now: () => new Date('2026-07-12T12:00:00.000Z'),
    })

    expect(() =>
      service.build(
        input({
          selected_units: [unit({ source_origin: 'legacy_compatibility' as never })],
        })
      )
    ).toThrow(/canonical sources or current typed evidence/)
    expect(() =>
      service.build(input({ selected_units: [unit({ source_current: false as never })] }))
    ).toThrow(/current source replay/)
  })

  it('fails closed when a selected set exceeds the configured bound', () => {
    const service = new AtomicUnitCompatibilityProjectionService(hashKey, {
      bounds: { max_units: 1 },
    })
    expect(() => service.build(input())).toThrow(/selected 2 units; the bound is 1/)
  })
})
