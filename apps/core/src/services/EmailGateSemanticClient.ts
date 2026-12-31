import { env } from '../config/env'

/**
 * Per-message embedding timeout (D5, docs/email-inbound/plans/decision-record.md).
 *
 * Calibrated on the shared dev VPS on 2026-08-09 with the startup preload in place (see
 * apps/semantic/main.py): warm single-text embeddings measured median 2.0 s / p95 2.8 s
 * (n=25, load avg 1–3). 2 × p95 = 5.6 s, so the 15 s floor from D5 governs.
 */
export const SEMANTIC_EMBEDDING_TIMEOUT_MS = 15000

/**
 * Hat-prototype embedding is a batch call, and the same measurement run showed it scales with
 * the number of texts: a 10-text batch measured median 10.7 s / p95 14.7 s — a flat 15 s would
 * time out prototype seeding on this host. The budget therefore scales per text and stays
 * within the 60 s ceiling this client already used.
 */
export function prototypeEmbeddingTimeoutMs(textCount: number): number {
  return Math.min(60000, Math.max(SEMANTIC_EMBEDDING_TIMEOUT_MS, textCount * 3000))
}

/** Delay before the single permitted retry of a transient failure (D5). */
export const SEMANTIC_RETRY_DELAY_MS = 5000

/** Timeout for topic training — not a per-message path, deliberately unchanged. */
const TOPIC_TRAIN_TIMEOUT_MS = 600000

/** Timeout for every other call (health, models, corpus preview, validation, job reads). */
const DEFAULT_TIMEOUT_MS = 60000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Transient = worth exactly one retry: network error, abort/timeout, or HTTP 5xx.
 * A 4xx is a caller defect and is never retried.
 */
export function isTransientSemanticFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const status = (error as { status?: unknown }).status
  if (typeof status === 'number') return status >= 500
  return true
}

export interface SemanticServiceHealth {
  ok: boolean
  service: string
  models: Record<string, unknown>
}

export interface SemanticEmbeddingResponse {
  provider: string
  model: string
  version: string
  dimensions: number
  embeddings: number[][]
}

export interface SemanticTopicTrainResponse {
  job_id: string
  model_id: string
  status: string
  model_name: string
  metadata?: Record<string, unknown>
  validation?: Record<string, unknown>
  clusters?: Array<Record<string, unknown>>
}

export class EmailGateSemanticClient {
  private getBaseUrl(): string {
    return env.EMAIL_GATE_SEMANTIC_SERVICE_BASE_URL.replace(/\/+$/, '')
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (env.EMAIL_GATE_SEMANTIC_SERVICE_API_KEY) {
      headers.Authorization = `Bearer ${env.EMAIL_GATE_SEMANTIC_SERVICE_API_KEY}`
    }
    return headers
  }

  private async attempt<T>(
    path: string,
    init: RequestInit | undefined,
    timeoutMs: number
  ): Promise<T> {
    const response = await fetch(`${this.getBaseUrl()}${path}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
      headers: {
        ...this.buildHeaders(),
        ...(init?.headers || {}),
      },
    })
    if (!response.ok) {
      const text = await response.text()
      const error = new Error(text || `Semantic service request failed: ${response.status}`)
      throw Object.assign(error, { status: response.status })
    }
    return (await response.json()) as T
  }

  /**
   * Perform a semantic-service request, retrying a transient failure exactly once after
   * SEMANTIC_RETRY_DELAY_MS (D5). Network errors, abort timeouts and 5xx are transient; 4xx is
   * not and fails immediately. On final failure the error is rethrown unchanged, so Lane B's
   * `unavailable` / `manual_review` contract stays exactly as it was.
   */
  private async request<T>(
    path: string,
    init?: RequestInit,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    options?: { retry?: boolean }
  ): Promise<T> {
    try {
      return await this.attempt<T>(path, init, timeoutMs)
    } catch (error) {
      const retryable =
        options?.retry !== false && !init?.signal?.aborted && isTransientSemanticFailure(error)
      if (!retryable) throw error
      await delay(SEMANTIC_RETRY_DELAY_MS)
      return await this.attempt<T>(path, init, timeoutMs)
    }
  }

  async getHealth(): Promise<SemanticServiceHealth> {
    return this.request<SemanticServiceHealth>('/health')
  }

  /**
   * Cheap reachability probe for the heartbeat semantic-failure requeue: one
   * short-timeout attempt, no retry. The regular calls are allowed a 60 s timeout plus a retry
   * delay, which a heartbeat tick must never hang behind — an unreachable service should cost the
   * tick at most `timeoutMs` and simply postpone the requeue.
   */
  async isReachable(timeoutMs = 2500): Promise<boolean> {
    try {
      await this.request<SemanticServiceHealth>('/health', undefined, timeoutMs, { retry: false })
      return true
    } catch {
      return false
    }
  }

  async getModels(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('/models')
  }

  async embedEmails(input: { model: string; texts: string[] }): Promise<SemanticEmbeddingResponse> {
    return this.request<SemanticEmbeddingResponse>(
      '/embeddings/email',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
      SEMANTIC_EMBEDDING_TIMEOUT_MS
    )
  }

  async embedHatPrototypes(input: {
    model: string
    texts: string[]
  }): Promise<SemanticEmbeddingResponse> {
    return this.request<SemanticEmbeddingResponse>(
      '/embeddings/hat-prototype',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
      prototypeEmbeddingTimeoutMs(input.texts.length)
    )
  }

  async previewCorpus(input: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('/topics/corpus-preview', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  async trainTopics(input: Record<string, unknown>): Promise<SemanticTopicTrainResponse> {
    return this.request<SemanticTopicTrainResponse>(
      '/topics/train',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
      TOPIC_TRAIN_TIMEOUT_MS,
      // Training is a long-running operator action, not a per-message path: an automatic retry
      // would double a ten-minute wait without improving the outcome.
      { retry: false }
    )
  }

  async validateTopicModel(input: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('/topics/validate', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  async getTopicJob(jobId: string) {
    return this.request<Record<string, unknown>>(`/topics/jobs/${encodeURIComponent(jobId)}`)
  }

  async getTopicModel(modelId: string) {
    return this.request<Record<string, unknown>>(`/topics/models/${encodeURIComponent(modelId)}`)
  }
}

export const emailGateSemanticClient = new EmailGateSemanticClient()
