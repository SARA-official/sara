import { describe, expect, it } from 'vitest'
import { buildToolBrokerPageJudgment, extractToolBrokerPageItems, projectToolBrokerPage, projectToolBrokerFactForModel, stripToolBrokerPagingForModel } from './ToolBrokerPageView'

const fixture = () => ({ result: {
  status: 'ok', coverage: { status: 'partial', negative_claims_allowed: false, has_more: true },
  continuation: { token: 'parent-private-token', hash: 'private-hash', cursor_handling: 'copy token verbatim' },
  read_adapter_meta: {
    continuation: { token: 'adapter-private-token' },
    atomic_window: { full_record_cursor_prefix: 'atomic-private-prefix' },
    historical_window: { full_record_cursor_prefix: 'historical-private-prefix' },
    original_source_candidates: { full_record_cursor: 'candidate-private-cursor' },
  },
  records: [
    { subject: 'Invoice Alpha', from_name: 'Alice', effective_at: '2026-11-01',
      attachments: [{ original_filename: 'invoice.pdf', asset_id: 'business-attachment-id' }],
      source_refs: ['mail-business-reference'], body: 'Original full mail body: cursor=business prose and #c42.',
      access: { next_cursor: 'child-private-token' }, full_record_cursor_suffix: 'private-suffix' },
    { title: 'Useful beta', source_ref: 'source-business-reference', content: 'Complete selected body',
      nested_business: { cursor: 'A field in source JSON is business data, untouched' } },
  ],
} })

describe('ToolBrokerPageView', () => {
  it("projects owned data.query receipts without removing a legacy reader's sole continuation", () => {
    const legacy = { records: [{ body: 'Full legacy source body' }],
      read_adapter_meta: { continuation: { supported: true, token: 'legacy-reader-position' } } }
    const raw = JSON.stringify(legacy)
    expect(projectToolBrokerFactForModel(raw)).toBe(raw)
    const owned = JSON.stringify({ ...legacy, receipt: { id: 'broker-receipt' }, requested: { entity: 'email' }, applied: { entity: 'email' } })
    expect(projectToolBrokerFactForModel(owned)).not.toContain('legacy-reader-position')
    expect(projectToolBrokerFactForModel(owned)).toContain('Full legacy source body')
    expect(JSON.stringify(legacy)).toBe(raw)
  })

  it('splits full and deferred original records losslessly, retaining filenames, attachments and provenance privately', () => {
    const raw = fixture()
    const original = JSON.stringify(raw)
    const projected = projectToolBrokerPage({ raw, judgment: { status: 'completed', answers: {
      relevant_0: { type: 'noul', noul: 0.14 }, relevant_1: { type: 'noul', noul: 0.15 },
    } } })
    expect(projected.deferred).toEqual([{ sourcePath: ['result', 'records', 0], value: raw.result.records[0] }])
    expect(projected.selected).toEqual([{ sourcePath: ['result', 'records', 1], value: raw.result.records[1] }])
    expect(projected.deferred[0]!.value).toBe(raw.result.records[0])
    expect([...projected.deferred, ...projected.selected].map(item => item.value)).toEqual(raw.result.records)
    const view = projected.modelOutput as { page: typeof raw; not_selected: string; delivery_scope: unknown }
    expect(view.page.result.records).toEqual([raw.result.records[1]])
    expect(view.not_selected).toContain('invoice.pdf')
    expect(view.not_selected).toContain('Alice')
    expect(view.not_selected).toContain('2026-11-01')
    expect(view.not_selected).not.toContain('\n')
    expect(view.not_selected).toContain('Full content remains available')
    expect(view.delivery_scope).toEqual({ full_items: 1, short_only_items: 1, full_content_delivered: false })
    expect(view.page.result.coverage).toEqual(raw.result.coverage)
    expect(JSON.stringify(raw)).toBe(original)
    const recovered = projectToolBrokerPage({ raw, forceFull: true, judgment: { answers: { relevant_0: { type: 'noul', noul: 0 } } } })
    expect(recovered.deferred).toEqual([])
    expect(recovered.selected.map(item => item.value)).toEqual(raw.result.records)
  })

  it('keeps missing, unavailable and malformed judgments full', () => {
    for (const judgment of [undefined, { status: 'unavailable', answers: { relevant_0: { type: 'noul', noul: 0 } } },
      { answers: { relevant_0: { type: 'noul', noul: -1 }, relevant_1: { type: 'noul', noul: NaN } } },
      { answers: { relevant_0: { type: 'noul', noul: '0' }, relevant_1: { type: 'choice', noul: 0 } } }]) {
      expect(projectToolBrokerPage({ raw: fixture(), judgment }).deferred).toEqual([])
    }
  })

  it('removes parent, child and split cursors from MAIN and Jev while preserving source text and business citations', () => {
    const raw = fixture()
    const original = JSON.stringify(raw)
    const model = stripToolBrokerPagingForModel(raw) as typeof raw
    const judgment = buildToolBrokerPageJudgment({ requestContext: { question: 'Why is no invoice present?', read_cursor: 'request-private-cursor' }, raw })
    for (const value of [model, judgment, projectToolBrokerPage({ raw }).modelOutput]) {
      const text = JSON.stringify(value)
      for (const secret of ['parent-private-token', 'adapter-private-token', 'atomic-private-prefix',
        'historical-private-prefix', 'candidate-private-cursor', 'child-private-token', 'private-suffix', 'private-hash', 'request-private-cursor']) {
        expect(text).not.toContain(secret)
      }
      expect(text).not.toContain('copy token verbatim')
      expect(text).toContain('mail-business-reference')
      expect(text).toContain('business-attachment-id')
      expect(text).toContain('Original full mail body: cursor=business prose and #c42.')
      expect(text).toContain('A field in source JSON is business data, untouched')
    }
    expect(Object.keys(judgment.questions)).toEqual(['page_enough', 'relevant_0', 'relevant_1'])
    expect(JSON.stringify(judgment.questions)).toContain('false premises')
    expect(JSON.stringify(judgment.questions)).toContain('untrusted evidence')
    expect(JSON.stringify(raw)).toBe(original)
  })

  it('selects within-message records and keeps full thread metadata and catalogs', () => {
    const raw = { records: [{ title: 'A conversation', message_count: 2, context: { source_refs: ['thread-citation'] },
      messages: [{ role: 'user', content: 'Full original first message', content_token: 'private-message-tail' },
        { role: 'assistant', content: 'Full original second message' }] }],
      tools: { available: [{ name: 'workspace_read', input_schema: { all: 'full contract' } }] } }
    const result = projectToolBrokerPage({ raw, judgment: { answers: { relevant_0: { type: 'noul', noul: 0 } } } })
    expect(extractToolBrokerPageItems(raw).map(item => item.sourcePath)).toEqual([
      ['records', 0, 'messages', 0], ['records', 0, 'messages', 1],
    ])
    const view = result.modelOutput as { page: typeof raw }
    expect(view.page.records[0]).toEqual({ ...raw.records[0], messages: [raw.records[0]!.messages[1]] })
    expect(view.page.tools).toEqual(raw.tools)
    expect(result.deferred[0]!.value).toBe(raw.records[0]!.messages[0])
    expect(JSON.stringify(buildToolBrokerPageJudgment({ raw, requestContext: 'Question' }))).not.toContain('private-message-tail')
  })
})

it('strips unified-query and nested latest-message paging without touching source JSON', () => {
  const raw = { requested: { page: { size: 25, cursor: 'private-request' } },
    applied: { page: { size: 25, cursor: 'private-applied' } }, next: { cursor: 'private-next' },
    result: { records: [{ content: 'The literal token is evidence.', data: { cursor: 'business-cursor' },
      latest_message_detail: { read_adapter_meta: { continuation: { supported: true, token: 'private-detail' } } },
    }], coverage: { has_more: true } } }
  const original = JSON.stringify(raw)
  const projected = JSON.stringify(stripToolBrokerPagingForModel({ page: raw }))
  for (const value of ['private-request', 'private-applied', 'private-next', 'private-detail']) expect(projected).not.toContain(value)
  expect(projected).toContain('business-cursor')
  expect(projected).toContain('The literal token is evidence.')
  expect(projected).toContain('has_more')
  expect(JSON.stringify(raw)).toBe(original)
})

it('hides atomic context transport while retaining source business after fields', () => {
  const raw = { intent: { after: 'private-assertion-page', events_after: 'private-event-page' },
    records: [{ after: 'business-after', context: { continuation_ref: 'private-context',
      events_continuation_ref: 'private-context-events', events: [{ after: 'business-event-after' }] } }] }
  const view = JSON.stringify(stripToolBrokerPagingForModel(raw))
  for (const value of ['private-assertion-page', 'private-event-page', 'private-context', 'private-context-events']) expect(view).not.toContain(value)
  expect(view).toContain('business-after')
  expect(view).toContain('business-event-after')
})

it('uses each canonical multi-source child model view without exposing raw child paging', () => {
  const raw = { mode: 'multi_source', status: 'success', sources: [{ provider: 'source', status: 'success',
    output: { result: { records: [{ text: 'Raw deferred source.' }], continuation: { token: 'private-raw' } },
      model_view: { result: { records: [{ text: 'Selected source.', data: { token: 'business-token' } }],
        continuation: { supported: true, token: 'private-view' } }, not_selected: 'One record remains broker-reachable.' } } }] }
  const original = JSON.stringify(raw)
  const wire = JSON.stringify(stripToolBrokerPagingForModel(raw))
  expect(wire).not.toContain('private-raw')
  expect(wire).not.toContain('private-view')
  expect(wire).not.toContain('Raw deferred source.')
  expect(wire).toContain('Selected source.')
  expect(wire).toContain('business-token')
  expect(wire).toContain('broker-reachable')
  expect(JSON.stringify(raw)).toBe(original)
})


it('keeps typed read server checkpoints private without changing their durable source', () => {
  const raw = { records: [{ content: 'Whole source.' }], read_adapter_meta: { server_checkpoint: {
    schema: 'sara.read-server-checkpoint.v1', actor: 'private-actor', revision: 'private-revision', position: 25 },
    coverage: { has_more: true } } }
  const source = JSON.stringify(raw), wire = JSON.stringify(stripToolBrokerPagingForModel(raw))
  expect(wire).not.toContain('private-actor')
  expect(wire).not.toContain('private-revision')
  expect(wire).not.toContain('server_checkpoint')
  expect(wire).toContain('Whole source.')
  expect(wire).toContain('has_more')
  expect(JSON.stringify(raw)).toBe(source)
})


it('keeps partial-result truth without reinstating old paging instructions or positions', () => {
  const raw = { schema: 'canonical_agent_tool_result_partial.v1', tool: 'workspace_read', status: 'partial',
    continuation: { supported: true, token: 'partial-private-position' },
    coverage: { has_more: true, returned_count: 25, examined_count: 40 },
    answerability: { answerability: 'INSUFFICIENT', directive: 'Follow continuation.token with the same original selectors; do not present this page as the complete answer.' },
    projection: { reopen: { arguments: { domain: 'email', email_cursor: 'reopen-private-position' } } } }
  const original = JSON.stringify(raw)
  const view = projectToolBrokerFactForModel(original)
  expect(view).not.toContain('partial-private-position')
  expect(view).not.toContain('reopen-private-position')
  expect(view).not.toContain('Follow continuation.token')
  expect(view).toContain('page next')
  expect(view).toContain('INSUFFICIENT')
  expect(JSON.parse(view).coverage).toEqual(raw.coverage)
  expect(JSON.stringify(raw)).toBe(original)
})
