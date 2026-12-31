import { describe, expect, it } from 'vitest'
import { localizeBriefingLimitations } from './BriefingScopeLabels'

describe('Briefing scope notice display', () => {
  it('translates the observed task scope and missing preparation without claiming full coverage', () => {
    const result = localizeBriefingLimitations([
      'This read covered tasks in status todo, in_progress, review, backlog; a task in any other status is outside it and its absence here says nothing about it.',
      'Task records are returned at preview level: the title is cut to 160 characters, next_action to 200 and blocked_reason to 120, and the description and definition_of_done text was not returned at all. read_mode=detail on a record_ref returns the first 400 characters of both.',
      'Soft-deleted tasks are outside every task read, and this read discloses nothing about them.',
      'PREPARED_GENERATION_MISSING',
    ])
    expect(result[0]).toContain('offen, in Arbeit, in Prüfung, Rückstand')
    expect(result[0]).toContain('ihr Fehlen hier sagt nichts über sie aus')
    expect(result[1]).toContain('160 Zeichen')
    expect(result[1]).toContain('200')
    expect(result[1]).toContain('120')
    expect(result[1]).toContain('nicht enthalten')
    expect(result[1]).toContain('400 Zeichen beider Felder')
    expect(result[2]).toBe('Als gelöscht markierte Aufgaben sind von jeder Aufgabenabfrage ausgeschlossen; diese Abfrage gibt keine Auskunft über sie.')
    expect(result[3]).toBe('Eine vorbereitete Wissenszusammenstellung liegt noch nicht vor.')
    expect(result.join(' ')).not.toMatch(/in_progress|read_mode|record_ref|next_action|blocked_reason|definition_of_done/)
  })

  it('keeps counted omissions, count lower bounds and unreadable-value references explicit', () => {
    const result = localizeBriefingLimitations([
      'Tasks without a due date are outside this scan by definition: 27 task(s) in status todo, review matching the same filters carry no due date and were not examined here. Use read_mode=open_enumeration to reach them.',
      "More than 10000 tasks match this read's filters. The examined and omitted counts are capped at that ceiling and are a floor, not a total; narrow the filters for an exact figure.",
      'PREFERENCE_VALUE_UNREADABLE:unit-123',
    ])
    expect(result[0]).toContain('27 Aufgaben mit Status offen, in Prüfung')
    expect(result[0]).toContain('wurden hier nicht geprüft')
    expect(result[0]).toContain('Abfrage offener Aufgaben')
    expect(result[1]).toContain('10000')
    expect(result[1]).toContain('Untergrenzen, keine Gesamtzahlen')
    expect(result[2]).toContain('unit-123')
  })

  it('preserves unknown status tokens while translating known statuses', () => {
    expect(localizeBriefingLimitations([
      'This read covered tasks in status done, cancelled, future_status; a task in any other status is outside it and its absence here says nothing about it.',
    ])[0]).toContain('abgeschlossen, abgebrochen, future_status')
  })

  it('preserves unknown notices, duplicates and original stored evidence exactly', () => {
    const original = Object.freeze(['Bereits deutsch.', 'Unknown notice: 19 items omitted.', 'FUTURE_CODE', 'Bereits deutsch.'])
    expect(localizeBriefingLimitations(original)).toEqual(original)
    expect(localizeBriefingLimitations(original)).not.toBe(original)
    expect(localizeBriefingLimitations([])).toEqual([])
    expect(localizeBriefingLimitations(['PREPARED_GENERATION_MISSING:additional detail'])).toEqual(['PREPARED_GENERATION_MISSING:additional detail'])
  })
})
