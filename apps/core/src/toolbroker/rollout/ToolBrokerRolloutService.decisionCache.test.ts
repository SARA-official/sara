import { describe, expect, it } from 'vitest'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  TOOL_BROKER_ROLLOUT_DECISION_CACHE_MAX_ENTRIES,
  TOOL_BROKER_ROLLOUT_DECISION_CACHE_TTL_MS,
  ToolBrokerRolloutService,
} from './ToolBrokerRolloutService'

/** A store that answers "no applied decision" and counts how often it was actually asked. */
function countingStore() {
  const state = {
    reads: [] as Array<{ capabilityId: string; capabilityVersion: string }>,
    batchReads: [] as Array<Array<{ capabilityId: string; capabilityVersion: string }>>,
  }
  const store = {
    findLatestApplied: async (
      _tenantId: string,
      capabilityId: string,
      capabilityVersion: string
    ) => {
      state.reads.push({ capabilityId, capabilityVersion })
      return null
    },
    findLatestAppliedMany: async (
      _tenantId: string,
      capabilities: Array<{ capabilityId: string; capabilityVersion: string }>
    ) => {
      state.batchReads.push(capabilities.map((capability) => ({ ...capability })))
      return []
    },
  }
  return { store: store as never, state }
}

const CAPABILITY = 'sara.document.retrieval'

/** A store whose single applied decision can be switched off while a turn is running. */
function swappableStore(initialStage: 'default' | 'disabled' | 'shadow') {
  const state = {
    stage: initialStage,
    batchReads: 0,
    reads: 0,
    pause: undefined as Promise<void> | undefined,
  }
  const decisionRow = (tenantId: string, capabilityId: string, capabilityVersion: string) => ({
    id: 'rollout-decision-1',
    decision_sequence: 1,
    tenant_id: tenantId,
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    idempotency_key: 'rollout-decision-key-1',
    from_stage: null,
    to_stage: state.stage,
    decision: 'applied' as const,
    emergency_disabled: false,
    scorecard_id: null,
    reason: 'test decision',
    evidence_json: {},
    decision_hash: 'rollout-decision-hash-1',
    created_at: new Date(0),
  })
  const store = {
    findLatestApplied: async (
      tenantId: string,
      capabilityId: string,
      capabilityVersion: string
    ) => {
      state.reads += 1
      const row = decisionRow(tenantId, capabilityId, capabilityVersion)
      await state.pause
      return row
    },
    findLatestAppliedMany: async (
      tenantId: string,
      capabilities: Array<{ capabilityId: string; capabilityVersion: string }>
    ) => {
      state.batchReads += 1
      const rows = capabilities.map((capability) =>
        decisionRow(tenantId, capability.capabilityId, capability.capabilityVersion)
      )
      await state.pause
      return rows
    },
  }
  return { store: store as never, state }
}

function serviceWithClock(store: never, clock: { ms: number }) {
  return new ToolBrokerRolloutService({} as never, store, { now: () => clock.ms })
}

/** One canonical agent turn, as the tool dispatcher enters it around every handler. */
function turnContext(tenantId: string, turnId: string) {
  return {
    tenantId,
    userId: 'user-1',
    tenantRole: 'worker',
    isPlatformAdmin: false,
    canonicalAgentOperation: {
      tenantId,
      userId: 'user-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      runId: 'run-1',
      threadId: 'thread-1',
      turnId,
      leaseOwner: null,
      leaseGeneration: null,
    },
  }
}

describe('rollout applied-decision cache', () => {
  it('asks once for the three identical checks inside one read', async () => {
    // Before the run, before the execute, and after it: same tenant, capability and version,
    // milliseconds apart. That was three SELECTs for one answer.
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')

    expect(state.reads).toHaveLength(1)
  })

  it('misses on a capability version bump', async () => {
    // The trap this key exists for. A grant is written per version, so a bumped version has no
    // applied decision until someone writes one; answering it from the previous version's row
    // would keep executing a capability that has no rollout at all.
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.1.0')

    expect(state.reads).toEqual([
      { capabilityId: CAPABILITY, capabilityVersion: '1.0.0' },
      { capabilityId: CAPABILITY, capabilityVersion: '1.1.0' },
    ])
  })

  it('misses for a different tenant', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    await rollout.getEffectiveRollout('tenant-2', CAPABILITY, '1.0.0')

    expect(state.reads).toHaveLength(2)
  })

  it('asks again once the entry is older than the window', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    clock.ms += TOOL_BROKER_ROLLOUT_DECISION_CACHE_TTL_MS - 1
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    expect(state.reads).toHaveLength(1)

    clock.ms += 1
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    expect(state.reads).toHaveLength(2)
  })

  it('asks again after the entry is invalidated', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    rollout.invalidateAppliedDecision('tenant-1', CAPABILITY, '1.0.0')
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')

    expect(state.reads).toHaveLength(2)
  })

  it('invalidates only the capability version it was told about', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.1.0')
    rollout.invalidateAppliedDecision('tenant-1', CAPABILITY, '1.0.0')
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.0.0')
    await rollout.getEffectiveRollout('tenant-1', CAPABILITY, '1.1.0')

    expect(state.reads.map((read) => read.capabilityVersion)).toEqual(['1.0.0', '1.1.0', '1.0.0'])
  })

  it('does not grow without bound', async () => {
    // A process serving many tenants must not turn this into a leak.
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    const overflow = TOOL_BROKER_ROLLOUT_DECISION_CACHE_MAX_ENTRIES + 10
    for (let index = 0; index < overflow; index += 1) {
      await rollout.getEffectiveRollout(`tenant-${index}`, CAPABILITY, '1.0.0')
    }
    expect(state.reads).toHaveLength(overflow)

    // The oldest entries were evicted, so the very first tenant has to be read again while a
    // recent one is still served from memory.
    await rollout.getEffectiveRollout('tenant-0', CAPABILITY, '1.0.0')
    expect(state.reads).toHaveLength(overflow + 1)
    await rollout.getEffectiveRollout(`tenant-${overflow - 1}`, CAPABILITY, '1.0.0')
    expect(state.reads).toHaveLength(overflow + 1)
  })
})

describe('rollout decisions inside one turn', () => {
  it('shares execution decision rows while governance reads stay authoritative', async () => {
    const { store, state } = swappableStore('default')
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)
    const tenantId = 'tenant-execution-decisions'

    await runWithDatabaseTenantContext(turnContext(tenantId, 'turn-1'), async () => {
      expect((await rollout.getExecutionAppliedDecision(tenantId, CAPABILITY, '1.0.0'))?.to_stage).toBe('default')
      expect((await serviceWithClock(store, clock).getExecutionAppliedDecision(tenantId, CAPABILITY, '1.0.0'))?.to_stage).toBe('default')
      expect(state.batchReads).toBe(1)
      expect(state.reads).toBe(0)

      state.stage = 'disabled'
      expect((await rollout.getCurrentAppliedDecision(tenantId, CAPABILITY, '1.0.0'))?.to_stage).toBe('disabled')
      expect(state.reads).toBe(1)
      clock.ms += TOOL_BROKER_ROLLOUT_DECISION_CACHE_TTL_MS
      expect((await rollout.getExecutionAppliedDecision(tenantId, CAPABILITY, '1.0.0'))?.to_stage).toBe('disabled')
      expect(state.batchReads).toBe(2)
    })

    await runWithDatabaseTenantContext(turnContext(tenantId, 'turn-2'), () =>
      rollout.getExecutionAppliedDecision(tenantId, CAPABILITY, '1.0.0'))
    expect(state.batchReads).toBe(3)
  })

  it('keeps execution decision reads fresh outside a canonical turn', async () => {
    const { store, state } = swappableStore('default')
    const rollout = serviceWithClock(store, { ms: 1_000 })
    expect((await rollout.getExecutionAppliedDecision('tenant-unscoped', CAPABILITY, '1.0.0'))?.to_stage).toBe('default')
    state.stage = 'disabled'
    expect((await rollout.getExecutionAppliedDecision('tenant-unscoped', CAPABILITY, '1.0.0'))?.to_stage).toBe('disabled')
    expect(state.reads).toBe(2)
    expect(state.batchReads).toBe(0)
  })

  it('shares one read between service instances of the same turn', async () => {
    // The tool dispatcher builds a fresh service per handler. Before, that emptied the map and the
    // same capability was read again at every handler; the turn is what they have in common.
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const beforeRun = serviceWithClock(store, clock)
    const beforeExecute = serviceWithClock(store, clock)
    const afterExecute = serviceWithClock(store, clock)

    await runWithDatabaseTenantContext(turnContext('tenant-turn-share', 'turn-1'), async () => {
      await beforeRun.getEffectiveRollout('tenant-turn-share', CAPABILITY, '1.0.0')
      await beforeExecute.getEffectiveRollout('tenant-turn-share', CAPABILITY, '1.0.0')
      await afterExecute.getEffectiveRollout('tenant-turn-share', CAPABILITY, '1.0.0')
    })

    // Since the turn fills its cache with one registry batch on the first miss, the three asks
    // cost one statement in total and none of them is a per-capability read.
    expect(state.batchReads).toHaveLength(1)
    expect(state.reads).toHaveLength(0)
  })

  it('reads again in the next turn', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await runWithDatabaseTenantContext(turnContext('tenant-turn-next', 'turn-1'), () =>
      rollout.getEffectiveRollout('tenant-turn-next', CAPABILITY, '1.0.0')
    )
    await runWithDatabaseTenantContext(turnContext('tenant-turn-next', 'turn-2'), () =>
      rollout.getEffectiveRollout('tenant-turn-next', CAPABILITY, '1.0.0')
    )

    expect(state.batchReads).toHaveLength(2)
    expect(state.reads).toHaveLength(0)
  })

  it('answers every capability check of the turn from one batch read', async () => {
    // The capability graph reads all capabilities in one statement. That answer also settles the
    // per-capability checks that follow, including the capabilities with no applied decision.
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const graph = serviceWithClock(store, clock)
    const handler = serviceWithClock(store, clock)
    const capabilities = [
      { capabilityId: CAPABILITY, capabilityVersion: '1.0.0' },
      { capabilityId: 'sara.email.read', capabilityVersion: '2.0.0' },
    ]

    await runWithDatabaseTenantContext(turnContext('tenant-turn-batch', 'turn-1'), async () => {
      await graph.getEffectiveRollouts('tenant-turn-batch', capabilities)
      await handler.getEffectiveRollout('tenant-turn-batch', CAPABILITY, '1.0.0')
      await handler.getEffectiveRollout('tenant-turn-batch', 'sara.email.read', '2.0.0')
    })

    expect(state.batchReads).toHaveLength(1)
    expect(state.reads).toHaveLength(0)
  })

  it('asks nothing when the graph is built twice in one turn', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const graph = serviceWithClock(store, clock)
    const capabilities = [{ capabilityId: CAPABILITY, capabilityVersion: '1.0.0' }]

    await runWithDatabaseTenantContext(turnContext('tenant-turn-repeat', 'turn-1'), async () => {
      await graph.getEffectiveRollouts('tenant-turn-repeat', capabilities)
      await graph.getEffectiveRollouts('tenant-turn-repeat', capabilities)
    })

    expect(state.batchReads).toHaveLength(1)
    expect(state.reads).toHaveLength(0)
  })

  it('still misses on a version bump after the batch', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const graph = serviceWithClock(store, clock)
    const handler = serviceWithClock(store, clock)

    await runWithDatabaseTenantContext(turnContext('tenant-turn-bump', 'turn-1'), async () => {
      await graph.getEffectiveRollouts('tenant-turn-bump', [
        { capabilityId: CAPABILITY, capabilityVersion: '1.0.0' },
      ])
      await handler.getEffectiveRollout('tenant-turn-bump', CAPABILITY, '1.1.0')
    })

    expect(state.reads).toEqual([{ capabilityId: CAPABILITY, capabilityVersion: '1.1.0' }])
  })

  it('forgets a shared row when a decision is requested in the same turn', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const graph = serviceWithClock(store, clock)
    const operator = serviceWithClock(store, clock)

    await runWithDatabaseTenantContext(
      turnContext('tenant-turn-invalidate', 'turn-1'),
      async () => {
        await graph.getEffectiveRollouts('tenant-turn-invalidate', [
          { capabilityId: CAPABILITY, capabilityVersion: '1.0.0' },
        ])
        operator.invalidateAppliedDecision('tenant-turn-invalidate', CAPABILITY, '1.0.0')
        await graph.getEffectiveRollout('tenant-turn-invalidate', CAPABILITY, '1.0.0')
      }
    )

    // The invalidated row must not come back from memory. It is answered by a fresh read, which
    // after the first fill is the registry batch again rather than a per-capability statement.
    expect(state.batchReads).toHaveLength(2)
    expect(state.reads).toHaveLength(0)
  })

  it('keeps the instance map outside a turn', async () => {
    // Routes, CLI and tests have no canonical operation. They keep the previous behaviour.
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }

    await serviceWithClock(store, clock).getEffectiveRollout('tenant-cli', CAPABILITY, '1.0.0')
    await serviceWithClock(store, clock).getEffectiveRollout('tenant-cli', CAPABILITY, '1.0.0')

    expect(state.reads).toHaveLength(2)
  })
})

describe('rollout decisions for a chat turn with several tool calls', () => {
  const tenantId = 'tenant-turn-executors'

  it('answers every capability check of a turn with one batch read', async () => {
    // This is the measured shape of the chat path: the executors call assertExecutionAllowed per
    // tool, one capability each, and the turn asks a dozen different capabilities. Every one of
    // them used to be its own SELECT because no batch ever ran on this path.
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await runWithDatabaseTenantContext(turnContext(tenantId, 'turn-1'), async () => {
      await rollout.assertExecutionAllowed(tenantId, 'sara.email_intelligence.signals', '1.0.0')
      await rollout.assertExecutionAllowed(tenantId, 'sara.source_chain.trace', '1.0.0')
      await rollout.assertExecutionAllowed(tenantId, 'memory.firewall', '1.0.0')
      await rollout.assertExecutionAllowed(tenantId, 'case.research', '1.0.0')
      await rollout.assertExecutionAllowed(tenantId, 'toolbroker.brief', '1.0.0')
    })

    expect(state.batchReads).toHaveLength(1)
    expect(state.reads).toHaveLength(0)
  })

  it('refuses a capability disabled mid-turn within the 15 second window', async () => {
    // The turn cache may not stretch the emergency bound: a capability switched off by another
    // process has to be refused at most one window later, even when the turn is still running.
    const { store, state } = swappableStore('default')
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await runWithDatabaseTenantContext(turnContext(tenantId, 'turn-window'), async () => {
      await rollout.assertExecutionAllowed(tenantId, 'sara.email_intelligence.signals', '1.0.0')

      state.stage = 'disabled'
      clock.ms += TOOL_BROKER_ROLLOUT_DECISION_CACHE_TTL_MS + 1_000

      await expect(
        rollout.assertExecutionAllowed(tenantId, 'sara.email_intelligence.signals', '1.0.0')
      ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    })

    expect(state.batchReads).toBe(2)
  })

  it('refreshes the turn with one statement per window, not one per call', async () => {
    // Refreshing after the window must not turn into a read per capability again; the registry
    // batch is what keeps the price at roughly one statement per 15 s inside a long turn.
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await runWithDatabaseTenantContext(turnContext(tenantId, 'turn-window-batch'), async () => {
      await rollout.assertExecutionAllowed(tenantId, 'sara.email_intelligence.signals', '1.0.0')
      clock.ms += TOOL_BROKER_ROLLOUT_DECISION_CACHE_TTL_MS
      await rollout.assertExecutionAllowed(tenantId, 'sara.source_chain.trace', '1.0.0')
      await rollout.assertExecutionAllowed(tenantId, 'memory.firewall', '1.0.0')
      await rollout.assertExecutionAllowed(tenantId, 'case.research', '1.0.0')
    })

    expect(state.batchReads).toHaveLength(2)
    expect(state.reads).toHaveLength(0)
  })

  it('falls back to one read for a capability the registry does not list', async () => {
    const { store, state } = countingStore()
    const clock = { ms: 1_000 }
    const rollout = serviceWithClock(store, clock)

    await runWithDatabaseTenantContext(turnContext(tenantId, 'turn-unknown'), async () => {
      await rollout.getEffectiveRollout(tenantId, 'sara.not.registered', '9.9.9')
      // A second unknown capability must not repeat the registry batch.
      await rollout.getEffectiveRollout(tenantId, 'sara.also.not.registered', '9.9.9')
    })

    expect(state.batchReads).toHaveLength(1)
    expect(state.reads).toHaveLength(2)
  })

  it('reuses one service instance per turn and builds a new one per turn', async () => {
    let first: ToolBrokerRolloutService | null = null
    let second: ToolBrokerRolloutService | null = null
    let nextTurn: ToolBrokerRolloutService | null = null

    await runWithDatabaseTenantContext(turnContext(tenantId, 'turn-instance'), async () => {
      first = ToolBrokerRolloutService.forTurn({} as never)
      second = ToolBrokerRolloutService.forTurn({} as never)
    })
    await runWithDatabaseTenantContext(turnContext(tenantId, 'turn-instance-2'), async () => {
      nextTurn = ToolBrokerRolloutService.forTurn({} as never)
    })
    const outsideTurn = ToolBrokerRolloutService.forTurn({} as never)

    expect(first).toBe(second)
    expect(nextTurn).not.toBe(first)
    expect(ToolBrokerRolloutService.forTurn({} as never)).not.toBe(outsideTurn)
  })
})

describe('parallel rollout reads', () => {
  const tenant = 'tenant-parallel'
  const ref = { capabilityId: CAPABILITY, capabilityVersion: '1.0.0' }

  it('shares the cold registry with graph readers but evaluates each execution role', async () => {
    const { store, state } = swappableStore('shadow')
    const clock = { ms: 1000 }
    const a = serviceWithClock(store, clock)
    const b = serviceWithClock(store, clock)
    await runWithDatabaseTenantContext(turnContext(tenant, 'roles'), async () => {
      const [user, shadow, graph] = await Promise.all([
        a.getEffectiveRollout(tenant, CAPABILITY, '1.0.0'),
        b.getEffectiveRollout(tenant, CAPABILITY, '1.0.0', { executionRole: 'shadow' }),
        b.getEffectiveRollouts(tenant, [ref]),
      ])
      expect(user.execution_allowed).toBe(false)
      expect(shadow.execution_allowed).toBe(true)
      expect(graph[0]?.execution_allowed).toBe(false)
    })
    expect([state.batchReads, state.reads]).toEqual([1, 0])
  })

  it('separates tenant, turn, capability and version on simultaneous misses', async () => {
    const { store, state } = countingStore()
    const rollout = serviceWithClock(store, { ms: 1000 })
    const read = (scope: string, turn: string) =>
      runWithDatabaseTenantContext(turnContext(scope, turn), () =>
        Promise.all([
          rollout.getEffectiveRollout(scope, CAPABILITY, '9.0.0'),
          rollout.getEffectiveRollout(scope, CAPABILITY, '9.0.0'),
          rollout.getEffectiveRollout(scope, CAPABILITY, '9.1.0'),
          rollout.getEffectiveRollout(scope, 'other', '9.0.0'),
        ])
      )
    await Promise.all([read(tenant, 'a'), read(tenant, 'b'), read('other-tenant', 'a')])
    expect(state.batchReads).toHaveLength(3)
    expect(state.reads).toHaveLength(9)
  })

  it.each(['registry', 'single'] as const)('releases a failed %s read', async (kind) => {
    const { store, state } = swappableStore('default')
    const rollout = serviceWithClock(store, { ms: 1000 })
    await runWithDatabaseTenantContext(turnContext(tenant, 'failure-' + kind), async () => {
      if (kind === 'single') await rollout.getEffectiveRollout(tenant, CAPABILITY, '1.0.0')
      const read = () =>
        rollout.getEffectiveRollout(tenant, CAPABILITY, kind === 'single' ? '9.0.0' : '1.0.0')
      state.pause = Promise.reject(new Error('read failed'))
      const outcomes = await Promise.allSettled([read(), read()])
      expect(outcomes.map((result) => result.status)).toEqual(['rejected', 'rejected'])
      state.pause = undefined
      await read()
      expect(kind === 'single' ? state.reads : state.batchReads).toBe(2)
    })
  })

  it('does not restore a revoked single row when its old read finishes last', async () => {
    const { store, state } = swappableStore('default')
    const rollout = serviceWithClock(store, { ms: 1000 })
    await runWithDatabaseTenantContext(turnContext(tenant, 'single-revoke'), async () => {
      const check = () => rollout.assertExecutionAllowed(tenant, CAPABILITY, '1.0.0')
      await check()
      rollout.invalidateAppliedDecision(tenant, CAPABILITY, '1.0.0')
      let release!: () => void
      state.pause = new Promise<void>((resolve) => {
        release = resolve
      })
      const old = check()
      await Promise.resolve()
      expect(state.reads).toBe(1)
      state.stage = 'disabled'
      state.pause = undefined
      rollout.invalidateAppliedDecision(tenant, CAPABILITY, '1.0.0')
      await expect(check()).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
      release()
      await expect(old).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
      await expect(check()).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
      expect([state.batchReads, state.reads]).toEqual([1, 2])
    })
  })

  it.each(['invalidate', 'expire'] as const)(
    'rejects a late registry grant after %s',
    async (action) => {
      const { store, state } = swappableStore('default')
      const clock = { ms: 1000 }
      const rollout = serviceWithClock(store, clock)
      await runWithDatabaseTenantContext(turnContext(tenant, action), async () => {
        let release!: () => void
        state.pause = new Promise<void>((resolve) => {
          release = resolve
        })
        const check = () => rollout.assertExecutionAllowed(tenant, CAPABILITY, '1.0.0')
        const waiting = [check(), check()]
        await Promise.resolve()
        expect(state.batchReads).toBe(1)
        state.stage = 'disabled'
        state.pause = undefined
        if (action === 'invalidate') {
          rollout.invalidateAppliedDecision(tenant, CAPABILITY, '1.0.0')
          await expect(check()).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
        } else {
          clock.ms += 16000
        }
        release()
        await Promise.all(
          waiting.map((result) => expect(result).rejects.toMatchObject({ code: 'TOOL_DISABLED' }))
        )
        await expect(check()).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
        expect(state.batchReads).toBe(2)
      })
    }
  )
})
