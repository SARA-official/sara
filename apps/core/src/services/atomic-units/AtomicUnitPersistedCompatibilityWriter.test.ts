import { describe, expect, it, vi } from 'vitest'

import { AtomicUnitCompatibilityProjectionService } from './AtomicUnitCompatibilityProjectionService'
import {
  AtomicUnitPersistedCompatibilityWriter,
  type AtomicUnitCurrentProjectionProvider,
} from './AtomicUnitPersistedCompatibilityWriter'

const projection = new AtomicUnitCompatibilityProjectionService(
  '0123456789abcdef0123456789abcdef',
  { now: () => new Date('2026-07-14T10:00:00.000Z') }
).build({
  tenant_scope_hash: 'tenant-hash',
  record_type: 'initiative_context',
  primary_entity_type: 'initiative',
  primary_entity_id_hash: 'entity-hash',
  projection_contract_version: '1.0.0',
  selection_revision: 'selection-1',
  language: 'en',
  label_registry_version: '1.0.0',
  renderer_version: '1.0.0',
  model: null,
  prompt_version: null,
  title: 'Initiative context',
  availability: 'current',
  stale_after: null,
  coverage: { status: 'complete', limitations: [] },
  omissions: { count: 0, reasons: [], continuation_ref: null },
  selected_units: [
    {
      unit_id: '11111111-1111-4111-8111-111111111111',
      semantic_fingerprint: 'semantic-1',
      source_set_hash: 'source-1',
      evidence_set_hash: 'evidence-1',
      source_origin: 'current_typed_evidence',
      source_current: true,
      label_key: 'initiative.decision',
      label_schema_version: '1',
      lifecycle_state: 'active',
      contradiction_group_id: null,
      section: 'decision',
      rendered_value: 'Use the selected unit only.',
      stale_after: null,
    },
  ],
  legacy_fallback_record_id: null,
})

const request = {
  tenantId: '22222222-2222-4222-8222-222222222222',
  objectFamily: 'initiative',
  recordType: 'initiative_context',
  primaryEntityId: '33333333-3333-4333-8333-333333333333',
  capabilityId: 'atomic-units.compatibility.initiative',
  capabilityVersion: '1.0.0',
  expectedDecisionId: '44444444-4444-4444-8444-444444444444',
  expectedDecisionRevision: '7',
}

function provider(): AtomicUnitCurrentProjectionProvider {
  return {
    loadCurrent: async () => ({
      projectionRowId: '55555555-5555-4555-8555-555555555555',
      projection,
      includedUnitIds: projection.lineage.included_unit_ids,
      writerDecisionId: request.expectedDecisionId,
      writerDecisionRevision: request.expectedDecisionRevision,
      links: [
        {
          entityType: 'initiative',
          entityId: request.primaryEntityId,
          relationType: 'primary_scope',
          isPrimary: true,
        },
      ],
      evidence: [
        {
          sourceEntityType: 'email_message',
          sourceEntityId: '66666666-6666-4666-8666-666666666666',
          evidenceRole: 'supporting',
          sourceHash: 'source-hash',
          snippetPreview: null,
        },
      ],
    }),
  }
}

describe('AtomicUnitPersistedCompatibilityWriter', () => {
  it('writes the compatibility record only from the persisted selected-unit projection', async () => {
    const createOrReplaceCurrent = vi.fn().mockResolvedValue({ id: 'record-1' })
    const writer = new AtomicUnitPersistedCompatibilityWriter(provider(), {
      createOrReplaceCurrent,
    })
    const result = await writer.write(request)

    expect(result.record).toEqual({ id: 'record-1' })
    expect(createOrReplaceCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        record: expect.objectContaining({
          decisions: [
            {
              label: 'initiative.decision',
              value: 'Use the selected unit only.',
              unit_ids: ['11111111-1111-4111-8111-111111111111'],
            },
          ],
          metadata: expect.objectContaining({
            projection_origin: 'atomic_units',
            included_unit_ids: ['11111111-1111-4111-8111-111111111111'],
          }),
        }),
        writer: expect.objectContaining({ writer: 'compatibility_projector' }),
      })
    )
    expect(JSON.stringify(createOrReplaceCurrent.mock.calls)).not.toContain('legacy_summary')
  })

  it('fails closed on stale decision metadata or incomplete lineage', async () => {
    const staleProvider: AtomicUnitCurrentProjectionProvider = {
      loadCurrent: async () => {
        const current = await provider().loadCurrent(request)
        return current ? { ...current, writerDecisionRevision: '6' } : null
      },
    }
    await expect(
      new AtomicUnitPersistedCompatibilityWriter(staleProvider, {
        createOrReplaceCurrent: vi.fn(),
      }).write(request)
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_COMPATIBILITY_STALE_WRITER' })
  })

  it('rejects rendered record content that references a unit outside persisted lineage', async () => {
    const current = await provider().loadCurrent(request)
    if (!current) throw new Error('Expected a persisted projection fixture.')
    const invalidProjection = {
      ...current.projection,
      sections: {
        ...current.projection.sections,
        decision: [
          {
            ...current.projection.sections.decision[0],
            unit_ids: ['77777777-7777-4777-8777-777777777777'],
          },
        ],
      },
    }
    const createOrReplaceCurrent = vi.fn()
    const writer = new AtomicUnitPersistedCompatibilityWriter(
      { loadCurrent: async () => ({ ...current, projection: invalidProjection }) },
      { createOrReplaceCurrent }
    )

    await expect(writer.write(request)).rejects.toMatchObject({
      code: 'ATOMIC_UNIT_COMPATIBILITY_STALE_WRITER',
    })
    expect(createOrReplaceCurrent).not.toHaveBeenCalled()
  })
})
