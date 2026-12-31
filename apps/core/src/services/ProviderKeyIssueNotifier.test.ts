import { beforeEach, describe, expect, it, vi } from 'vitest'

const notifyProviderKeyIssue = vi.fn(async (_input: any) => 1)
vi.mock('./NotificationService', () => ({
  notificationService: { notifyProviderKeyIssue: (input: any) => notifyProviderKeyIssue(input) },
}))

import { AccountedProviderCallError } from '../ai-runtime/usage/ProviderAttemptAccounting'
import { ProviderStreamInterruptedError } from '../ai-runtime/gateway/types'
import { classifyProviderFailure, providerOutageDedupeKey } from '../ai-runtime/usage/providerKeyIssue'
import {
  notifyProviderKeyIssueFromFailure,
  providerBudgetIssueDedupeKey,
} from './ProviderKeyIssueNotifier'

const base = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  actorUserId: '00000000-0000-4000-8000-000000000002',
  provider: 'google',
  model: 'gemini-3.8-flash',
  credentialId: '00000000-0000-4000-8000-000000000003',
  workload: 'voice_input.transcription',
}
const at = () => new Date('2026-10-08T15:44:00Z')

describe('a model on the operator’s own server', () => {
  beforeEach(() => { notifyProviderKeyIssue.mockClear() })
  const local = { ...base, provider: 'openai', model: 'qwen3:8b', workload: 'chat.memory_pass', localModel: {} }
  const refused = (message: string, status = 400) => new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'refused', status, { message })
  const texts = () => {
    const input = notifyProviderKeyIssue.mock.calls.at(-1)![0]
    return { ...input, de: input.text({ language: 'de', timeZone: 'UTC' }), en: input.text({ language: 'en', timeZone: 'UTC' }) }
  }

  it.each([
    [400, 'registry/qwen3:8b does not support tools', 'tools', 'qwen3:8b cannot call tools'],
    [400, "This model's maximum context length is 4096 tokens. However, your messages resulted in 9210 tokens.", 'context', 'too long for qwen3:8b'],
    [400, 'this model is missing data required for image input', 'images', 'qwen3:8b cannot read images'],
    [400, "'response_format.type' must be 'json_schema' or 'text'", 'format', 'qwen3:8b does not answer in the required format'],
    [400, 'secret words of a private mail', 'refused', 'qwen3:8b refused'],
    // The status decides. These words would point somewhere else.
    [401, 'invalid api key for tool access', 'no_access', 'your model server refuses access'],
    [403, 'images are not supported for you', 'no_access', 'your model server refuses access'],
    [404, 'model "qwen3:8b" not found, try pulling it first', 'not_found', 'qwen3:8b not found'],
    [429, 'too many tokens, daily quota exceeded', 'busy', 'your model server is overloaded'],
    [500, 'llama runner process has terminated: error loading vision model', 'server_error', 'error on your model server'],
    [400, 'the tool shop image in this mail is unreadable', 'refused', 'qwen3:8b refused'],
  ])('HTTP %s "%s" is reported as %s', async (status, message, problem, sentence) => {
    await notifyProviderKeyIssueFromFailure({ ...local, error: refused(message, status) }, at)
    expect(notifyProviderKeyIssue).toHaveBeenCalledOnce()
    const { metadata, de, en } = texts()
    expect(metadata).toMatchObject({ local_model: true, local_problem: problem })
    expect(en.title).toBe(`Notes from the chat: ${sentence}`)
    expect(en.body).toContain('no other provider got the text')
    expect(de.title).toMatch(/^Notizen aus dem Chat: /)
    expect(JSON.stringify([de, en])).not.toMatch(/OpenAI|secret words|daily quota|llama runner|key rejected/)
  })

  it('names the place the text went to, also when that is a server of the operator', async () => {
    const error = refused('x', 500)
    const say = async (fallback: Record<string, unknown>) => {
      await notifyProviderKeyIssueFromFailure({ ...local, error, localModel: { fallback: {
        model: 'big', provider: 'openai', answered: true, delivered: 'yes', ...fallback } as never } }, at)
      return texts().en
    }
    expect((await say({ endpoint: 'local' })).title).toBe('Notes from the chat: big took over')
    expect((await say({ endpoint: 'local' })).body).toContain('went to your own model server')
    expect((await say({ endpoint: 'custom', host: 'llm.example.test' })).title).toBe('Notes from the chat: the text went to llm.example.test')
    expect((await say({})).title).toBe('Notes from the chat: the text went to OpenAI')
    expect((await say({ answered: false, delivered: 'maybe' })).body).toContain('Whether the text arrived there is not certain. The step is not done.')
  })

  it('leaves to the chat what the chat says itself', async () => {
    const chat = { ...local, workload: 'canonical_agent.chat' }
    await notifyProviderKeyIssueFromFailure({ ...chat, error: refused('does not support tools') }, at)
    await notifyProviderKeyIssueFromFailure({ ...chat, error: refused('x', 500), localModel: { fallback: {
      model: 'deepseek-v4-pro', provider: 'deepseek', answered: true, delivered: 'yes' } } }, at)
    expect(notifyProviderKeyIssue).not.toHaveBeenCalled()
  })

  it('never tells the chat that a server without a key rejected the key', () => {
    for (const status of [401, 402, 403]) expect(classifyProviderFailure(refused('no', status), 'local model')).toEqual({ provider: 'Local model', reason: 'request_rejected' })
    expect(classifyProviderFailure(refused('daily quota', 429), 'local model')).toEqual({ provider: 'Local model', reason: 'rate_limit' })
    expect(classifyProviderFailure(refused('no', 401), 'openai')).toEqual({ provider: 'OpenAI', reason: 'credentials' })
  })
})

describe('notifyProviderKeyIssueFromFailure', () => {
  beforeEach(() => notifyProviderKeyIssue.mockClear())

  it('raises one deduplicated notification for an exhausted quota', async () => {
    const error = new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'failed', 429, {
      errorStatus: 'RESOURCE_EXHAUSTED',
      message:
        'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash\nPlease retry in 8h17m0s',
    })
    await notifyProviderKeyIssueFromFailure({ ...base, error }, at)
    expect(notifyProviderKeyIssue).toHaveBeenCalledTimes(1)
    const input = notifyProviderKeyIssue.mock.calls[0]![0]
    expect(input.dedupeKey).toBe(
      providerOutageDedupeKey('google', at())
    )
    expect(input.metadata).toMatchObject({
      reason: 'PROVIDER_QUOTA_EXHAUSTED',
      quota_limit: 20,
      quota_free_tier: true,
      available_again_at: '2026-10-09T00:01:00.000Z',
    })
    expect(input.text({ language: 'de', timeZone: 'Europe/Vienna' }).body).toContain(
      'Wieder verfügbar ab 02:01.'
    )
  })

  it('reads an unread provider response carried by any workload', async () => {
    const error = Object.assign(new Error('Provider request failed with HTTP 429.'), {
      httpStatus: 429,
      response: new Response(
        JSON.stringify({
          error: { message: 'You exceeded your quota', code: 'insufficient_quota' },
        }),
        { status: 429 }
      ),
    })
    await notifyProviderKeyIssueFromFailure(
      { ...base, provider: 'openai', model: 'gpt-x', workload: 'chat', error },
      at
    )
    expect(notifyProviderKeyIssue.mock.calls[0]![0].metadata).toMatchObject({
      provider: 'openai',
      reason: 'PROVIDER_QUOTA_EXHAUSTED',
    })
  })

  it('stays silent for input failures and ordinary errors', async () => {
    for (const error of [
      new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'bad', 400, { message: 'bad audio' }),
      new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'bad', 403, { errorStatus: 'data_inspection_failed' }),
      new Error('socket hang up'),
    ]) {
      await notifyProviderKeyIssueFromFailure({ ...base, error }, at)
    }
    expect(notifyProviderKeyIssue).not.toHaveBeenCalled()
  })

  it('reports Qwen Arrearage as billing through the existing notification owner', async () => {
    const error = new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'rejected', 400, { errorStatus: 'Arrearage' })
    await notifyProviderKeyIssueFromFailure({ ...base, provider: 'qwen', model: 'qwen3.8-flash', error }, at)
    expect(notifyProviderKeyIssue).toHaveBeenCalledOnce()
    expect(notifyProviderKeyIssue.mock.calls[0][0].metadata).toMatchObject({
      provider: 'qwen', reason: 'PROVIDER_BILLING_REQUIRED', provider_status: 400,
    })
  })

  it('announces an empty provider completion through the existing outage notification', async () => {
    const error = new AccountedProviderCallError('PROVIDER_EMPTY_COMPLETION', 'No answer')
    await notifyProviderKeyIssueFromFailure({ ...base, provider: 'qwen', error }, at)
    expect(notifyProviderKeyIssue).toHaveBeenCalledOnce()
    expect(notifyProviderKeyIssue.mock.calls[0][0].metadata).toMatchObject({ reason: 'unavailable' })
  })

  it('announces typed stream loss even when EOF carries no socket code', async () => {
    await notifyProviderKeyIssueFromFailure({ ...base, provider: 'deepseek',
      error: new ProviderStreamInterruptedError(new Error('EOF')) }, at)
    expect(notifyProviderKeyIssue).toHaveBeenCalledOnce()
    expect(notifyProviderKeyIssue.mock.calls[0][0].metadata).toMatchObject({ reason: 'connection' })
  })

  it('keeps an optional Jev connection fallback out of the Owner bell', async () => {
    const error = Object.assign(new Error('Provider request did not produce an observable response.'), {
      code: 'PROVIDER_DELIVERY_UNKNOWN', cause: new TypeError('fetch failed'),
    })
    await notifyProviderKeyIssueFromFailure({
      ...base, provider: 'typesafe', model: 'jev-latest', workload: 'chat.tool_intent_normalizer', error,
    }, at)
    expect(notifyProviderKeyIssue).not.toHaveBeenCalled()
  })

  it.each([
    ['chat.tool_intent_normalizer'],
    ['chat.memory_write_judgment'],
  ])('keeps transient optional Jev failures quiet for %s while preserving its MAIN counterpart', async workload => {
    for (const [error, reason] of [
      [new AccountedProviderCallError('PROVIDER_TIMEOUT', 'timed out'), 'timeout'],
      [new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'unavailable', 503), 'unavailable'],
      [new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'limited', 429), 'rate_limit'],
    ] as const) {
      await notifyProviderKeyIssueFromFailure({
        ...base, provider: 'typesafe', model: 'jev-latest', workload, error,
      }, at)
      expect(notifyProviderKeyIssue).not.toHaveBeenCalled()
      await notifyProviderKeyIssueFromFailure({
        ...base, provider: 'typesafe', model: 'jev-latest', workload: 'chat.primary', error,
      }, at)
      expect(notifyProviderKeyIssue).toHaveBeenCalledTimes(1)
      expect(notifyProviderKeyIssue.mock.calls[0]![0].metadata).toMatchObject({ workload: 'chat.primary', reason })
      vi.clearAllMocks()
    }
  })

  it.each([
    ['typesafe', 'chat.primary'],
    ['typesafe', 'lagebild.hint_judgment'],
    ['openai', 'chat.tool_intent_normalizer'],
  ])('still notifies a connection failure for %s / %s', async (provider, workload) => {
    await notifyProviderKeyIssueFromFailure({
      ...base, provider, workload, error: new TypeError('fetch failed'),
    }, at)
    expect(notifyProviderKeyIssue).toHaveBeenCalledTimes(1)
    expect(notifyProviderKeyIssue.mock.calls[0]![0].metadata).toMatchObject({ provider, workload, reason: 'connection' })
  })

  it('still raises a Jev billing notification for the memory judgment workload', async () => {
    const error = new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'billing required', 402)
    await notifyProviderKeyIssueFromFailure({
      ...base, provider: 'typesafe', model: 'jev-latest', workload: 'chat.memory_write_judgment', error,
    }, at)
    expect(notifyProviderKeyIssue).toHaveBeenCalledTimes(1)
    expect(notifyProviderKeyIssue.mock.calls[0]![0].metadata).toMatchObject({
      provider: 'typesafe', workload: 'chat.memory_write_judgment', reason: 'PROVIDER_BILLING_REQUIRED',
    })
  })

  it.each([
    [new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'key rejected', 401), 'PROVIDER_CREDENTIAL_INVALID'],
    [new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'billing required', 402), 'PROVIDER_BILLING_REQUIRED'],
    [new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'quota exhausted', 429, { errorStatus: 'INSUFFICIENT_QUOTA' }), 'PROVIDER_QUOTA_EXHAUSTED'],
    [{ code: 'AI_BUDGET_EXCEEDED' }, 'budget_exhausted'],
    [{ code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED' }, 'budget_unavailable'],
  ])('preserves optional Jev notification for %s (%s)', async (error, reason) => {
    await notifyProviderKeyIssueFromFailure({
      ...base, provider: 'typesafe', model: 'jev-latest', workload: 'chat.tool_intent_normalizer', error,
    }, at)
    expect(notifyProviderKeyIssue).toHaveBeenCalledTimes(1)
    expect(notifyProviderKeyIssue.mock.calls[0]![0].metadata).toMatchObject({
      provider: 'typesafe', workload: 'chat.tool_intent_normalizer', reason,
    })
  })

  it.each([
    [
      'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
      'budget_unavailable',
      'KI-Budget nicht verfügbar',
      'kein nutzbares KI-Budget',
    ],
    [
      'AI_BUDGET_EXCEEDED',
      'budget_exhausted',
      'KI-Budget erreicht',
      'KI-Budget des Arbeitsbereichs für diese Anfrage nicht ausreicht',
    ],
  ] as const)(
    'raises a workspace-budget notification for %s',
    async (code, reason, title, body) => {
      await notifyProviderKeyIssueFromFailure(
        { ...base, provider: 'deepseek', error: { code } },
        at
      )

      const input = notifyProviderKeyIssue.mock.calls[0]![0]
      expect(input).toMatchObject({
        credentialId: null,
        presentation: 'tenant_budget_issue',
        dedupeKey: providerBudgetIssueDedupeKey(reason, at()),
        metadata: { reason },
      })
      expect(input.text({ language: 'de', timeZone: 'Europe/Vienna' })).toMatchObject({
        title,
        body: expect.stringContaining(body),
      })
    }
  )
})

it('shares one provider/window key across overload, timeout, rate limits, keys and models', async () => {
  notifyProviderKeyIssue.mockClear()
  for (const error of [
    new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'raw sk-secret https://private.invalid', 503),
    new AccountedProviderCallError('PROVIDER_TIMEOUT', 'raw sk-secret'),
    new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'limited', 429),
    new AccountedProviderCallError('PROVIDER_HTTP_ERROR', 'key', 401),
  ]) {
    await notifyProviderKeyIssueFromFailure({ ...base, provider: 'deepseek', model: String((error as any).httpStatus ?? 'timeout'), error }, at)
  }
  const calls = notifyProviderKeyIssue.mock.calls.map(([input]) => input)
  expect(new Set(calls.map(input => input.dedupeKey))).toEqual(new Set([providerOutageDedupeKey('deepseek', at())]))
  for (const input of calls) {
    for (const language of ['de', 'en']) {
      const copy = JSON.stringify(input.text({ language, timeZone: 'Europe/Vienna' }))
      expect(copy).toContain('DeepSeek')
      expect(copy).not.toContain('sk-secret')
      expect(copy).not.toContain('https://')
    }
  }
})
