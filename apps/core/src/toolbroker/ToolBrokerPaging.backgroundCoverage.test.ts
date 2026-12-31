import { describe, expect, it } from 'vitest'
import { ToolBrokerError } from './errors/ToolBrokerError'
import { executeBrokerPaging } from './ToolBrokerPaging'
import type { ExecuteToolBrokerReadInput, ExecuteToolBrokerReadOutput } from './ToolBrokerService'

type Mode = 'actions' | 'messages'
// Vienna's spring transition is a 23-hour local day.
const dateRange = { from: '2026-03-29T00:00:00+01:00', to: '2026-03-30T00:00:00+02:00' }

function collect(mode: Mode, total: number, start: number, remainder?: (end: number) => number | undefined) {
  const request: ExecuteToolBrokerReadInput = {
    tenantId: 'tenant', requestedBy: 'actor', agentSessionRunId: 'run', chatThreadId: 'thread',
    toolBrokerSessionId: 'session', surface: 'chat', idempotencyKey: 'root', dataQueryAll: true,
    workspaceResultFits: output => output.result.records.length <= 50,
    intent: {
      operation: 'read', entity: 'workspace', mode: 'read', result_level: 'preview',
      workspace: { domain: 'my_background_work', read_mode: mode, answer_contract: 'list', count: 25,
        date_range: dateRange, ...(start ? { continuation_token: String(start) } : {}) },
    },
  }
  return executeBrokerPaging({
    request, state: null, persist: async () => {}, judge: async () => ({}),
    read: async ({ intent }) => {
      const workspace = intent.workspace
      if (workspace?.domain !== 'my_background_work') throw new Error('Lost the background work selector')
      expect(workspace.date_range).toEqual(dateRange)
      const offset = Number(workspace.continuation_token ?? 0)
      if (offset > total) throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT', error_class: 'STALE_CURSOR', field: 'continuation_token',
        message: 'Expired cursor', retryable: false, safe_details: { reason: 'expired' },
      })
      const end = Math.min(total, offset + 25)
      const records = Array.from({ length: end - offset }, (_, i) => ({ id: offset + i }))
      const more = end < total
      const continuation = { supported: true, token: more ? String(end) : null }
      const coverage = { examined_count: total, returned_count: records.length, has_more: more,
        status: more ? 'partial' : 'success', negative_claims_allowed: !more,
        complete_for_request: !more, predicate_exhausted: !more }
      return {
        broker_run_id: String(offset), trace_id: 'trace', suggested_sources: [],
        capability: { id: 'workspace.read', version: '1', adapter_id: 'sara', adapter_version: '1' },
        result: {
          status: 'success', intent, records, continuation, warnings: [], provenance: { source_refs: [] },
          coverage: { ...coverage, omitted_count: total - records.length },
          read_adapter_meta: { query_shape: `my_background_work.${mode}`, continuation,
            coverage: { ...coverage, omitted_count: remainder ? remainder(end) : total - end } },
        },
      } as unknown as ExecuteToolBrokerReadOutput
    },
  })
}

describe.each(['actions', 'messages'] as const)('background %s coverage', mode => {
  it.each([
    [1979, 25, 75, 1904],
    [1979, 0, 50, 1929],
    [1979, 1950, 1979, 0],
    [1979, 1975, 1979, 0],
    [0, 0, 0, 0],
  ])('counts the prefix once for %i rows starting at %i', async (total, start, returned, omitted) => {
    const output = await collect(mode, total, start)
    const expected = { examined_count: total, returned_count: returned, omitted_count: omitted,
      complete_for_request: omitted === 0 }
    for (const { result } of [output, output.model_view as ExecuteToolBrokerReadOutput]) {
      expect(result.coverage).toMatchObject(expected)
      expect(result.read_adapter_meta?.coverage).toMatchObject(expected)
      expect(result.records).toHaveLength(returned - start)
      if (returned - start > 25) {
        expect(result.page_metadata).toMatchObject([{ record_count: 25 }, { record_count: returned - start - 25 }])
      }
    }
  })

  it('uses the last available position when another page has no declaration', async () => {
    const output = await collect(mode, 1979, 25, end => end === 50 ? undefined : 1979 - end)
    expect(output.result.coverage).toMatchObject({ returned_count: 75, omitted_count: 1904 })
  })

  it('withholds completeness when the terminal position skips rows', async () => {
    const output = await collect(mode, 100, 50, end => end === 75 ? 35 : 0)
    expect(output.result.coverage).toMatchObject({ returned_count: 90, omitted_count: 10,
      complete_for_request: false, negative_claims_allowed: false, predicate_exhausted: false })
    expect(output.model_view).toMatchObject({ paging_facts: { source_scope_incomplete: true },
      delivery_scope: { full_content_delivered: false } })
  })

  it('propagates an expired cursor instead of claiming an empty window', async () => {
    await expect(collect(mode, 0, 25)).rejects.toMatchObject({ error_class: 'STALE_CURSOR' })
  })
})
