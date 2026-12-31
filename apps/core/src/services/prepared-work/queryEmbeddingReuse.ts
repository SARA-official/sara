import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * One query embedding per question/turn.
 *
 * The scope is an explicit turn (the canonical loop wraps the whole turn) or one read call. It is
 * never a process cache: nothing survives the scope, so a changed question, actor, tenant or turn
 * can never receive an older vector. Only successful results are retained; a failed or aborted
 * provider call stays a failure and is not replayed to the next caller.
 */
export interface CachedQueryEmbedding {
  vector: number[]
  dimensions: number
  tokenCount: number
  provider: string
  model: string
}

interface QueryEmbeddingReuse {
  results: Map<string, CachedQueryEmbedding>
}

export const queryEmbeddingReuse = new AsyncLocalStorage<QueryEmbeddingReuse>()

export function queryEmbeddingReuseKey(input: { tenantId: string; userId?: string; query: string; runtime?: string }) {
  return JSON.stringify([input.tenantId, input.userId ?? null, input.query.trim(), input.runtime ?? null])
}

export function cachedQueryEmbedding(key: string): CachedQueryEmbedding | undefined {
  return queryEmbeddingReuse.getStore()?.results.get(key)
}

export function rememberQueryEmbedding(key: string, result: CachedQueryEmbedding): void {
  queryEmbeddingReuse.getStore()?.results.set(key, result)
}

/** Idempotent: a nested call inherits the enclosing turn/question scope instead of starting a new one. */
export async function withQueryEmbeddingReuse<T>(fn: () => Promise<T>): Promise<T> {
  if (queryEmbeddingReuse.getStore()) return fn()
  const scope: QueryEmbeddingReuse = { results: new Map() }
  try {
    return await queryEmbeddingReuse.run(scope, fn)
  } finally {
    scope.results.clear()
  }
}
