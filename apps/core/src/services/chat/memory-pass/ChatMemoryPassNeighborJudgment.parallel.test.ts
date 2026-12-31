import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
// Resolve the Vitest mock before six concurrent dynamic imports can race its initialization.
import '../../../ai-runtime/gateway/AIModelGateway'
import { reviewPredecessors } from './ChatMemoryPassNeighborJudgment'
import { DEFAULT_PROVIDER_CAPACITY } from '../../../ai-runtime/gateway/ProviderCapacityAdmission'

const native = vi.hoisted(() => vi.fn())
vi.mock('../../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class { evaluateNativeIntent = native },
}))

const current = { unitId: 'new', scopeId: 'workspace', renderedSentence: 'TEST publication is allowed.',
  authority: 'user_explicit', observedAt: '2026-12-15T04:20:00+01:00' }
const expected = [
  ['1', 'confirms', 'confirm'],
  ['2', 'independent', 'coexist'],
  ['3', 'contradicts', 'contest'],
  ['4', 'refines', 'coexist'],
  ['5', 'exception_to', 'coexist'],
  ['6', 'uncertain', 'contest'],
] as const
const admitted = expected.map(([unitId]) => ({ ...current, unitId, observedAt: '2026-12-10T11:00:00+01:00' }))
const source = { tenantId: 'tenant', requestedByUserId: 'user', threadId: 'thread',
  runId: 'pass', turnId: 'turn', userMessageId: 'message' }

it.each(['success', 'unknown', 'fatal'])('overlaps six judgments and consumes them in candidate order (%s)', async mode => {
  const checked: string[] = []
  const started: string[] = []
  const events: string[][] = []
  const failure = new Error('judgment failed')
  native.mockImplementation(async ({ runtime_context }) => {
    const id = runtime_context.metadata.other_id
    expect(checked).toContain(id)
    started.push(id)
    // Reject ahead of the first result to exercise immediate rejection handling.
    if (mode === 'fatal' && id === '3') throw failure
    if (mode === 'fatal' && id === '5') throw new Error('discarded')
    await delay(100)
    if (mode === 'unknown' && id === '3')
      throw Object.assign(new Error('delivery unknown'), { code: 'PROVIDER_DELIVERY_UNKNOWN' })
    return { status: 'completed', model: 'test', trace_id: id, answers: {
      relation: { type: 'choice', choice: expected[Number(id) - 1][1], confidence: 1 },
    } }
  })

  async function consume() {
    for await (const { receipt } of reviewPredecessors({
      judge: 'jev', source, original: current.renderedSentence, current, admitted, vectors: new Map(),
      beforeJudge: async other => { checked.push(other.unitId) },
      onUnknownDelivery: other => { events.push([other.unitId, 'unknown']) },
    })) events.push([receipt.other_id, receipt.relation, receipt.action])
  }

  const start = performance.now()
  if (mode === 'fatal') await expect(consume()).rejects.toBe(failure)
  else await consume()
  expect(performance.now() - start).toBeLessThan(300)
  expect(checked).toEqual(expected.map(([id]) => id))
  expect(started).toEqual(checked)
  expect(events).toEqual(mode === 'fatal' ? expected.slice(0, 2)
    : expected.map(row => mode === 'unknown' && row[0] === '3' ? ['3', 'unknown'] : row))
})

it('validates the whole dispatch wave before exposing any candidate to the provider', async () => {
  native.mockReset()
  const check = vi.fn(async (_selected: readonly typeof current[]) => { throw new Error('revoked') })
  const stream = reviewPredecessors({ judge: 'jev', source, original: current.renderedSentence, current,
    admitted, vectors: new Map(), beforeDispatch: check })
  await expect(stream.next()).rejects.toThrow('revoked')
  expect(check).toHaveBeenCalledTimes(1)
  expect(check).toHaveBeenCalledWith(admitted)
  expect(native).not.toHaveBeenCalled()
})

it('rechecks queued pairs when provider capacity becomes available after a revocation', async () => {
  // Keep the first requests in flight until every slot has reached the provider.
  // One immediate response could free a slot while the other imports are still pending.
  let release!: () => void
  const full = new Promise<void>(resolve => { release = resolve })
  native.mockReset().mockImplementation(async () => {
    if (native.mock.calls.length === DEFAULT_PROVIDER_CAPACITY) release()
    await full
    return { status: 'completed', model: 'test', trace_id: 'pair', answers: {
      relation: { type: 'choice', choice: 'independent', confidence: 1 },
    } }
  })
  const check = vi.fn(async (_selected: readonly typeof current[]) => {
    if (check.mock.calls.length > 1) throw new Error('revoked while waiting')
  })
  const stream = reviewPredecessors({ judge: 'jev', source, original: current.renderedSentence, current,
    admitted, vectors: new Map(), beforeDispatch: check })
  await expect(stream.next()).rejects.toThrow('revoked while waiting')
  expect(check.mock.calls[0]?.[0]).toEqual(admitted)
  expect(check.mock.calls[1]?.[0][0]).toEqual(admitted[DEFAULT_PROVIDER_CAPACITY])
  expect(native).toHaveBeenCalledTimes(DEFAULT_PROVIDER_CAPACITY)
})
