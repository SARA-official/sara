/**
 * Chat API Contract Regression Test
 *
 * This test ensures Chat module API contracts are not broken by future merges.
 * Run this in CI on every merge to catch schema validation regressions early.
 */

import { beforeAll, describe, expect, test } from 'vitest'

const BASE_URL = process.env.API_BASE_URL || 'http://localhost:3001'
const TENANT_ID = '00000000-0000-4000-8000-000000000001'

interface ChatThreadContract {
  id: string
  detected_entities: unknown[]
}

interface ChatThreadsContract {
  threads: ChatThreadContract[]
  total: number
}

interface ChatMessageContract {
  id: string
  used_snippets: unknown[]
  sources: unknown[]
}

interface ForumContract {
  discussions: unknown[]
}

describe('Chat API Contract Tests', () => {
  describe('GET /api/chat/threads', () => {
    test('should return 200 OK', async () => {
      const response = await fetch(
        `${BASE_URL}/api/chat/threads?tenant_id=${TENANT_ID}&archived=false&limit=10`
      )

      expect(response.status).toBe(200)
    })

    test('should return valid JSON structure', async () => {
      const response = await fetch(
        `${BASE_URL}/api/chat/threads?tenant_id=${TENANT_ID}&archived=false&limit=10`
      )
      const data = (await response.json()) as ChatThreadsContract

      expect(data).toHaveProperty('threads')
      expect(data).toHaveProperty('total')
      expect(Array.isArray(data.threads)).toBe(true)
      expect(typeof data.total).toBe('number')
    })

    test('every thread should have detected_entities as array', async () => {
      const response = await fetch(
        `${BASE_URL}/api/chat/threads?tenant_id=${TENANT_ID}&archived=false&limit=10`
      )
      const data = (await response.json()) as ChatThreadsContract

      data.threads.forEach((thread) => {
        expect(thread).toHaveProperty('detected_entities')
        expect(Array.isArray(thread.detected_entities)).toBe(true)
        expect(thread.detected_entities).not.toBeNull()
      })
    })
  })

  describe('GET /api/chat/threads/:id', () => {
    let testThreadId: string | undefined

    beforeAll(async () => {
      // Get a thread ID to test with
      const response = await fetch(
        `${BASE_URL}/api/chat/threads?tenant_id=${TENANT_ID}&archived=false&limit=1`
      )
      const data = (await response.json()) as ChatThreadsContract
      if (data.threads.length > 0) {
        testThreadId = data.threads[0]?.id
      }
    })

    test('should return 200 OK for valid thread', async () => {
      if (!testThreadId) {
        console.warn('No threads found, skipping test')
        return
      }

      const response = await fetch(
        `${BASE_URL}/api/chat/threads/${testThreadId}?tenant_id=${TENANT_ID}`
      )

      expect(response.status).toBe(200)
    })

    test('should have detected_entities as array', async () => {
      if (!testThreadId) {
        console.warn('No threads found, skipping test')
        return
      }

      const response = await fetch(
        `${BASE_URL}/api/chat/threads/${testThreadId}?tenant_id=${TENANT_ID}`
      )
      const thread = (await response.json()) as ChatThreadContract

      expect(thread).toHaveProperty('detected_entities')
      expect(Array.isArray(thread.detected_entities)).toBe(true)
      expect(thread.detected_entities).not.toBeNull()
    })
  })

  describe('GET /api/chat/threads/:id/messages', () => {
    let testThreadId: string | undefined

    beforeAll(async () => {
      // Get a thread ID to test with
      const response = await fetch(
        `${BASE_URL}/api/chat/threads?tenant_id=${TENANT_ID}&archived=false&limit=1`
      )
      const data = (await response.json()) as ChatThreadsContract
      if (data.threads.length > 0) {
        testThreadId = data.threads[0]?.id
      }
    })

    test('should return 200 OK', async () => {
      if (!testThreadId) {
        console.warn('No threads found, skipping test')
        return
      }

      const response = await fetch(
        `${BASE_URL}/api/chat/threads/${testThreadId}/messages?tenant_id=${TENANT_ID}`
      )

      expect(response.status).toBe(200)
    })

    test('should return array of messages', async () => {
      if (!testThreadId) {
        console.warn('No threads found, skipping test')
        return
      }

      const response = await fetch(
        `${BASE_URL}/api/chat/threads/${testThreadId}/messages?tenant_id=${TENANT_ID}`
      )
      const messages = (await response.json()) as ChatMessageContract[]

      expect(Array.isArray(messages)).toBe(true)
    })

    test('every message should have used_snippets and sources as arrays', async () => {
      if (!testThreadId) {
        console.warn('No threads found, skipping test')
        return
      }

      const response = await fetch(
        `${BASE_URL}/api/chat/threads/${testThreadId}/messages?tenant_id=${TENANT_ID}`
      )
      const messages = (await response.json()) as ChatMessageContract[]

      messages.forEach((message) => {
        expect(message).toHaveProperty('used_snippets')
        expect(message).toHaveProperty('sources')
        expect(Array.isArray(message.used_snippets)).toBe(true)
        expect(Array.isArray(message.sources)).toBe(true)
        expect(message.used_snippets).not.toBeNull()
        expect(message.sources).not.toBeNull()
      })
    })
  })

  describe('POST /api/chat/threads/:id/messages', () => {
    let testThreadId: string | undefined

    beforeAll(async () => {
      // Get a thread ID to test with
      const response = await fetch(
        `${BASE_URL}/api/chat/threads?tenant_id=${TENANT_ID}&archived=false&limit=1`
      )
      const data = (await response.json()) as ChatThreadsContract
      testThreadId = data.threads[0]?.id
    })

    test('should create message with minimal fields (used_snippets, sources omitted)', async () => {
      if (!testThreadId) {
        console.warn('No threads found, skipping test')
        return
      }

      const response = await fetch(
        `${BASE_URL}/api/chat/threads/${testThreadId}/messages?tenant_id=${TENANT_ID}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-token',
          },
          body: JSON.stringify({
            role: 'user',
            content: 'Regression test message',
          }),
        }
      )

      expect(response.status).toBe(201)

      const message = (await response.json()) as ChatMessageContract
      expect(message).toHaveProperty('id')
      expect(message).toHaveProperty('used_snippets')
      expect(message).toHaveProperty('sources')
      expect(Array.isArray(message.used_snippets)).toBe(true)
      expect(Array.isArray(message.sources)).toBe(true)
      expect(message.used_snippets).not.toBeNull()
      expect(message.sources).not.toBeNull()
    })
  })

  describe('Forum API smoke test (ensure Forum still works)', () => {
    test('GET /api/forum should return 200 OK', async () => {
      const response = await fetch(`${BASE_URL}/api/forum?tenant_id=${TENANT_ID}`)

      expect(response.status).toBe(200)
    })

    test('should return valid JSON structure', async () => {
      const response = await fetch(`${BASE_URL}/api/forum?tenant_id=${TENANT_ID}`)
      const data = (await response.json()) as ForumContract

      expect(data).toHaveProperty('discussions')
      expect(Array.isArray(data.discussions)).toBe(true)
    })
  })
})
