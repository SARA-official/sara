import { describe, expect, it } from 'vitest'
import { prepareWorkspaceDataQuery, workspaceDataQueryResult } from './dataQueryTools'

const scope = { tenantId: 'server-tenant', userId: 'server-user' }
const payload = (entity: string, filter: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  operation: 'data.query', domain: entity === 'event' ? 'calendar' : entity, entity, filter, ...extra,
})
const prepare = (entity: string, filter: unknown[] = [], extra: Record<string, unknown> = {}) =>
  prepareWorkspaceDataQuery(payload(entity, filter, extra), scope)

describe('data.query wave 1 adapter mapping', () => {
  it('maps the requested mailbox, sender, dates and ordering to the existing email reader', () => {
    const accountId = 'c0c4253d-c7f5-409f-9581-e6d9fcf2364b'
    const filters = [
      { field: 'source_account_ids', comparison: 'eq', value: accountId },
      { field: 'from', comparison: 'eq', value: 'Götz Meidorn' },
      { field: 'date', comparison: 'gte', value: '2026-10-25' },
      { field: 'date', comparison: 'lte', value: '2026-10-25' },
    ]
    const order_by = { field: 'date', direction: 'desc' }
    const result = prepare('email', filters, { order_by, page: { size: 20 } })
    expect(result.workspace).toMatchObject({ domain: 'email', answer_contract: 'list', read_mode: 'list',
      source_account_ids: [accountId],
      participants: [{ name: 'Götz Meidorn', role: 'sender' }], order_by: 'newest_first', count: 20,
      date_range: { from: '2026-10-24T22:00:00.000Z', to: '2026-10-25T22:59:59.999Z' } })
    expect(result.applied).toMatchObject({ time_zone: 'Europe/Vienna', filter: expect.any(Array) })
    expect(prepare('email', filters, { order_by, page: 'next' })).toMatchObject({
      continuing: true, workspace: { source_account_ids: [accountId] },
    })
  })

  it('uses the established unanswered-mail recipe and preserves relevance order for a word search', () => {
    const unanswered = prepare('email', [{ field: 'unanswered', comparison: 'eq', value: true }])
    expect(unanswered.workspace).toMatchObject({ domain: 'email', read_mode: 'list', direction: 'inbound',
      reply_state: ['no_reply_detected'], noise: { policy: 'default', exclude_auto_generated: true } })
    const text = prepare('email', [{ field: 'text', comparison: 'text', value: 'invoice' }])
    expect((text.workspace as any).topic_terms).toEqual(['invoice'])
    expect(text.workspace).not.toHaveProperty('order_by')
    expect(text.applied.order).toBe('subject/sender > phrase > whole word > word start; newest_first within each tier')
    expect(text.partial).toBe(false)
    expect(text.limitations.join(' ')).toContain('every record contains the searched word')
  })

  it.each([
    ['asc', 'oldest_first'],
    ['desc', 'newest_first'],
  ])('orders a word search by the explicit date %s in two parts', (direction, expectedOrder) => {
    const result = prepare('email', [{ field: 'text', comparison: 'text', value: 'invoice' }],
      { order_by: { field: 'date', direction } })
    expect(result.workspace).toMatchObject({ topic_terms: ['invoice'], order_by: expectedOrder })
    expect(result.requested.order_by).toEqual({ field: 'date', direction })
    expect(result.applied.order).toBe(`${expectedOrder}; mails with a term as a whole word before all other hits`)
  })

  it('preserves a proved empty word-search population and its imported mailbox window', () => {
    const query = prepare('email', [{ field: 'text', comparison: 'text', value: 'missing-product' }])
    const importedWindow = [{ source_account_id: 'authorized-mailbox', provider: 'imap',
      from: '2026-04-26T00:00:00.000Z', to: '2026-11-07T00:00:00.000Z', count: 42 }]
    const limitation = '0 of 42 authorized imported mails. Mail outside the imported window and unconnected mailboxes were not searched.'
    const meta = {
      coverage: { examined_count: 42, returned_count: 0, has_more: false,
        complete_for_request: true, predicate_exhausted: true, negative_claims_allowed: true },
      continuation: { supported: true, token: null }, limitations: [limitation],
      predicate_facts: { executed: { text_search: { examined_count: 42, matched_count: 0, import_window: importedWindow } } },
    }
    const result = workspaceDataQueryResult(query, { records: [], omitted_count: 42, read_adapter_meta: meta }) as any
    expect(result.coverage).toMatchObject({ examined: 42, returned: 0, source_total: 42, has_more: false,
      coverage: 'complete', absence_proven: true, omitted: 0 })
    expect(result.omitted_count).toBe(0)
    expect(result.completeness).toBe('complete')
    expect(result.next.cursor).toBeNull()
    expect(result.read_adapter_meta.predicate_facts.executed.text_search.import_window).toEqual(importedWindow)
    expect(result.read_adapter_meta.limitations).toContain(limitation)
    expect(result.limitations_ref).toBe('limitations')

    // A word filter alone cannot turn an unexhausted or restricted read into proof of absence.
    for (const missingProof of ['predicate_exhausted', 'negative_claims_allowed']) {
      const partial = workspaceDataQueryResult(query, { records: [], read_adapter_meta: {
        ...meta, coverage: { ...meta.coverage, complete_for_request: false, [missingProof]: false },
      } }) as any
      expect(partial.coverage.absence_proven, missingProof).toBe(false)
      expect(partial.completeness, missingProof).toBe('partial')
    }
  })

  it('maps an event lower bound to the disclosed 365-day range and caps applied pages at 50', () => {
    const result = prepare('event', [{ field: 'start', comparison: 'gte', value: '2026-10-25' }],
      { page: { size: 100 } })
    expect(result.workspace).toMatchObject({ domain: 'calendar', read_mode: 'range', count: 50,
      time_range: { start: expect.any(String), end: expect.any(String) } })
    expect(new Date((result.workspace as any).time_range.end).getTime() -
      new Date((result.workspace as any).time_range.start).getTime()).toBe(365 * 24 * 60 * 60 * 1000)
    expect(result.requested).toMatchObject({ page: { size: 100 } })
    expect(result.applied).toMatchObject({ page: { size: 50 } })
    expect(result.limitations.join(' ')).toMatch(/50|partial|continuation/i)
  })

  it('keeps unfiltered task enumeration complete and discloses the fixed priority order', () => {
    const result = prepare('task', [], { order_by: { field: 'due', direction: 'desc' }, page: { size: 25 } })
    expect(result.workspace).toMatchObject({ domain: 'task', read_mode: 'open_enumeration', count: 25 })
    expect((result.workspace as any).task_filters).toBeUndefined()
    expect(result.workspace).not.toHaveProperty('due_range')
    expect(result.applied.order).toMatch(/priority/i)
    expect(result.limitations.join(' ')).toMatch(/priority/i)
  })

  it('retains the exact one-sided deadline, title and assignee under creation order', () => {
    const result = prepare('task', [
      { field: 'due', comparison: 'lte', value: '2026-03-29' },
      { field: 'title', comparison: 'text', value: '100%_literal' },
      { field: 'assignee', comparison: 'text', value: 'Alex' },
    ], { order_by: { field: 'created_at', direction: 'desc' } })
    expect(result.workspace).toMatchObject({ read_mode: 'due_scan', created_order: 'desc',
      task_filters: { title: '100%_literal' }, assignee: { name: 'Alex' } })
    expect(result.applied.due_range).toEqual({ direction: 'window', to: '2026-03-29T22:00:00.000Z', to_exclusive: true })
    expect(result.partial).toBe(false)
    expect(prepare('task', [{ field: 'due', comparison: 'gt', value: '2026-11-06T12:00:00Z' }]).applied.due_range)
      .toEqual({ direction: 'window', from: '2026-11-06T12:00:00.000Z', from_exclusive: true })
  })

  it('maps literal names and titles without widening them to a body search', () => {
    for (const entity of ['contact', 'company', 'board', 'activity']) {
      const result = prepare(entity, [{ field: 'text', comparison: 'text', value: 'Example' }])
      expect(result.workspace).toMatchObject({ domain: entity, name: 'Example' })
      expect(result.limitations.length).toBeGreaterThan(0)
    }
    const note = prepare('note', [{ field: 'title', comparison: 'text', value: 'Example' }])
    expect(note.workspace).toMatchObject({ read_mode: 'recency', note_filters: { title: 'Example' } })
    expect(note.workspace).not.toHaveProperty('query')
  })

  it('preserves task totals, overview coverage and the original cursor; ranked pages cannot prove absence', () => {
    const task = prepare('task', [], { page: 'next' })
    const adapter = { records: [{ task_id: 'task-1', id: 'task-1', title: 'Task', priority: 'urgent' }],
      read_adapter_meta: { coverage: { examined_count: 80, returned_count: 1, has_more: true,
        complete_for_request: false, predicate_exhausted: false, negative_claims_allowed: false,
        urgent_count: 7, high_count: 23, total_count: 91, priority_overview_complete: true,
        high_returned_count: 10 }, continuation: { supported: true, token: 'task-next-2' },
        limitations: ['This is a ranked task page.'] } }
    const result = workspaceDataQueryResult(task, adapter) as any
    expect(result.read_adapter_meta.coverage).toMatchObject({ urgent_count: 7, high_count: 23,
      total_count: 91, priority_overview_complete: true, high_returned_count: 10 })
    expect(result.read_adapter_meta.continuation.token).toBe('task-next-2')
    expect(result.coverage.absence_proven).toBe(false)
    expect(result.next.cursor).toBe('task-next-2')
    expect(result.records).toHaveLength(1)

    const ranked = prepare('email', [{ field: 'text', comparison: 'text', value: 'invoice' }])
    const rankedResult = workspaceDataQueryResult(ranked, { records: [], read_adapter_meta: {
      coverage: { examined_count: 25, returned_count: 0, has_more: false, complete_for_request: false,
        predicate_exhausted: false, negative_claims_allowed: false },
      continuation: { supported: false, token: null }, limitations: ['Ranked search is partial.'],
    } }) as any
    expect(rankedResult.coverage.absence_proven).toBe(false)
    expect(rankedResult.read_adapter_meta.limitations.join(' ')).toMatch(/ranked search is partial/i)
  })

  it('maps contact name and exact email separately, and refuses their unsupported conjunction', () => {
    expect(prepare('contact', [{ field: 'name', comparison: 'text', value: 'Nora Sonntag' }]).workspace)
      .toMatchObject({ domain: 'contact', read_mode: 'list', name: 'Nora Sonntag' })
    expect(prepare('contact', [{ field: 'email', comparison: 'eq', value: 'nora@example.test' }]).workspace)
      .toMatchObject({ domain: 'contact', read_mode: 'by_email', email: 'nora@example.test' })
    expect(() => prepare('contact', [
      { field: 'name', comparison: 'text', value: 'Nora Sonntag' },
      { field: 'email', comparison: 'eq', value: 'nora@example.test' },
    ])).toThrow(/combination|name.*email/i)
  })

  it.each([
    ['email', [{ field: 'city', comparison: 'eq', value: 'Wien' }]],
    ['event', [{ field: 'all_day', comparison: 'eq', value: true }]],
    ['task', [{ field: 'created_at', comparison: 'gte', value: '2026-01-01' }]],
    ['contact', [{ field: 'company', comparison: 'eq', value: 'SARA' }]],
  ])('refuses a field the existing %s reader cannot apply', (entity, filter) => {
    expect(() => prepare(entity, filter)).toThrow(/DATA_QUERY_UNSUPPORTED_FIELD/)
  })

  it('keeps tenant and actor authority in server context and binds event domain explicitly', () => {
    expect(() => prepareWorkspaceDataQuery({ ...payload('contact'), tenant_id: 'forged' }, scope)).toThrow()
    expect(() => prepareWorkspaceDataQuery(payload('contact'), { ...scope, userId: null })).toThrow(/ACTOR_REQUIRED/)
    expect(() => prepareWorkspaceDataQuery({ ...payload('event'), domain: 'email' }, scope)).toThrow()
  })
})
