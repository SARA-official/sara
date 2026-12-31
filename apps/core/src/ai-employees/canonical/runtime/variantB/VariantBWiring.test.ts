import { afterEach, describe, expect, it } from 'vitest'
import { deferred, flushTasks, loadVariantBFixture, withTimeout } from './variantBTestSupport'
import { renderVariantBTurnContextCard, readVariantBOnDemandForTool } from './wiring'
import { startVariantBParallelTurn } from './turnStart'
import {
  beginVariantBPrewarm,
  evictVariantBPrewarm,
  markVariantBPrewarmStale,
  releaseVariantBPrewarm,
  resetVariantBPrewarmRegistry,
  variantBPrewarmKey,
} from './prewarm'

const promptFixture = loadVariantBFixture('variant-b-minimal-prompt-20261220.json')
const securityFixture = loadVariantBFixture('variant-b-on-demand-security-20261220.json')

const key = variantBPrewarmKey({
  tenantId: securityFixture.principal.tenantId,
  threadId: promptFixture.turn.thread_id,
  turnId: promptFixture.turn.turn_id,
})

function readySnapshot(objects = securityFixture.objects) {
  return {
    state: 'ready' as const,
    revision: securityFixture.revision,
    digest: securityFixture.digest,
    objects,
    observedAt: '2026-12-20T20:50:00.000Z',
  }
}

function gate() {
  return readVariantBOnDemandForTool({
    key,
    principal: securityFixture.principal,
    request: { kind: 'all', question: 'Welche Regel und welche Vereinbarung gelten?', limit: 2 },
  })
}

afterEach(() => resetVariantBPrewarmRegistry())

describe('Variant B wiring (offline integration/replay, no provider network)', () => {
  it('renders the real turn-context card from task/attachment/turn/tools/hard rules without knowledge bodies', () => {
    const card = renderVariantBTurnContextCard({
      taskInstruction: promptFixture.task.instruction,
      attachments: [promptFixture.task.attachment],
      turnId: promptFixture.turn.turn_id,
      threadId: promptFixture.turn.thread_id,
      userMessage: promptFixture.turn.user_message,
      turnState: promptFixture.turn.state,
      control: promptFixture.turn.control,
      tools: promptFixture.tool_catalog.map((tool: { name: string; purpose: string }) => ({ name: tool.name, purpose: tool.purpose })),
      hardSystemRules: promptFixture.hard_system_rules,
    })
    expect(card.text).toContain(promptFixture.task.instruction)
    expect(card.text).toContain(promptFixture.task.attachment.name)
    expect(card.text).toContain(promptFixture.task.attachment.text)
    expect(card.text).toContain(promptFixture.turn.turn_id)
    expect(card.text).toContain(promptFixture.turn.thread_id)
    expect(card.text).toContain(promptFixture.turn.state)
    expect(card.text).toContain(promptFixture.turn.control)
    expect(card.text).toContain(promptFixture.hard_system_rules[promptFixture.hard_system_rules.length - 1])
    expect(card.toolNames).toEqual(promptFixture.tool_catalog.map((tool: { name: string }) => tool.name))
    for (const body of Object.values<string>(promptFixture.injected_knowledge_bodies)) {
      expect(card.text).not.toContain(body)
    }
    expect(card.text).not.toContain('# Could match')
    expect(card.text).not.toContain('## Knowledge')
  })

  it('starts main immediately, exposes preparing during prewarm and serves the full cursor order once ready', async () => {
    const prewarmGate = deferred<any>()
    const events: string[] = []
    const turn = startVariantBParallelTurn({
      turnId: promptFixture.turn.turn_id,
      main: async () => {
        events.push('main:started')
        return { text: 'main-answer' }
      },
      prewarm: () => beginVariantBPrewarm({
        key,
        load: () => {
          events.push('prewarm:started')
          return prewarmGate.promise
        },
      }),
    })
    await flushTasks()
    expect(events).toEqual(expect.arrayContaining(['main:started', 'prewarm:started']))
    await expect(withTimeout(turn.main, 1_000, 'main waited for prewarm')).resolves.toMatchObject({ text: 'main-answer' })

    const preparing = gate()
    expect(preparing.status).toBe('preparing')
    expect(preparing.records).toEqual([])
    expect(preparing.retry?.afterMs).toBeGreaterThan(0)
    expect(preparing.coverage.absenceClaimAllowed).toBe(false)

    prewarmGate.resolve(readySnapshot())
    await turn.prewarm
    expect(gate().status).toBe('ready')
    const first = gate()
    expect(first.status).toBe('ready')
    expect(first.page.total).toBe(3)
    expect(first.records.map(record => record.ref)).toEqual(['rule:a-tenant', 'agreement:a-tenant'])
    const second = gate()
    expect(second.records).toBeDefined()
    // Follow the explicit cursor for the remaining entry.
    const continuation = readVariantBOnDemandForTool({
      key,
      principal: securityFixture.principal,
      request: { kind: 'all', question: 'Welche Regel und welche Vereinbarung gelten?', limit: 2, cursor: first.page.cursor! },
    })
    expect(continuation.status).toBe('ready')
    expect(continuation.records.map(record => record.ref)).toEqual(['knowledge:a-tenant'])
    expect(continuation.page.hasMore).toBe(false)
    const serialized = JSON.stringify([first, continuation])
    expect(serialized).not.toContain('CROSS_TENANT_BODY')
    expect(serialized).not.toContain('NOAI_BODY')
  })

  it('keeps main running when prewarm fails and exposes outage; stale and evicted stay explicit', async () => {
    const prewarmGate = deferred<any>()
    const turn = startVariantBParallelTurn({
      turnId: promptFixture.turn.turn_id,
      main: async () => ({ text: 'main-still-runs' }),
      prewarm: () => beginVariantBPrewarm({ key, load: () => prewarmGate.promise }),
    })
    await flushTasks()
    await expect(turn.main).resolves.toMatchObject({ text: 'main-still-runs' })
    prewarmGate.reject(new Error('prewarm store unavailable'))
    await turn.prewarm
    const outage = gate()
    expect(outage.status).toBe('outage')
    expect(outage.error).toMatchObject({ visible: true, code: 'VARIANT_B_PREWARM_OUTAGE' })
    expect(outage.coverage.absenceClaimAllowed).toBe(false)

    resetVariantBPrewarmRegistry()
    await beginVariantBPrewarm({ key, load: async () => readySnapshot() })
    expect(gate().status).toBe('ready')
    markVariantBPrewarmStale(key)
    expect(gate().status).toBe('stale')
    expect(gate().error).toMatchObject({ visible: true })
    evictVariantBPrewarm(key)
    expect(gate().status).toBe('evicted')
    releaseVariantBPrewarm(key)
    expect(gate().status).toBe('evicted')
    expect(gate().records).toEqual([])
  })

  it('keeps the Variant B selector environment empty so Variant A stays the default', async () => {
    const previous = {
      arms: process.env.VARIANT_B_TEST_USER_ARMS,
      ids: process.env.VARIANT_B_TEST_USER_IDS,
      arm: process.env.VARIANT_B_TEST_ARM,
    }
    delete process.env.VARIANT_B_TEST_USER_ARMS
    delete process.env.VARIANT_B_TEST_USER_IDS
    delete process.env.VARIANT_B_TEST_ARM
    try {
      // Self-contained check of the schema default without changing any live runtime setting.
      const { loadEnv } = await import('../../../../config/env-loader')
      const loaded = loadEnv()
      expect(loaded.VARIANT_B_TEST_USER_ARMS).toBe('')
      expect(loaded.VARIANT_B_TEST_USER_IDS).toEqual([])
      expect(loaded.VARIANT_B_TEST_ARM).toBe('')
    } finally {
      if (previous.arms === undefined) delete process.env.VARIANT_B_TEST_USER_ARMS
      else process.env.VARIANT_B_TEST_USER_ARMS = previous.arms
      if (previous.ids === undefined) delete process.env.VARIANT_B_TEST_USER_IDS
      else process.env.VARIANT_B_TEST_USER_IDS = previous.ids
      if (previous.arm === undefined) delete process.env.VARIANT_B_TEST_ARM
      else process.env.VARIANT_B_TEST_ARM = previous.arm
    }
  })
})
