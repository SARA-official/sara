// The same alternatives govern provider wording, SDK inputs and direct calls.
// A question outside topic_search documents intent only. It never filters a transcript or a list.
export const chatReadForms = {
  thread_recency: { contracts: ['fact', 'list', 'verify'], required: [], excluded: ['record_ref', 'topic_terms'] },
  topic_search: { contracts: ['fact', 'list', 'verify', 'research', 'explain', 'relationship'], required: ['question'], excluded: ['record_ref'] },
  transcript: { contracts: ['fact', 'list', 'verify', 'research', 'explain', 'relationship', 'aggregate'], required: ['record_ref'], excluded: ['title', 'date_range', 'include_archived', 'topic_terms'] },
  memory_receipt: { contracts: ['fact', 'list'], required: ['record_ref'], excluded: ['title', 'question', 'date_range', 'include_archived', 'topic_terms'] },
  run_summary: { contracts: ['fact', 'list'], required: ['record_ref'], excluded: ['title', 'date_range', 'include_archived', 'topic_terms', 'page'] },
} as const

export type ChatReadMode = keyof typeof chatReadForms

/** Structural keys in data.query only. Search terms and conversation titles are always literal inputs. */
export function chatQueryField(field: string) {
  if (['message', 'messages', 'content', 'body', 'first_message', 'last_message', 'message_text', 'q', 'keyword', 'search'].includes(field)) return 'text'
  if (['conversation_id', 'conversation', 'thread_ref', 'chat_id', 'ref', 'read_path', 'readPath', 'message_ref', 'record_ref'].includes(field)) return 'thread_ref'
  return field === 'updated_at' ? 'date' : field
}
