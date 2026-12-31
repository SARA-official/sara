import { expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'

const recorded = vi.hoisted(() => ({ db: undefined as unknown }))
vi.mock('../config/database', () => ({ getDatabase: () => recorded.db }))
import { SentContactIntelligenceService } from './SentContactIntelligenceService'

const mail = (index: number) => `00000000-0000-4000-8000-00000000000${index}`
const contact = '11111111-1111-4111-8111-111111111111'

it('notes a person in copy as in copy, and only a real recipient as the recipient', async () => {
  const { db, queries } = createRecordingKysely(() => [])
  recorded.db = db
  try {
    await new SentContactIntelligenceService().upsertAssociations({
      tenantId: contact, hatId: contact, hintsStage: null,
      mapStage: { counterparties: [{
        email: 'ada@example.test', inbound_message_ids: [mail(5)],
        outbound_message_ids: [mail(1), mail(2), mail(3), mail(4)],
        // The fourth mail comes from an older map without a stored role.
        outbound_contexts: [{ message_id: mail(1), role: 'to' }, { message_id: mail(2), role: 'cc' }, { message_id: mail(3), role: 'bcc' }],
      }] },
      candidateStage: { linked_contacts: [{ email: 'ada@example.test', contact_id: contact }] },
    })
    const links = queries.filter(query => query.sql.startsWith('insert into "email_contact_link"'))
    const role = (index: number) => links.filter(query => query.parameters.includes(mail(index)))
      .map(query => query.parameters.find(value => ['from', 'to', 'cc', 'bcc'].includes(String(value))))
    expect([1, 2, 3, 4, 5].map(role)).toEqual([['to'], ['cc'], ['bcc'], ['to'], ['from']])
  } finally { await db.destroy() }
})
