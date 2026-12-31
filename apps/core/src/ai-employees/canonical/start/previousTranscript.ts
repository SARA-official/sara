import { answerBody, markedAnswer, unmarkSources } from './previousMarks'
import { literal } from './firstInputMarkdown'
import { searchContent } from '../runtime/searchContent'

type Original = { thread_id: string; role: string; content: string | null }
type Part = { source_deleted?: boolean; ref: string; role: string; speaker?: string; content: string; truncated?: boolean;
  test_material?: boolean; chunk_start?: number; chunk_end?: number }

export function priorTranscript(thread: string, parts: readonly Part[], authorized: Map<string, Original>, marks: ReadonlySet<string> = new Set()) {
  const groups = new Map<string, { original: string; label: string; spans: [number, number][] }>()
  for (const part of parts) {
    const row = authorized.get(part.ref.slice('chat_message:'.length))
    if (!row || 'chat_thread:' + row.thread_id !== thread || row.role !== part.role ||
        typeof row.content !== 'string' || typeof part.content !== 'string') return
    const body = answerBody(part.content, part.source_deleted === true)
    const text = part.truncated ? body.replace(/ \[…\]$/u, '') : body
    const start = part.chunk_start ?? 0
    const end = part.chunk_end ?? start + text.length
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
        end > row.content.length || end - start !== text.length || row.content.slice(start, end) !== text && unmarkSources(row.content.slice(start, end)) !== text) return
    const entry = groups.get(part.ref) ?? { original: row.content, label: (part.speaker || part.role) +
      (part.test_material ? ' (test material)' : ''), spans: [] }
    entry.spans.push([start, end])
    groups.set(part.ref, entry)
  }
  if (!groups.size) return
  const lines: string[] = []
  const markdown: string[] = []
  let partial = false
  for (const [ref, { original, label, spans }] of groups) {
    let end = 0
    const segments = [label + ': ']
    for (const [a, b] of spans.sort(([a], [b]) => a - b).concat([[original.length, original.length]])) {
      if (a > end) {
        partial = true
        segments.push(' [' + (a - end) + ' characters not read, reopen the chat transcript] ')
      }
      if (b > end) segments.push(original.slice(Math.max(a, end), b))
      end = Math.max(end, b)
    }
    const line = segments.join('')
    lines.push(line)
    markdown.push(markedAnswer(literal(searchContent(line)), marks.has(ref.slice('chat_message:'.length))))
  }
  return { value: lines.join('\n'), partial, ...(marks.size && { markdown: markdown.join('\n') }) }
}
