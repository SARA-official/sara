import { beforeEach, expect, it, vi } from 'vitest'
import type { ReadAdapterResult } from '../../../services/read-adapters/ReadAdapter'

const mocks = vi.hoisted(() => ({ page: vi.fn() }))
vi.mock('./knowledgePage', () => ({ readKnowledgePage: mocks.page }))

import { directReadEvidence, withoutRefused } from '../sdk/readEvidence'
import { withDevelopmentStates } from './mixedChanges'

type Page = ReadAdapterResult<Record<string, unknown>>
const id = (n: number) => `${n}1111111-1111-4111-8111-111111111111`, ref = (n: number) => 'atomic_unit:' + id(n)
const line = (n: number, store = 'development', over: object = {}) => ({ store, status: 'active', value: { type: 'string', value: 'Text of the entry number ' + n },
  read: { domain: 'knowledge', read_mode: 'detail', record_ref: ref(n), answer_contract: 'fact' }, ...over })
const list = (...records: object[]) => ({ records, meta: { query_shape: 'current_state.changes_digest', limitations: ['Kept.'], coverage: { returned_count: records.length, has_more: true },
  source_refs: records.map(row => (row as ReturnType<typeof line>).read.record_ref), digest: { totals: { signal: records.length } } } }) as unknown as Page
const request = { user: { tenantId: 't', workspace: 'w', userId: 'u' }, runId: 'r', question: 'q', area: 'development', view: 'changes' as const, revision: 'x' }
const envelope = (page: Page) => JSON.stringify({ result: { records: page.records, provenance: { source_refs: page.meta.source_refs }, read_adapter_meta: page.meta } })
const released = (entries: object[], replaced: object[] = []) => mocks.page.mockResolvedValue({ status: 'read', entries, replaced })
beforeEach(() => mocks.page.mockReset())

it('reads every development line of a mixed list under the rule of the pure one, in one read', async () => {
  released([{ readPath: ref(1), state: 'observation' }, { readPath: ref(4), state: 'issue_reported', qualification: 'disputed' }], [{ readPath: ref(2) }])
  const page = await withDevelopmentStates({} as never, request, list(line(1), line(2, 'development', { status: 'superseded' }), line(3, 'knowledge'), line(4)))
  expect(mocks.page).toHaveBeenCalledOnce()
  expect((await mocks.page.mock.calls[0]![2](request)).entries.map((entry: { readPath: string }) => entry.readPath)).toEqual([1, 2, 4].map(ref))
  expect(page.records.map(row => [row.development_state, row.qualification])).toEqual([['observation', undefined], ['superseded', undefined], [undefined, undefined], ['issue_reported', 'disputed']])
  expect(directReadEvidence(envelope(page))!.sourceRefs).toEqual(['development:observation:clear:' + id(1), 'development:superseded:clear:' + id(2), ref(3), 'development:issue_reported:disputed:' + id(4)])
  expect(page.meta.limitations).toEqual(['Kept.'])
})

it('leaves out only the entry the gate does not release, and counts it', async () => {
  released([{ readPath: ref(1), state: 'observation' }])
  const page = await withDevelopmentStates({} as never, request, list(line(1), line(2), line(3, 'knowledge')))
  expect(page.records).toHaveLength(2)
  expect(page.meta).toMatchObject({ source_refs: [ref(1), ref(3)], coverage: { returned_count: 2 }, digest: { totals: { signal: 2 } },
    limitations: ['Kept.', '1 entry of this page left out: 1 not confirmed by the source check. Name the number if completeness matters.'] })
  expect(JSON.stringify(page)).not.toContain('number 2')
})

it('changes nothing without a development line, for a line that says its state, without the right, and when it would not fit', async () => {
  released([{ readPath: ref(1), state: 'observation' }])
  for (const page of [list(line(3, 'knowledge')), list(line(1, 'development', { development_state: 'current' }))])
    expect(await withDevelopmentStates({} as never, request, page)).toBe(page)
  expect(mocks.page).not.toHaveBeenCalled()
  const page = list(line(1))
  expect(await withDevelopmentStates({} as never, request, page, () => false)).toBe(page)
  mocks.page.mockResolvedValue({ status: 'denied' })
  expect(await withDevelopmentStates({} as never, request, page)).toBe(page)
})

it('drops a single line of a mixed list that the check before the answer refuses, whatever store it is from', () => {
  const page = list(line(1, 'development', { development_state: 'observation' }), line(2, 'knowledge'), line(3, 'knowledge'))
  for (const n of [1, 2]) {
    const kept = withoutRefused(JSON.parse(envelope(page)), new Set([id(n)]))!
    expect((kept.result as { records: unknown[] }).records).toHaveLength(2)
    expect(JSON.stringify(kept)).not.toContain(id(n))
    expect(JSON.stringify(kept)).toContain('1 entry of this page left out')
  }
})
