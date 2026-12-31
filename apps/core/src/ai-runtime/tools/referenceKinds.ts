/** task:<uuid>, atomic_unit:<uuid>: the reference of a record as a read prints it. */
export const typedReference = /^([a-z][a-z0-9_]*):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i

// Kinds whose fields carry another word for the same record. Any other kind is named as its field is.
const kindWords: Record<string, readonly string[]> = {
  person: ['person', 'contact'], contact: ['person', 'contact'], asset: ['asset', 'document'], document: ['asset', 'document'],
  atomic_unit: ['atomic_unit', 'knowledge_unit', 'unit'], knowledge_unit: ['atomic_unit', 'knowledge_unit', 'unit'],
  email_message: ['email_message', 'message', 'mail'], chat_message: ['chat_message', 'message'],
  calendar_event: ['calendar_event', 'event'], record_type: ['record_type', 'entity_type'], integration_account: ['integration_account', 'source_account', 'mailbox'],
}
const recordWords = ['task', 'subtask', 'board', 'company', 'initiative', 'note', 'hat', ...new Set(Object.values(kindWords).flat())]
const stem = (field: string) => field.replace(/(?:^|_)ids?$/u, '')
const named = (field: string, words: readonly string[]) => words.some(word => field === word || field.endsWith('_' + word))

export const wordsOfKind = (kind: string): readonly string[] => kindWords[kind.toLowerCase()] ?? [kind.toLowerCase()]
/** task_id and parent_task_ids take a task. */
export const fieldTakesKind = (field: string, kind: string) => named(stem(field), wordsOfKind(kind))
/** True for a person in task_id. A field whose name says no kind, such as owner_id, never excludes one. */
export const fieldNamesOtherKind = (field: string, kind: string) => !fieldTakesKind(field, kind) && named(stem(field), recordWords)
/** Fields of our own records. They hold no number of their own, so "3" can only mean the heading [3]. */
export const ownRecordField = (field: string) => /_ids?$/u.test(field) && named(stem(field), recordWords)
