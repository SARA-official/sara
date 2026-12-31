import { describe, expect, it } from 'vitest'
import { buildEmailMailContext, checkMailDaySummary, mailDayEvidence, mailRequestIdentityText } from './EmailAtomicUnitMailContext'

const en = (observedAt = '2026-11-02T09:00:00Z') => buildEmailMailContext({
  subject: 'Project schedule', cleanedBody: 'The project team will send the updated calendar integration schedule tomorrow.',
  profileLanguage: 'de', observedAt, now: new Date('2026-11-06T13:00:00Z'),
})

describe('1.24 V8 source language and calendar', () => {
  it('uses franc on the source, with the profile only as fallback; never the stored language heuristic', () => {
    expect(en().summary_language).toBe('English')
    const german = buildEmailMailContext({ subject: 'Projektplanung', cleanedBody: 'Die Projektgruppe wird die Unterlagen für die Besprechung nächste Woche vorbereiten und gemeinsam prüfen.',
      profileLanguage: 'en', observedAt: '2026-11-02T09:00:00Z' })
    expect(german.summary_language).toBe('German')
    expect(buildEmailMailContext({ subject: 'OK', cleanedBody: '', profileLanguage: 'de', observedAt: '2026-11-02T09:00:00Z' }).summary_language).toBe('German')
  })
  it('uses Vienna dates at UTC midnight and across daylight saving, with the complete -7..+7 calendar', () => {
    const fields = en('2026-11-03T23:30:00Z')
    expect(fields.source_observed_at_local).toContain('Wednesday')
    expect(fields.calendar).toHaveLength(15)
    expect(fields.calendar.find(d => d.day_offset === 0)).toEqual({ weekday: 'Wednesday', date: '2026-11-04', day: 'Wednesday 2026-11-04', day_offset: 0 })
    const dst = en('2026-10-24T23:30:00Z')
    expect(dst.calendar.find(d => d.day_offset === 0)?.date).toBe('2026-10-25')
    expect(dst.calendar.find(d => d.day_offset === 1)?.date).toBe('2026-10-26')
  })
  it('keeps clock annotations on the wire while paid identity binds every source and repair field', () => {
    const first = JSON.stringify({ source_family: 'email_message', ...en(), bases: [{ untrusted_text: 'The schedule.' }] })
    const later = JSON.stringify({ ...JSON.parse(first), today_local: 'Later clock annotation' })
    expect(JSON.parse(first)).toHaveProperty('today_local')
    expect(mailRequestIdentityText(first)).toBe(mailRequestIdentityText(later))
    expect(mailRequestIdentityText(first)).not.toBe(mailRequestIdentityText(later.replace('The schedule.', 'Another source.')))
    expect(mailRequestIdentityText(first)).not.toBe(mailRequestIdentityText(first + '\n\nRepair the day fields.'))
  })
})

describe('1.24 V8 deterministic day check after one model repair', () => {
  it('requests a retry first, then makes the source-relative day absolute', () => {
    const input = { summary: 'The team will send the project schedule tomorrow.', evidence: 'The team will send the project schedule tomorrow.', calendar: en().calendar }
    expect(checkMailDaySummary({ ...input, repair: false })).toEqual({ summary: input.summary, retryRequired: true })
    const repaired = checkMailDaySummary({ ...input, repair: true })
    expect(repaired.retryRequired).toBe(false)
    expect(repaired.summary).toContain('Tuesday 2026-11-03')
    expect(checkMailDaySummary({ ...input, summary: repaired.summary, repair: false }).retryRequired).toBe(false)
  })
  it('uses explicit source dates and repairs a contradictory model day instead of retaining the wrong date', () => {
    const result = checkMailDaySummary({ summary: 'The team will meet on 2026-09-23.',
      evidence: 'The team will meet on Monday 2026-11-09.', calendar: en().calendar, repair: true })
    expect(result.summary).not.toContain('2026-09-23')
    expect(result.summary).toContain('Monday 2026-11-09')
  })
  it('uses German weekday names for German source summaries and handles übermorgen', () => {
    const fields = buildEmailMailContext({ subject: 'OK', cleanedBody: '', profileLanguage: 'de', observedAt: '2026-11-02T09:00:00Z' })
    const result = checkMailDaySummary({ summary: 'Das Team liefert die Unterlagen übermorgen.',
      evidence: 'Das Team liefert die Unterlagen übermorgen.', calendar: fields.calendar, repair: true })
    expect(result.summary).toContain('Mittwoch 2026-11-04')
  })
  it('does not invent a calendar event from greetings, recurring schedules or unrelated source sentences', () => {
    for (const evidence of ['Guten Morgen!', 'The office is open Monday to Friday.', 'Every Monday the team meets.']) {
      expect(checkMailDaySummary({ summary: evidence, evidence, calendar: en().calendar, repair: false }).retryRequired).toBe(false)
    }
    const evidence = mailDayEvidence({ summary: 'The project uses the Kanari integration.' },
      'The meeting is on Thursday. The project uses the Kanari integration.')
    expect(evidence).toBe('The project uses the Kanari integration.')
    expect(checkMailDaySummary({ summary: evidence, evidence, calendar: en().calendar, repair: true }).summary).toBe(evidence)
  })
  it('keeps an already correct weekday/date unchanged', () => {
    const summary = 'The team delivers the schedule on Tuesday 2026-11-03.'
    expect(checkMailDaySummary({ summary, evidence: 'The team delivers the schedule tomorrow.', calendar: en().calendar, repair: false }))
      .toEqual({ summary, retryRequired: false })
  })
})


describe('1.24 L1b strict weekday ISO dates', () => {
  const fields = () => buildEmailMailContext({ subject: 'OK', cleanedBody: '', profileLanguage: 'de', observedAt: '2026-11-06T10:14:00Z' })
  it('keeps the mail-date prefix when resolving the event day', () => {
    const summary = 'Winfred schrieb am Freitag 2026-11-06, dass Franz am Montag die Entscheidung für xy trifft.'
    const result = checkMailDaySummary({ summary, evidence: 'Franz trifft die Entscheidung für xy am Montag.', calendar: fields().calendar, repair: true })
    expect(result.summary).toBe('Winfred schrieb am Freitag 2026-11-06, dass Franz am Montag 2026-11-09 die Entscheidung für xy trifft.')
  })
  it.each([['morgen', 'Samstag 2026-11-07'], ['in zwei Wochen', 'Freitag 2026-11-20'], ['in 10 Tagen', 'Montag 2026-11-16'], ['bis Freitag', 'Freitag 2026-11-06'], ['next Tuesday', 'Dienstag 2026-11-10']])('resolves %s from the source date', (reference, expected) => {
    const summary = `Winfred schrieb am Freitag 2026-11-06, dass Franz ${reference} entscheidet.`
    expect(checkMailDaySummary({ summary, evidence: `Franz entscheidet ${reference}.`, calendar: fields().calendar, repair: true }).summary).toContain(expected)
  })
  it('validates every model date, including an incorrect weekday and non-ISO forms', () => {
    for (const date of ['Monday 2026-11-06', '2026-11-06', '6 November 2026', '06.11.2026']) {
      const input = { summary: `Winfred schrieb am ${date}.`, evidence: '', calendar: fields().calendar }
      expect(checkMailDaySummary({ ...input, repair: false }).retryRequired).toBe(true)
      expect(checkMailDaySummary({ ...input, repair: true }).summary).toBe('Winfred schrieb am Freitag 2026-11-06.')
    }
    expect(fields().source_observed_at_local).toBe('Freitag 2026-11-06 11:14')
  })
  it('L1b retries a missing mail date once, then preserves content with supplied provenance only', () => {
    const input = { summary: 'Franz entscheidet morgen.', evidence: 'Franz entscheidet morgen.', calendar: fields().calendar, requireMailDate: true, senderName: 'Winfred' }
    expect(checkMailDaySummary({ ...input, repair: false }).retryRequired).toBe(true)
    expect(checkMailDaySummary({ ...input, repair: true }).summary).toBe('Winfred schrieb am Freitag 2026-11-06: Franz entscheidet Samstag 2026-11-07.')
  })
  it('does not let a wrong model date choose which source weekday is intended', () => {
    const result = checkMailDaySummary({ summary: 'Winfred schrieb am Freitag 2026-11-06, dass Franz am Montag 2026-11-02 entscheidet.',
      evidence: 'Franz entscheidet am Montag.', calendar: fields().calendar, repair: true })
    expect(result.summary).toBe('Winfred schrieb am Freitag 2026-11-06, dass Franz am Montag 2026-11-09 entscheidet.')
  })
})
