import { AsyncLocalStorage } from 'node:async_hooks'
import { withQueryEmbeddingReuse } from '../prepared-work/queryEmbeddingReuse'
import type { KnowledgeAtomicReadInput, KnowledgeAtomicReadResult } from './KnowledgeAtomicReadGateway'

type OrderListener = NonNullable<KnowledgeAtomicReadInput['onSearchOrder']>
export interface PendingKnowledgeRead {
  result: Promise<KnowledgeAtomicReadResult | null>
  order?: Parameters<OrderListener>
  listeners: OrderListener[]
}

interface KnowledgeReadReuse {
  reads: Map<string, PendingKnowledgeRead> | undefined
}

export const knowledgeReadReuse = new AsyncLocalStorage<KnowledgeReadReuse>()

export async function withKnowledgeReadReuse<T>(fn: () => Promise<T>): Promise<T> {
  const scope: KnowledgeReadReuse = { reads: new Map() }
  try {
    return await withQueryEmbeddingReuse(() => knowledgeReadReuse.run(scope, fn))
  } finally {
    scope.reads = undefined
  }
}
