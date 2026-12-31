import { expect, it } from 'vitest'
import { holdsFullName, NEWER_SAME_NAME, sameNameNotes, withNewerSender, type SameNameSender } from './sameNameSenders'

const wordsOf = (fields: string[]) => fields.flatMap(field => field.toLowerCase().split(/[\s,-]+/).filter(Boolean))
const holds = (sender: string, first = ['thomas'], last = ['martin']) => holdsFullName(sender, first, last, wordsOf)

it.each(['Thomas Martin', 'Martin, Thomas', 'martin thomas', 'Dr. Thomas Martin', 'Thomas-Peter Martin', 'Thomas Martin (AT/SM)', 'Martin, Thomas (AT/SM)'])(
  'takes "%s" for the full name of Thomas Martin', sender => { expect(holds(sender)).toBe(true) })

it.each(['Thomas Berger', 'Eva Martin', 'Martin Thomas Berger', 'Martin', 'Thomas', 'Thomas Martinek'])(
  'does not take "%s" for the full name of Thomas Martin', sender => { expect(holds(sender)).toBe(false) })

const sender = (address: string, newest_at: string, shared = false): SameNameSender => ({ address, name: 'Ada Muster', messages: 2, newest_at, shared })

it('says a newer mail first, as a possibility, and keeps every other note', () => {
  const senders = [sender('new@example.test', '2026-12-29T10:54:13.000Z'), sender('old@example.test', '2025-01-01T10:00:00.000Z'), sender('share@example.test', '2026-12-29T11:00:00.000Z', true)]
  const stored = ['Another note.', ...sameNameNotes(senders)]
  const notes = withNewerSender(stored, senders, '2026-12-21T10:00:00.000Z')
  expect(notes).toHaveLength(4)
  expect(notes[0]).toBe(NEWER_SAME_NAME + 'Not included: 2 mails from "new@example.test" under the name "Ada Muster", the newest of 2026-12-29T10:54:13.000Z. It can be another address of this contact, where it is not stored. ' +
    'An equal name is no proof: say that it is only possible. To read them, name this address instead of the contact.')
  expect(notes[1]).toBe('Another note.')
  expect(notes[2]).toMatch(/^Not included: 2 mails from "old@example\.test"/)
  // A mailing service is never a second address, however new its mail is.
  expect(notes[3]).toBe('Also under this name but sent by a program or an address of several people, not included: 2 mails from "share@example.test".')
  // Without a newest mail to compare with, on a later page or in an old window, nothing is called newer.
  expect(withNewerSender(stored, senders, undefined)).toEqual(stored)
  // Nothing found at all: every possible address is newer.
  expect(withNewerSender(stored, senders, null).filter(note => note.startsWith(NEWER_SAME_NAME))).toHaveLength(2)
})
