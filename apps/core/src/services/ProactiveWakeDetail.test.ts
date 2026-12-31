import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { pinnedProactiveWakeText } from './ProactiveWakeText'
import { prepareProactiveWakeDetail, readProactiveWakeDetail } from './ProactiveWakeDetail'

describe('9.25 referenced wake details', () => {
  const pin = '  Exact historical wake text: äöü\n'
  const full = {
    trigger: 'heartbeat', execution_principal: 'owner', message_id: 'message',
    proactive_format_version: 5, proactive_instruction_text: pin,
    session_wake_cause: { cause_id: 'wake', session_id: 'session' },
    chat_notebook_ref: { summary_hash: 'notebook' }, preparation_timings: { formatter_ms: 1 },
    information: { mail: [{ source_ref: 'email_message:test', text: 'x'.repeat(40_000) }] },
    source_pages: { mail: { cursor: 'continue' } }, deltas: [{ source: 'mail', count: 1 }],
    future_source: { facts: ['must remain reachable'] },
  }

  it('keeps source data once and leaves a small envelope with an exact text pin in the detail row', () => {
    const before = JSON.stringify(full), stored = prepareProactiveWakeDetail(full)
    expect(Buffer.byteLength(JSON.stringify(stored.payload), 'utf8')).toBeLessThan(10_240)
    expect(stored.payload).not.toHaveProperty('information')
    expect(stored.payload).not.toHaveProperty('source_pages')
    expect(stored.payload).not.toHaveProperty('deltas')
    expect(stored.payload).not.toHaveProperty('proactive_instruction_text')
    expect(stored.detail).toEqual({ information: full.information, source_pages: full.source_pages,
      deltas: full.deltas, future_source: full.future_source })
    expect(stored.wakeText).toBe(pin)
    expect(pinnedProactiveWakeText({ ...stored.detail, ...stored.payload,
      proactive_instruction_text: stored.wakeText })).toBe(pinnedProactiveWakeText(full))
    expect(stored.payload.wake_detail_ref.sha256).toBe(stored.sha256)
    expect(stored.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(prepareProactiveWakeDetail({ ...full, proactive_instruction_text: pin + '\n' }).sha256)
      .not.toBe(stored.sha256)
    expect(JSON.stringify(full)).toBe(before)
  })

  it('prepares just the calendar JSON for the detail insert, using an empty array when absent', () => {
    const calendar = [{ source_ref: 'calendar_event:test', meaningful_state: 'test-state' }]
    expect(prepareProactiveWakeDetail({
      ...full, information: { ...full.information, calendar },
    }).calendarJson).toBe(JSON.stringify(calendar))
    expect(prepareProactiveWakeDetail(full).calendarJson).toBe('[]')
    expect(prepareProactiveWakeDetail({ ...full, information: null }).calendarJson).toBe('[]')
  })

  it('returns every legacy inline field unchanged without a database query', async () => {
    const f = createRecordingKysely(() => { throw new Error('Legacy fallback must not query details') })
    try {
      expect(await readProactiveWakeDetail(f.db, 'tenant', { id: 'wake', event_payload: full })).toBe(full)
      expect(f.queries).toHaveLength(0)
    } finally { await f.db.destroy() }
  })

  it('uses the canonical SQL resolver with the exact tenant, wake and envelope', async () => {
    const stored = prepareProactiveWakeDetail(full)
    const hydrated = { ...stored.detail, ...stored.payload, proactive_instruction_text: stored.wakeText }
    const f = createRecordingKysely(() => [{ payload: hydrated }])
    try {
      const read = await readProactiveWakeDetail(f.db, 'tenant', { id: 'wake', event_payload: stored.payload })
      expect(read).toEqual(hydrated)
      expect(pinnedProactiveWakeText(read)).toBe(pin)
      expect(f.queries[0].sql).toContain('public.read_proactive_wake_detail(')
      expect(f.queries[0].parameters).toEqual(['tenant', 'wake', JSON.stringify(stored.payload)])
    } finally { await f.db.destroy() }
  })

  it('surfaces missing/denied/corrupt detail failures instead of using an incomplete inline payload', async () => {
    const f = createRecordingKysely(() => { throw new Error('PROACTIVE_WAKE_DETAIL_UNAVAILABLE') })
    try {
      await expect(readProactiveWakeDetail(f.db, 'tenant', {
        id: 'wake', event_payload: { ...full, wake_detail_ref: { sha256: 'f'.repeat(64) } },
      })).rejects.toThrow('PROACTIVE_WAKE_DETAIL_UNAVAILABLE')
    } finally { await f.db.destroy() }
  })
})
