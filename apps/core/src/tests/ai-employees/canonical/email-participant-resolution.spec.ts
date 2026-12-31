import { describe, expect, it } from 'vitest'
import { resolveParticipantSelectors } from '../../../ai-employees/canonical/tools/executor/shared'

describe('Canonical agent runtime email participant resolution', () => {
  it('resolves raw email selectors directly without requiring a CRM contact', async () => {
    const db = {
      selectFrom() {
        throw new Error('raw email participant selectors must not query contacts')
      },
    }

    const result = await resolveParticipantSelectors(db as any, 'tenant-1', [
      {
        selector_type: 'email_address',
        email_address: ' fixture394@example.invalid ',
      },
    ])

    expect(result).toEqual({
      ok: true,
      value: [
        {
          contactId: null,
          emails: ['fixture394@example.invalid'],
          source: 'email_address',
        },
      ],
    })
  })
})
