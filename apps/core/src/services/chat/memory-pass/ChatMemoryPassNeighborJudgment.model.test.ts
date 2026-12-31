import { beforeEach, expect, it, vi } from 'vitest'
import { discoverRuleProperties } from './ChatMemoryPassNeighborJudgment'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), resolve: vi.fn() }))
vi.mock('../../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { generate = mocks.generate } }))
vi.mock('../../../ai-runtime/profiles', () => ({ runtimeProfileResolver: { resolve: mocks.resolve } }))

const source = { tenantId: 't', requestedByUserId: 'u', threadId: 'th', runId: 'r', turnId: 'tu', userMessageId: 'm' }
const set = { profile: { model: 'chosen-model' }, capability: { provider: 'deepseek' } }
const answer = { provider: 'deepseek', model: 'chosen-model', stop_reason: 'final', final_text: '{"considered":1,"review":[]}' }
const discover = () => discoverRuleProperties(source, { statement: 'S', titles: ['T'] })
beforeEach(() => { mocks.resolve.mockResolvedValue(set); mocks.generate.mockResolvedValue(answer) })

it('compares rules on the model set for the small chat helpers, whichever provider serves it', async () => {
  expect(await discover()).toEqual({ considered: 1, review: [] })
  expect(mocks.resolve).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't', userId: 'u', runtimeKey: 'chat.utility' }))
  expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ workload: 'chat.utility', resolved_profile: set }))
})

it('takes no answer from a fallback model and no cut answer', async () => {
  for (const other of [{ model: 'fallback-model' }, { provider: 'qwen' }, { stop_reason: 'length' }]) {
    mocks.generate.mockResolvedValueOnce({ ...answer, ...other })
    await expect(discover()).rejects.toThrow('RULE_DISCOVERY_INCOMPLETE')
  }
})
