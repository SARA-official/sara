import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

describe('Chat/Agent execution source guard', () => {
  it('keeps chat mutation execution bound to source=chat and an explicit execution lane', async () => {
    const chatCommandPath = path.resolve(process.cwd(), 'src/routes/chat/command.ts')
    const chatMessagesPath = path.resolve(process.cwd(), 'src/routes/chat/messages.ts')
    const chatStreamPath = path.resolve(process.cwd(), 'src/routes/chat/stream.ts')
    const chatSourceAdapterPath = path.resolve(
      process.cwd(),
      'src/services/chat/ChatSourceAdapterService.ts'
    )

    const [chatCommandSource, chatMessagesSource, chatStreamSource, chatSourceAdapter] =
      await Promise.all([
        fs.readFile(chatCommandPath, 'utf8'),
        fs.readFile(chatMessagesPath, 'utf8'),
        fs.readFile(chatStreamPath, 'utf8'),
        fs.readFile(chatSourceAdapterPath, 'utf8'),
      ])

    expect(chatCommandSource).toContain("source: body.source || 'chat'")
    expect(chatCommandSource).toContain('buildChatSourceCommand')
    expect(chatSourceAdapter).toContain("source: input.source || 'chat'")
    expect(chatSourceAdapter).toContain("lane: input.lane || 'chat'")
    expect(chatMessagesSource).toContain('buildChatSourceCommand')
    expect(chatMessagesSource).toContain("lane: 'execution'")
    expect(chatMessagesSource).toContain('coreEngine.execute(chatBundle.command')
    // The worker-availability probe must filter on the `queues` text[] column, never on the
    // retired jsonb containment form. Until 2026-08-17 this pinned the literal `= ANY(queues)`,
    // which matched a single queue name. The probe now observes a SET of queue names
    // (`resolveCapturedInteractiveObserverQueueNames`) and uses the array-overlap operator, so the
    // old literal no longer appears. The property being guarded — text[] filtering rather than
    // jsonb containment — is unchanged; only the arity moved. Asserting the operator rather than
    // the whole expression keeps this pinned without re-pinning a specific queue arity.
    expect(chatStreamSource).toMatch(/queues\s*&&/u)
    expect(chatStreamSource).not.toContain(
      'queues @> ${JSON.stringify([AI_EMPLOYEE_QUEUE_NAME])}::jsonb'
    )
  })

  it('keeps agentic execution bound to source=agent and lane=execution', async () => {
    const agenticPath = path.resolve(process.cwd(), 'src/services/AgenticEngineService.ts')
    const source = await fs.readFile(agenticPath, 'utf8')

    expect(source).toContain("source: 'agent'")
    expect(source).toContain("lane: 'execution'")
  })
})
