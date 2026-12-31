import { describe, expect, it } from 'vitest'
import { hostReadEvidence } from '../sdk/hostReadEvidence'
import { chatToolModelView } from './chatToolModelView'
import { recoveredProgramView } from './recoveredProgramView'

const cursor = 'pg_' + 'a'.repeat(32)
const page = (title: string) => ({ complete: true, items: [{ title, value: title + ' value', observed_at: 'then', recorded_at: 'then' }],
  source: { titles: [title], limitations: [] }, coverage: { shown: 1, has_more: false, absence_proven: false },
  total: null, nextCursor: null })
const read = (call: number, operation: string, extra: Record<string, unknown> = {}) => ({
  call, operation, complete: true, rows: 1 as number | null, nextCursor: null as string | null,
  resumeCursor: null as string | null, ...extra,
})

// The same projection the chat uses: host reads, program end and the stored receipt.
function markdown(reads: ReturnType<typeof read>[], pages: unknown[], end: Parameters<typeof recoveredProgramView>[4] & object) {
  const issued = new WeakMap<ReturnType<typeof read>, unknown>()
  reads.forEach((item, index) => { if (pages[index]) issued.set(item, pages[index]) })
  const bound = hostReadEvidence(reads, issued, end.result, false)
  return chatToolModelView('sara_code_mode', {}, '{}', !end.incomplete,
    { recoverProgram: cite => recoveredProgramView(bound, end.result, cite, undefined, end) })
}

describe('program status beside individual host reads', () => {
  it('shows the validation message from the host, masking references and withholding denied details', () => {
    const reason = 'Use the full path of chat_thread:00000000-0000-4000-8000-000000000001.'
    const text = markdown([read(1, 'data.query', { complete: false, rows: null, reason }),
      read(2, 'workspace_read', { complete: false, rows: null, reason: 'denied detail' })],
      [{ error_code: 'SCHEMA_VALIDATION_FAILED', message: reason }, { error_code: 'PERMISSION_DENIED', message: 'denied detail' }],
      { incomplete: true, result: null })
    expect(text).toContain('Use the full path')
    expect(text).not.toMatch(/chat_thread:|00000000|denied detail/)
  })

  it('separates returned, timed out, failed and unfinished reads when the program hits its time limit', () => {
    const text = markdown([
      read(1, 'knowledge.search'),
      read(2, 'knowledge.changes', { complete: false, rows: 0, nextCursor: cursor, reason: 'time_limit' }),
      read(3, 'knowledge.changes', { complete: false, rows: null, reason: 'The source failed.' }),
      read(4, 'knowledge.search', { complete: false, rows: null }),
    ], [page('Kept original'), { items: [], complete: false, nextCursor: cursor },
      { error_code: 'UPSTREAM_TIMEOUT', message: 'The source failed.' }],
    { incomplete: true, reasons: ['wall_time_limit'] })

    expect(text).toContain('stopped before returning a result · `time limit of the whole program, 30 s`')
    expect(text).toContain('Reads started: 4. 1 returned data, 1 interrupted by a time limit, 1 failed, 1 without a returned page.')
    expect(text).toContain('The program as a whole is incomplete.')
    expect(text).toContain('Kept original value')
    expect(text).toContain('Read 3 · knowledge.changes · failed · time limit reached')
    expect(text).toContain('Read 4 · knowledge.search · no page returned')
    expect(text).toContain('nextCursor="previous"')
    expect(text).not.toContain(cursor)
    expect(text).not.toMatch(/No read timed out|1 returned data\. |# Reads in this program|All reads covered|Requested scope covered/)
  })

  it('offers a continuation only where a position is still pending', () => {
    const text = markdown([
      read(1, 'knowledge.search', { complete: false, rows: null, nextCursor: cursor, resumeCursor: cursor }),
      read(2, 'knowledge.changes', { complete: false, rows: null }),
      read(3, 'knowledge.search', { complete: false, rows: null, nextCursor: cursor, resumeCursor: cursor, reason: 'The source failed.' }),
    ], [], { incomplete: true, reasons: ['wall_time_limit'] })
    const block = (call: number) => text.split('\n').find(line => line.startsWith('Read ' + call + ' ·'))!
    expect(block(1)).toContain('no page returned')
    expect(block(1)).toContain('nextCursor="previous"')
    expect(block(2)).not.toContain('nextCursor')
    expect(block(3)).not.toContain('nextCursor')
    expect(text).toContain('The 30 s limit covers the whole program.')
    expect(text).not.toContain(cursor)
  })

  it('shows the page of any reader as text beside its verified neighbours, never as a receipt', () => {
    const ref = 'note:00000000-0000-4000-8000-000000000003'
    const note = { status: 'success', complete: true, nextCursor: cursor, total: null, local_time_zone: 'Europe/Vienna', warnings: [], provenance: { source_refs: [ref] },
      items: [{ ref, title: 'Plan', status: 'active', updated_at: '2026-07-01T10:00:00Z', source_excerpt: 'the match', source_excerpt_is_full_body: true }],
      source: { refs: [ref], limitations: [] }, coverage: { returned_count: 1, has_more: true },
      read_adapter_meta: { query_shape: 'note.literal_search', source_refs: [ref], limitations: [], coverage: { has_more: true, examined_count: 3 } } }
    const text = markdown([read(1, 'knowledge.search'), read(2, 'workspace_read', { complete: true, nextCursor: cursor, workspaceScope: { entity: 'note', selectors: { domain: 'note', question: 'Plan' } } })],
      [page('Kept original'), note], { incomplete: false, result: { kept: 1 } })
    for (const part of ['Kept original value', 'Read 2 · workspace_read · note · `Plan`', '`Plan`', 'Changed Wednesday 2026-07-01 12:00 Vienna', '> the match', 'nextCursor="previous"']) expect(text).toContain(part)
    expect(text).not.toMatch(/"items"|"records"|page next|could not be verified/)
    expect(text).not.toContain(cursor)
  })

  it('states a held-back write beside the verified originals', () => {
    const end = { incomplete: true, reasons: ['write_not_started'], result: { note: 'saved' }, unwritten: ['knowledge_remember'] }
    const text = markdown([read(1, 'knowledge.search')], [page('Kept original')], end)
    expect(text).toContain('NOT WRITTEN: knowledge_remember. Nothing was saved')
    expect(text).toContain('Kept original value')
    expect(markdown([read(1, 'knowledge.search')], [page('Kept original')], { ...end, unwritten: [] })).not.toContain('NOT WRITTEN')
  })

  it('names an interrupted continuation by its question and keeps its position usable', () => {
    const scope = (question: string) => ({ workspaceScope: { entity: 'knowledge', selectors: { question } } })
    const text = markdown([read(1, 'knowledge.search', scope('First topic')),
      read(2, 'knowledge.search', { ...scope('Second topic'), complete: false, rows: null, nextCursor: cursor, resumeCursor: cursor })],
    [page('Kept original')], { incomplete: true, reasons: ['wall_time_limit'] })

    expect(text).toContain('Read 2 · knowledge.search · continued page · `Second topic` · no page returned')
    expect(text).toContain('Repeat identical arguments with outer nextCursor="previous".')
    expect(text).toContain('Reads not listed here were never started and did not fail.')
    expect(text).not.toMatch(/wall_time_limit|pg_a/)
  })

  it('delivers every original of a successful multi-read program without any failure claim', () => {
    const text = markdown([read(1, 'knowledge.search'), read(2, 'knowledge.changes')],
      [page('First original'), page('Second original')], { incomplete: false, result: { count: 2 } })

    for (const value of ['The program returned a result.', 'Reads started: 2. 2 returned data.',
      'All reads covered their requested scope.', 'First original value', 'Second original value',
      'This read covered its requested scope.', 'count'])
      expect(text).toContain(value)
    expect(text).not.toMatch(/incomplete|stopped|failed|time limit|No read timed out|# Reads in this program/)
  })
})
