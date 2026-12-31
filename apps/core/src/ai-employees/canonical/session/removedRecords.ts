// A record SARA has just deleted for the user has nothing left to cite. A number that still stands for it leaves the
// answer here, so that the finished answer is neither held back nor told that a source could not be linked.
// Only the receipt of her own completed action counts. What anybody else deleted or closed is stopped by the evidence checks.
// The conversation the turn runs in leaves the same way: it is never a source.
import { writtenRecord } from '../runtime/receiptMarkdown'
import type { CanonicalAgentToolReferenceStore } from '../tools/executor/references'
import { isChatPath, resolveChatPath } from '../tools/executor/chatPaths'
import { inChat, ofChat, type CitationSelections } from './knowledgeCitations'
import { otherContactRef } from './recordHandles'

type Store = Pick<CanonicalAgentToolReferenceStore, 'currentTurnWorkspaceSources' | 'removedRecords'>

/** `numbers` were stored for this chat by earlier answers. `own` knows every other way to name it or its messages. */
export type OwnChat = { numbers: readonly number[]; own: (ref: string) => boolean }

export function ownChat(store: CanonicalAgentToolReferenceStore, principal: Parameters<typeof resolveChatPath>[1],
  threadId: string, numbers: readonly number[] = []): OwnChat {
  const sources = store.currentTurnWorkspaceSources, here = sources.filter(source => ofChat(threadId, source))
  // A title that another source carries too stays with that one.
  const taken = new Set(sources.flatMap(source => ofChat(threadId, source) ? [] : source.title))
  const names = new Set(['this chat', ...here.flatMap(source => [source.entity_id ?? [], taken.has(source.title) ? [] : source.title].flat())])
  return { numbers, own: ref => names.has(ref) || inChat(threadId, ref) ||
    isChatPath(ref) && inChat(threadId, resolveChatPath(store, principal, ref)) }
}

export function forgetRemovedRecord(store: Store, operation: string, result: string) {
  let receipt: unknown
  try { receipt = JSON.parse(result) } catch { return }
  const written = writtenRecord(operation, receipt)
  if (!written?.removed) return
  const refs = new Set([written.ref, otherContactRef(written.ref)]), sources = store.currentTurnWorkspaceSources
  store.removedRecords = new Set([...store.removedRecords ?? [], ...refs])
  sources.splice(0, sources.length, ...sources.filter(source => !source.entity_id || !refs.has(source.entity_id)))
}

export const CODE = /(`{3,}[\s\S]*?`{3,}|`[^`\n]*`)/
// Not an image, a link, its target or one end of a range.
const CITED = /(?<!\]\s*[–-]\s*)([ \t]*)(?<!!)\[([1-9]\d{0,5}(?:\s*,\s*[1-9]\d{0,5})*)\](?![(=]|:[ \t]*(?:https?:|mailto:|\/|<)|\s*[–-]\s*\[)/g

/** The answer without the numbers and sources of what this turn deleted, and of the chat it runs in. Everything else
 * stays as it was written. */
export function withoutRemovedRecords<T extends { content: string; details?: string; sources?: unknown[] }>(answer: T, removed: Store['removedRecords'], selections: CitationSelections = [], chat?: OwnChat): T {
  if (!removed?.size && !chat) return answer
  const gone = new Set([...chat?.numbers ?? [], ...selections.flatMap((source, index) => source?.entity_id && removed?.has(source.entity_id) ? [index + 1] : [])])
  const prose = (text: string) => (chat ? text.replace(/[ \t]*\[this chat\](?![(\[:])/g, '') : text).replace(CITED, (written: string, space: string, listed: string) => {
    const numbers = listed.split(',').map(Number), kept = numbers.filter(number => !gone.has(number))
    return kept.length === numbers.length ? written : kept.length ? space + '[' + kept.join(', ') + ']' : ''
  })
  const clean = (text: string) => text.split(CODE).map((part, index) => index % 2 ? part : prose(part)).join('')
  const about = (source: unknown) => {
    const record = source && typeof source === 'object' ? source as Record<string, unknown> : undefined
    const named = record ? [record.ref ?? record.reference, record.entity_id, record.url, record.title] : [source]
    return named.some(ref => typeof ref === 'number' ? gone.has(ref)
      : typeof ref === 'string' && (removed?.has(ref) || gone.has(Number(/^\[?(\d+)\]?$/.exec(ref)?.[1])) || chat?.own(ref)))
  }
  return { ...answer, content: clean(answer.content).trim() ? clean(answer.content) : answer.content, ...(answer.details ? { details: clean(answer.details) } : {}),
    ...(answer.sources ? { sources: answer.sources.filter(source => !about(source)) } : {}) }
}
