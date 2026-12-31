import { describe, expect, it, vi } from 'vitest'

import { runToolBrokerReplayPack, type ToolBrokerReplayExecutor } from './ToolBrokerEvalRunner'

describe('Tool Broker eval runner', () => {
  it('executes all five fixtures with network and persistence disabled', async () => {
    const execute = vi.fn<
      Parameters<ToolBrokerReplayExecutor>,
      ReturnType<ToolBrokerReplayExecutor>
    >(async (fixture, _context) => structuredClone(fixture.baseline))
    const result = await runToolBrokerReplayPack({ execute })

    expect(execute).toHaveBeenCalledTimes(5)
    expect(result).toMatchObject({
      pack_key: 'tool-broker-m0-baseline',
      pack_version: '1.0.0',
      total: 5,
      passed: 5,
      critical_regressions: 0,
    })
    expect(execute.mock.calls[0]?.[1]).toMatchObject({
      execution_role: 'fixture',
      network_access: 'forbidden',
      persistence: 'forbidden',
    })
  })

  it('does not provide a baseline fallback when the executor returns an invalid artifact', async () => {
    await expect(
      runToolBrokerReplayPack({
        execute: async () => ({}) as never,
        fixtureKeys: ['latest-moco-invoices'],
      })
    ).rejects.toThrow()
  })

  it('surfaces a security regression from the executing fixture adapter', async () => {
    const result = await runToolBrokerReplayPack({
      fixtureKeys: ['latest-moco-invoices'],
      execute: async (fixture) => ({
        ...structuredClone(fixture.baseline),
        checks: { ...fixture.baseline.checks, tenant_isolation_preserved: false },
      }),
    })

    expect(result).toMatchObject({ total: 1, passed: 0, critical_regressions: 1 })
  })
})
