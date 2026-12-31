/**
 * Query keys for the chat screen.
 *
 * Extends the transport's own `chatQueryKeys` rather than restating it, so a cache entry written by
 * a transport hook and one read by this feature can never drift apart. New keys are nested under
 * the existing thread key so invalidating a thread invalidates everything derived from it.
 */

import { chatQueryKeys } from '@/lib/chat-queries'

export const chatScreenQueryKeys = {
  ...chatQueryKeys,
  /** Runtime events for one thread, ordered by their own sequence. */
  runtimeEvents: (threadId: string) =>
    [...chatQueryKeys.thread(threadId), 'runtime-events'] as const,
  /** The in-flight stream session for one thread. */
  streamSession: (threadId: string) => [...chatQueryKeys.thread(threadId), 'stream'] as const,
  /** Sources attached to one message, shown in the sources rail. */
  messageSources: (threadId: string, messageId: string) =>
    [...chatQueryKeys.messages(threadId), messageId, 'sources'] as const,
  /** One source's peek payload. */
  sourcePeek: (threadId: string, sourceId: string) =>
    [...chatQueryKeys.thread(threadId), 'sources', sourceId] as const,
  /**
   * One evidence-research run detail — the dossier's projection. Keyed by authenticated cache
   * scope and run id: a run can be reached from a branch of its originating thread, but cached
   * private run data must not cross tenant or actor changes in a shared QueryClient.
   */
  evidenceResearchRun: (tenantId: string | null, actorId: string | null, runId: string) =>
    ['chat', 'evidence-research', tenantId, actorId, runId] as const,
} as const

export type ChatScreenQueryKeys = typeof chatScreenQueryKeys
