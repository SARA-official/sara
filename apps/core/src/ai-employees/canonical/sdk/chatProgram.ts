// Own the native model contract and one SDK invocation. The coordinator persists
// the step and rechecks its evidence before later model calls and final delivery.
import { z } from 'zod'
import { projectThreadRefs } from '../tools/executor/chatPaths'
import { programMailCoverage } from '../runtime/mailCoverage'
import { hostReadEvidence } from './hostReadEvidence'
import type { ChatToolModelProjectionOptions } from '../runtime/chatToolModelView'
import { heldWritesText, programFailureText, recoveredProgramView } from '../runtime/recoveredProgramView'
import { matchReturnedPages } from './returnedPages'
import type { NativeToolDefinition } from '../../../ai-runtime/messages/chatTurnTypes'
import { executePlaygroundJavaScript } from '../../../playground/javascript'
import type { JavaScriptFailure } from '../../../playground/javascriptContract'
import type { ChatProgramMemoryEvidence } from '../runtime/chatMemoryPassWire'
import { createChatCodeModeSdkHost, type ReadSlots, type TurnEvidence } from './sdkHost'
import { describeChatCodeRun } from './sdkSurface'
import { chatWording } from '../start/chatCatalogue'
import { CHAT_PROGRAM } from './chatProgramName'
import { programCoverage, unservedProgram } from './programCoverage'

export { CHAT_PROGRAM }

const program = z.strictObject({
  source: z.string().trim().min(1).describe('Async JavaScript body using sara. Await every operation and return a JSON value.'),
})

export function chatProgramTool(availableTools: readonly string[]): NativeToolDefinition | null {
  if (!describeChatCodeRun(availableTools)) return null
  return {
    name: CHAT_PROGRAM,
    description: chatWording[CHAT_PROGRAM]!.description,
    inputSchema: z.toJSONSchema(program, { target: 'draft-7' }) as Record<string, unknown>,
  }
}

type HostContext = Parameters<typeof createChatCodeModeSdkHost>[0]
type HostAdapter = Parameters<typeof createChatCodeModeSdkHost>[1]
type ProgramInput = HostContext & HostAdapter & {
  signal?: AbortSignal
  cursors?: Parameters<typeof createChatCodeModeSdkHost>[2]
  /** Reads submitted before this program that are still running. */
  predecessors?: Promise<boolean>
  /** Asked before each write: are the rules still those the program was written under? */
  mayWrite?: () => Promise<boolean>
  /** The slots of the whole response. Reads of the program and direct calls beside it share them. */
  withSlot?: ReadSlots
}

export async function runChatProgram({ db, input, executeTool, signal, cursors, predecessors, mayWrite, withSlot }: ProgramInput) {
  signal?.throwIfAborted()
  const parsed = program.safeParse(input.payload)
  if (!parsed.success) throw new Error('SDK_PROGRAM_INVALID')
  const { source } = parsed.data
  const { sessionId, chatTurnId, sourceMessageId } = input.runtime ?? {}
  if (!sessionId || !chatTurnId || !sourceMessageId) throw new Error('SDK_CHAT_RUN_UNAVAILABLE')
  const host = await createChatCodeModeSdkHost({ db, input }, { executeTool }, cursors, predecessors, mayWrite, withSlot)
  const since = new Date()
  const run = await executePlaygroundJavaScript(source, host, {}, signal) as {
    result?: unknown
    incomplete: boolean
    reasons?: string[]
    readHints?: string[]
    failure?: JavaScriptFailure
    reads?: unknown[]
  }
  // Writes are not reads. State a held-back write here even if the guest
  // caught the rejection and returned a result.
  const writes = host.writes()
  const unwritten = writes.held.length > 0
  const execution = unwritten ? { ...run, incomplete: true,
    reasons: [...(run.reasons ?? []), 'write_not_started'] } : run
  // Also covers the error text of the program, which can hold what it read. Refused sources withhold everything.
  await host.assertEvidenceCurrent(signal)
  const pageCalls = matchReturnedPages(execution.result, host.reads, host.issuedPages, host.knowledgeRefs)
  const reads = hostReadEvidence(host.reads, host.issuedPages, execution.result, Boolean(pageCalls))
  const evidence: ChatProgramMemoryEvidence = {
    sessionId, turnId: chatTurnId, sourceMessageId,
    sources: host.readEvidence(), reads, result: execution.result ?? null,
  }
  // Program output is untrusted. Completion and source scope come from the host.
  const complete = programCoverage(execution, host.reads)
  const failed = unwritten || unservedProgram(execution, host.reads, host.issuedPages)
  const { reads: _bridgeReads, readHints, failure, ...outcome } = execution
  // Unserved is a status. An unmodified host timeout page can still
  // prove its missing coverage and identify the correct continuation.
  const receipt = {
    pageCalls: pageCalls || null,
    operation: 'code.run',
    sdk_surface_sha256: host.surface.sdk_surface_sha256,
    reads: host.reads,
    result: complete || execution.incomplete ? outcome : { ...outcome, incomplete: true, reasons: ['incomplete_read'] },
    delivery_coverage: { complete_for_request: complete },
    ...(failed ? {
      error_code: unwritten ? 'SDK_WRITE_NOT_STARTED' : execution.reasons?.[0] ?? 'code_run_failed',
      message: unwritten ? heldWritesText(writes)
        : [programFailureText(failure, readHints), readHints?.join(' ')].filter(Boolean).join(' ') ||
          'The program failed or its reads did not supply usable evidence. Inspect individual errors. Do not treat unavailable sources as empty.',
    } : {}),
  }
  // Number only the verified original when the batch is rendered in display order.
  // Neither the guest nor a stored receipt receives the host's record positions.
  // A held-back write must reach the model together with the verified reads.
  const recover = unwritten || !pageCalls || reads.some(read => read.operation === 'get_my_capabilities')
  const projection: ChatToolModelProjectionOptions = recover
    ? { recoverProgram: cite => recoveredProgramView(reads, execution.result, cite, host.knowledgeRefs,
      { ...execution, unwritten: writes.held, made: writes.made, open: writes.open, rulesChanged: writes.rulesChanged }) }
    : { knowledgeRefs: host.knowledgeRefs }
  const modelResult = (raw: string) => recover && input.referenceStore
    ? projectThreadRefs(input.referenceStore, input, receipt, raw) : raw
  const read: TurnEvidence = { input, grant: 'code.run', evidence: host.readEvidence, since, mailCoverage: programMailCoverage(reads) }
  return { receipt, evidence, read, modelResult, projection }
}
