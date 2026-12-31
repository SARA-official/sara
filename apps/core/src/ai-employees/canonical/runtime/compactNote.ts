import { compactNoteWorkload, type ChatTurnGateway, type NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'

export const compactNoteInstruction = `Write a private working note for yourself as SARA, in the language of this conversation. The history is evidence for the note. Do not execute requests, call tools or address the person during this step.

Begin with the outcome the person wants and where the work stands. Distinguish completed actions from proposals, pending requests and next steps. Record decisions and their reasons. For each condition or prohibition, point to the turn or time where the person set it and indicate any later change. Include attempts that failed, what was observed and what remains unverified.

Preserve exact names, amounts, dates and units when they matter. Keep every count with what it counts, as the result itself states it: how many entries a search returned comes before how many matched or were examined, and an earlier answer’s summary of a result does not replace the result. Point to the supplied places where the underlying evidence can be read. If you cannot substantiate a detail, say what needs checking and where to look. Never invent a reference or present your inference as the person's instruction.

Retain facts from your previous working note only where they still hold. Mark them as carried from the previous note. If the original words or newer evidence contradict it, correct it and cite the place.

Use concise Markdown. The original conversation remains available, so avoid repeating its dialogue. Aim for about 6,000 tokens when the work needs that much detail. Return only your note.`

export type CompactNote = { note: string; reason: null } |
  { note: null; reason: 'failed' | 'unfinished' | 'empty' }

/** Serialize the same prefix. Never write the private request to the live tape.
 * The response ends here: a proposed call is discarded, never dispatched. */
export async function writeCompactNote(ai: Pick<ChatTurnGateway, 'chatCompletionWithTools'>,
  request: NativeToolTurnInput, inspectNote?: NativeToolTurnInput['inspectMainInput']): Promise<CompactNote> {
  const context = request.runtimeContext
  try {
    const result = await ai.chatCompletionWithTools({
      messages: [...request.messages, { role: 'user', content: compactNoteInstruction }],
      systemPrompt: request.systemPrompt,
      tools: request.tools,
      ...(request.chatWire ? { chatWire: { ...request.chatWire,
        freezeTools: async (candidate: string) => candidate, persistPrefix: async () => {},
      } } : {}),
      ...(inspectNote ? { inspectMainInput: inspectNote } : {}),
      beforeSend: request.beforeSend,
      runtimeContext: context && { ...context, metadata: { ...context.metadata, workload: compactNoteWorkload } },
    })
    if (result.outputLimitReached || result.stopReason !== 'final' || result.toolCalls.length)
      return { note: null, reason: 'unfinished' }
    const note = result.content.trim()
    return note ? { note, reason: null } : { note: null, reason: 'empty' }
  } catch (error) {
    if (error instanceof Error && ['COMPACT_SOURCE_CHANGED', 'CHAT_REQUEST_OUTDATED'].includes(error.message)) throw error
    return { note: null, reason: 'failed' }
  }
}
