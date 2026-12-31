import { describe, expect, it } from 'vitest'
import type { TodayBriefPage } from '@sara/contracts'
import { buildSystemCInput } from './SystemCInput'

const page: TodayBriefPage = {
  greeting: { name: '', part: 'morning' }, summary: [],
  day: { dateLabel: '', now: 0, from: 0, to: 1440, events: [], nextDays: [] },
  items: [], atHand: { resume: { title: '', summary: '', prepared: '', stamp: '' },
    recent: [], tasks: { total: 0, items: [] }, priorities: [] },
  learned: [], work: [], evening: { summary: '', groups: [], tomorrow: [] }, visiblePerSection: 5,
}
const sourceRef = 'automation_run:00000000-0000-4000-8000-000000000003'
const resultId = '00000000-0000-4000-8000-000000000004'
const result = {
  id: resultId, producer_kind: 'routine', state: 'neu', displayed_at: null,
  source_ref: sourceRef, admitted_subject_refs: [sourceRef],
  title: 'Routine report', original_sentence: 'The requested report is ready for review.',
  created_at: '2026-11-17T07:00:00Z', urgency: 'normal', needs_decision: false,
}
const notification = {
  kind: 'Benachrichtigung' as const,
  row: { ref: 'notification:00000000-0000-4000-8000-000000000005',
    title: result.title, summary: result.original_sentence, metadata: { b_result_id: resultId } },
}
const base = { page, date: '2026-11-17', snapshot_at: '2026-11-17T08:00:00Z',
  time_zone: 'Europe/Vienna', isTest: (row: Record<string, unknown>) => row.is_test === true }
const selection = (rows: Record<string, unknown>[]) => ({ enabled: true, rows, available: rows.length, withheld: 0 })

describe('routine result admission into System C', () => {
  it.each(['neu', 'eingeordnet'])(
    'keeps exactly one ledger source and no duplicate bell in state %s', state => {
      const row = { ...result, state }
      const input = buildSystemCInput({ ...base, b_results: selection([row]), additional_sources: [notification] })
      expect(input.packet.sources).toHaveLength(1)
      expect(input.packet.sources[0]).toMatchObject({ kind: 'B-Ergebnis', urgency: row.urgency })
      const handle = input.handle_map[input.packet.sources[0]!.source]!
      expect(handle.ref).toBe(`b_result:${resultId}`)
      expect(handle.source_refs).toEqual([sourceRef])
      expect(input.packet.sources.some(source => source.kind === 'Benachrichtigung')).toBe(false)
    },
  )

  it('marks a routine result with producer_kind routine and leaves another producer unmarked', () => {
    const routine = buildSystemCInput({ ...base, b_results: selection([result]), additional_sources: [] })
    expect(routine.packet.sources[0]).toMatchObject({ kind: 'B-Ergebnis', producer_kind: 'routine' })
    const other = buildSystemCInput({ ...base,
      b_results: selection([{ ...result, producer_kind: 'b' }]), additional_sources: [] })
    expect(other.packet.sources[0]).toMatchObject({ kind: 'B-Ergebnis' })
    expect(other.packet.sources[0]).not.toHaveProperty('producer_kind')
  })

  it('retains the bell when its ledger row is absent, disabled or excluded as a test', () => {
    for (const b_results of [undefined, { ...selection([result]), enabled: false }, selection([{ ...result, is_test: true }])]) {
      const input = buildSystemCInput({ ...base, b_results, additional_sources: [notification] })
      expect(input.packet.sources.map(source => source.kind)).toEqual(['Benachrichtigung'])
    }
  })

  it('does not change pending non-routine delivery or suppress an unrelated bell', () => {
    const other = { ...notification, row: { ...notification.row, metadata: { b_result_id: 'another-result' } } }
    for (const [row, notice] of [[{ ...result, producer_kind: 'b' }, notification], [result, other]] as const) {
      const input = buildSystemCInput({ ...base, b_results: selection([row]), additional_sources: [notice] })
      expect(input.packet.sources.map(source => source.kind).sort()).toEqual(['B-Ergebnis', 'Benachrichtigung'])
    }
  })

  it('retains displayed sources server-side without repeating either source in the model packet', () => {
    const input = buildSystemCInput({ ...base,
      b_results: selection([{ ...result, state: 'angezeigt', displayed_at: base.snapshot_at }]), additional_sources: [notification] })
    expect(input.packet.sources).toEqual([])
    expect(Object.values(input.handle_map).map(handle => handle.kind).sort()).toEqual(['B-Ergebnis', 'Benachrichtigung'])
  })
})
