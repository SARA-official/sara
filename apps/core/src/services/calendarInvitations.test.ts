import { describe, expect, it } from 'vitest'
import { simpleParser } from 'mailparser'
import { readInvitationParts, sameInvitationSlot } from './calendarInvitations'

describe('iTIP original occurrence identity', () => {
  it('resolves an IANA RECURRENCE-ID to the original slot across a DST transition', async () => {
    const mail = await simpleParser([
      'From: owner@example.test', 'To: member@example.test', 'MIME-Version: 1.0',
      'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
      'Content-Disposition: attachment; filename=invite.ics', '',
      'BEGIN:VCALENDAR','VERSION:2.0','METHOD:REQUEST','BEGIN:VEVENT','UID:example',
      'SEQUENCE:2','DTSTAMP:20261010T100000Z','DTSTART;TZID=Europe/Vienna:20270328T150000',
      'RECURRENCE-ID;TZID=Europe/Vienna:20270328T110000','ORGANIZER:mailto:owner@example.test',
      'ATTENDEE:mailto:member@example.test','END:VEVENT','END:VCALENDAR','',
    ].join('\r\n'))
    const [item] = readInvitationParts(mail, 'message', 'member@example.test')
    expect(item).toMatchObject({ consistent: true, original: '2027-03-28T09:00:00.000Z', date: '2027-03-28T13:00:00.000Z' })
    expect(sameInvitationSlot(item!.original!, '2027-03-28T11:00:00+02:00')).toBe(true)
    expect(sameInvitationSlot(item!.original!, '2027-03-28T11:00:00+01:00')).toBe(false)
    expect(sameInvitationSlot(item!.original!, '2027-03-28T15:00:00+02:00')).toBe(false)
  })
  it('keeps floating, date-only and timed slots distinct', () => {
    expect(sameInvitationSlot('2027-03-28', '2027-03-28')).toBe(true)
    expect(sameInvitationSlot('2027-03-28', '2027-03-28T00:00:00Z')).toBe(false)
    expect(sameInvitationSlot('2027-03-28T00:00:00Z', '2027-03-28T00:00:00')).toBe(false)
    expect(sameInvitationSlot('2027-03-28T00:00:00Z', null)).toBe(false)
  })
})
