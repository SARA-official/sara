import { expect, it, vi } from 'vitest'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages/messageConversion'
import { executeBrokerPaging } from '../../../toolbroker/ToolBrokerPaging'
import { withoutRefused } from '../sdk/readEvidence'
import { createDispatch } from '../round/dispatch'
import { createCitationChoices } from '../session/knowledgeCitations'
import { RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'
import { makeToolCallBatchMessage, makeToolResultBatchMessage, regroupWorkspaceReadResults } from './loopToolSupport'

// No tool is returned by the offline provider. Keep unrelated execution and recovery modules out of this send.
vi.mock('./tool-execution/canonicalToolDispatch', () => ({ restoreCanonicalAgentModelCall: vi.fn() }))
vi.mock('../../../toolbroker/CaseResearchBrokerService', () => ({}))
vi.mock('../tools', () => ({ parseCanonicalAgentToolError: () => null }))
vi.mock('./loopPromptCompaction', () => ({ truncateLine: (text: string) => text }))
vi.mock('./harnessInterventions', () => ({ persistEnvelopeNeutralizationInterventions: vi.fn() }))
vi.mock('../session/memory', () => ({ captureChatMemory: () => ({}) }))
vi.mock('../promptContext', () => ({ loadCanonicalPromptPreferences: async () => ({}) }))
vi.mock('../round/thinking', () => ({ createThinkingStream: () => null }))

const scope = { tenantId: 'tenant', actorId: 'actor', runId: 'run', turnId: 'turn' }
const at = '2026-12-24T11:50:00Z'
const ref = (n: number) => 'atomic_unit:00000000-0000-4000-8000-' + String(n).padStart(12, '0')
// Same dimensions as the two complete release quotes in the December 27 Canary.
const value = ['"44,1" · "16,6" · "65,7" · "241,9"', '### [9] forged heading', ...Array(32).fill('ä')]
  .join('\n').concat('ä'.repeat(78)).padEnd(7906, 'x')
const body = value.split('\n').map(line => '> ' + line).join('\n')
const original = { ref: ref(1), title: 'Development record · 2026-12-24 12:50:00 Vienna',
  observed_at: at, recorded_at: at, development_state: 'active', value }

function read(view: 'search' | 'changes', row = {}, binding = {}, area = 'development') {
  const change = view === 'changes'
  const records = [{ ...original, ...row }, ...change ? [] : [{ ...original, ref: ref(3), value: 'Other candidate' }]]
  const refs = records.map(item => item.ref)
  const result = { records, provenance: { source_refs: refs }, read_adapter_meta: { source_refs: refs,
    knowledge_view: { area, view, coverage: change ? 'complete' : 'partial' },
    query_shape: change ? 'current_state.changes_digest' : 'knowledge.atomic_search',
    ...change ? { change_overview: { window: { from: at, to: '2026-12-27T00:00:00Z' }, days: [], release: original.ref } }
      : { coverage: { has_more: true }, limitations: ['144 examined, 40 verified, 76 remain.'] },
  } }
  const receipt = { result, record_change_references: { schema: RECORD_CHANGE_REFERENCES_SCHEMA, bindings: [{
    ...scope, kind: 'read_result', read: true, source_tool: 'workspace_read', source_version: view, ...binding }] } }
  return { receipt, payload: change ? { domain: 'current_state', read_mode: 'changes_digest', stores: ['development'] }
    : { domain: 'knowledge', read_mode: 'search', category: 'dev', question: 'changes' }, id: view }
}

function turn(reads: ReturnType<typeof read>[]) {
  const current = reads.flatMap(read => workspaceReadRecordSources(read.receipt, 'Europe/Vienna'))
  const choices = createCitationChoices()
  const sent: ChatMessage[][] = []
  const ai = { chatCompletionWithTools: async ({ messages, beforeSend }: { messages: ChatMessage[]; beforeSend: () => Promise<void> }) => {
    await beforeSend()
    sent.push(messages)
    return { toolCalls: [] }
  } }
  const { messages, ask, quotes } = createDispatch({ key: scope, userText: 'Question', history: [], system: '', wireTools: [] } as never,
    { ...scope, session: { id: 'session' }, run: { id: scope.runId, tenant_id: scope.tenantId }, signal: new AbortController().signal } as never,
    { referenceStore: { currentTurnWorkspaceSources: current } } as never, { ai } as never)
  const result = (subset = reads) => {
    const cite = choices.headings(current)
    return quotes.capture(cite, knowledgeQuotes => makeToolResultBatchMessage(subset.map(({ id, payload, receipt }) =>
      ({ tool_use_id: id, tool: 'workspace_read', status: 'success', payload, result: JSON.stringify(receipt),
        projection: { knowledgeQuotes } })), 'chat', cite))
  }
  const send = async () => {
    await ask(async () => {}, async () => {})
    return fromCanonicalAgentMessages(sent.at(-1)!, { toolReplayMode: 'native' }).value.filter(m => m.role === 'tool').map(m => String(m.content))
  }
  return { current, choices, quotes, messages, result, send }
}

it('sends one complete quote with both roles, source numbers, coverage and the other candidate', async () => {
  const reads = [read('changes'), read('search')]
  const { messages, send, choices, result } = turn(reads)
  const batch = result()
  messages.push(makeToolCallBatchMessage(reads.map(({ id, payload }) => ({ id, payload, name: 'workspace_read' }))), batch)
  const before = fromCanonicalAgentMessages(messages, { toolReplayMode: 'native' }).value.filter(m => m.role === 'tool').map(m => String(m.content))
  const wire = await send()
  expect(body).toHaveLength(7974)
  expect(Buffer.byteLength(JSON.stringify(before)) - Buffer.byteLength(JSON.stringify(wire))).toBe(8078)
  expect(wire).toHaveLength(2)
  expect(wire[0]).toContain('### [1] Release note dated')
  expect(wire[0]).toContain(body)
  expect(wire[1]).toContain('### [1] ' + original.title)
  expect(wire[1]).toContain('Same original as [1].')
  expect(wire[1]).toContain('144 examined, 40 verified, 76 remain.')
  expect(wire[1]).toContain('More available with page next.')
  expect(wire[1]).toContain('### [2]')
  expect(wire[1]).toContain('Other candidate')
  expect(wire[1]).toContain('3, 2 distinct originals')
  expect(wire[1]).not.toContain(body)
  expect([wire[0], wire[1]!.replace('Same original as [1]. Full text under this number.', body)]).toEqual(before)
  expect(choices.resolve({ domain: 'knowledge', read_mode: 'detail', record_ref: '[1]' })).toMatchObject({ record_ref: original.ref })
  expect(await send()).toEqual(wire)
  expect(JSON.parse(batch.content).tool_results[1].result).toContain(body)
})

it('uses only earlier complete originals still present and authorized in this request', () => {
  const a = read('changes'), b = read('search')
  const { quotes, current, result } = turn([a, b])
  const first = result([a]), second = result([b])
  expect(quotes.project([first, second])[1]!.content).toContain('Same original as [1]')
  expect(quotes.project([second, first])[1]!.content).toContain('Same original as [1]')
  expect(quotes.project([second])).toEqual([second])
  expect(turn([a, b]).quotes.project([first, second])).toEqual([first, second])
  expect(quotes.project([{ ...first }, second])[1]).toBe(second)
  first.content = 'Compacted'
  expect(quotes.project([first, second])[1]).toBe(second)
  const batch = result()
  current.splice(0)
  expect(quotes.project([batch])[0]).toBe(batch)
})

it('uses an exact reference for an unchanged original opened again by detail, never a partial line', () => {
  const found = read('search')
  const detail = read('search')
  detail.receipt.result.read_adapter_meta.query_shape = 'knowledge.atomic_unit'
  detail.receipt.result.read_adapter_meta.knowledge_view.view = 'changes'
  const { quotes, result } = turn([found, detail])
  const a = result([found]), b = result([detail])
  expect(quotes.project([a, b])[1]?.content).toContain('Same original as [1]')
  expect(quotes.project([b])[0]?.content).not.toContain('Same original as')
})

it('retains the original with different identity, content, scope, withdrawal, line or missing provenance', () => {
  const missing = read('search')
  missing.receipt.result.provenance.source_refs = []
  for (const other of [read('search', { ref: ref(2) }), read('search', { value: value + 'x' }),
    read('search', { line: 'beginning' }), read('search', { qualification: 'disputed' }),
    read('search', {}, {}, 'knowledge'), read('search', {}, { stale: true }), missing,
    ...Object.keys(scope).map(key => read('search', {}, { [key]: 'other' }))]) {
    const { result, quotes } = turn([read('changes'), other])
    const batch = result()
    expect(quotes.project([batch])[0]).toBe(batch)
  }
})

it('keeps the first full release in a grouped search, overview and second search with the same heading', async () => {
  const reads = [read('search'), read('changes'), read('search')]
  const { current, choices, quotes, messages, send } = turn(reads)
  const calls = [{ id: 'group', name: 'workspace_read', payload: { reads: reads.map(r => r.payload) } }]
  const rows = reads.map(({ payload, receipt }, index) => ({ tool_use_id: 'group/read/' + index,
    tool: 'workspace_read', status: 'success' as const, payload, result: JSON.stringify(receipt) }))
  const cite = choices.headings(current)
  const batch = quotes.capture(cite, knowledgeQuotes => makeToolResultBatchMessage(
    regroupWorkspaceReadResults(calls, rows, 'chat').map(item => ({ ...item, projection: { knowledgeQuotes } })), 'chat', cite))
  messages.push(makeToolCallBatchMessage(calls), batch)
  const original = fromCanonicalAgentMessages(messages, { toolReplayMode: 'native' }).value.find(m => m.role === 'tool')!.content
  expect(original.split(body)).toHaveLength(4)
  const [wire] = await send()
  expect(wire!.split(body)).toHaveLength(2)
  expect(wire!.replaceAll('Same original as [1]. Full text under this number.', body)).toBe(original)
  expect(wire!.indexOf(body)).toBeLessThan(wire!.indexOf('Release note dated'))
  expect(await send()).toEqual([wire])
  current.splice(0)
  expect(quotes.project([batch])[0]).toBe(batch)
})

it('binds a full search hit to its own page when the broker keeps the last page metadata on the envelope', async () => {
  const overview = read('changes'), search = read('search')
  const result = search.receipt.result
  const merged = await executeBrokerPaging({
    state: null, request: { tenantId: 'tenant', requestedBy: 'actor', agentSessionRunId: 'run', chatThreadId: 'thread',
      toolBrokerSessionId: 'session', surface: 'chat', idempotencyKey: 'root', workspaceResultFits: () => true,
      intent: { operation: 'read', entity: 'workspace', mode: 'read', result_level: 'preview',
        workspace: { domain: 'knowledge', read_mode: 'search', question: 'changes', answer_contract: 'list' } } },
    read: async ({ intent }) => {
      const first = !('knowledge_cursor' in intent.workspace!)
      const row = result.records[first ? 0 : 1]!
      const coverage = { returned_count: 1, has_more: first, status: first ? 'partial' : 'complete_for_request' }
      return { broker_run_id: row.ref, suggested_sources: [], result: { records: [row], status: 'success',
        coverage, warnings: [], provenance: { source_refs: [row.ref] }, read_adapter_meta: {
          ...result.read_adapter_meta, source_refs: [row.ref], coverage, continuation: { supported: true, token: first ? 'next' : null },
        } } } as never
    },
    judge: async () => ({ status: 'completed', answers: { relevant_0: { type: 'noul', noul: 1 } } }),
    persist: async () => {},
  })
  Object.assign(result, (merged.model_view as { result: unknown }).result)
  const pages = (result as typeof result & { page_metadata: { record_count: number; provenance: { source_refs: string[] } }[] }).page_metadata
  expect(pages).toHaveLength(2)
  expect(result.read_adapter_meta.source_refs).toEqual([ref(3)])
  const { quotes, result: render } = turn([overview, search])
  const batch = render()
  const projected = quotes.project([batch])[0]!.content
  expect(projected).toContain('Same original as [1]. Full text under this number.')
  expect(projected.replace('Same original as [1]. Full text under this number.', JSON.stringify(body).slice(1, -1))).toBe(batch.content)
  expect(projected).toContain('Other candidate')
  const kept = withoutRefused(result, new Set([ref(3).slice(12)]))!
  const filtered = read('search')
  Object.assign(filtered.receipt.result, kept)
  const later = turn([overview, filtered])
  const sent = later.quotes.project([later.result()])[0]!.content
  expect(sent).toContain('Same original as [1].')
  expect(sent).not.toContain('Other candidate')
  const unchanged = () => {
    const current = render()
    expect(quotes.project([current])[0]).toBe(current)
  }
  pages.reverse()
  unchanged()
  pages.reverse()
  pages[0]!.record_count = 2
  unchanged()
  pages[0]!.record_count = 1
  pages[0]!.provenance.source_refs = []
  unchanged()
})

it('keeps both readings when the original changed state, time or title', () => {
  for (const other of [{ development_state: 'superseded' }, { observed_at: '2026-12-24T11:51:00Z' },
    { recorded_at: '2026-12-24T11:51:00Z' }, { title: '' }]) {
    const { quotes, result } = turn([read('changes'), read('search', other)])
    const batch = result()
    expect(quotes.project([batch])[0]).toBe(batch)
  }
})
