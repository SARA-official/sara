import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import {
  PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS,
  getPreparationRuntimeAdapter,
} from './PreparationLaneRegistry'
import {
  PreparedLaneExecutionService,
  type PreparedAtomicUnitEmailMaterializationPipelinePort,
} from './PreparedLaneExecutionService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const PREPARED_JOB_ID = '22222222-2222-4222-8222-222222222222'
const LEASE = {
  tenantId: TENANT_ID,
  preparedJobId: PREPARED_JOB_ID,
  workerId: 'email-materialization-worker',
  leaseGeneration: 3,
} as const

function executionDb(laneVariant: string): Kysely<Database> {
  const query = {
    leftJoin: vi.fn(),
    select: vi.fn(),
    where: vi.fn(),
    executeTakeFirstOrThrow: vi.fn().mockResolvedValue({
      lane: 'prepared.atomic_unit',
      job_version: laneVariant,
      requirement_key: 'atomic_units',
      lane_variant: laneVariant,
    }),
  }
  query.leftJoin.mockReturnValue(query)
  query.select.mockReturnValue(query)
  query.where.mockReturnValue(query)
  return { selectFrom: vi.fn().mockReturnValue(query) } as unknown as Kysely<Database>
}

describe('Prepared Atomic Unit email runtime registration', () => {
  it('maps exactly the three email variants to the dedicated discriminator', () => {
    for (const variant of PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS) {
      expect(
        getPreparationRuntimeAdapter('prepared.atomic_unit', 'atomic_units', variant)
      ).toMatchObject({
        heartbeatLaneId: 'prepared.advance',
        queue: 'queue.heartbeat.prepared',
        discriminator: 'email_atomic_unit_materialization',
        variants: [variant],
      })
    }
    expect(
      getPreparationRuntimeAdapter(
        'prepared.atomic_unit',
        'atomic_units',
        'email-materialization-unknown.v1'
      )
    ).toBeNull()
    expect(
      getPreparationRuntimeAdapter(
        'prepared.atomic_unit',
        'atomic_units',
        'chat-explicit-materialization.v1'
      )?.discriminator
    ).toBe('atomic_unit_materialization')
    expect(
      getPreparationRuntimeAdapter('prepared.atomic_unit', 'atomic_units', 'initiative-shadow.v1')
        ?.discriminator
    ).toBe('atomic_unit_shadow')
  })

  it.each(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS)(
    'dispatches %s only through the injected email pipeline port',
    async (laneVariant) => {
      const expected = {
        preparedJobId: PREPARED_JOB_ID,
        lane: 'prepared.atomic_unit' as const,
        outcome: 'processed_zero_units' as const,
        completed: true,
        processedUnitCount: 0,
        continuation: null,
        nextPreparedJobId: null,
      }
      const pipeline: PreparedAtomicUnitEmailMaterializationPipelinePort = {
        executeClaimed: vi.fn().mockResolvedValue(expected),
      }
      const service = new PreparedLaneExecutionService(executionDb(laneVariant), {
        emailAtomicUnitMaterialization: pipeline,
      })

      await expect(service.executeClaimed(LEASE)).resolves.toEqual(expected)
      expect(pipeline.executeClaimed).toHaveBeenCalledOnce()
      expect(pipeline.executeClaimed).toHaveBeenCalledWith(LEASE)
    }
  )

  it('fails explicitly when the email pipeline port is not composed', async () => {
    const service = new PreparedLaneExecutionService(
      executionDb(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[0])
    )

    await expect(service.executeClaimed(LEASE)).rejects.toThrow(
      'EMAIL_ATOMIC_UNIT_MATERIALIZATION_PIPELINE_UNAVAILABLE'
    )
  })
})
