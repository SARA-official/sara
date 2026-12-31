import { describe, expect, it } from 'vitest'

import { createRecordingKysely } from '../../tests/recording-kysely'
import { buildPreparationRequirementPlan } from './PreparationRequirementPlanner'
import { PreparedObjectRequirementService } from './PreparedObjectRequirementService'

const input = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  objectRefId: '10000000-0000-4000-8000-000000000001',
  requirementKey: 'metadata' as const,
  laneId: 'object.enrich' as const,
  laneVariant: 'deterministic@1',
  reason: 'TEST archived fingerprint revival',
}
const objectRef = {
  source_hash: 'test-source',
  source_version: 1,
  no_ai_usage: false,
  deleted_at: null,
}
const target = buildPreparationRequirementPlan({
  sourceHash: objectRef.source_hash,
  noAiUsage: false,
  deleted: false,
  requested: [input.requirementKey],
  variants: { metadata: input.laneVariant },
  laneOverrides: { metadata: input.laneId },
})[0]!
const prior = {
  id: '20000000-0000-4000-8000-000000000001',
  profile_key: 'base',
  requirement_key: input.requirementKey,
  lane_id: input.laneId,
  lane_variant: input.laneVariant,
  lane_version: target.laneVersion,
  registry_version: target.registryVersion,
  registry_hash: target.registryHash,
  source_hash: target.sourceHash,
  source_version: null,
  processing_revision: null,
  admission_policy_revision: null,
  admission_policy_hash: null,
  input_fingerprint: target.inputFingerprint,
  output_fingerprint: 'test-old-output',
  generation_number: 12,
  is_current: false,
  state: 'stale',
  freshness_status: 'stale',
  dependency_status: 'ready',
  policy_status: 'allowed',
  retry_status: 'eligible',
  readiness_status: 'stale',
}

describe('PreparedObjectRequirementService archive generations', () => {
  it('creates a new hot generation above hot and archive history for an archived fingerprint', async () => {
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 0) return [objectRef]
      if (index === 1) return [prior]
      if (index === 4) return [{ id: prior.id, archived: true }]
      if (index === 5) return [{ generation_number: 12 }]
      if (index === 6) return [{ id: 'new-hot-generation' }]
      return []
    })
    try {
      const result = await new PreparedObjectRequirementService(db).ensureGeneration(input)
      expect(result.id).toBe('new-hot-generation')
      for (const index of [1, 4, 5]) {
        expect(queries[index]!.sql).toContain('union all')
        expect(queries[index]!.sql).toContain('"prepared_object_requirement_archive"')
        const scope = index === 1
          ? [input.tenantId, input.objectRefId, 'base']
          : [input.tenantId, input.objectRefId, 'base', input.requirementKey,
              input.laneId, input.laneVariant,
              ...(index === 4 ? [target.inputFingerprint] : [])]
        expect(queries[index]!.parameters).toEqual([...scope, ...scope])
      }
      expect(queries[5]!.sql).toContain('max("generation_number")')
      expect(queries[4]!.sql).toContain('order by "archived" asc')
      expect(queries.some((query) => query.sql.startsWith('update'))).toBe(false)
      const insert = queries[6]!
      expect(insert.sql).toMatch(/^insert into "prepared_object_requirement" /)
      const columns = insert.sql.match(/\(([^)]+)\) values/)![1]!
        .split(', ').map((column) => column.replaceAll('"', ''))
      const values = Object.fromEntries(columns.map((column, index) => [column, insert.parameters[index]]))
      expect(values).toMatchObject({
        tenant_id: input.tenantId,
        object_ref_id: input.objectRefId,
        input_fingerprint: prior.input_fingerprint,
        generation_number: 13,
        is_current: true,
        state: target.state,
        freshness_status: target.freshnessStatus,
        dependency_status: target.dependencyStatus,
        policy_status: target.policyStatus,
        retry_status: target.retryStatus,
        readiness_status: target.readinessStatus,
        blocker_code: target.blockerCode,
        reason: input.reason,
        tombstoned_at: null,
      })
      expect(values.id).not.toBe(prior.id)
    } finally {
      await db.destroy()
    }
  })

  it('still revives an exact hot row in place', async () => {
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 0) return [objectRef]
      if (index === 1) return [prior]
      if (index === 4) return [{ id: prior.id, archived: false }]
      if (index === 5) return [prior]
      return []
    })
    try {
      const result = await new PreparedObjectRequirementService(db).ensureGeneration(input)
      expect(result.id).toBe(prior.id)
      expect(queries[5]!.sql).toMatch(/^update "prepared_object_requirement" /)
      expect(queries[5]!.parameters).toContain(prior.id)
      expect(queries.some((query) => query.sql.startsWith('insert'))).toBe(false)
    } finally {
      await db.destroy()
    }
  })
})
