import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EmailGateSemanticClient,
  SEMANTIC_EMBEDDING_TIMEOUT_MS,
  SEMANTIC_RETRY_DELAY_MS,
  isTransientSemanticFailure,
  prototypeEmbeddingTimeoutMs,
} from './EmailGateSemanticClient'

type FetchArgs = { url: string; init: RequestInit | undefined }

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function errorResponse(status: number, body = 'boom'): Response {
  return {
    ok: false,
    status,
    json: async () => ({}),
    text: async () => body,
  } as unknown as Response
}

const EMBEDDING_BODY = {
  provider: 'sentence_transformers',
  model: 'BAAI/bge-small-en-v1.5',
  version: 'local-v1',
  dimensions: 2,
  embeddings: [[0.1, 0.2]],
}

/** Installs a fetch stub that returns the given outcomes in order. */
function stubFetch(outcomes: Array<Response | Error>): { calls: FetchArgs[] } {
  const calls: FetchArgs[] = []
  let index = 0
  const stub = vi.fn(async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    const outcome = outcomes[Math.min(index, outcomes.length - 1)]
    index += 1
    if (outcome instanceof Error) throw outcome
    return outcome
  })
  vi.stubGlobal('fetch', stub)
  return { calls }
}

/** Drives a pending client call past the retry delay without waiting in real time. */
async function withRetryDelay<T>(promise: Promise<T>): Promise<T> {
  const settled = promise.catch((error: unknown) => ({ __rejected: error }) as never)
  await vi.advanceTimersByTimeAsync(SEMANTIC_RETRY_DELAY_MS)
  const result = (await settled) as T | { __rejected: unknown }
  if (result && typeof result === 'object' && '__rejected' in result) {
    throw (result as { __rejected: unknown }).__rejected
  }
  return result as T
}

describe('EmailGateSemanticClient transient-failure classification (D5)', () => {
  it('treats network errors and abort timeouts as transient', () => {
    expect(isTransientSemanticFailure(new Error('fetch failed'))).toBe(true)
    expect(isTransientSemanticFailure(new DOMException('timed out', 'TimeoutError'))).toBe(true)
  })

  it('treats 5xx as transient and 4xx as final', () => {
    expect(isTransientSemanticFailure(Object.assign(new Error('x'), { status: 503 }))).toBe(true)
    expect(isTransientSemanticFailure(Object.assign(new Error('x'), { status: 500 }))).toBe(true)
    expect(isTransientSemanticFailure(Object.assign(new Error('x'), { status: 400 }))).toBe(false)
    expect(isTransientSemanticFailure(Object.assign(new Error('x'), { status: 429 }))).toBe(false)
  })
})

describe('EmailGateSemanticClient embedding timeouts (D5, calibrated 2026-08-09)', () => {
  it('uses the 15 s floor for the per-message embedding path', () => {
    expect(SEMANTIC_EMBEDDING_TIMEOUT_MS).toBe(15000)
  })

  it('scales the hat-prototype batch budget with the number of texts, capped at 60 s', () => {
    expect(prototypeEmbeddingTimeoutMs(1)).toBe(15000)
    expect(prototypeEmbeddingTimeoutMs(5)).toBe(15000)
    expect(prototypeEmbeddingTimeoutMs(10)).toBe(30000)
    expect(prototypeEmbeddingTimeoutMs(40)).toBe(60000)
  })
})

describe('EmailGateSemanticClient retry behaviour (D5)', () => {
  const client = new EmailGateSemanticClient()

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('retries a 5xx exactly once and succeeds', async () => {
    const { calls } = stubFetch([errorResponse(503), jsonResponse(EMBEDDING_BODY)])

    const result = await withRetryDelay(
      client.embedEmails({ model: 'BAAI/bge-small-en-v1.5', texts: ['hello'] })
    )

    expect(result.dimensions).toBe(2)
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toContain('/embeddings/email')
    expect(calls[1].url).toContain('/embeddings/email')
  })

  it('fails immediately on 4xx without retrying', async () => {
    const { calls } = stubFetch([errorResponse(400, 'bad model')])

    await expect(client.embedEmails({ model: 'nope', texts: ['hello'] })).rejects.toThrowError(
      /bad model/
    )
    expect(calls).toHaveLength(1)
  })

  it('gives up after exactly two attempts when both time out', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const { calls } = stubFetch([timeout, timeout])

    await expect(
      withRetryDelay(client.embedEmails({ model: 'BAAI/bge-small-en-v1.5', texts: ['hello'] }))
    ).rejects.toThrowError(/timeout/i)
    expect(calls).toHaveLength(2)
  })

  it('retries the hat-prototype path too', async () => {
    const { calls } = stubFetch([errorResponse(502), jsonResponse(EMBEDDING_BODY)])

    await withRetryDelay(
      client.embedHatPrototypes({ model: 'BAAI/bge-small-en-v1.5', texts: ['hat'] })
    )

    expect(calls).toHaveLength(2)
    expect(calls[0].url).toContain('/embeddings/hat-prototype')
  })

  it('does not retry topic training — a long operator call is not a per-message path', async () => {
    const { calls } = stubFetch([errorResponse(503)])

    await expect(client.trainTopics({ settings: {} })).rejects.toThrowError(/boom/)
    expect(calls).toHaveLength(1)
  })
})
