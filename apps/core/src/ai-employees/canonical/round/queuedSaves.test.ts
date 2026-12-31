import { beforeEach, expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({ execute: vi.fn(), append: vi.fn(), active: vi.fn() }))
vi.mock('../../../config/database', async original => ({ ...await original<object>(), getDatabase: () => ({}) }))
vi.mock('./operations', () => ({ executeOperation: ports.execute }))
vi.mock('../runtime/stepRecovery', () => ({ appendStepRecord: ports.append }))
import { createQueuedSaves } from './queuedSaves'

const wire = (id: string) => ({ id, name: 'knowledge_remember', arguments: { statement: 'The deadline is Friday.' } })
async function queued() {
  const saves = createQueuedSaves({ run: { tenant_id: 'tenant' }, runId: 'run', sessionId: 'session', assertActive: ports.active } as never,
    { admit: async (call: unknown) => call } as never, () => 0)
  saves.add(await saves.select([wire('one'), wire('two')], undefined))
  return saves
}
beforeEach(() => { ports.execute.mockReset(); ports.append.mockReset(); ports.active.mockReset() })

it('names the waiting saves with the answer and gives each its own step after it', async () => {
  const saves = await queued(), settlement = saves.settlement(4)!
  expect(settlement.callIds).toEqual(['one', 'two'])
  expect(await settlement.drain(2)).toBe(6)
  expect(ports.execute.mock.calls.map(call => [call[2].id, call[4], call[7]])).toEqual([['one', 5, 'after_answer'], ['two', 6, 'after_answer']])
  expect(saves.settlement(6)).toBeUndefined()
})

it('records a save with an open outcome for the user and still makes the next one', async () => {
  ports.execute.mockRejectedValueOnce(new Error('CONNECTION_LOST: details'))
  const saves = await queued()
  await saves.settlement(1)!.drain(1)
  expect(ports.append).toHaveBeenCalledOnce()
  const step = ports.append.mock.calls[0]![0]
  expect(step).toMatchObject({ stepIndex: 2, toolKey: 'knowledge_remember', resultStatus: 'error',
    inputJson: { original_tool_call_id: 'one' }, errorJson: { cause: 'CONNECTION_LOST' } })
  expect(JSON.parse(step.resultJson.tool_result).entries).toEqual([expect.objectContaining({ action: 'unconfirmed', activated: false })])
  expect(ports.execute).toHaveBeenCalledTimes(2)
})

it('ends with the run when its lease is lost', async () => {
  ports.execute.mockRejectedValueOnce(new Error('CONNECTION_LOST'))
  ports.active.mockRejectedValue(new Error('lease lost'))
  const saves = await queued()
  await expect(saves.drain(1)).rejects.toThrow('lease lost')
  expect(ports.append).not.toHaveBeenCalled()
  // The second one was never made. The details of the run say so.
  expect(saves.callIds).toEqual(['two'])
})

it('checks the rule version that requested the save even after a later round accepted new rules', async () => {
  let version = 1
  const mayWrite = vi.fn(async () => true)
  const saves = createQueuedSaves({} as never, { admit: async (call: unknown) => call, mayWrite } as never, () => version)
  saves.add(await saves.select([wire('earlier')], undefined))
  version++
  saves.add(await saves.select([wire('later')], undefined))
  const allowed: boolean[] = []
  ports.execute.mockImplementation(async (_active, broker) => { allowed.push(await broker.mayWrite()) })
  await saves.settlement(3)!.drain(4)
  expect(allowed).toEqual([false, true])
  expect(mayWrite).toHaveBeenCalledTimes(2)
})
