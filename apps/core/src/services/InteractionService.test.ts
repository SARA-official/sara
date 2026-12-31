import { describe, expect, it } from 'vitest'
import type { InteractionTable } from '../config/database'
import { mapInteractionToPublic } from './InteractionService'

describe('interaction public contract mapping', () => {
  it('maps canonical storage columns to legacy public field names', () => {
    const timestamp = new Date('2026-07-21T10:00:00.000Z')
    const row: InteractionTable = {
      id: 'interaction-1',
      tenant_id: 'tenant-1',
      hat_id: 'hat-1',
      person_id: 'contact-1',
      project_id: null,
      channel: 'email',
      direction: 'inbound',
      subject: 'Public content',
      metadata: { source: 'test' },
      timestamp_start: timestamp,
      created_at: new Date('2026-07-21T09:00:00.000Z'),
      updated_at: new Date('2026-07-21T09:30:00.000Z'),
    }

    expect(mapInteractionToPublic(row)).toMatchObject({
      contact_id: 'contact-1',
      content: 'Public content',
      timestamp,
    })
    expect(mapInteractionToPublic(row)).not.toHaveProperty('person_id')
    expect(mapInteractionToPublic(row)).not.toHaveProperty('subject')
    expect(mapInteractionToPublic(row)).not.toHaveProperty('timestamp_start')
  })
})
