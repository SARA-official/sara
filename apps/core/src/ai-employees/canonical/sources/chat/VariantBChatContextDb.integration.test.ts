import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../../../config/database'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import {
  seedVariantBChatFixture,
  type VariantBChatFixture,
} from '../../../../tests/ai-employees/canonical/variantBTestDbFixture'
import { createTenantContextTestDb, createTestDb } from '../../../../tests/heartbeat/test-fixtures'
// Same static module order as loopPromptCompaction.integration.test.ts: the canonical tool
// barrel loads the chat lifecycle before the context's dynamic continuation import, avoiding a
// pre-existing Vitest import cycle between ChatTurnLifecycleService and WorkPlannerChatHandoffService.
import '../../tools/executor/evidenceResearchTools'
import { loadCanonicalAgentChatContext } from './context'

const admin = createTestDb()
const runtime = createTenantContextTestDb()
let fixture: VariantBChatFixture
const visibleMarker = 'VARIANT_B_DB_CONTEXT_RULE: Die Regel wird nur im Arm A injiziert.'

const ENV_KEYS = [
  'VARIANT_B_TEST_USER_ARMS',
  'VARIANT_B_TEST_USER_IDS',
  'VARIANT_B_TEST_ARM',
] as const

async function withVariantBEnv<T>(
  values: Partial<Record<typeof ENV_KEYS[number], string>>,
  work: () => Promise<T>,
): Promise<T> {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]])) as
    Record<typeof ENV_KEYS[number], string | undefined>
  for (const key of ENV_KEYS) process.env[key] = values[key] ?? ''
  try {
    return await work()
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

function loadContext(tenantRole = 'user') {
  return runWithDatabaseTenantContext({
    tenantId: fixture.tenantId,
    userId: fixture.userId,
    tenantRole,
    isPlatformAdmin: false,
  }, () => loadCanonicalAgentChatContext({
    tenantId: fixture.tenantId,
    chatThreadId: fixture.threadId,
    chatSourceMessageId: fixture.messageId,
    agentSessionId: fixture.sessionId,
    agentId: fixture.agentId,
    requestedByUserId: fixture.userId,
    chatTurnId: fixture.turnId,
  }, runtime as Kysely<Database>))
}

function hasMemoryInjection(context: Awaited<ReturnType<typeof loadContext>>): boolean {
  const identity = `memory_context:${fixture.turnId}:${fixture.messageId}`
  return context.transcript_compaction_sources.some(source => source.source_identity === identity) ||
    context.transcript_messages.some(message =>
      message.content.includes('"type":"current_memory_context"') || message.content.includes(visibleMarker))
}

beforeAll(async () => {
  fixture = await seedVariantBChatFixture(admin, {
    contextMode: 'legacy',
    rules: [{ variant: 'visible', marker: visibleMarker }],
  })
})

afterAll(async () => {
  try {
    await runtime.destroy()
  } finally {
    await admin.destroy()
  }
})

describe('Variant B canonical chat context on isolated Schema V1', () => {
  it('injects the canonical memory carrier for arm A and suppresses it for arms B and C', async () => {
    const armA = await withVariantBEnv({}, () => loadContext())
    expect(armA.chat_context_mode).toBe('legacy')
    expect(armA.thread.id).toBe(fixture.threadId)
    expect(armA.agent?.id).toBe(fixture.agentId)
    expect(armA.chat_source_message_id).toBe(fixture.messageId)
    expect(hasMemoryInjection(armA)).toBe(true)
    const memorySource = armA.transcript_messages.find(message =>
      message.content.includes('"type":"current_memory_context"'))
    expect(memorySource?.content).toContain(visibleMarker)
    expect(armA.transcript_compaction_sources.some(source =>
      source.source_identity === `memory_context:${fixture.turnId}:${fixture.messageId}`)).toBe(true)

    const armB = await withVariantBEnv({ VARIANT_B_TEST_USER_ARMS: `${fixture.userId}=B` }, () => loadContext())
    expect(armB.chat_context_mode).toBe('legacy')
    expect(armB.thread.id).toBe(fixture.threadId)
    expect(armB.chat_source_message_id).toBe(fixture.messageId)
    expect(hasMemoryInjection(armB)).toBe(false)
    expect(JSON.stringify(armB.transcript_messages)).not.toContain(visibleMarker)

    const armC = await withVariantBEnv({ VARIANT_B_TEST_USER_ARMS: `${fixture.userId}=C` }, () => loadContext())
    expect(armC.chat_context_mode).toBe('legacy')
    expect(armC.thread.id).toBe(fixture.threadId)
    expect(armC.chat_source_message_id).toBe(fixture.messageId)
    expect(hasMemoryInjection(armC)).toBe(false)
    expect(JSON.stringify(armC.transcript_messages)).not.toContain(visibleMarker)
  })
})
