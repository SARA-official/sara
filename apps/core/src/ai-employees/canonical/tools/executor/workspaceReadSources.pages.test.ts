import { describe, expect, it } from 'vitest'
import { executeBrokerPaging } from '../../../../toolbroker/ToolBrokerPaging'
import type { ExecuteToolBrokerReadOutput } from '../../../../toolbroker/ToolBrokerService'
import { workspaceReadRecordSources } from './workspaceReadSources'

function knowledgePage(number: number, sources: boolean): ExecuteToolBrokerReadOutput {
  const atomicSource = `dev_ledger_event:atomic-${number}`
  const wikiSource = `dev_ledger_event:wiki-${number}`
  const records = sources ? [
    { ref: `atomic_unit:unit-${number}`, source_refs: ['S1'] },
    { ref: `wiki_item:item-${number}`, source_index: [0] },
  ] : [{ ref: `atomic_unit:unit-${number}`, source_refs: [] }]
  const next = number === 1 ? 'second-page' : null
  return {
    broker_run_id: `page-${number}`,
    trace_id: 'trace',
    capability: { id: 'workspace.read', version: '1', adapter_id: 'sara', adapter_version: '1' },
    suggested_sources: [],
    result: {
      status: 'success',
      intent: { operation: 'read', entity: 'workspace', mode: 'read', provider: 'sara',
        count: 2, coverage_goal: 'bounded', result_level: 'preview' },
      records,
      continuation: { supported: true, token: next },
      coverage: { has_more: next !== null, returned_count: records.length },
      provenance: { source_refs: sources ? [atomicSource, wikiSource] : [] },
      warnings: [],
      ...(sources ? { read_adapter_meta: {
        atomic_window: { sources: { S1: { source_ref: atomicSource } } },
        knowledge_citations: { sources: [{ index: 0, source_ref: wikiSource, label: `Wiki source ${number}` }] },
      } } : {}),
    } as ExecuteToolBrokerReadOutput['result'],
  }
}

describe('workspace source citations across Broker pages', () => {
  it.each([
    { name: 'both pages reuse S1 and wiki index 0', secondHasSources: true },
    { name: 'only the first page has citations', secondHasSources: false },
  ])('binds original sources when $name', async ({ secondHasSources }) => {
    const first = knowledgePage(1, true)
    const second = knowledgePage(2, secondHasSources)
    const output = await executeBrokerPaging({
      request: {
        tenantId: 'tenant', requestedBy: 'actor', chatThreadId: 'thread', workspaceResultFits: () => true,
        intent: { operation: 'read', entity: 'workspace', mode: 'read', result_level: 'preview',
          workspace: { domain: 'knowledge', read_mode: 'search', answer_contract: 'list', question: 'TEST 10.55 S8' } },
      },
      state: null,
      read: async ({ intent }) => intent.workspace?.domain === 'knowledge' && intent.workspace.knowledge_cursor
        ? second : first,
      judge: async () => ({ status: 'unavailable' }),
      persist: async () => {},
    })

    expect(output.result.page_metadata).toMatchObject([
      { record_count: 2 }, { record_count: secondHasSources ? 2 : 1 },
    ])
    expect(output.result.records).toEqual([...first.result.records, ...second.result.records])
    expect(workspaceReadRecordSources(output, 'Europe/Vienna').map(source => source.entity_id)).toEqual([
      'atomic_unit:unit-1', 'dev_ledger_event:atomic-1', 'wiki_item:item-1', 'dev_ledger_event:wiki-1',
      ...(secondHasSources
        ? ['atomic_unit:unit-2', 'dev_ledger_event:atomic-2', 'wiki_item:item-2', 'dev_ledger_event:wiki-2']
        : []),
    ])
  })
})
