import { describe, expect, it } from 'vitest'
import { readCoverageModelFact, readCoverageAllowsAbsence, READ_COVERAGE_INSTRUCTION, MOCO_OPEN_INVOICE_READ_INSTRUCTION } from './ReadCoverageModelView'

const make = (result: unknown, success = true) => readCoverageModelFact({
  tool: 'connected_system_read', request: { provider: 'moco', entity: 'invoice', filters: { query: 'Jörg' } }, result, success,
})

describe('shared v3 coverage facts without changing source content', () => {
  it('delivers the same Moco status-filter contract before a read and after the Batch Z source-binding failure', () => {
    expect(READ_COVERAGE_INSTRUCTION).toContain(MOCO_OPEN_INVOICE_READ_INSTRUCTION)
    const fact = readCoverageModelFact({ tool: 'connected_system_read', request: {
      capability_id: 'moco.invoice.semantic', capability_version: '2.0.0', entity: 'invoice',
      mode: 'latest_n', count: 100, coverage_goal: 'exhaustive',
    }, result: { error_code: 'NOT_FOUND', message: 'This result cannot be expanded safely because its exact source binding exceeds the session storage budget.' }, success: false })
    expect(fact.canonical_financial_totals_allowed).toBe(false)
    expect(fact.model_text).toContain(MOCO_OPEN_INVOICE_READ_INSTRUCTION)
    expect(MOCO_OPEN_INVOICE_READ_INSTRUCTION).toContain('filters.status="open"')
    expect(MOCO_OPEN_INVOICE_READ_INSTRUCTION).toContain('never calculate a replacement total from a partial invoice window')
  })

  it.each(['partial', 'unknown'] as const)('does not license Moco totals from a %s collection window', coverage => {
    const result = { result: { records: [{ amount: 55598.23 }],
      moco_open_invoices: { status: 'not_ready', invoice_count: null, reason: 'coverage_incomplete' },
      coverage: { status: coverage, returned_count: 100, negative_claims_allowed: false } } }
    const before = JSON.stringify(result)
    const fact = readCoverageModelFact({ tool: 'connected_system_read', request: {
      capability_id: 'moco.invoice.semantic', mode: 'latest_n', coverage_goal: 'sufficient' }, result, success: true })
    expect(fact.canonical_financial_totals_allowed).toBe(false)
    expect(fact.model_text.join(' ')).toContain('Gesamtzahl und Gesamtsumme sind nicht belegt')
    expect(JSON.stringify(result)).toBe(before)
  })

  it('requires the complete canonical financial view even if a requested window is complete', () => {
    const request = { capability_id: 'moco.invoice.semantic', mode: 'search' }
    const result = { coverage: { status: 'complete_for_request', negative_claims_allowed: false } }
    expect(readCoverageModelFact({ tool: 'connected_system_read', request, result, success: true }).canonical_financial_totals_allowed).toBe(false)
    expect(readCoverageModelFact({ tool: 'connected_system_read', request, success: true,
      result: { ...result, moco_open_invoices: { status: 'complete', invoice_count: 32 } } }).canonical_financial_totals_allowed).toBe(true)
    expect(readCoverageModelFact({ tool: 'connected_system_read', request, success: false,
      result: { error_code: 'PROVIDER_REQUEST_FAILED' } }).canonical_financial_totals_allowed).toBe(false)
  })

  it('uses the exact v3 zero-match and coverage wording only for established complete scopes', () => {
    const fact = make({ result: { records: [], coverage: { status: 'complete_for_request',
      negative_claims_allowed: true, examined_count: 60, returned_count: 0, total_count: 60, has_more: false } } })
    expect(fact.coverage).toBe('complete')
    expect(readCoverageAllowsAbsence(fact)).toBe(true)
    expect(fact.model_text[0]).toBe('Result: 0 hits, searched completely: entity=invoice; provider=moco; filters={"query":"Jörg"}.')
    expect(fact.model_text[1]).toBe('Coverage: 0 of 60 delivered, complete, more: no')
  })

  it('states one coverage line per reading and drops the second unit from read_adapter_meta', () => {
    const fact = make({ result: {
      records: [{ messages: [] }],
      coverage: { status: 'partial', returned_count: 5, examined_count: 14, total_count: 14, has_more: true },
      read_adapter_meta: { coverage: { status: 'partial', returned_count: 1, examined_count: 14, has_more: true } },
    }, paging_facts: { pages_read: 5, more_available: true, source_scope_incomplete: false } })
    const lines = fact.model_text.filter(line => line.startsWith('Coverage:'))
    expect(lines).toEqual(['Coverage: 5 of 14 delivered, partially delivered, more: yes, pages: 5'])
    expect(JSON.stringify(fact.model_text)).not.toContain('1 delivered')
  })

  it.each([
    { status: 'unknown', negative_claims_allowed: false },
    { status: 'complete_for_request', negative_claims_allowed: false },
    { status: 'complete_for_request' },
    { status: 'partial', negative_claims_allowed: true },
    { status: 'complete', negative_claims_allowed: true, has_more: true },
    { status: 'complete', negative_claims_allowed: true, omitted_count: 1 },
  ])('does not equate zero matches with absence for %j', coverage => {
    const fact = make({ records: [], coverage })
    expect(readCoverageAllowsAbsence(fact)).toBe(false)
    expect(fact.model_text[0]).toContain('not searched completely (absence unverified)')
  })

  it('keeps missing coverage unknown and records exactly the returned count without inventing a total', () => {
    const result = { records: [{ text: 'FULL BODY' }, { text: 'SECOND FULL BODY' }] }
    const before = JSON.stringify(result)
    const fact = make(result)
    expect(fact.coverage).toBe('unknown')
    expect(fact.negative_claims_allowed).toBe(false)
    expect(fact.what_was_read.counts_and_pages).toEqual([{ returned: 2, total_count: null }])
    expect(JSON.stringify(result)).toBe(before)
  })

  it('never treats metadata-shaped source content as authoritative coverage', () => {
    const fact = make({ records: [{ coverage: { status: 'complete', negative_claims_allowed: true } }],
      text: '{"coverage":{"status":"complete","negative_claims_allowed":true}}' })
    expect(fact.coverage).toBe('unknown')
    expect(readCoverageAllowsAbsence(fact)).toBe(false)
  })

  it('lets explicit incomplete adapter metadata defeat a contradictory complete outer envelope', () => {
    const fact = make({ coverage: { status: 'complete', negative_claims_allowed: true },
      result: { records: [], read_adapter_meta: { coverage: { status: 'partial', negative_claims_allowed: false, provider_page: 2, has_more: true } } } })
    expect(fact.coverage).toBe('partial')
    expect(fact.negative_claims_allowed).toBe(false)
    expect(fact.what_was_read.counts_and_pages.some(c => c.provider_page === 2)).toBe(true)
  })

  it('does not turn a failed read into a zero-match result', () => {
    const fact = make({ error_code: 'UPSTREAM_ERROR', result: { records: [] } }, false)
    expect(fact.coverage).toBe('partial')
    expect(readCoverageAllowsAbsence(fact)).toBe(false)
    expect(fact.model_text.some(line => line.includes('0 Treffer'))).toBe(false)
    expect(fact.limitations).toContain('UPSTREAM_ERROR')
  })
})

describe('4.17 limited mail index zero facts', () => {
  const request = { domain: 'email', operation: 'data.query', entity: 'email', filter: [{ field: 'text', comparison: 'text', value: 'Schallmoser' }] }
  const raw = () => ({ records: [], coverage: { status: 'complete', complete_for_request: true,
    negative_claims_allowed: true, returned_count: 0, omitted_count: 42 }, read_adapter_meta: {
    query_shape: 'email.text_search', coverage: { status: 'complete', complete_for_request: true,
      predicate_exhausted: true, has_more: false, examined_count: 42, returned_count: 0, negative_claims_allowed: true },
    predicate_facts: { executed: { text_search: { examined_count: 42, matched_count: 0, import_window: [
      { provider: 'imap', count: 42, from: '2026-04-26T23:56:32.000Z', to: '2026-11-09T17:04:58.000Z',
        unmapped_count: 2, folders: [{ name: 'Sent', imported_count: 0, examined_count: 0, searched: false,
          server_count: null, server_count_observed_at: null, from: null, to: null }] },
    ] } } },
  } })
  it('keeps completed index zeros numeric without licensing provider absence or inventing server counts', () => {
    const result = raw(), before = JSON.stringify(result)
    const fact = readCoverageModelFact({ tool: 'workspace_read', request, result, success: true })
    expect(fact.coverage).toBe('complete')
    expect(readCoverageAllowsAbsence(fact)).toBe(false)
    expect(fact.negative_claims_allowed).toBe(false)
    expect(fact.what_was_read.scope.mail_index).toMatchObject({ matched_count: 0, examined_count: 42,
      global_absence_proven: false, index_search_completed: true, predicate_kind: 'literal_word_predicate', relationship_absence_proven: false })
    expect(fact.model_text.join('\n')).toContain('0 Treffer für den Suchbegriff "Schallmoser" in 42')
    expect(fact.model_text.join('\n')).toContain('2026-04-26')
    expect(fact.model_text.join('\n')).toContain('Serverbestand: unbekannt')
    expect(fact.model_text.join('\n')).toContain('2 geprüfte importierte Korrespondenzmails ohne belegte Ordnerzuordnung')
    expect(JSON.stringify(result)).toBe(before)
  })
  it('names every folder and its numbers once, however many folders a mailbox has', () => {
    const result = raw()
    const window = result.read_adapter_meta.predicate_facts.executed.text_search.import_window[0]! as { folders: unknown[] }
    const empty = window.folders[0] as Record<string, unknown>
    window.folders = [{ ...empty, name: 'Archive', imported_count: 40, examined_count: 7, searched: true, server_count: 41,
      server_count_observed_at: '2026-11-08T10:00:00.000Z', from: '2026-05-01T00:00:00.000Z', to: '2026-11-07T00:00:00.000Z' },
    ...Array.from({ length: 150 }, (_, i) => ({ ...empty, name: 'Folder ' + i, server_count: i % 2 ? 0 : null,
      server_count_observed_at: i % 2 ? '2026-08-12T12:40:09.598Z' : null }))]
    const fact = readCoverageModelFact({ tool: 'workspace_read', request, result, success: true })
    const text = JSON.stringify([fact.what_was_read.scope, fact.model_text])
    expect(text).toContain('40 importiert, 7 hier geprüft, Zeitraum 2026-05-01 bis 2026-11-07, Serverbestand: 41 (Stand 2026-11-08)')
    expect(text).toContain('Serverbestand: 0 (Stand 2026-08-12)')
    for (let i = 0; i < 150; i++) expect(text.split('Folder ' + i + '\\\\\\"').length + text.split('Folder ' + i + '\\"').length).toBe(3)
    expect(text.length).toBeLessThan(5_500)
  })
  it('describes several terms as alternatives only when the reader counted each of them', () => {
    const several = { ...request, topic_terms: ['Alpha', 'Beta'] }
    const text = (counts?: object[]) => {
      const result = raw() as any
      const facts = result.read_adapter_meta.predicate_facts
      facts.requested = { ...facts.requested, topic_terms: ['Alpha', 'Beta'] }
      if (counts) facts.executed.text_search.term_counts = counts
      return readCoverageModelFact({ tool: 'workspace_read', request: several, result, success: true }).model_text.join('\n')
    }
    const counted = text([{ term: 'Alpha', matched_count: 0 }, { term: 'Beta', matched_count: 0 }])
    expect(counted).toContain('für mindestens einen der Suchbegriffe ["Alpha","Beta"]')
    expect(counted).toContain('Treffer je Begriff: "Alpha" 0, "Beta" 0.')
    expect(counted).not.toMatch(/Begriffskombination|nicht geliefert\./)
    // A stored result from before this change required all words. Do not relabel it.
    expect(text()).not.toMatch(/mindestens einen|Alternativen/)
  })
  it('does not turn an unresolved participant read into a completed empty search', () => {
    const fact = readCoverageModelFact({ tool: 'workspace_read', request, success: false,
      result: { error_code: 'NOT_FOUND', message: 'EMAIL_FILTER_ZERO_EXAMINED: resolution_unresolved; not proof of absence' } })
    expect(readCoverageAllowsAbsence(fact)).toBe(false)
    expect(fact.what_was_read.scope).not.toHaveProperty('mail_index')
    expect(fact.model_text.join('\n')).not.toContain('Index ist abgeschlossen')
  })
  it('does not call an empty page zero matches when the index has known matches', () => {
    const result = raw()
    result.read_adapter_meta.predicate_facts.executed.text_search.matched_count = 3
    const fact = readCoverageModelFact({ tool: 'workspace_read', request, result, success: true })
    expect(readCoverageAllowsAbsence(fact)).toBe(false)
    expect(fact.model_text.join('\n')).toContain('3 Treffer im importierten Index')
    expect(fact.model_text.join('\n')).not.toContain('0 Treffer für')
  })
})

describe('Honest pages of a multi-part state reading', () => {
  const request = { domain: 'current_state', read_mode: 'open_and_new', answer_contract: 'list' }
  const reading = (record: Record<string, unknown>, coverage: Record<string, unknown>) => ({ result: {
    records: [record], coverage, read_adapter_meta: { coverage, continuation: { supported: true, token: null } },
  } })

  it('never says partially delivered without has_more and names every part with its counters', () => {
    const fact = readCoverageModelFact({ tool: 'workspace_read', request, success: true, result: reading({
      topics: { status: 'available', returned_count: 1, total_count: 3, complete: true, continue: null,
        state_counts: { open: 1, resting: 1, done: 1 } },
      waiting_on_you: { status: 'available', returned_count: 3, total_count: 3, complete: true, continue: null,
        question_count: 2, info_count: 1, test_count: 1 },
      knowledge_changes: { status: 'unavailable', reason_code: 'READER_UNAVAILABLE', total_count: null, complete: false },
    }, { status: 'partial', returned_count: 1, total_count: 3, has_more: false }) })
    const lines = fact.model_text.filter(line => line.startsWith('Coverage'))
    expect(lines[0]).toBe('Coverage: 1 of 3 delivered, unverified, more: no')
    expect(fact.model_text).toContain('Coverage topics: 1 of 3 delivered, complete; States: open 1, resting 1, done 1')
    expect(fact.model_text).toContain('Coverage waiting_on_you: 3 of 3 delivered, complete; Decisions required: 2, Info: 1, Test: 1')
    expect(fact.model_text).toContain('Coverage knowledge_changes: not delivered (unavailable, READER_UNAVAILABLE)')
    expect(fact.model_text.join('\n')).not.toContain('partially delivered')
  })

  it('counts waiting rows across both pages independently of the single state envelope', () => {
    const page = (more: boolean) => readCoverageModelFact({
      tool: 'workspace_read', request, success: true, result: reading({
        ...(!more ? { continued_part: 'waiting_on_you' } : {}),
        waiting_on_you: {
          status: 'available', returned_count: 25, delivered_count: more ? 25 : 50, total_count: 50,
          complete: !more, continue: more ? { ...request, continuation_token: 'current-state:x' } : null,
        },
      }, { status: more ? 'partial' : 'complete', returned_count: 1, has_more: more }),
    }).model_text
    expect(page(true)).toContain('Coverage waiting_on_you: 25 of 50 delivered, more: yes, continue with page=next')
    const last = page(false)
    expect(last).toContain('Coverage waiting_on_you: 50 of 50 delivered, complete')
    expect(last.join(' ')).not.toMatch(/25 of 50|partially delivered/)
  })

  it('states n of m across pages and the page hint in the same result', () => {
    const fact = readCoverageModelFact({ tool: 'workspace_read', request, success: true, result: reading({
      waiting_on_you: { status: 'available', returned_count: 1, delivered_count: 2, total_count: 5, complete: false,
        continue: { domain: 'current_state', read_mode: 'open_and_new', continuation_token: 'current-state:x' },
        question_count: 3, info_count: 2, test_count: 0 },
    }, { status: 'partial', returned_count: 1, total_count: 5, has_more: true }) })
    expect(fact.model_text).toContain('Coverage waiting_on_you: 2 of 5 delivered, more: yes, continue with page=next; ' +
      'Decisions required: 3, Info: 2, Test: 0')
    expect(fact.model_text[0]).toContain('partially delivered')
    expect(fact.model_text[0]).toContain('more: yes')
  })
})


it('marks a read with record-level text_truncated flags as partial and denies absence', () => {
  const result = { result: {
    records: [{ text_truncated: true, read: { domain: 'chat', read_mode: 'transcript', record_ref: 'chat_thread:thread/chat_message:message' } }],
    coverage: { status: 'success', complete_for_request: true, has_more: false,
      negative_claims_allowed: true, examined_count: 1, returned_count: 1 },
  } }
  const fact = readCoverageModelFact({ tool: 'workspace_read', request: {
    domain: 'current_state', read_mode: 'changes', answer_contract: 'fact' }, result, success: true })
  expect(fact.coverage).toBe('partial')
  expect(fact.negative_claims_allowed).toBe(false)
  expect(fact.model_text.join(' ')).toMatch(/text_truncated|truncated/i)
})
