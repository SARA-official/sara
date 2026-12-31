import type { ChatProvisionalThreadCleanupOutcome } from '@sara/contracts'

export interface FailedProvisionalThreadCleanupInput {
  provisionalThread: boolean
  messagePersisted: boolean
  retryableFailure: boolean
  tenantId: string
  userId: string
  threadId: string
  deleteEmptyOwnedThread: (input: {
    tenantId: string
    userId: string
    threadId: string
  }) => Promise<boolean>
}

/**
 * Compensates only the provisional thread created for this exact first-message request.
 *
 * Readiness and other admission decisions remain owned by the normal message handler. This helper
 * merely applies the mechanical lifecycle consequence after that handler fails: once a message may
 * have persisted, or when the request did not declare its freshly-created thread provisional, no
 * cleanup is attempted. The deletion port is itself owner-, tenant-, and emptiness-guarded.
 */
export async function cleanupFailedProvisionalThread(
  input: FailedProvisionalThreadCleanupInput
): Promise<ChatProvisionalThreadCleanupOutcome | null> {
  if (!input.provisionalThread || input.messagePersisted || input.retryableFailure) return null

  try {
    const deleted = await input.deleteEmptyOwnedThread({
      tenantId: input.tenantId,
      userId: input.userId,
      threadId: input.threadId,
    })
    return deleted ? 'deleted' : 'retained'
  } catch {
    return 'failed'
  }
}
