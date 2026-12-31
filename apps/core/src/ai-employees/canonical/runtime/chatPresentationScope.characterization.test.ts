import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const loopSource = readFileSync(
  path.resolve(process.cwd(), 'src/ai-employees/canonical/runtime/loop.ts'),
  'utf8'
)
const loopLifecycleSource = readFileSync(
  path.resolve(process.cwd(), 'src/ai-employees/canonical/runtime/loopLifecycle.ts'),
  'utf8'
)
const loopToolSupportSource = readFileSync(
  path.resolve(process.cwd(), 'src/ai-employees/canonical/runtime/loopToolSupport.ts'),
  'utf8'
)
const directChatReplyPersistenceSource = readFileSync(
  path.resolve(
    process.cwd(),
    'src/ai-employees/canonical/runtime/tool-execution/directChatReplyPersistence.ts'
  ),
  'utf8'
)

describe('Canonical Chat runtime presentation scope', () => {
  it('requires typed emitters to assign scope and persists that identity without prose inspection', () => {
    expect(loopLifecycleSource).toContain('presentationScope: ChatRuntimePresentationScope')
    expect(loopLifecycleSource).toContain('presentation_scope: params.presentationScope')
    expect(loopLifecycleSource).not.toMatch(/presentationScope:.*(?:label|detail|message)/u)
  })

  it('keeps lifecycle plumbing debug while substantive work and outcomes are primary', () => {
    for (const toolName of [
      'chat_runtime_heartbeat',
      'chat_upload_preparation',
      'chat_session_review',
      'chat_session_recovery',
    ]) {
      expect(loopSource).toMatch(
        new RegExp(`toolName: '${toolName}',\\s+presentationScope: 'debug'`, 'u')
      )
    }

    expect(loopToolSupportSource).toContain(
      "return ['chat_message_create', 'artifact_create'].includes(toolName) ? 'debug' : 'primary'"
    )
    expect(directChatReplyPersistenceSource).toMatch(
      /toolName: 'chat_message_create',\s+presentationScope: 'debug'/u
    )
    expect(loopSource).toContain('canonicalChatToolPresentationScope(toolCall.name)')
    // A failed or refused tool call is a substantive outcome: both the single path and the batch
    // settlement promote its errored event to primary, whatever scope its start carried. Refusals
    // come back from the unified seam as ordinary error results, so they take the same branch.
    expect(loopSource).toMatch(
      /toolName: toolCall\.name,\s+presentationScope: toolResultIsError\s+\? 'primary'\s+: canonicalChatToolPresentationScope\(toolCall\.name\),\s+phase: toolResultIsError \? 'errored' : 'completed'/u
    )
    expect(loopSource).toMatch(
      /toolName: execution\.toolCall\.name,\s+presentationScope: execution\.toolResultIsError\s+\? 'primary'\s+: canonicalChatToolPresentationScope\(execution\.toolCall\.name\),\s+phase: execution\.toolResultIsError \? 'errored' : 'completed'/u
    )
    expect(loopSource).toMatch(/toolName: 'chat_user_cancelled',\s+presentationScope: 'primary'/u)
  })

  it('terminalizes successful substantive tool starts with a typed complete status', () => {
    const loopDirectSuccessTerminalPairs =
      loopSource.match(
        /phase: toolResultIsError \? 'errored' : 'completed',\s+status: toolResultIsError \? 'error' : 'complete'/gu
      ) ?? []
    const persistedReplyTerminalPairs =
      directChatReplyPersistenceSource.match(
        /phase: toolResultIsError \? 'errored' : 'completed',\s+status: toolResultIsError \? 'error' : 'complete'/gu
      ) ?? []

    expect(loopDirectSuccessTerminalPairs).toHaveLength(1)
    expect(persistedReplyTerminalPairs).toHaveLength(1)
    expect(loopSource).toMatch(
      /phase: execution\.toolResultIsError \? 'errored' : 'completed',\s+status: execution\.toolResultIsError \? 'error' : 'complete'/u
    )
  })
})
