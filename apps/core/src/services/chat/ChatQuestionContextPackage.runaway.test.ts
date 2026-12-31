import { describe, expect, it, vi } from 'vitest'
import { buildChatQuestionContextPackage } from './ChatQuestionContextPackage'
import { chatPreparationGuard, ChatPreparationJudgmentsStopped } from './ChatTurnSnapshot'

const read = vi.fn()
const evaluateNativeIntent = vi.fn()
vi.mock('../read-adapters/KnowledgeAtomicReadGateway', () => ({ KnowledgeAtomicReadGateway: class { readQuestionPage = read } }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = evaluateNativeIntent } }))
vi.mock('../../ai-runtime/workloads', () => ({ getAIWorkloadDefinition: () => ({ runtime_key: 'test', key: 'chat.tool_intent_normalizer' }) }))
vi.mock('../../config/env', () => ({ env: { CHAT_CONTEXT_RELEVANCE_THRESHOLD: 0.3 } }))
vi.mock('../../ai-employees/canonical/runtime/serverEnvelopeNeutralization', () => ({
  neutralizeServerEnvelopes: (text: string) => ({ text }),
}))

// loop-3d888da0, 2026-12-16 07:42:41..07:48:12 Vienna. The 524 captured
// request pages had 50 positions each. Preserve the recorded hit positions
// (unrelated < .5 and needed + .5 * helpful >= .30) without storing any
// tenant text or IDs. The last request never received an answer.
const hits: number[][] = [
  [1, 2, 3, 4, 5, 6, 8, 9, 12, 15, 16, 17, 22, 23, 24, 25, 26, 27, 29, 30, 31, 38, 43, 47, 48],
  [7, 8, 19, 21, 22, 42, 48], [1, 5, 12, 13, 18, 23, 26, 29, 30], [], [24, 30, 36, 49], [3], [1, 15, 46], [26], [],
  [28], [], [2], [], [], [], [], [], [], [], [], [], [40], [], [], [], [], [], [], [], [], [], [],
  [27, 28, 29, 30, 31, 32, 34, 35, 36, 37, 40, 46, 48],
  [1, 2, 3, 4, 9, 11, 13, 14, 17, 21, 23, 24, 26, 28, 29, 31, 32, 38, 39],
  [3, 4, 5, 6, 7, 10, 12, 13, 17, 18, 19, 21, 25, 26, 28, 32, 33, 35, 36, 39, 41, 44, 45, 47, 48, 50],
  [1, 2, 3, 4, 6, 7, 8, 10, 11, 12, 15, 16, 17, 19, 23, 28, 29, 32, 33, 37, 38, 41, 43, 44, 49],
  [2, 3, 4, 5, 6, 8, 12, 14, 15, 21, 28, 30, 37, 38, 44], [4, 5, 6, 18, 19, 28, 30, 32, 36, 37, 38, 42, 49, 50],
  [1, 2, 3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16, 18, 19, 20, 21, 22, 23, 27, 32, 33, 36, 37, 41, 46],
  [3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 23, 24, 30, 33, 37, 38, 40, 41, 44, 45, 47, 48, 49],
  [1, 2, 3, 5, 6, 7, 11, 12, 13, 14, 16, 17, 18, 21, 27, 28, 30, 31, 33, 36, 38, 39, 40, 42, 45, 49],
  [1, 2, 3, 4, 5, 7, 8, 9, 10, 12, 13, 14, 16, 17, 18, 19, 21, 22, 25, 26, 27, 29, 32, 33, 34, 35, 37, 40, 41, 43, 44, 45, 46, 49],
  [1, 2, 3, 4, 5, 7, 9, 12, 14, 15, 17, 21, 24, 26, 27, 28, 29, 30, 32, 33, 34, 35, 36, 37, 38, 39, 42, 48, 50],
  [1, 2, 3, 5, 6, 7, 13, 14, 17, 24, 26, 27, 28, 34, 38, 39, 41, 42, 43],
  [1, 3, 5, 7, 8, 9, 11, 16, 17, 20, 23, 27, 28, 31, 32, 34, 35, 36, 37, 38, 39, 42, 44, 47, 48],
  [1, 2, 3, 6, 7, 11, 22, 23, 33, 34, 40, 43, 46, 47, 49],
  [1, 2, 5, 6, 14, 18, 20, 25, 26, 28, 31, 34, 35, 37, 39, 40, 41, 42, 44, 45, 49, 50],
  [2, 3, 4, 12, 15, 22, 26, 27, 30, 38, 39, 40, 41, 46, 47],
  [1, 4, 5, 8, 10, 11, 15, 16, 19, 21, 24, 27, 31, 33, 37, 41, 42, 44, 45, 47, 48, 49],
  [1, 2, 4, 7, 9, 10, 18, 21, 29, 31, 32, 38, 40, 44],
  [3, 6, 7, 9, 11, 12, 16, 18, 21, 26, 29, 38, 40, 41, 42, 43, 46, 48, 49],
  [2, 10, 12, 18, 20, 25, 27, 32, 36, 38, 40], [5, 6, 9, 10, 15, 27, 30, 32],
  [2, 3, 12, 16, 20, 26, 27, 36, 40, 41, 45, 47, 48, 50], [1, 2, 5, 13, 14, 19, 21, 26, 30, 44, 46, 48, 49],
  [7, 10, 12, 13, 14, 19, 23, 44, 47, 48], [1, 4, 5, 15, 27, 36, 47], [19, 26, 48],
  [1, 4, 9, 20, 21, 24, 26, 33, 35, 42, 44, 47, 49],
  [2, 3, 6, 7, 10, 11, 12, 14, 17, 20, 22, 25, 27, 30, 31, 33, 39, 48],
  [1, 2, 7, 8, 11, 12, 17, 19, 35, 38, 44, 46, 47, 50], [5, 7, 10], [7, 17, 20, 22, 24, 41, 43, 45, 46, 49],
  [8, 11, 14, 15, 16, 28, 46], [1, 2, 4, 13, 16, 22, 29, 33, 34, 44], [1, 18, 24, 25, 29, 48],
  [19, 31, 36, 41, 42, 43, 47, 50], [], [1, 4, 29, 39, 42, 44], [2, 17, 23, 33, 37, 38, 40],
  [1, 16, 23, 28, 30, 31, 32, 33, 34, 38, 50], [1, 3, 4, 5, 7, 9, 11, 12, 16, 17, 22, 29, 32, 38],
  [1, 7, 21, 23, 30, 44], [1, 13, 14, 15, 19, 22, 25, 29, 30, 50], [1, 3, 34, 35, 41, 44, 50],
  [4, 5, 6, 9, 10, 11, 19, 21, 22, 27, 29, 31, 38, 45],
  [1, 2, 3, 4, 8, 9, 10, 12, 14, 16, 18, 19, 21, 23, 27, 28, 31, 36, 37, 41, 47, 48, 49],
  [11, 18, 31, 41, 42, 44, 46, 47, 48], [3, 6, 12, 13, 15, 22, 25, 32, 40, 42, 46, 49],
  [2, 3, 4, 11, 12, 14, 20, 28, 29, 34, 41, 42, 49, 50], [2, 5, 6, 10, 25, 38, 50], [3, 4, 15, 33, 46],
  [9, 39, 48, 50], [2, 5, 7, 18, 20, 23, 48], [1, 2, 3, 5, 13, 15, 21, 22, 25, 36, 40],
  [2, 3, 4, 5, 6, 21, 23, 31, 43], [2, 3, 6, 12, 15, 18, 23, 27, 47, 50],
  [1, 5, 25, 27, 29, 31, 33, 37, 39, 44, 49, 50], [2, 25], [], [2, 22, 26], [1, 3, 6, 7, 11, 19, 24, 27, 30],
  [1, 2, 4, 11, 13, 19, 23, 24, 27, 29, 30, 35, 36, 39, 44, 45], [3, 11, 15, 17, 18, 25, 28, 32, 36, 38, 47],
  [3, 5, 6, 7, 8, 12, 13, 24, 28, 44, 49], [1, 2, 15, 16, 21, 24], [2, 18, 45], [1, 28, 40, 44],
  [1, 2, 4, 5, 6, 7, 9, 11, 14, 18, 19, 25, 35, 38, 40, 44, 45, 47], [1, 2, 5, 6, 10, 13, 31, 34, 37, 41, 47],
  [1, 3, 5, 9, 13, 16, 20, 23, 24, 25, 28, 37], [1, 7, 12, 13, 14, 22, 25, 27, 28, 29, 33, 43],
  [4, 6, 11, 14, 18, 21, 24, 27, 28, 29, 31, 36, 37, 49],
  [1, 2, 4, 6, 11, 12, 20, 23, 29, 30, 36, 38, 40, 46, 49, 50], [2, 6, 23],
  [2, 3, 4, 9, 12, 15, 16, 20, 25, 33, 35, 38, 40, 47, 48], [2, 16, 28, 31, 33, 43], [1, 3, 15, 26, 33, 36, 39],
  [1, 15, 20, 23, 43], [4, 41], [], [1, 4, 23, 50], [], [39], [14, 27], [2, 23, 25, 35, 36], [19, 22, 32], [48],
  [35], [4, 10], [3, 16, 19, 28, 42], [18], [36], [14, 48], [], [], [47], [50], [2, 44], [7], [], [], [1, 6, 29],
  [], [44], [46], [1, 45], [1, 2, 4, 6, 10, 14, 34, 43, 46], [], [7], [14], [], [], [2, 20, 46], [], [], [], [],
  [8, 24, 40], [40, 41, 45, 49], [11, 44], [], [], [], [1, 19], [1], [29], [], [], [4], [2], [], [3, 18], [], [],
  [], [], [], [45], [], [], [], [], [], [], [19, 21, 23], [], [10], [], [5, 8, 34, 39], [], [], [],
  [8, 24, 26, 27, 38], [], [18], [3, 10, 37], [41], [], [1], [], [1, 4, 13, 21, 27, 38, 40], [], [], [], [], [], [],
  [26, 29, 31, 36], [41], [9, 14, 17, 42], [], [], [], [1, 5], [], [], [3, 44], [25], [24], [], [2, 14, 23, 35], [],
  [18], [], [], [], [], [37], [], [], [], [1], [1, 41], [], [], [5], [1], [], [], [], [], [], [1], [], [3], [],
  [24], [37, 43], [2, 20], [], [1, 31, 38, 43, 44, 45], [], [], [3, 41], [], [], [], [13], [], [], [1, 35],
  [1, 9, 17, 22, 24, 31, 33, 34, 35, 36, 41, 42], [36, 45], [7], [], [], [], [], [1], [37], [], [], [], [2, 17], [],
  [], [], [], [], [], [], [], [], [], [], [], [1, 19, 21, 38], [], [], [27], [], [], [], [2], [1, 18, 29], [], [],
  [1, 7, 43], [1], [], [], [], [2], [7], [2], [], [], [], [1], [19], [], [1, 11, 19, 44], [], [], [], [], [], [],
  [], [], [], [], [], [], [40], [], [], [1, 14], [], [], [], [], [], [], [], [3], [1, 13, 43], [21], [], [45], [],
  [], [7, 15], [], [1, 11, 24], [], [], [], [], [], [], [], [], [], [], [], [7], [4], [], [], [], [], [], [28], [],
  [], [25], [], [11, 34], [1, 3, 41, 49], [], [], [], [], [], [1], [10], [1, 49], [], [43], [], [24], [], [], [],
  [1, 13], [], [25, 28], [], [6, 49], [1, 4, 15], [], [], [], [], [], [], [1, 20], [], [], [10], [2], [19, 28, 42],
  [], [], [1], [], [], [35, 45], [19, 27, 28, 34, 44, 45], [31], [], [], [1, 8, 14, 25, 36, 37],
  [9, 24, 36, 46, 50], [], [], [], [47], [], [], [], [], [], [], [], [], [], [], [], [],
  [5, 6, 7, 11, 15, 20, 21, 23, 24, 26, 38], [], [3, 41], [36], [3, 6], [49],
  [4, 5, 10, 12, 22, 26, 27, 28, 33, 34, 48, 49, 50], [4, 32], [1, 2, 3, 4, 7, 8, 9, 11, 19],
  [3, 7, 33, 36, 38, 45, 47], [5, 6], [27, 29], [], [], [23], [], [], [], [], [], [], [], [], [], [], [], [], [],
  [8, 29, 41], [], [], [], [24], [], [], [1, 19, 20, 21, 22, 37, 41, 45], [27, 40], [], [], [6, 36, 42, 50], [], [],
  [], [], [], [], [], [], [14, 18, 27, 40, 43], [], [], [], [24], [7, 41], [], [6], [], [], [], [], [], [], [], [],
  [], [], [], [], [], [29], [31], [8, 30, 43, 47], [], [], [], [], [], [], [], [],
  [4, 6, 7, 11, 13, 23, 24, 25, 26, 28, 30, 35, 38, 44, 45], [], [4, 31, 45], [], [], [], [], [], [], [], [], [],
  [], [50], [], [], [], [], [], [], [],
]
const id = (position: number) => String(position).padStart(5, '0')
const workload = 'chat.tool_intent_normalizer'

function replay(skipStop: boolean, stopAt?: number) {
  const stopped = new Error('cancelled')
  const cancel = vi.fn(async () => {})
  const guard = chatPreparationGuard(cancel)
  const manual = new AbortController()
  const signal = AbortSignal.any([manual.signal, guard.signal])
  const pages: number[] = []
  const loads: number[] = []
  function load(offset: number): unknown {
    loads.push(offset)
    return { revision: 'recorded', omittedCount: 0, requiredRecords: [],
      rankedWindow: { offset, total: 524 * 50, searched: 524 * 50, withoutVector: 0 },
      records: Array.from({ length: 50 }, (_, index) => ({
        ref: 'atomic_unit:' + id(offset + index + 1), label_key: 'person.fact', unit_type: 'fact',
        value: 'Replay ' + id(offset + index + 1),
      })), nextRankedPage: async () => load(offset + 50) }
  }
  read.mockResolvedValueOnce(load(0))
  evaluateNativeIntent.mockImplementation(({ runtime_context, state }) =>
    guard(runtime_context.metadata.workload, signal, async (current, started) => {
      const page = pages.length
      pages.push(page + 1)
      started?.()
      if (pages.length === stopAt) manual.abort(stopped)
      current.throwIfAborted()
      const entries = Object.entries(state.entries)
      expect(entries).toHaveLength(50)
      const answers = Object.fromEntries(entries.map(([key, text], index) => {
        expect(String(text).endsWith('Replay ' + id(page * 50 + index + 1))).toBe(true)
        const hit = hits[page]!.includes(index + 1)
        return [key, { type: 'choice', probabilities: hit
          ? { needed: 0.2, helpful: 0.4, unrelated: 0.4 } : { needed: 0, helpful: 0, unrelated: 1 } }]
      }))
      return { status: 'completed', answers }
    }))
  const result = buildChatQuestionContextPackage({} as never, {
    tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
    turnId: 'turn', receiver: 'test', question: 'Replay', testSkipEmptyPageStop: skipStop, signal,
  })
  return { result, pages, cancel, stopped, guard, loads }
}

describe('loop-3d888da0', () => {
  it('keeps the recorded prefix selection through the first empty page and accounts for the rest', async () => {
    const { result, pages, cancel, loads } = replay(false)
    const { dynamic, judged } = await result
    expect(pages).toEqual([1, 2, 3, 4])
    expect(loads).toEqual([0, 50, 100, 150])
    expect(dynamic.remaining).toBe(26159)
    expect(judged).toBe(200)
    expect(dynamic.selected).toEqual(hits.slice(0, 4).flatMap((page, i) => page.map(n => id(i * 50 + n))))
    expect(dynamic.selected).toHaveLength(41)
    expect(dynamic.markdown).toContain('26000 candidates not judged')
    expect(dynamic.markdown).toContain('workspace_read(domain=knowledge, read_mode=search')
    expect(cancel).not.toHaveBeenCalled()
  })

  it('at 61 stops only the judgments: no cancellation, the package states the unjudged count and read route', async () => {
    const { result, pages, cancel } = replay(true)
    const { dynamic, judged } = await result
    expect(pages).toHaveLength(60)
    expect(judged).toBe(3000)
    expect(cancel.mock.calls).toEqual([[workload, 61]])
    expect(dynamic.markdown).toContain('23200 candidates were NOT judged')
    expect(dynamic.markdown).toContain('workspace_read(domain=knowledge, read_mode=search')
  })

  it('counts workloads separately and stops only the workload that reaches 61', async () => {
    const report = vi.fn(async () => {})
    const guard = chatPreparationGuard(report)
    const call = async () => 'ok'
    for (let i = 0; i < 60; i++) {
      await guard(workload, undefined, call)
      await guard('chat.utility', undefined, call)
    }
    expect(report).not.toHaveBeenCalled()
    await expect(guard(workload, undefined, call)).rejects.toBeInstanceOf(ChatPreparationJudgmentsStopped)
    await expect(guard(workload, undefined, call)).rejects.toBeInstanceOf(ChatPreparationJudgmentsStopped)
    expect(report.mock.calls).toEqual([[workload, 61]])
    expect(guard.signal.aborted).toBe(false)
  })

  it('does not request another page after a manual stop', async () => {
    const { result, pages, stopped, cancel, loads } = replay(false, 2)
    await expect(result).rejects.toBe(stopped)
    expect(pages).toEqual([1, 2])
    expect(loads).toEqual([0, 50])
    expect(cancel).not.toHaveBeenCalled()
  })
})
