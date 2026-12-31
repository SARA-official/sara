import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Structural guard for the canonical tool-call dispatch seam.
 *
 * Runtime suites cover observable single/batch behavior, settlement ordering, duplicate-visible
 * reply refusal, and thrown-dispatch recovery. This file guards the property those tests cannot
 * observe: neither scheduling branch may re-inline preparation, authorization, write-ahead, or
 * dispatch. Both must call the same local `executeOneToolCall` seam.
 */

const runtimeDir = path.resolve(process.cwd(), 'src/ai-employees/canonical/runtime')
const loopPath = path.join(runtimeDir, 'loop.ts')
const enrichmentPath = path.join(runtimeDir, 'tool-execution/payloadEnrichment.ts')
const directTextPersistencePath = path.join(
  runtimeDir,
  'tool-execution/directChatReplyPersistence.ts'
)

async function readLoopSource(): Promise<string> {
  return readFile(loopPath, 'utf8')
}

function countOccurrences(source: string, needle: string): number {
  return source.split(needle).length - 1
}

describe('canonical single and batch tool-call dispatch seam', () => {
  it('the execution-payload contract is built in exactly one place', async () => {
    const source = await readLoopSource()

    // One OCC-injection call site, one chat-reply enrichment call site, one evidence-report
    // enrichment call site — all inside `prepareToolExecutionPayload`.
    expect(countOccurrences(source, 'await injectHiddenOccTimestamps({')).toBe(1)
    expect(countOccurrences(source, 'enrichChatMessageCreatePayload({')).toBe(1)
    expect(countOccurrences(source, 'enrichWorkspaceEvidenceReportPayload({')).toBe(1)
    expect(countOccurrences(source, 'const prepareToolExecutionPayload = async (')).toBe(1)
  })

  it('single and all batch scheduling branches call the same execute-one seam', async () => {
    const source = await readLoopSource()
    const directTextSource = await readFile(directTextPersistencePath, 'utf8')

    const seam = source.indexOf('const executeOneToolCall = async (')
    const batchCall = source.indexOf('if (turn.toolCalls.length > 1 ||')
    const singleCall = source.indexOf('const toolCall = turn.toolCalls[0]')
    expect(seam).toBeGreaterThan(-1)
    expect(batchCall).toBeGreaterThan(seam)
    expect(singleCall).toBeGreaterThan(batchCall)

    const batchRegion = source.slice(batchCall, singleCall)
    const singleRegion = source.slice(singleCall)
    // Task, bounded read-wave, and barrier admission all route through one batch-local caller.
    expect(countOccurrences(batchRegion, 'executeOneToolCall({')).toBe(1)
    expect(countOccurrences(singleRegion, 'executeOneToolCall({')).toBe(1)
    expect(source).not.toContain('const executeBatchToolCall = async (')

    // Preparation is owned once in loop.ts by executeOneToolCall. Direct-text rescue remains in
    // its existing extracted module and receives that same preparation closure.
    expect(countOccurrences(source, 'await prepareToolExecutionPayload(')).toBe(1)

    expect(countOccurrences(directTextSource, 'await prepareToolExecutionPayload(')).toBe(1)
    expect(directTextSource).toContain('prepareToolExecutionPayload,')
  })

  it('the seam exclusively owns authorization, write-ahead, dispatch, and result parsing', async () => {
    const source = await readLoopSource()
    const enrichment = await readFile(enrichmentPath, 'utf8')
    const seamStart = source.indexOf('const executeOneToolCall = async (')
    const seamEnd = source.indexOf(
      'const { emitRunTerminal, persistCommittedTerminalEvents, markTerminalEmitted }',
      seamStart
    )
    const seamSource = source.slice(seamStart, seamEnd)

    expect(enrichment).toContain('chat_message_create was already executed for this chat wakeup')
    expect(enrichment).toContain(
      "DUPLICATE_VISIBLE_CHAT_REPLY_ERROR_CODE = 'DUPLICATE_CHAT_MESSAGE_CREATE'"
    )
    expect(source).not.toContain('chat_message_create was already executed for this chat wakeup')
    expect(countOccurrences(source, 'resolveDuplicateVisibleChatReplyRefusal({')).toBe(1)
    expect(countOccurrences(source, 'validateSelectedToolsBeforeVisibleReply({')).toBe(1)
    expect(countOccurrences(source, 'await beginStepRecord(')).toBe(1)
    expect(countOccurrences(source, 'sourceAdapter.executeTool({')).toBe(2)
    expect(countOccurrences(source, 'await sourceAdapter.executeTool({')).toBe(1)
    expect(seamSource).toContain("await invokeHarnessHooks('before_tool_execution'")
    expect(seamSource).toContain('await beginStepRecord(')
    expect(seamSource).toContain('await sourceAdapter.executeTool({')
    expect(seamSource).toContain('parsedToolError: parseToolResultError(toolResult)')
    expect(seamSource.indexOf('await beginStepRecord(')).toBeLessThan(
      seamSource.indexOf('await sourceAdapter.executeTool({')
    )
  })
})
