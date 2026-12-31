import { describe, expect, it } from 'vitest'

import { selectSemanticSeedRecordId } from '../KnowledgeJobService'

/**
 * The `semantic_memory_seed` backfill asks `getCurrentByEntity` for the records linked to a target
 * when generation produced nothing new. That set legitimately contains records about OTHER
 * entities: `ai_knowledge_link` is a deliberate many-to-many and a contact rollup links itself to
 * every company, thread, workstream and cohort it touches
 * (`docs/knowledge-process-developer-guide-current.md`). Seeding this entity's semantic memory
 * with the first of those would embed another entity's summary under this entity, so the seed may
 * only ever be a record whose own `primary_entity_*` is the target, and no seed at all otherwise.
 */

const WORKSTREAM_ID = '11111111-1111-4111-8111-111111111111'
const CONTACT_ID = '22222222-2222-4222-8222-222222222222'

const foreignRollup = {
  id: 'record-foreign',
  primary_entity_type: 'contact',
  primary_entity_id: CONTACT_ID,
}
const ownWorkstreamSummary = {
  id: 'record-own',
  primary_entity_type: 'communication_workstream',
  primary_entity_id: WORKSTREAM_ID,
}

describe('selectSemanticSeedRecordId', () => {
  it('seeds nothing rather than a record that is about a different entity', () => {
    expect(
      selectSemanticSeedRecordId(
        [foreignRollup, foreignRollup],
        'communication_workstream',
        WORKSTREAM_ID
      )
    ).toBeNull()
  })

  it('still seeds the entity own record when one exists, even behind a higher-ranked foreign record', () => {
    expect(
      selectSemanticSeedRecordId(
        [foreignRollup, ownWorkstreamSummary],
        'communication_workstream',
        WORKSTREAM_ID
      )
    ).toBe('record-own')
  })

  it('does not treat a matching id under a different entity type as this entity own record', () => {
    expect(
      selectSemanticSeedRecordId(
        [{ id: 'record-x', primary_entity_type: 'contact', primary_entity_id: WORKSTREAM_ID }],
        'communication_workstream',
        WORKSTREAM_ID
      )
    ).toBeNull()
  })

  it('does not treat an unscoped record as this entity own record', () => {
    expect(
      selectSemanticSeedRecordId(
        [{ id: 'record-y', primary_entity_type: null, primary_entity_id: null }],
        'communication_workstream',
        WORKSTREAM_ID
      )
    ).toBeNull()
  })
})
