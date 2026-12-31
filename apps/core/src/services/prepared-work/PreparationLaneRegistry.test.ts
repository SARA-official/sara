import { describe, expect, it } from 'vitest'
import { getHeartbeatLaneContract } from '../../heartbeat/laneContracts'
import { EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY } from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  PREPARATION_LANE_REGISTRY_VERSION,
  PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS,
  getPreparationLaneDefinitions,
  getPreparationLaneOperationalPolicy,
  getPreparationOutputProbe,
  getPreparationRequirementDefinitions,
  getPreparationRuntimeAdapter as getPreparationRuntimeAdapterForRuntime,
  inferPreparationRequirementForLane,
  resolvePreparationLane,
} from './PreparationLaneRegistry'

const getDevPreparationRuntimeAdapter = (
  laneId: Parameters<typeof getPreparationRuntimeAdapterForRuntime>[0],
  requirementKey?: Parameters<typeof getPreparationRuntimeAdapterForRuntime>[1],
  laneVariant?: Parameters<typeof getPreparationRuntimeAdapterForRuntime>[2]
) => getPreparationRuntimeAdapterForRuntime(laneId, requirementKey, laneVariant, 'dev')

describe('PreparationLaneRegistry', () => {
  it('exposes one immutable, internally validated registry snapshot', () => {
    const lanes = getPreparationLaneDefinitions()
    const requirements = getPreparationRequirementDefinitions()

    expect(PREPARATION_LANE_REGISTRY_VERSION).toBe('preparation-lanes.v8')
    expect(PREPARATION_LANE_REGISTRY_HASH).toBe(
      'aaaa74be0815fd93728cf2a2d2201fcf32a801931ee5b9bfc00585ad4f5500f2'
    )
    expect(new Set(lanes.map((lane) => lane.id)).size).toBe(lanes.length)
    expect(new Set(requirements.map((item) => item.key)).size).toBe(requirements.length)
    expect(lanes.filter((lane) => lane.status === 'active').map((lane) => lane.id)).toEqual([
      'prepared.object_enrich',
      'prepared.asset_extract',
      'prepared.ocr',
      'prepared.chunk',
      'prepared.embedding',
      'prepared.signal',
      'prepared.retrieval_index',
      'prepared.atomic_unit',
      'prepared.refresh',
      'prepared.object_wiki',
    ])
    for (const lane of lanes.filter((item) => item.status === 'active')) {
      const adapter = getDevPreparationRuntimeAdapter(lane.id)
      expect(adapter).not.toBeNull()
      expect(getHeartbeatLaneContract(adapter!.heartbeatLaneId, 'dev')?.queue).toBe(adapter!.queue)
      expect(getPreparationOutputProbe(lane.id)).not.toBe('declared_only')
      expect(getPreparationLaneOperationalPolicy(lane.id)).toMatchObject({
        retryOwner: 'prepared_job',
        queueAttempts: 1,
        admission: {
          maxQueuedPerTenant: 10,
          maxQueuedGlobal: 25,
          reserveInteractiveCapacity: true,
          pauseBackfillWhenInteractive: true,
        },
      })
    }
  })

  it('resolves legacy execution names without changing canonical lane identity', () => {
    expect(resolvePreparationLane('object.enrich')?.id).toBe('prepared.object_enrich')
    expect(resolvePreparationLane('asset.extract')?.id).toBe('prepared.asset_extract')
    expect(inferPreparationRequirementForLane('object.enrich')).toBe('metadata')
    expect(resolvePreparationLane('not-a-lane')).toBeNull()
    expect(
      getDevPreparationRuntimeAdapter('prepared.signal', 'email_signals', 'email-intelligence.v2')
        ?.discriminator
    ).toBe('email_intelligence')
    expect(
      getDevPreparationRuntimeAdapter('prepared.signal', 'document_signals', 'default')
    ).toBeNull()
    expect(
      getDevPreparationRuntimeAdapter('prepared.refresh', undefined, 'semantic-source-policy.v1')
        ?.discriminator
    ).toBe('semantic_source_policy')
    expect(
      getDevPreparationRuntimeAdapter('prepared.refresh', undefined, 'unknown-refresh.v1')
    ).toBeNull()
    expect(getPreparationOutputProbe('prepared.signal', 'document_signals')).toBe('declared_only')
  })

  it('activates only the allowlisted Atomic Unit shadow variants under the canonical owner', () => {
    const lanes = getPreparationLaneDefinitions()
    const requirements = getPreparationRequirementDefinitions()

    expect(lanes.find((lane) => lane.id === 'prepared.atomic_unit')).toMatchObject({
      status: 'active',
      outputs: ['atomic_units'],
      executorOwner: 'atomic unit preparation worker',
    })
    expect(lanes.find((lane) => lane.id === 'prepared.projection')).toMatchObject({
      status: 'declared',
      outputs: ['projections'],
      executorOwner: 'atomic unit projection worker',
    })
    expect(requirements.find((item) => item.key === 'atomic_units')).toMatchObject({
      laneId: 'prepared.atomic_unit',
      dependencies: ['metadata'],
    })
    expect(requirements.find((item) => item.key === 'projections')).toMatchObject({
      laneId: 'prepared.projection',
      dependencies: ['atomic_units'],
    })
    expect(
      getDevPreparationRuntimeAdapter(
        'prepared.atomic_unit',
        'atomic_units',
        'initiative-shadow.v1'
      )?.discriminator
    ).toBe('atomic_unit_shadow')
    expect(
      getDevPreparationRuntimeAdapter(
        'prepared.atomic_unit',
        'atomic_units',
        'dam-document-shadow.v1'
      )?.discriminator
    ).toBe('atomic_unit_shadow')
    expect(getDevPreparationRuntimeAdapter(
      'prepared.atomic_unit', 'atomic_units', 'memory-write-rejudgment.v1'
    )).toMatchObject({
      heartbeatLaneId: 'prepared.advance',
      queue: 'queue.heartbeat.prepared',
      discriminator: 'memory_write_rejudgment',
      requirementKeys: undefined,
      variants: ['memory-write-rejudgment.v1'],
    })
    expect(
      getDevPreparationRuntimeAdapter('prepared.atomic_unit', 'atomic_units', 'default')
    ).toBeNull()
    expect(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS).toEqual(
      Object.values(EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY)
    )
    for (const variant of PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS) {
      expect(
        getDevPreparationRuntimeAdapter('prepared.atomic_unit', 'atomic_units', variant)
      ).toMatchObject({
        heartbeatLaneId: 'prepared.advance',
        queue: 'queue.heartbeat.prepared',
        discriminator: 'email_atomic_unit_materialization',
        variants: [variant],
      })
    }
    expect(
      getDevPreparationRuntimeAdapter(
        'prepared.atomic_unit',
        'atomic_units',
        'email-unknown-materialization.v1'
      )
    ).toBeNull()
    expect(getDevPreparationRuntimeAdapter('prepared.projection')).toBeNull()
    expect(getPreparationOutputProbe('prepared.atomic_unit')).toBe('atomic_units_current')
    expect(getPreparationOutputProbe('prepared.projection')).toBe('object_projection_current')
  })

  it('registers object wiki regeneration as an untracked model lane on prepared.advance', () => {
    const lane = getPreparationLaneDefinitions().find((item) => item.id === 'prepared.object_wiki')

    expect(lane).toMatchObject({
      status: 'active',
      // Untracked: no requirement key is produced, so nothing probes an output row.
      outputs: [],
      costClass: 'model',
      // Past the 600 s provider timeout that bounds a generation, so a lease cannot expire under a
      // running one and hand the same page to a second worker.
      leaseSeconds: 900,
      maxAttempts: 3,
      policy: { preparesContent: true, requiresAi: true, exposesToRetrieval: false },
    })
    expect(getPreparationOutputProbe('prepared.object_wiki')).toBe('none')
    expect(
      getDevPreparationRuntimeAdapter(
        'prepared.object_wiki',
        undefined,
        'object-wiki-regeneration.v1'
      )
    ).toMatchObject({
      heartbeatLaneId: 'prepared.advance',
      queue: 'queue.heartbeat.prepared',
      discriminator: 'object_wiki_regenerate',
    })
    // The job version IS the variant fence: a row written by a future job contract must not be
    // handed to today's runner.
    expect(
      getDevPreparationRuntimeAdapter(
        'prepared.object_wiki',
        undefined,
        'object-wiki-regeneration.v2'
      )
    ).toBeNull()
    expect(inferPreparationRequirementForLane('prepared.object_wiki')).toBeNull()
  })

  it('resolves prepared queue metadata per runtime without changing Dev/Main physical names', () => {
    expect(
      getPreparationRuntimeAdapterForRuntime(
        'prepared.atomic_unit',
        'atomic_units',
        'initiative-shadow.v1',
        'dev'
      )?.queue
    ).toBe('queue.heartbeat.prepared')
    expect(
      getPreparationRuntimeAdapterForRuntime(
        'prepared.atomic_unit',
        'atomic_units',
        'initiative-shadow.v1',
        'production'
      )?.queue
    ).toBe('queue.heartbeat.prepared')
    expect(
      getPreparationRuntimeAdapterForRuntime(
        'prepared.atomic_unit',
        'atomic_units',
        'initiative-shadow.v1',
        'demo'
      )?.queue
    ).toBe('queue.demo.heartbeat.prepared')
    expect(PREPARATION_LANE_REGISTRY_HASH).toBe(
      'aaaa74be0815fd93728cf2a2d2201fcf32a801931ee5b9bfc00585ad4f5500f2'
    )
  })
})
