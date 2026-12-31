import { describe, expect, it } from 'vitest'

import { AtomicUnitProjectionRenderer, renderTypedValue } from './AtomicUnitProjectionRenderer'
import { StringValueSchema, TypedValueSchema } from './AtomicUnitTypes'

const unit = {
  unit_id: '11111111-1111-4111-8111-111111111111',
  semantic_fingerprint: '11'.repeat(32),
  source_set_hash: '12'.repeat(32),
  evidence_set_hash: '13'.repeat(32),
  source_origin: 'current_typed_evidence',
  label_key: 'initiative.decision',
  label_schema_version: '1',
  unit_type: 'decision',
  lifecycle_state: 'active',
  contradiction_group_id: null,
  value_json: { type: 'string', value: 'Use the selected implementation.' },
  sensitivity: 'internal',
  stale_after: '2026-08-01T00:00:00.000Z',
}

const input = {
  tenant_scope_hash: '21'.repeat(32),
  record_type: 'initiative_context',
  object_family: 'initiative',
  primary_entity_id_hash: '22'.repeat(32),
  projection_contract_version: '1.0.0',
  selection_revision: '23'.repeat(32),
  language: 'en',
  label_registry_version: '1.0.0',
  renderer_version: '1.0.0',
  model: null,
  prompt_version: null,
  title: 'Initiative context',
  coverage: { status: 'complete', limitations: [] },
  omissions: { count: 0, reasons: [], continuation_ref: null },
  selected_units: [{ ...unit, unit_id: '22222222-2222-4222-8222-222222222222' }, unit],
  legacy_fallback_record_id: null,
}

describe('AtomicUnitProjectionRenderer', () => {
  it('renders a SARA working note as its complete advisory note text', () => {
    const value = TypedValueSchema.parse({
      type: 'structured',
      schema_id: 'working_note.v1',
      fields: {
        note: 'Read the binding brief before editing.',
        reason: 'It prevents scope drift.',
        judgment: 'working_method_only',
      },
    })
    expect(renderTypedValue(value)).toBe('Read the binding brief before editing.')
  })

  it('renders a strict full source literal without widening ordinary strings', () => {
    const quote = 'Source quote. '.repeat(700)
    expect(quote.length).toBeGreaterThan(8_192)
    const value = TypedValueSchema.parse({
      type: 'structured',
      schema_id: 'source_literal.v1',
      fields: { quote },
    })
    expect(renderTypedValue(value)).toBe(quote)
    expect(StringValueSchema.safeParse({ type: 'string', value: quote }).success).toBe(false)
  })

  it('renders the selected current set in deterministic unit order', () => {
    const rendered = new AtomicUnitProjectionRenderer().render(input)

    expect(rendered.selected_units.map((item) => item.unit_id)).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ])
    expect(rendered.selected_units[0]).toMatchObject({
      section: 'decision',
      rendered_value: 'Use the selected implementation.',
      source_current: true,
    })
  })

  it('preserves contradiction sides, omissions, and source hashes without legacy prose', () => {
    const rendered = new AtomicUnitProjectionRenderer().render({
      ...input,
      coverage: { status: 'partial', limitations: ['One source is unavailable.'] },
      omissions: {
        count: 1,
        reasons: ['contradiction_side_omitted'],
        continuation_ref: null,
      },
      selected_units: [
        {
          ...unit,
          lifecycle_state: 'contradicted',
          contradiction_group_id: '99999999-9999-4999-8999-999999999999',
        },
      ],
    })

    expect(rendered.coverage.status).toBe('partial')
    expect(rendered.omissions.reasons).toEqual(['contradiction_side_omitted'])
    expect(rendered.selected_units[0]).toMatchObject({
      section: 'contradiction',
      source_set_hash: unit.source_set_hash,
      evidence_set_hash: unit.evidence_set_hash,
    })
    expect(rendered).not.toHaveProperty('legacy_summary')
  })

  it('rejects malformed persisted value JSON and sensitive plaintext', () => {
    const renderer = new AtomicUnitProjectionRenderer()

    expect(() =>
      renderer.render({
        ...input,
        selected_units: [{ ...unit, value_json: { type: 'string', value: '' } }],
      })
    ).toThrow()
    expect(() =>
      renderer.render({
        ...input,
        selected_units: [{ ...unit, sensitivity: 'sensitive' }],
      })
    ).toThrow(/encrypted projection renderer/)
  })
})
