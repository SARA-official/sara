import { searchContent } from './searchContent'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { getDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { PreparedEmbeddingService } from '../../../services/prepared-work/PreparedEmbeddingService'

export type SearchRequest = {
  tenantId: string
  userId: string
  question: string
  before?: readonly string[]
  signal?: AbortSignal
  runId?: string
  sourceMessageId?: string
  threadId?: string
  sessionId?: string
  agentId?: string
  turnId?: string
  /** Cost settlement of a judgment that already counts. The turn waits for it before it ends. */
  settling?: (work: Promise<unknown>) => void
  /** Resolves when no knowledge read of this turn is running, or when the turn ends. */
  beforeSettlement?: () => Promise<void>
}

export function assertSearchActor(input: SearchRequest) {
  input.signal?.throwIfAborted()
  const actor = getDatabaseTenantContext()
  if (!input.tenantId || !input.userId || actor?.tenantId !== input.tenantId || actor.isPlatformAdmin ||
      actor.userId !== input.userId) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
}

function views(question: string, before: readonly string[]) {
  const full = Array.from(question).slice(0, 16000).join('')
  const parts: string[] = []
  for (const raw of question.split(/(?<=[.!?:])\s+|\n+/u)) {
    const part = raw.replace(/^[ *#>\t-]+|[ *#>\t-]+$/gu, '')
    if (parts.length && Array.from(part).length < 25) parts[parts.length - 1] += ' ' + part
    else if (part) parts.push(part)
  }
  const main = [full, ...(parts.length > 1 ? parts.slice(0, 12) : [])]
  const prior = before.filter(Boolean).map(text => Array.from(text).slice(-700).join('').replace(/\n/g, ' '))
  const combined = prior.length ? Array.from([...prior, question.replace(/\n/g, ' ')].join(' ')).slice(0, 16000).join('') : undefined
  return { main, combined }
}

function normalize(vector: number[]) {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  if (!Number.isFinite(norm) || !norm) throw new Error('SEARCH_INVALID_VECTOR')
  return vector.map(value => value / norm)
}

export async function prepareSearchVectors(db: Kysely<Database>, input: SearchRequest): Promise<{
  vectors: number[][]; contextVector?: number[]; limitations: string[]
}> {
  assertSearchActor(input)
  const { main, combined } = views(searchContent(input.question), (input.before ?? []).map(searchContent))
  const queries = [...new Set(combined ? [...main, combined] : main)]
  try {
    const rows = await new PreparedEmbeddingService(db).embedSearchQueries({
      tenantId: input.tenantId, userId: input.userId, sourceMessageId: input.sourceMessageId,
      signal: input.signal, queries,
    })
    input.signal?.throwIfAborted()
    const vectors = new Map(queries.map((query, index) => [query, normalize(rows[index]!)]))
    return { vectors: main.map(text => vectors.get(text)!), contextVector: combined ? vectors.get(combined) : undefined, limitations: [] }
  } catch {
    input.signal?.throwIfAborted()
    return { vectors: [], limitations: ['Semantic matching was unavailable.'] }
  }
}
