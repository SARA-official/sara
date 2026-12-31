import { AsyncLocalStorage } from 'node:async_hooks'
import type { ChatRecencyDetail } from './ChatReadGatewayService'

export interface ChatRankedMessage {
  review_answer?: boolean
  id: string; transcript_revision: string; message_id: string; message_created_at: Date | string
  word_score: number | null; semantic_score: number | null; generation: string | null; ranking_score: number
  matching_chunk: string | null
}

export interface ChatTopicOrder {
  /** Identity of the whole ranking, also of matches that may not be shown. */
  population: string
  semantic: boolean
  /** The user's own conversations first, then test material. Each group keeps the order of the ranking. */
  ranked: ChatRankedMessage[]
  testThreads: ReadonlySet<string>
}

export interface ChatRecencyOrder {
  startedAt: string | null
  changedAhead: readonly string[]
  sourceVersion: string
  scanned: number
  remaining: number
  details?: ChatRecencyDetail[]
}

interface ChatReadPages {
  recency: Map<string, ChatRecencyOrder>
  originals: Map<string, { version: string; content: string }>
}

// A broker call outside Chat has the same lifecycle as one read. In Chat the
// enclosing loop can also resume a withheld page or open an excerpt by its path.
// None of these entries grants access. The gateway checks the current snapshot.
const pages = new AsyncLocalStorage<WeakMap<object, ChatReadPages>>()

export function withChatReadPages<T>(read: () => Promise<T>): Promise<T> {
  return pages.getStore() ? read() : pages.run(new WeakMap(), read)
}

export function chatReadPages(db: object) {
  const scope = pages.getStore()
  if (!scope) return
  let value = scope.get(db)
  if (!value) {
    value = { recency: new Map(), originals: new Map() }
    scope.set(db, value)
  }
  return value
}
