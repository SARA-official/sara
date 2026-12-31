import { describe, expect, it, vi } from 'vitest'

import { isTestMarker } from '../lagebild/semantics'
import { ReadAdapterRequestError } from './ReadAdapter'
import {
  TaskReadAdapter,
  taskExecutedShapeFor,
  type TaskCanonicalReadGateway,
  type TaskCanonicalReadResult,
  type TaskWorkspaceReadInput,
} from './TaskReadAdapter'

function input(overrides: Partial<TaskWorkspaceReadInput> = {}): TaskWorkspaceReadInput {
  return {
    domain: 'task',
    tenantId: '00000000-0000-4000-8000-000000000001',
    userId: '10000000-0000-4000-8000-000000000001',
    answerContract: 'list',
    question: 'Was ist heute fällig?',
    readMode: 'due_scan',
    dueRange: { direction: 'upcoming' },
    count: 3,
    ...overrides,
  }
}

function result(overrides: Partial<TaskCanonicalReadResult> = {}): TaskCanonicalReadResult {
  return {
    records: [{ ref: 'task:11111111-1111-4111-8111-111111111111', title: 'A' }],
    source_refs: ['task:11111111-1111-4111-8111-111111111111'],
    examined_count: 1,
    returned_count: 1,
    has_more: false,
    predicate_exhausted: true,
    negative_claims_allowed: true,
    resolution: null,
    limitations: ['Soft-deleted tasks are outside every task read.'],
    continuation: { supported: false, token: null },
    stage_timings: { pool_wait_ms: 2, query_ms: 7, projection_ms: 1 },
    ...overrides,
  }
}

function gateway(overrides: Partial<TaskCanonicalReadGateway> = {}): TaskCanonicalReadGateway {
  return {
    dueScan: vi.fn().mockResolvedValue(result()),
    openEnumeration: vi.fn().mockResolvedValue(result()),
    recentActivity: vi.fn().mockResolvedValue(result()),
    directLookup: vi.fn().mockResolvedValue(result()),
    ...overrides,
  }
}

describe('TaskReadAdapter shape selection', () => {
  it('does not turn an exhausted literal topic query into semantic absence', async () => {
    const adapter = new TaskReadAdapter(gateway({ openEnumeration: vi.fn().mockResolvedValue(result({ records: [], source_refs: [] })) }))
    const read = await adapter.read(input({ readMode: 'open_enumeration', dueRange: undefined, filters: { query: 'ASMÖ' } }))
    expect(read.meta.coverage.negative_claims_allowed).toBe(false)
    expect(read.meta.limitations.join(' ')).toContain('not every semantic association')
  })

  it('requires the explicit prefix or registry data instead of historical title patterns', () => {
    for (const title of [
      'Ver. D smoke: summarize latest emails from Nora and draft reply',
      'Ver. D smoke after executor fix: summarize latest emails from Nora and draft reply',
      'Ver. D smoke fixed: summarize latest emails from Nora and draft reply',
    ]) expect(isTestMarker(title)).toBe(false)
    expect(isTestMarker('TEST Ver. D smoke check')).toBe(true)
    for (const title of ['Smoke detector installation', 'Ver. D smokeless project', 'Real work mentioning Ver. D smoke']) {
      expect(isTestMarker(title)).toBe(false)
    }
  })

  it('discloses canonical Testdaten without dropping records, changing scope or confusing page and population counts', async () => {
    const records = [
      { ref: 'task:real', title: 'Smoke detector installation', priority: 'urgent', status: 'todo', due_date: '2020-01-01' },
      { ref: 'task:test1', title: 'TEST 7 Owner check', priority: 'urgent', status: 'todo' },
      { ref: 'task:test2', title: 'Ordinary historical title', priority: 'high', status: 'todo', is_test: true, test_marker_reason: 'pattern-era test candidate (5.64 S3, 09.11.)' },
      { ref: 'task:real2', title: 'Latest review', priority: 'high', status: 'done', due_date: '2020-01-01' },
    ]
    const before = JSON.stringify(records), refs = records.map(record => record.ref)
    const next = { supported: true, token: 'exact-existing-cursor' }
    const port = gateway({ openEnumeration: vi.fn().mockResolvedValue(result({ records,
      source_refs: refs, examined_count: 100, returned_count: 4, urgent_count: 20,
      high_count: 30, total_count: 100, has_more: true, predicate_exhausted: false,
      negative_claims_allowed: false, continuation: next })) })
    const request = input({ readMode: 'open_enumeration', dueRange: undefined, question: 'What is open for this person?' })
    const actual = await new TaskReadAdapter(port).read(request)
    expect(port.openEnumeration).toHaveBeenCalledWith(request)
    expect(JSON.stringify(records)).toBe(before)
    expect(actual.records.map(record => record.ref)).toEqual(refs)
    expect(actual.records.map(record => record.is_test === true)).toEqual([false, true, true, false])
    expect(actual.records[2]).toMatchObject({ title: 'Ordinary historical title', test_marker_reason: 'pattern-era test candidate (5.64 S3, 09.11.)' })
    expect(actual.records[0]).toMatchObject({ status: 'todo', due_date: '2020-01-01' })
    expect(actual.records[3]).toMatchObject({ status: 'done', due_date: '2020-01-01' })
    expect(actual.meta.source_refs).toEqual(refs)
    expect(actual.meta.continuation).toEqual(next)
    expect(actual.meta.coverage).toMatchObject({ urgent_count: 20, high_count: 30, total_count: 100,
      returned_count: 4, examined_count: 100, has_more: true, predicate_exhausted: false, negative_claims_allowed: false })
    const hints = actual.meta.limitations.join(' ')
    expect(hints).toContain('Testdaten on this returned page: 2; other returned tasks: 2')
    expect(hints).toContain('excluded test-task count in the SAME sentence, in the answer language')
    expect(hints).toContain('Never present the non-test count as the entire workspace count')
    expect(hints).toContain('page counts only')
    expect(hints).toContain('unseen pages have not been classified')
    expect(hints).toContain('does not establish the complete open-work picture')
    expect(hints).toContain('unanswered mail/reply evidence, calendar and CRM')
    expect(hints).toContain('past-due task is overdue')
  })

  it('keeps the measured 66-row overdue population while disclosing 31 tests beside the 35-task count', async () => {
    const records = Array.from({ length: 66 }, (_, i) => ({ ref: `task:${i}`,
      title: i < 31 ? `TEST overdue ${i}` : `Owner work ${i}`, status: 'todo', due_date: '2026-01-01' }))
    const actual = await new TaskReadAdapter(gateway({ dueScan: vi.fn().mockResolvedValue(result({
      records, source_refs: records.map(row => row.ref), examined_count: 66, returned_count: 66,
    })) })).read(input({ count: 100, dueRange: { direction: 'overdue' } }))
    expect(actual.records).toHaveLength(66)
    expect(actual.records.filter(row => row.is_test === true)).toHaveLength(31)
    expect(actual.meta.coverage).toMatchObject({ complete_for_request: true, examined_count: 66, returned_count: 66 })
    expect(actual.meta.limitations.join(' ')).toContain('35 tasks excluding 31 test tasks on this page')
    expect(actual.meta.limitations.join(' ')).toContain('excluded test-task count in the SAME sentence')
  })

  it('adds German status/priority display labels without changing source values, counts or filters', async () => {
    const records = [{ ref: 'task:urgent1', status: 'review', priority: 'urgent', title: 'Original title: urgent review',
      description: 'Source body remains draft/review/urgent.' },
      { ref: 'task:custom', status: 'custom-state', priority: 'custom-priority' }]
    const port = gateway({ openEnumeration: vi.fn().mockResolvedValue(result({ records,
      urgent_count: 1, high_count: 0, total_count: 2, returned_count: 2 })) })
    const request = input({ readMode: 'open_enumeration', dueRange: undefined })
    const actual = await new TaskReadAdapter(port).read(request)
    expect(actual.records[0]).toEqual({ ...records[0], display_labels: { de: { status: 'in Prüfung', priority: 'dringend' } } })
    expect(actual.records[1]).toEqual(records[1])
    expect(records[0]).not.toHaveProperty('display_labels')
    expect(actual.meta.coverage).toMatchObject({ urgent_count: 1, total_count: 2 })
    expect(port.openEnumeration).toHaveBeenCalledWith(request)
  })

  it('routes each read_mode to its own gateway shape and reports the design its name', async () => {
    const port = gateway()
    const adapter = new TaskReadAdapter(port)

    const due = await adapter.read(input())
    const open = await adapter.read(input({ readMode: 'open_enumeration', dueRange: undefined }))
    const recent = await adapter.read(input({ readMode: 'recent_activity', dueRange: undefined }))
    const detail = await adapter.read(
      input({
        readMode: 'detail',
        dueRange: undefined,
        recordRef: 'task:11111111-1111-4111-8111-111111111111',
      })
    )

    expect(port.dueScan).toHaveBeenCalledTimes(1)
    expect(port.openEnumeration).toHaveBeenCalledTimes(1)
    expect(port.recentActivity).toHaveBeenCalledTimes(1)
    expect(port.directLookup).toHaveBeenCalledTimes(1)
    expect(due.meta.answerability.executed_shape).toBe('task.due_scan')
    expect(open.meta.answerability.executed_shape).toBe('task.open_enumeration')
    expect(recent.meta.answerability.executed_shape).toBe('task.recent_activity')
    // The shared mode word is `detail`; the shape doc 40 named it is `task.direct_lookup`, and the
    // envelope reports the shape, because that is what the answerability rule is keyed on.
    expect(detail.meta.answerability.executed_shape).toBe('task.direct_lookup')
  })

  it('maps every mode to a shape the answerability rule knows', () => {
    // Not a tautology: an executed shape with no declared kind resolves to INSUFFICIENT with
    // `unknown_executed_shape`, which is how a reviewed shape silently stops being one.
    for (const mode of ['due_scan', 'open_enumeration', 'recent_activity', 'detail'] as const) {
      expect(taskExecutedShapeFor(mode)).toMatch(/^task\./)
    }
  })

  it('refuses a due scan with no due_range instead of quietly reading the open set', async () => {
    // The failure this guards: an enumeration answering a "what is due" question, with a due-scan
    // verdict on it. It names the field and points at the shape that needs no window.
    const adapter = new TaskReadAdapter(gateway())

    await expect(adapter.read(input({ dueRange: undefined }))).rejects.toBeInstanceOf(
      ReadAdapterRequestError
    )
    await expect(adapter.read(input({ dueRange: undefined }))).rejects.toThrow(/due_range/)
  })

  it('passes a single due bound unchanged and still rejects an empty window', async () => {
    const reader = gateway()
    const adapter = new TaskReadAdapter(reader)
    const request = input({ dueRange: { direction: 'window', from: '2026-08-28T00:00:00Z' } })
    await adapter.read(request)
    expect(reader.dueScan).toHaveBeenCalledWith(request)
    await expect(adapter.read(input({ dueRange: { direction: 'window' } }))).rejects.toThrow(/due_range.from/)
  })

  it('refuses a detail read with no record_ref', async () => {
    const adapter = new TaskReadAdapter(gateway())

    await expect(adapter.read(input({ readMode: 'detail', dueRange: undefined }))).rejects.toThrow(
      /record_ref/
    )
  })
})

describe('TaskReadAdapter envelope', () => {
  it('carries the gateway limitations, continuation and stage timings through unchanged', async () => {
    const adapter = new TaskReadAdapter(
      gateway({
        dueScan: vi.fn().mockResolvedValue(
          result({
            has_more: true,
            predicate_exhausted: false,
            negative_claims_allowed: false,
            examined_count: 4,
            limitations: [
              'Tasks without a due date are outside this scan by definition: 7 task(s)',
            ],
            continuation: { supported: true, token: '{"due_date":"2026-08-28T00:00:00.000Z"}' },
            stage_timings: { pool_wait_ms: 3, resolution_ms: 12, query_ms: 9, projection_ms: 1 },
          })
        ),
      })
    )

    const read = await adapter.read(input())

    expect(read.meta.coverage.examined_count).toBe(4)
    expect(read.meta.coverage.has_more).toBe(true)
    expect(read.meta.coverage.predicate_exhausted).toBe(false)
    expect(read.meta.continuation).toEqual({
      supported: true,
      token: '{"due_date":"2026-08-28T00:00:00.000Z"}',
    })
    expect(read.meta.stage_timings).toEqual({
      pool_wait_ms: 3,
      resolution_ms: 12,
      query_ms: 9,
      projection_ms: 1,
    })
    expect(read.meta.limitations.join(' ')).toContain('without a due date')
  })

  it('omits stage_timings entirely when the shape reported none, rather than inventing zeros', async () => {
    const adapter = new TaskReadAdapter(
      gateway({ dueScan: vi.fn().mockResolvedValue(result({ stage_timings: undefined })) })
    )

    const read = await adapter.read(input())

    expect(read.meta.stage_timings).toBeUndefined()
  })

  it('is AUTHORITATIVE for a fact from an exhausted due scan, and never for an ambiguous name', async () => {
    const adapter = new TaskReadAdapter(gateway())
    const settled = await adapter.read(input({ answerContract: 'fact' }))

    expect(settled.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(settled.meta.answerability.directive).toBeNull()

    const ambiguous = new TaskReadAdapter(
      gateway({
        dueScan: vi.fn().mockResolvedValue(
          result({
            records: [],
            source_refs: [],
            returned_count: 0,
            examined_count: 0,
            resolution: {
              input_kind: 'name',
              method: 'person_book',
              outcome: 'ambiguous',
              matched_person_count: 2,
              address_count: 0,
              alternatives_count: 2,
              alternatives: [
                { ref: 'person:1', display_name: 'Martin Huber' },
                { ref: 'person:2', display_name: 'Martin Berger' },
              ],
              user_profile_ids: [],
              person_ids: [],
              agent_ids: [],
            },
          })
        ),
      })
    )

    const refused = await ambiguous.read(input({ answerContract: 'fact' }))
    expect(refused.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(refused.meta.answerability.reason_code).toBe('resolution_ambiguous')
    // The directive is the first line of the result, not a footer under the data.
    expect(refused.meta.limitations[0]).toBe(refused.meta.answerability.directive)
  })

  it('states the task entity and the tenant-scoped canonical read path as its authority', async () => {
    const read = await new TaskReadAdapter(gateway()).read(input())

    expect(read.meta.authority).toEqual({
      entity: 'task',
      source_of_truth: 'canonical-task-read-gateway',
      tenant_scoped: true,
      read_path: 'canonical_domain_service',
    })
  })
})

describe('TaskReadAdapter: a cursor is refused where the ordering cannot carry it', () => {
  it('refuses task_cursor on the shapes that issue none, rather than dropping it', async () => {
    // `open_enumeration` orders on four columns with NULLS LAST and `recent_activity` on
    // `updated_at`; both say in their own limitations that they offer no continuation token.
    // Accepting one silently would hand back page one of a different scan while the caller believes
    // it is holding page two of this one.
    const port = gateway()
    const adapter = new TaskReadAdapter(port)

    for (const readMode of ['open_enumeration', 'recent_activity', 'detail'] as const) {
      await expect(
        adapter.read(
          input({
            readMode,
            dueRange: undefined,
            recordRef: 'task:11111111-1111-4111-8111-111111111111',
            cursor: 'eyJ2IjoxfQ',
          })
        )
      ).rejects.toBeInstanceOf(ReadAdapterRequestError)
    }

    expect(port.openEnumeration).not.toHaveBeenCalled()
    expect(port.recentActivity).not.toHaveBeenCalled()
    expect(port.directLookup).not.toHaveBeenCalled()
  })

  it('passes the token through to the due scan, which is the shape that owns the keyset', async () => {
    const port = gateway()

    await new TaskReadAdapter(port).read(input({ cursor: 'eyJ2IjoxfQ' }))

    expect(port.dueScan).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'eyJ2IjoxfQ' }))
  })
})

it('carries the scoped urgent count into coverage even when the page is partial', async () => {
  const adapter = new TaskReadAdapter(gateway({ openEnumeration: vi.fn().mockResolvedValue(result({ urgent_count: 22, has_more: true, predicate_exhausted: false, negative_claims_allowed: false })) }))
  const read = await adapter.read(input({ readMode: 'open_enumeration', dueRange: undefined }))
  expect(read.meta.coverage.urgent_count).toBe(22)
  expect(read.meta.coverage.has_more).toBe(true)
})

describe('7.11 task answer contract', () => {
  it('keeps ranked records and the whole-scope urgent total beside a partial selection', async () => {
    const records = [
      { ref: 'task:urgent1', title: 'Test task', priority: 'urgent' },
      { ref: 'task:urgent2', title: 'Second task', priority: 'urgent' },
    ]
    const port = gateway({ openEnumeration: vi.fn().mockResolvedValue(result({
      records, urgent_count: 11, high_count: 31, total_count: 173, has_more: true, predicate_exhausted: false,
      negative_claims_allowed: false,
    })) })
    const read = await new TaskReadAdapter(port).read(input({
      readMode: 'open_enumeration', dueRange: undefined,
    }))
    expect(read.records).toEqual(records.map(record => ({ ...record, display_labels: { de: { priority: 'dringend' } } })))
    expect(port.openEnumeration).toHaveBeenCalledWith(expect.not.objectContaining({ assignee: expect.anything() }))
    expect(read.meta.coverage.urgent_count).toBe(11)
    const contract = read.meta.limitations.join(' ')
    expect(contract).toContain('exactly the returned order (urgent, high, medium, low)')
    expect(read.meta.coverage).toMatchObject({ urgent_count: 11, high_count: 31, total_count: 173 })
    expect(contract).toContain('Exact task totals in this scope: urgent 11, high 31, total 173')
    expect(contract).toContain('a selection must state its total too')
    expect(contract).toContain('omit task_filters.priority entirely')
    expect(contract).toContain('List ALL urgent tasks, then the high tasks')
    expect(contract).toContain('the first k of m high tasks')
    expect(contract).toContain('including own and unassigned work')
    expect(contract).toContain('Do not read CALENDAR unless the user explicitly asks')
  })

  it('preserves an explicit assignee filter and never fabricates a missing urgent total', async () => {
    const port = gateway()
    const read = await new TaskReadAdapter(port).read(input({
      readMode: 'open_enumeration', dueRange: undefined, assignee: { me: true },
    }))
    expect(port.openEnumeration).toHaveBeenCalledWith(expect.objectContaining({ assignee: { me: true } }))
    expect(read.meta.limitations.join(' ')).toContain('retain this restriction only when the user explicitly asked')
    expect(read.meta.limitations.join(' ')).toContain('urgent unknown, high unknown, total unknown')
    expect(read.meta.limitations.join(' ')).toContain('never invent a count')
    expect(read.meta.coverage).not.toHaveProperty('urgent_count')
    expect(read.meta.coverage).not.toHaveProperty('high_count')
    expect(read.meta.coverage).not.toHaveProperty('total_count')
  })
  it('identifies a priority-restricted result without silently changing its query or counts', async () => {
    const port = gateway({ openEnumeration: vi.fn().mockResolvedValue(result({
      urgent_count: 11, high_count: 0, total_count: 11,
    })) })
    const read = await new TaskReadAdapter(port).read(input({
      readMode: 'open_enumeration', dueRange: undefined, filters: { priority: ['urgent'] },
    }))
    expect(port.openEnumeration).toHaveBeenCalledWith(expect.objectContaining({ filters: { priority: ['urgent'] } }))
    expect(read.meta.coverage).toMatchObject({ urgent_count: 11, high_count: 0, total_count: 11 })
    expect(read.meta.limitations.join(' ')).toContain('This result is priority-filtered')
    expect(read.meta.limitations.join(' ')).toContain('these totals cover only the filter')
  })

})

describe('7.11 one-page priority overview', () => {
  it('marks a complete priority overview without implying the entire population is exhausted', async () => {
    const records = [{ ref: 'task:u1', priority: 'urgent' }, { ref: 'task:u2', priority: 'urgent' }, { ref: 'task:h1', priority: 'high' }]
    const page = result({ records, urgent_count: 2, high_count: 31, total_count: 173,
      has_more: true, predicate_exhausted: false, negative_claims_allowed: false,
      continuation: { supported: true, token: 'more' } })
    const adapter = new TaskReadAdapter(gateway({ openEnumeration: vi.fn().mockResolvedValue(page) }))
    const read = await adapter.read(input({ readMode: 'open_enumeration' }))
    expect(read.meta.coverage).toMatchObject({ priority_overview_complete: true, urgent_count: 2,
      high_count: 31, total_count: 173, high_returned_count: 1, has_more: true,
      predicate_exhausted: false, complete_for_request: false })
    expect(read.meta.limitations[0]).toContain('This ONE page is complete')
    expect(read.meta.limitations[0]).toContain('first 1 of 31 high tasks')
    expect(read.meta.limitations[0]).toContain('Do NOT fetch further pages unless')
    expect(read.meta.continuation.token).toBe('more')
    const continued = await adapter.read(input({ readMode: 'open_enumeration', cursor: 'more' }))
    expect(continued.meta.coverage).not.toHaveProperty('priority_overview_complete')
  })
  it.each([[{ query: 'Nora' }, true], [{ project_ref: 'project:p' }, true], [{ company_ref: 'company:c' }, true], [{ blocked_only: true }, true],
    [{ query: 'Nora' }, false], [undefined, true]] as const)('never calls the first page of a search complete while more pages follow: %j, more %s', async (filters, more) => {
    const page = result({ records: [{ ref: 'task:u1', priority: 'urgent' }, { ref: 'task:h1', priority: 'high' }], urgent_count: 1, high_count: 1, total_count: more ? 57 : 2,
      has_more: more, predicate_exhausted: !more, continuation: { supported: true, token: more ? 'more' : null } })
    const { meta } = await new TaskReadAdapter(gateway({ openEnumeration: vi.fn().mockResolvedValue(page) })).read(input({ readMode: 'open_enumeration', filters }))
    const complete = !(more && filters)
    expect(meta.limitations.some(note => note.startsWith('This ONE page is complete'))).toBe(complete)
    expect(meta.coverage.priority_overview_complete).toBe(complete ? true : undefined)
    expect(meta.coverage).toMatchObject({ urgent_count: 1, high_count: 1, has_more: more })
  })
  it('does not claim overview completeness if urgent or high tasks are missing or totals unknown', async () => {
    for (const page of [
      result({ records: [{ ref: 'task:u1', priority: 'urgent' }], urgent_count: 2, high_count: 31, total_count: 173 }),
      result({ records: [{ ref: 'task:u1', priority: 'urgent' }], urgent_count: 1, high_count: 31, total_count: 173 }),
      result(),
    ]) {
      const read = await new TaskReadAdapter(gateway({ openEnumeration: vi.fn().mockResolvedValue(page) }))
        .read(input({ readMode: 'open_enumeration' }))
      expect(read.meta.coverage.priority_overview_complete).not.toBe(true)
      expect(read.meta.limitations[0]).not.toContain('This ONE page is complete')
    }
  })
})
