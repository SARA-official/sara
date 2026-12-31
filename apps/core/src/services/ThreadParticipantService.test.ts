import { expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
import { ThreadParticipantService } from './ThreadParticipantService'

const person = '11111111-1111-4111-8111-111111111111'
const own = 'owner+shop@example.test'

async function linked(rows: object[]) {
  const { db } = createRecordingKysely(() => rows)
  try {
    return Object.fromEntries(await (new ThreadParticipantService() as any).resolveContactsByLinkedAddress(person, person, db))
  } finally { await db.destroy() }
}
const mail = (link_role: string, fields: object = {}) => ({ contact_id: person, link_role,
  from_email_norm: 'Person@Example.test', to_emails_norm: [own], cc_emails_norm: ['colleague@example.test'], bcc_emails_norm: [], ...fields })

it('links only the sender of a mail from the contact, never the owner or the other recipients', async () => {
  expect(await linked([mail('from')])).toEqual({ 'person@example.test': person })
})

it('links the only recipient of a mail to the contact, also when it was found under a second address', async () => {
  expect(await linked([mail('to', { from_email_norm: own, to_emails_norm: ['second@example.test'] })]))
    .toEqual({ 'second@example.test': person })
})

it('leaves the address open when several people share the role', async () => {
  expect(await linked([mail('to', { from_email_norm: own, to_emails_norm: ['second@example.test', 'colleague@example.test'] })])).toEqual({})
})

it('links a contact who is only in copy, and keeps several contacts of one thread apart', async () => {
  const other = '22222222-2222-4222-8222-222222222222'
  expect(await linked([
    mail('cc', { cc_emails_norm: ['copied@example.test'] }),
    { ...mail('from'), contact_id: other },
  ])).toEqual({ 'copied@example.test': person, 'person@example.test': other })
})

it('links nobody when two contacts claim the same address', async () => {
  expect(await linked([mail('from'), { ...mail('from'), contact_id: '22222222-2222-4222-8222-222222222222' }])).toEqual({})
})

it('keeps a further address the user confirmed, and prefers the contact card', async () => {
  const other = '22222222-2222-4222-8222-222222222222'
  const { db, queries } = createRecordingKysely(index => index === 1
    ? [{ email: 'confirmed@example.test', contact_id: person }, { email: 'card@example.test', contact_id: person }]
    : [{ id: other, contacts: { email: 'card@example.test' } }])
  try {
    const found = await (new ThreadParticipantService() as any).resolveContactsByEmail(person, ['confirmed@example.test', 'card@example.test'], db)
    expect(Object.fromEntries(found)).toEqual({ 'confirmed@example.test': person, 'card@example.test': other })
    const confirmed = queries.find((query: any) => query.sql.includes('contact_channel_link'))!
    expect(confirmed.sql).toContain('link.valid_to IS NULL')
    expect(confirmed.sql).toContain('count(DISTINCT link.person_id) = 1')
  } finally { await db.destroy() }
})

it('believes a stored row only for the sender, a card address or a confirmed address', async () => {
  const { db } = createRecordingKysely(() => [])
  const { participantNamesItsContact } = await import('./MailIdentityService')
  const text = participantNamesItsContact('tp').compile(db).sql
  expect(text).toContain(`"tp"."role" IN ('sender', 'from')`)
  expect(text).toContain('participant_card.contacts')
  expect(text).toContain('confirmed.valid_to IS NULL')
  await db.destroy()
})
