import { isDeepStrictEqual } from 'node:util'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { ChatProgramMemoryLineage } from '../../ai-employees/canonical/runtime/chatMemoryPassWire'
import type { ChatMemoryPassSource } from '../chat/memory-pass/ChatMemoryPassTrigger'
import type { MemoryCommitSource } from './MemoryCommitService'

/** A session note cites the assistant's words. Its run also carries every program
 * proof behind that answer, even when none of the result text is quoted. */
export async function readChatNoteProgram(db: Kysely<Database>, scope: ChatMemoryPassSource,
  selected: readonly { source: MemoryCommitSource; quote: string }[], offers: readonly MemoryCommitSource[]) {
  const assistant = selected[0]?.source
  if (!assistant?.programDerived?.length || assistant.type !== 'chat_message' || assistant.role !== 'assistant' ||
      assistant.id !== scope.replyMessageId || selected.some(({ source, quote }) =>
        source !== assistant || !quote.trim() || !assistant.text.includes(quote))) return
  const offered = new Map<string, MemoryCommitSource>()
  for (const ref of assistant.programDerived) {
    const step = offers.find(item => item.ref === ref)
    if (!step?.program || step.type !== 'agent_session_step' || step.role !== 'tool' ||
        step.program.replyId !== assistant.id || offered.has(step.id)) return
    offered.set(step.id, step)
  }

  const { readChatProgramMemorySteps, chatProgramMemorySourcesCurrent } =
    await import('../../ai-employees/canonical/runtime/chatMemoryPassWire')
  // Re-read the complete reply, not just the requested step IDs. A missing,
  // extra, redirected or no-longer-readable step invalidates the whole note.
  const current = async (tx: Kysely<Database>) => {
    const rows = await readChatProgramMemorySteps(tx, scope, [assistant.id])
    if (rows.length !== offered.size || new Set(rows.map(step => step.id)).size !== rows.length) return false
    for (const row of rows) {
      const offer = offered.get(row.id)
      if (!offer?.program || !row.evidence || row.runId !== scope.sourceRunId || row.turnId !== scope.turnId ||
          row.userMessageId !== scope.userMessageId || row.replyId !== assistant.id ||
          !isDeepStrictEqual(row.evidence.sources.sourceRefs, offer.program.sourceRefs) ||
          !isDeepStrictEqual(row.evidence.reads, offer.program.reads) ||
          (typeof row.evidence.result === 'string' ? row.evidence.result : JSON.stringify(row.evidence.result)) !== offer.text ||
          !await chatProgramMemorySourcesCurrent(tx, scope, row)) return false
    }
    return true
  }
  if (!await current(db)) return
  const lineage: ChatProgramMemoryLineage = { thread_id: scope.threadId, session_id: scope.sessionId,
    steps: [...offered.keys()].map(step_id => ({ step_id, reply_id: assistant.id })) }
  return { lineage: new Map([[scope.sourceRunId, lineage]]), current }
}
