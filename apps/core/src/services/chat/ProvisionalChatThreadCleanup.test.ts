import { describe, expect, it } from 'vitest'
import { CHAT_PROVISIONAL_THREAD_CLEANUP_PARAM } from '@sara/contracts'
import {
  isRetryableChatStatusCode,
  unexpectedChatApiError,
} from '../../routes/chat/threadSchemas'
import { cleanupFailedProvisionalThread } from './ProvisionalChatThreadCleanup'

describe('failed provisional chat thread cleanup', () => {
  const scope = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    threadId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
  }

  it('deletes the exact empty tenant-owned thread before message persistence', async () => {
    const receivedScopes: (typeof scope)[] = []

    await expect(
      cleanupFailedProvisionalThread({
        ...scope,
        provisionalThread: true,
        messagePersisted: false,
        retryableFailure: isRetryableChatStatusCode(403),
        deleteEmptyOwnedThread: async (receivedScope) => {
          receivedScopes.push(receivedScope)
          return true
        },
      })
    ).resolves.toBe('deleted')
    expect(receivedScopes).toEqual([scope])
  })

  it.each([
    { provisionalThread: false, messagePersisted: false },
    { provisionalThread: true, messagePersisted: true },
  ])(
    'does not delete when cleanup is not authorized by lifecycle state (%o)',
    async ({ provisionalThread, messagePersisted }) => {
      let deletionCalls = 0

      await expect(
        cleanupFailedProvisionalThread({
          ...scope,
          provisionalThread,
          messagePersisted,
          retryableFailure: false,
          deleteEmptyOwnedThread: async () => {
            deletionCalls += 1
            return true
          },
        })
      ).resolves.toBeNull()
      expect(deletionCalls).toBe(0)
    }
  )

  it('retains a thread when the atomic emptiness predicate no longer matches', async () => {
    await expect(
      cleanupFailedProvisionalThread({
        ...scope,
        provisionalThread: true,
        messagePersisted: false,
        retryableFailure: false,
        deleteEmptyOwnedThread: async () => false,
      })
    ).resolves.toBe('retained')
  })

  it('fails closed when the conditional cleanup itself fails', async () => {
    await expect(
      cleanupFailedProvisionalThread({
        ...scope,
        provisionalThread: true,
        messagePersisted: false,
        retryableFailure: false,
        deleteEmptyOwnedThread: async () => {
          throw new Error('database diagnostic that must stay private')
        },
      })
    ).resolves.toBe('failed')
  })

  it('retains the same empty provisional thread on retryable failure without attempting deletion', async () => {
    let deletionCalls = 0

    await expect(
      cleanupFailedProvisionalThread({
        ...scope,
        provisionalThread: true,
        messagePersisted: false,
        retryableFailure: isRetryableChatStatusCode(503),
        deleteEmptyOwnedThread: async () => {
          deletionCalls += 1
          return true
        },
      })
    ).resolves.toBeNull()
    expect(deletionCalls).toBe(0)
  })

  it('uses the canonical retryable status set without treating authorization denials as retryable', () => {
    expect(isRetryableChatStatusCode(503)).toBe(true)
    expect(isRetryableChatStatusCode(403)).toBe(false)
    expect(isRetryableChatStatusCode(401)).toBe(false)
  })

  it('never exposes unknown failure diagnostics in the public cleanup error', () => {
    const response = unexpectedChatApiError(
      new Error('duplicate key includes private database relation and value'),
      {
        params: { [CHAT_PROVISIONAL_THREAD_CLEANUP_PARAM]: 'deleted' },
        traceId: 'trace-provisional-cleanup',
      }
    )

    expect(response).toEqual({
      error: {
        code: 'CHAT_INTERNAL_ERROR',
        message: 'The chat request could not be completed.',
        retryable: true,
        params: { [CHAT_PROVISIONAL_THREAD_CLEANUP_PARAM]: 'deleted' },
      },
      trace_id: 'trace-provisional-cleanup',
    })
    expect(JSON.stringify(response)).not.toContain('private database relation')
  })
})
