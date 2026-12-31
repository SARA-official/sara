import { readSummaryHash } from '../ai-employees/canonical/runtime/readWorkingSummary'

/**
 * A wake row keeps a REFERENCE to B's scratchpad instead of a copy of it.
 * The notes already live once, in their own home (atomic units labelled `sara.chat_note` on the
 * chat thread, read by ChatNoteService.readCurrent). The copy that every wake used to carry grew
 * with the whole scratchpad (853 notes, 3.5 MB, stored twice per wake on 2026-11-13).
 * The exact text the model saw stays pinned in `proactive_instruction_text`; this reference only
 * has to answer "has the scratchpad changed since this wake" (hash) and state, with numbers, what
 * the wake did not copy (rule 1: the cut is explicit, never implied complete).
 */
export const PROACTIVE_NOTEBOOK_REFERENCE_SCHEMA = 'sara.proactive-notebook-ref.v1' as const

type NotebookLike = {
  thread_id?: unknown; status?: unknown; complete?: unknown; omitted_count?: unknown
  limitations?: unknown; notes?: unknown
} | null | undefined

export function buildProactiveNotebookReference(notebook: NotebookLike) {
  const list = notebook?.notes
  const notes = Array.isArray(list) ? list as Array<{ unit_id?: unknown; observed_at?: unknown }> : []
  // readCurrent sorts newest first; the first and last entry bound the captured scratchpad.
  const newest = notes[0], oldest = notes[notes.length - 1]
  return {
    schema: PROACTIVE_NOTEBOOK_REFERENCE_SCHEMA,
    summary_hash: readSummaryHash(notebook ?? null),
    thread_id: notebook?.thread_id ?? null,
    status: notebook?.status ?? 'unavailable',
    complete: notebook?.complete === true,
    omitted_count: typeof notebook?.omitted_count === 'number' ? notebook.omitted_count : 0,
    limitations: Array.isArray(notebook?.limitations) ? notebook.limitations : [],
    notes_total: notes.length,
    notes_copied_into_this_wake: 0,
    newest_unit_id: newest?.unit_id ?? null,
    newest_observed_at: newest?.observed_at ?? null,
    oldest_observed_at: oldest?.observed_at ?? null,
    notes_home: { label_key: 'sara.chat_note', object_type: 'chat_thread', reader: 'ChatNoteService.readCurrent' },
  }
}

/** Hash of the scratchpad as captured at wake time: the stored reference, or the inline copy of older rows. */
export function capturedNotebookHash(payload: Record<string, any>): string | null {
  if (payload.chat_notebook !== undefined) return readSummaryHash(payload.chat_notebook)
  const reference = payload.chat_notebook_ref
  return reference?.schema === PROACTIVE_NOTEBOOK_REFERENCE_SCHEMA && typeof reference.summary_hash === 'string'
    ? reference.summary_hash : null
}
