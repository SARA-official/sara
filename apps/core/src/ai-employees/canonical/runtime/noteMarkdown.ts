// Notes as numbered text, like mail, calendar and knowledge.
import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { recordMoment } from './knowledgePresentation'
import { BY_NUMBER, carrierFields, DATA_ONLY, printer, READER, readNotes, readScope, recordFields, recordNumber } from './recordMarkdown'
import { quoteLines, searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>

/** One note in one line, for a list that is about something else. A field the row does not have is left out. */
export function noteLine(row: Row, cite?: CitationHeading): string {
  const title = workspaceRecordSourceTitle(row)
  const number = cite?.(title, row.ref).trim() || (typeof row.ref === 'string' && cite?.handle ? cite.handle(row.ref) : '')
  const changed = recordMoment(row.updated_at)
  const passage = typeof row.source_excerpt === 'string'
  const stored = passage ? row.source_excerpt : row.preview_text
  const text = typeof stored === 'string' ? searchContent(stored.replace(/\s+/g, ' ').trim()) : ''
  return [(number && number + ' ') + literal(visibleTitle(title)), changed && 'changed ' + changed,
    text && 'text ' + literal(text) + (row.source_excerpt_is_full_body === true ? '' : passage ? ' (passage around the match)' : ' (beginning only)')]
    .filter(Boolean).join(' · ')
}

const quote = quoteLines
const SHOWN = new Set(['ref', 'title', 'preview_text', 'word_count', 'status', 'pinned', 'updated_at', 'created_at', 'folder_ref', 'owned_by_me', 'source_excerpt',
  'source_excerpt_is_full_body', 'body_text', 'body_text_truncated', 'body_available', 'body_character_offset', 'body_total_characters'])
// Shown by the entries and the first line themselves: the order, the counts, the marks at each text.
const REPEATED = ['Search matches a literal case-insensitive phrase', 'Note folders are not enumerable', 'Each source_excerpt is at most',
  'Matching positions', 'Body characters', 'This continuation is a body fragment', 'Notes are ordered by last change', 'Deleted notes are excluded']
export const noteWords = (note: string) => REPEATED.some(start => note.startsWith(start)) ? ''
  : note.replace(/^Literal search covered (\w+) notes with readable.*$/s, 'Searched were $1 notes with readable text.')

/** Notes of a search, a list or an opened note. Parts of one note that arrive as several pages are one entry. */
export function noteMarkdown(page: Row, cite?: CitationHeading, continued = false): string | undefined {
  const meta = page.read_adapter_meta
  const shape = object(meta) ? String(meta.query_shape) : ''
  if (!object(meta) || !shape.startsWith('note.') || !Array.isArray(page.records)) return
  const records = page.records.filter(object)
  if (records.length !== page.records.length || records.some(row => typeof row.ref !== 'string' || !row.ref.startsWith('note:') || row.content_fragment !== undefined)) return
  const print = printer(page, cite)
  const notes = new Map<unknown, Row[]>()
  for (const row of records) notes.set(row.ref, [...notes.get(row.ref) ?? [], row])
  const blocks = [...notes.values()].map(parts => {
    const row = parts[0]!, last = parts.at(-1)!
    const changed = recordMoment(row.updated_at, print.zone), created = recordMoment(row.created_at, print.zone)
    const body = parts.map(part => typeof part.body_text === 'string' ? part.body_text : '').join('')
    const start = typeof row.body_character_offset === 'number' ? row.body_character_offset : 0
    const whole = row.source_excerpt_is_full_body === true
    return ['### ' + [recordNumber(row, print, cite), literal(visibleTitle(workspaceRecordSourceTitle(row)))].filter(Boolean).join(' '),
      [changed && 'Changed ' + changed, created && created !== changed && 'written ' + created, typeof row.word_count === 'number' && row.word_count + ' words',
        row.status !== 'active' && typeof row.status === 'string' && row.status, row.pinned === true && 'pinned', row.owned_by_me === false && 'shared by another user'].filter(Boolean).join(' · '),
      ...recordFields(row, print, SHOWN),
      body && (start || last.body_text_truncated === true ? 'Characters ' + (start + 1) + ' to ' + (start + body.length) + (last.body_text_truncated === true
        ? ', the text goes on. For the rest repeat the same read with page next.' : ', the note ends here.') : 'Whole text') + '\n' + quote(body),
      !body && typeof row.source_excerpt === 'string' && (whole ? 'Whole text' : 'Passage around the match') + '\n' + quote(row.source_excerpt),
      !body && typeof row.source_excerpt !== 'string' && (typeof row.preview_text === 'string' && row.preview_text ? 'Beginning\n' + quote(row.preview_text) : 'No text stored.'),
      row.body_available === false && 'The text of this note is not readable.'].filter(Boolean).join('\n')
  })
  const search = shape === 'note.literal_search'
  return ['## ' + (search ? 'Note search' : shape === 'note.direct_lookup' ? 'Opened note' : 'Notes'),
    [readScope(page, notes.size, notes.size === records.length ? 'matching notes' : '', undefined, continued), shape === 'note.recency' && 'last changed first'].filter(Boolean).join(' · '),
    readNotes(page, cite, [...search ? ['The search finds the exact words in titles and texts, not their meaning. Another spelling can find more.'] : [],
      ...records.length && cite ? [BY_NUMBER] : []], noteWords).join('\n'),
    records.length > 0 && DATA_ONLY, ...blocks, ...carrierFields(page, cite), ...carrierFields(meta, cite, READER)].filter(Boolean).join('\n\n')
}
