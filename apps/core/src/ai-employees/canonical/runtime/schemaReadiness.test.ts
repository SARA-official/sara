import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  isAgentRuntimeDurabilityReady,
  resetAgentRuntimeDurabilityReadyCache,
  AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV,
  AGENT_RUNTIME_DURABILITY_REQUIRED_FORCED_RLS_RELATIONS,
  AGENT_RUNTIME_DURABILITY_REQUIRED_POLICIES,
  AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS,
  AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES,
  resolveAgentRuntimeSchemaReadiness,
} from './schemaReadiness'

const db = {} as Parameters<typeof resolveAgentRuntimeSchemaReadiness>[0]['db']

describe('Agent runtime durability schema readiness', () => {
  it('is default-off and does not inspect the database without explicit activation', async () => {
    const inspect = vi.fn()

    const readiness = await resolveAgentRuntimeSchemaReadiness({
      db,
      envSource: {},
      inspect,
    })

    expect(readiness).toEqual({
      activationEnabled: false,
      schemaReady: false,
      ready: false,
      reason: 'activation_disabled',
      missingRequirements: [],
    })
    expect(inspect).not.toHaveBeenCalled()
  })

  it('requires explicit activation and a complete read-only schema census', async () => {
    const inspect = vi.fn().mockResolvedValue({ schemaReady: true, missingRequirements: [] })

    const readiness = await resolveAgentRuntimeSchemaReadiness({
      db,
      envSource: { [AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV]: 'true' },
      inspect,
    })

    expect(readiness).toEqual({
      activationEnabled: true,
      schemaReady: true,
      ready: true,
      reason: 'ready',
      missingRequirements: [],
    })
    expect(inspect).toHaveBeenCalledOnce()
    expect(inspect).toHaveBeenCalledWith(db)
  })

  it('fails closed and reports sorted exact requirements when activated schema is incomplete', async () => {
    const inspect = vi.fn().mockResolvedValue({
      schemaReady: false,
      missingRequirements: [
        'unique-index:uq_agent_session_event_event_id',
        'column:agent_session_wait.request_id:uuid',
      ],
    })

    const readiness = await resolveAgentRuntimeSchemaReadiness({
      db,
      envSource: { [AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV]: '1' },
      inspect,
    })

    expect(readiness).toMatchObject({
      activationEnabled: true,
      schemaReady: false,
      ready: false,
      reason: 'schema_incomplete',
      missingRequirements: [
        'column:agent_session_wait.request_id:uuid',
        'unique-index:uq_agent_session_event_event_id',
      ],
    })
  })

  it('fails closed without exposing database errors when inspection fails', async () => {
    const readiness = await resolveAgentRuntimeSchemaReadiness({
      db,
      envSource: { [AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV]: 'yes' },
      inspect: vi.fn().mockRejectedValue(new Error('relation detail must not escape')),
    })

    expect(readiness).toEqual({
      activationEnabled: true,
      schemaReady: false,
      ready: false,
      reason: 'schema_inspection_failed',
      missingRequirements: [],
    })
  })

  it('pins every productive packet to explicit relation columns and unique event/correlation keys', () => {
    expect(Object.keys(AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS)).toEqual([
      'agent_session_run',
      'agent_session_step',
      'agent_session_wait',
      'agent_session_event',
      'agent_subprocess_dispatch',
      'agent_subprocess_result',
      'agent_coordination_message',
    ])
    expect(AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS.agent_coordination_message).toEqual({
      attempt: 'integer',
      next_attempt_at: 'timestamp with time zone',
      lease_owner: 'text',
      lease_until: 'timestamp with time zone',
      blocked_reason: 'text',
    })
    expect(AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES).toEqual([
      'uq_agent_session_event_session_sequence',
      'uq_agent_session_event_event_id',
      'idx_agent_session_wait_resume_token_hash',
      'agent_subprocess_dispatch_child_session_uq',
      'agent_subprocess_dispatch_idempotency_uq',
      'agent_subprocess_dispatch_tool_call_uq',
      'agent_subprocess_result_subprocess_id_key',
    ])
    expect(AGENT_RUNTIME_DURABILITY_REQUIRED_FORCED_RLS_RELATIONS).toEqual([
      'agent_session_wait',
      'agent_subprocess_dispatch',
      'agent_subprocess_result',
    ])
    expect(AGENT_RUNTIME_DURABILITY_REQUIRED_POLICIES).toHaveLength(6)
  })
})

/**
 * The predicate the four restored producers use instead of the throwing fence (E08 Phase B).
 *
 * `assertAgentRuntimeDurabilityAvailable` is the right shape for a path that exists only to do
 * durable work. It is the wrong shape for a producer on the path every turn takes: a throw there is
 * TD-034. These producers branch instead, so what has to hold is that the predicate answers `false`
 * without ever reaching the database, and never throws.
 */
describe('isAgentRuntimeDurabilityReady', () => {
  const exploding = new Proxy(
    {},
    {
      get(_target, property) {
        throw new Error(`readiness predicate touched the database (.${String(property)})`)
      },
    }
  ) as Parameters<typeof isAgentRuntimeDurabilityReady>[0]['db']

  beforeEach(() => {
    resetAgentRuntimeDurabilityReadyCache()
  })

  it('answers false from the environment alone, without a query', async () => {
    // Driven with a handle that throws on any use at all. This is the branch every live process is
    // on, and it must cost nothing and reach nothing.
    await expect(isAgentRuntimeDurabilityReady({ db: exploding, envSource: {} })).resolves.toBe(
      false
    )
  })

  it('answers true only when activation and the census agree', async () => {
    const ready = { schemaReady: true, missingRequirements: [] }
    await expect(
      isAgentRuntimeDurabilityReady({
        db,
        envSource: { [AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV]: 'true' },
        inspect: async () => ready,
      })
    ).resolves.toBe(true)

    await expect(
      isAgentRuntimeDurabilityReady({
        db,
        envSource: { [AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV]: 'true' },
        inspect: async () => ({ schemaReady: false, missingRequirements: ['column:x.y:text'] }),
      })
    ).resolves.toBe(false)
  })

  it('reports false rather than throwing when the census itself fails', async () => {
    // A producer cannot handle an exception from its own feature check: an inspection failure must
    // degrade to the legacy branch, not take the turn down with it.
    await expect(
      isAgentRuntimeDurabilityReady({
        db,
        envSource: { [AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV]: 'true' },
        inspect: async () => {
          throw new Error('pg_catalog is unavailable')
        },
      })
    ).resolves.toBe(false)
  })

  it('does not let an injected verdict reach the process-wide cache', async () => {
    // Every call above passed an `envSource`. If those had been cached, this suite would be
    // configuring the emitter for the rest of the process.
    const inspect = vi.fn()
    await expect(isAgentRuntimeDurabilityReady({ db: exploding, envSource: {} })).resolves.toBe(
      false
    )
    await expect(
      isAgentRuntimeDurabilityReady({ db: exploding, envSource: {}, inspect })
    ).resolves.toBe(false)
    expect(inspect).not.toHaveBeenCalled()
  })
})
