import { object } from '../sdk/returnedPages'
import type { CitationHeading } from '../session/knowledgeCitations'
import { literal } from '../start/firstInputMarkdown'
import { BY_NUMBER, once, printer, recordNumber } from './recordMarkdown'
import { searchContent } from './searchContent'

type Row = Record<string, unknown>
const quote = (text: string) => literal(searchContent(text))
const list = (v: unknown) => Array.isArray(v) ? v : []

export const listUnavailable = 'Record list unavailable. Coverage unknown. Reopen the original authorized read. No record or absence can be inferred.'

export function containsRecordList(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsRecordList)
  if (!object(value)) return false
  const meta = value.read_adapter_meta
  if (object(meta) && (meta.query_shape === 'chat.thread_recency' || meta.query_shape === 'contact.list')) return true
  // A quoted schema example in a knowledge value is not a returned page.
  return Object.values(value).some(containsRecordList)
}

// Only the contact metadata list is covered here. Never infer a person or
// invent an address or record selector from a name returned by a program.
export function contactMarkdown(page: Row, cite?: CitationHeading) {
  const { read_adapter_meta: meta, items, coverage, provenance, source, freshness } = page
  if (!object(meta) || meta.query_shape !== 'contact.list' || !Array.isArray(items) ||
      !object(coverage) || coverage.returned_count !== items.length || !object(source) ||
      !object(provenance) || !object(freshness) || typeof freshness.fetched_at !== 'string') return
  const refs = [provenance.source_refs, meta.source_refs, source.refs]
  const lines = ['## Contact metadata', 'Read ' + quote(freshness.fetched_at),
    [items.length + ' shown', typeof coverage.examined_count === 'number' && coverage.examined_count >= items.length && coverage.examined_count + ' examined',
      typeof coverage.omitted_count === 'number' && coverage.omitted_count + ' omitted',
      typeof page.total === 'number' ? 'Total ' + page.total : 'Total unknown',
      page.complete === true ? 'Requested scope covered' : 'Partial coverage', 'Absence unverified'].filter(Boolean).join(' · ')]
  if (page.nextCursor) lines.push('Repeat the same read with outer nextCursor="previous" for more.')
  const notices = new Set([...list(page.limitations), ...list(meta.limitations), ...list(source.limitations),
    ...list(page.warnings).map(w => object(w) ? w.message : w)])
  for (const note of notices) {
    if (typeof note !== 'string') return
    lines.push(quote(note))
  }
  if (cite && items.length) lines.push(...once([BY_NUMBER], cite))
  for (const item of items) {
    if (!object(item) || typeof item.ref !== 'string' || !/^person:[\da-f-]{36}$/i.test(item.ref) ||
        !refs.every(group => Array.isArray(group) && group.includes(item.ref)) ||
        typeof item.display_name !== 'string' || (item.company != null && typeof item.company !== 'string') ||
        (item.primary_email != null && typeof item.primary_email !== 'string') ||
        !Array.isArray(item.emails) || item.emails.some(email => typeof email !== 'string') ||
        Object.keys(item).some(k => !['ref','record_version','display_name','primary_email','emails','company'].includes(k))) return
    const number = cite ? recordNumber(item, printer(page, cite), cite) : ''
    lines.push('### ' + (number && number + ' ') + quote(item.display_name))
    if (item.company) lines.push('Company ' + quote(item.company))
    if (item.primary_email) lines.push('Email (primary) ' + quote(item.primary_email))
    for (const email of item.emails) if (email !== item.primary_email) lines.push('Email ' + quote(email))
  }
  return lines.join('\n')
}
