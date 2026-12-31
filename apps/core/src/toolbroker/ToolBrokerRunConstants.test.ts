import { describe, expect, it, vi } from 'vitest'
import { ToolBrokerRunConstants, type ToolBrokerAgentRunFacts } from './ToolBrokerRunConstants'

const scope = { tenantId: 'tenant-1', agentSessionRunId: 'run-1', capabilityGraphSnapshotId: 'pin-1' }
const graph = { reference: { id: 'pin-1' } } as any

describe('loop-owned ToolBrokerRunConstants', () => {
  it('loads a named graph once, separating pins, tenants, runs and loop invocations', async () => {
    const constants = new ToolBrokerRunConstants('tenant-1', 'run-1')
    const load = vi.fn(async () => graph)
    const read = () => constants.pinnedGraph(scope, load)
    const results = await Promise.all([read(), read(), read()])
    expect(results[0]).toBe(results[1])
    await read()
    expect(load).toHaveBeenCalledTimes(1)
    for (const other of [{ ...scope, capabilityGraphSnapshotId: 'pin-2' },
      { ...scope, tenantId: 'tenant-2' }, { ...scope, agentSessionRunId: 'run-2' }]) await constants.pinnedGraph(other, load)
    await new ToolBrokerRunConstants('tenant-1', 'run-1').pinnedGraph(scope, load)
    expect(load).toHaveBeenCalledTimes(5)
    // A return to an earlier pin addresses its own entry, never the replacement pin.
    await read()
    expect(load).toHaveBeenCalledTimes(5)
  })

  it('checks the current graph on every read when none is named', async () => {
    const constants = new ToolBrokerRunConstants('tenant-1', 'run-1')
    const load = vi.fn(async () => graph)
    for (let i = 0; i < 2; i++) await constants.pinnedGraph({ ...scope, capabilityGraphSnapshotId: null }, load)
    expect(load).toHaveBeenCalledTimes(2)
    // Reads of the same turn still belong together.
    expect(constants.matches({ ...scope, capabilityGraphSnapshotId: null })).toBe(true)
  })

  it('evicts failed and missing loads so a later legitimate operation can load again', async () => {
    const constants = new ToolBrokerRunConstants('tenant-1', 'run-1')
    const load = vi.fn().mockRejectedValueOnce(new Error('graph unavailable')).mockResolvedValueOnce(null).mockResolvedValue(graph)
    const read = () => constants.pinnedGraph(scope, load)
    const failed = await Promise.allSettled([read(), read()])
    expect(failed.map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(await read()).toBeFalsy()
    expect(await read()).toBeTruthy()
    expect(await read()).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('hands over the row of its own run only, with what the owner changed since', () => {
    const run = { id: 'run-1', tool_scope_hash: 'before' } as ToolBrokerAgentRunFacts
    const constants = new ToolBrokerRunConstants('tenant-1', 'run-1', run)
    run.tool_scope_hash = 'after'
    expect(constants.factsOf('tenant-1', 'run-1')).toMatchObject({ tool_scope_hash: 'after' })
    expect(constants.factsOf('tenant-2', 'run-1')).toBeUndefined()
    expect(constants.factsOf('tenant-1', 'run-2')).toBeUndefined()
    expect(new ToolBrokerRunConstants('tenant-1', 'run-1').factsOf('tenant-1', 'run-1')).toBeUndefined()
  })
})
