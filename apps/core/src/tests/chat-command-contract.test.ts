import { expect, test } from 'vitest'
import jwt from 'jsonwebtoken'
import { z } from 'zod'

const RUN_CONTRACT = process.env.RUN_CHAT_COMMAND_CONTRACT === '1'
const BASE_URL = process.env.API_BASE_URL || 'http://127.0.0.1:3001'
const TENANT_ID = process.env.TEST_TENANT_ID || '00000000-0000-4000-8000-000000000001'
const USER_ID = process.env.TEST_USER_ID || '11111111-1111-4111-8111-111111111111'

const chatCommandResponseSchema = z.object({
  assistant_text: z.string(),
  gate: z.enum(['instant', 'confirm', 'proposal_required']),
  trace_id: z.string(),
  system_actions: z.array(z.unknown()),
  links: z.array(z.unknown()),
  errors: z.array(z.unknown()),
  execution: z.object({
    mutation_count: z.number(),
    status: z.string(),
  }),
})

function buildAuthToken(): string {
  const explicitToken = process.env.TEST_AUTH_TOKEN
  if (explicitToken) {
    return explicitToken
  }

  const secret = process.env.SUPABASE_JWT_SECRET
  if (!secret) {
    throw new Error('SUPABASE_JWT_SECRET is required when TEST_AUTH_TOKEN is not provided')
  }

  return jwt.sign(
    {
      sub: USER_ID,
      email: 'fixture35@example.invalid',
      role: 'authenticated',
      aud: 'authenticated',
      user_metadata: {
        tenant_id: TENANT_ID,
      },
    },
    secret,
    { expiresIn: '1h' }
  )
}

test.skipIf(!RUN_CONTRACT)('POST /api/chat/command returns CoreEngine contract shape', async () => {
  const token = buildAuthToken()
  const idempotencyKey = `chat-command-contract-${Date.now()}`

  const response = await fetch(`${BASE_URL}/api/chat/command`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      tenant_id: TENANT_ID,
      source: 'chat',
      message_text: 'search tasks',
      raw_intent: {
        intent: 'tasks.search',
        payload: {
          limit: 5,
        },
      },
      idempotency_key: idempotencyKey,
    }),
  })

  expect(response.status).toBe(200)
  const data = chatCommandResponseSchema.parse(await response.json())

  expect(typeof data.assistant_text).toBe('string')
  expect(['instant', 'confirm', 'proposal_required'].includes(data.gate)).toBe(true)
  expect(typeof data.trace_id).toBe('string')
  expect(Array.isArray(data.system_actions)).toBe(true)
  expect(Array.isArray(data.links)).toBe(true)
  expect(Array.isArray(data.errors)).toBe(true)
  expect(typeof data.execution?.mutation_count).toBe('number')
  expect(typeof data.execution?.status).toBe('string')
})
