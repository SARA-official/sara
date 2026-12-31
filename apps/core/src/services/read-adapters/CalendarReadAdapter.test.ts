import { describe, expect, it, vi } from 'vitest'

import {
  CALENDAR_READ_EVENT_CEILING,
  CalendarReadAdapter,
  type CalendarCanonicalReadGateway,
  type CalendarWorkspaceReadInput,
} from './CalendarReadAdapter'

function input(overrides: Partial<CalendarWorkspaceReadInput> = {}): CalendarWorkspaceReadInput {
  return {
    domain: 'calendar',
    tenantId: '00000000-0000-4000-8000-000000000001',
    userId: '10000000-0000-4000-8000-000000000001',
    answerContract: 'list',
    question: 'Was habe ich morgen Vormittag im Kalender?',
    readMode: 'range',
    count: 3,
    timeRange: {
      start: '2026-08-27T06:00:00.000Z',
      end: '2026-08-27T10:00:00.000Z',
    },
    ...overrides,
  }
}

function gateway(): CalendarCanonicalReadGateway {
  const events = {
    records: [
      { ref: 'calendar_event:11111111-1111-4111-8111-111111111111', title: 'A' },
      { ref: 'calendar_event:22222222-2222-4222-8222-222222222222', title: 'B' },
    ],
    source_refs: [
      'calendar_event:11111111-1111-4111-8111-111111111111',
      'calendar_event:22222222-2222-4222-8222-222222222222',
    ],
    total_count: 2,
    returned_count: 2,
    limitations: ['Calendar records are returned at preview level.'],
    stage_timings: {
      row_query_ms: 11,
      attendee_query_ms: 2,
      semantics_ms: 340,
      shape_ms: 4,
      projection_ms: 1,
    },
  }
  return {
    search: vi.fn().mockResolvedValue(events),
    next: vi.fn().mockResolvedValue(events),
    detail: vi.fn().mockResolvedValue({
      records: [{ ref: 'calendar_event:11111111-1111-4111-8111-111111111111' }],
      source_refs: ['calendar_event:11111111-1111-4111-8111-111111111111'],
      total_count: 1,
      returned_count: 1,
    }),
    calendars: vi.fn().mockResolvedValue({
      records: [{ ref: 'calendar:33333333-3333-4333-8333-333333333333' }],
      source_refs: ['calendar:33333333-3333-4333-8333-333333333333'],
      total_count: 1,
      returned_count: 1,
    }),
  }
}

describe('CalendarReadAdapter', () => {
  it.each(['list', 'verify'] as const)('does not prove absence from a stale calendar for %s', async answerContract => {
    const canonical = gateway()
    vi.mocked(canonical.search).mockResolvedValue({ records: [], source_refs: [], total_count: 0, returned_count: 0 })
    const reader = new CalendarReadAdapter(canonical, undefined, async () => ['Calendar gap: outdated copy.'])
    const page = await reader.read(input({ answerContract }))
    expect(page.meta.coverage).toMatchObject({
      status: 'partial', complete_for_request: false, negative_claims_allowed: false, has_more: false,
    })
    expect(page.meta.limitations).toContain('Calendar gap: outdated copy.')
  })

  it('maps a range search onto the canonical event-list path and returns the AWC envelope', async () => {
    const canonical = gateway()
    const result = await new CalendarReadAdapter(canonical).read(input())

    expect(canonical.search).toHaveBeenCalledOnce()
    expect(canonical.next).not.toHaveBeenCalled()
    expect(canonical.detail).not.toHaveBeenCalled()
    expect(canonical.calendars).not.toHaveBeenCalled()
    expect(result.meta).toMatchObject({
      query_shape: 'calendar.range_search',
      source_refs: expect.arrayContaining(['calendar_event:11111111-1111-4111-8111-111111111111']),
      coverage: {
        complete_for_request: true,
        has_more: false,
        examined_count: 2,
        returned_count: 2,
        negative_claims_allowed: true,
        predicate_exhausted: true,
      },
      continuation: { supported: false, token: null },
    })
    expect(result.meta.answerability).toMatchObject({
      answer_contract: 'list',
      executed_shape: 'calendar.range_search',
      answerability: 'AUTHORITATIVE',
      directive: null,
    })
  })

  it('answers "what is next" without making the model invent a window', async () => {
    // The canonical lookup requires a range, so `next` derives one from the clock and a horizon.
    // The point of the read mode is that the MODEL supplies no window - inventing one is how a
    // question about the next meeting silently becomes a question about an arbitrary week.
    const canonical = gateway()
    const result = await new CalendarReadAdapter(canonical).read(
      input({ readMode: 'next', timeRange: undefined, answerContract: 'fact' })
    )

    expect(canonical.next).toHaveBeenCalledOnce()
    expect(canonical.search).not.toHaveBeenCalled()
    expect(result.meta.query_shape).toBe('calendar.next_n')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })

  it('maps detail and calendar-list modes onto their canonical paths', async () => {
    const canonical = gateway()
    const adapter = new CalendarReadAdapter(canonical)

    await adapter.read(
      input({
        readMode: 'detail',
        timeRange: undefined,
        recordRef: 'calendar_event:11111111-1111-4111-8111-111111111111',
      })
    )
    await adapter.read(input({ readMode: 'calendars', timeRange: undefined }))

    expect(canonical.detail).toHaveBeenCalledOnce()
    expect(canonical.calendars).toHaveBeenCalledOnce()
  })

  it('does not derive a missing range from the natural-language question', async () => {
    const canonical = gateway()
    await expect(
      new CalendarReadAdapter(canonical).read(input({ timeRange: undefined }))
    ).rejects.toThrow('requires time_range.start and time_range.end')
    expect(canonical.search).not.toHaveBeenCalled()
  })

  it('points a rangeless request at the read mode built for it', async () => {
    // The error is the routing teacher: discovery by typed error costs one round trip and leaves
    // the model knowing the contract, which a silent default never does.
    await expect(
      new CalendarReadAdapter(gateway()).read(input({ timeRange: undefined }))
    ).rejects.toThrow('use read_mode=next')
  })

  it('carries the gateway stage timings onto the envelope the broker records', async () => {
    // The chain is the one that already carries coverage: gateway result -> ReadAdapterMeta ->
    // execution.read_adapter_meta -> tool_broker_run.metrics_json. Without it a 24-second calendar
    // read is one provider_latency_ms and the seconds inside it are unattributed.
    const result = await new CalendarReadAdapter(gateway()).read(input())

    expect(result.meta.stage_timings).toEqual({
      row_query_ms: 11,
      attendee_query_ms: 2,
      semantics_ms: 340,
      shape_ms: 4,
      projection_ms: 1,
    })
  })

  it('reports a shape that stamps no stages as absent rather than as zero', async () => {
    // Zeroed timings would claim a read cost nothing, which is a different statement from a read
    // that was never instrumented.
    const canonical = gateway()
    canonical.search = vi.fn().mockResolvedValue({
      records: [],
      source_refs: [],
      total_count: 0,
      returned_count: 0,
    })

    const result = await new CalendarReadAdapter(canonical).read(input())

    expect(result.meta.stage_timings).toBeUndefined()
  })

  it('concatenates the gateway limitations onto its own coverage limitations', async () => {
    const canonical = gateway()
    canonical.search = vi.fn().mockResolvedValue({
      records: [],
      source_refs: [],
      total_count: 9,
      returned_count: 0,
      limitations: ['Calendar records are returned at preview level.'],
    })

    const result = await new CalendarReadAdapter(canonical).read(input())

    expect(result.meta.limitations).toEqual([
      'The canonical calendar read omitted records while shaping the bounded response.',
      'Calendar records are returned at preview level.',
    ])
  })

  it('refuses a detail read without the record ref instead of listing something adjacent', async () => {
    const canonical = gateway()
    await expect(
      new CalendarReadAdapter(canonical).read(
        input({ readMode: 'detail', timeRange: undefined, recordRef: undefined })
      )
    ).rejects.toThrow('requires record_ref')
    expect(canonical.detail).not.toHaveBeenCalled()
  })
})

describe('CalendarReadAdapter: the count ceiling is disclosed by the read that enforces it', () => {
  it('says the clamp happened rather than serving 50 for a request of 80 in silence', async () => {
    // The workspace schema advertises count up to 100 because the provider-safe projection publishes
    // ONE bound for all nine domains; this read serves 50, because `calendar_event_lookup_many`
    // bounds its limit there. The difference used to disappear inside a Math.min (doc 53B point 12).
    const result = await new CalendarReadAdapter(gateway()).read(input({ count: 80 }))

    expect(result.meta.limitations.join(' ')).toContain(
      `at most ${CALENDAR_READ_EVENT_CEILING} events per call`
    )
    expect(result.meta.limitations.join(' ')).toContain('count=80')
  })

  it('says nothing about a ceiling the request never reached', async () => {
    const result = await new CalendarReadAdapter(gateway()).read(input({ count: 3 }))

    expect(result.meta.limitations.join(' ')).not.toContain('at most')
  })

  it('names the narrower time_range as the only way past a full window', async () => {
    // Calendar has no continuation token, and neither of its two sentences used to tell the caller
    // to do anything at all.
    const port = gateway()
    port.search = vi.fn().mockResolvedValue({
      records: [{ ref: 'calendar_event:11111111-1111-4111-8111-111111111111', title: 'A' }],
      source_refs: ['calendar_event:11111111-1111-4111-8111-111111111111'],
      total_count: 9,
      returned_count: 1,
    })

    const result = await new CalendarReadAdapter(port).read(input({ count: 1 }))

    expect(result.meta.limitations.join(' ')).toContain('narrower time_range')
    expect(result.meta.limitations.join(' ')).toContain('Do not state a total')
  })
})
