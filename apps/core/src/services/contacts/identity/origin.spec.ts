import { describe, expect, it } from 'vitest'
import type { Selectable } from 'kysely'
import type { ContactTable } from '../../../config/database'
import { presentOrigin } from './presenter'

const created = new Date('2026-03-05T07:24:00Z')

function person(metadata: Record<string, unknown>, extra: Partial<ContactTable> = {}) {
  return {
    created_at: created,
    metadata,
    avatar_uploaded_at: null,
    ...extra,
  } as unknown as Selectable<ContactTable>
}

const noFacts = { candidate: null, links: [] }

describe('presentOrigin', () => {
  it('says nothing is recorded when the creation left no trace, instead of guessing', () => {
    expect(presentOrigin(person({}), noFacts)).toEqual({ quality: 'unknown', entries: [] })
  })

  it('names the address candidate a contact came from, with the counts recorded at the time', () => {
    const origin = presentOrigin(person({ source: 'sent_contact_candidate', candidate_id: 'c1' }), {
      candidate: {
        email_norm: 'nora@example.test',
        outbound_count: 18,
        inbound_count: 0,
        created_at: new Date('2026-03-05T05:59:03Z'),
      },
      links: [],
    })
    expect(origin.quality).toBe('complete')
    expect(origin.entries[0]).toEqual({
      code: 'sent_mail_candidate',
      at: '2026-03-05T05:59:03.000Z',
      facts: { address: 'nora@example.test', sent: 18, received: 0 },
    })
  })

  it('reports provider and file imports, merges, the picture source and provider links', () => {
    const origin = presentOrigin(
      person({
        integration_import: {
          source_provider: 'google',
          source_org_name: null,
          mode: 'selected',
          imported_at: '2026-02-13T00:54:38Z',
        },
        merge_history: [
          { at: '2026-04-01T10:00:00Z', source_name: 'Old Card', source_email: 'old@example.test' },
        ],
        avatar_source: 'duckduckgo',
        avatar_updated_at: '2026-03-05T09:17:27Z',
      }),
      {
        candidate: null,
        links: [{ source_provider: 'microsoft', name_quality: 'full', linked_at: null }],
      }
    )
    expect(origin.quality).toBe('complete')
    expect(origin.entries.map((entry) => entry.code)).toEqual([
      'provider_import',
      'merge',
      'picture_web_search',
      'provider_link',
    ])
    expect(origin.entries[0]!.facts).toEqual({
      provider: 'google',
      organisation: null,
      mode: 'selected',
    })
    expect(origin.entries[3]!.at).toBeNull()

    const file = presentOrigin(person({ source: 'file_import', import_row: 7 }), noFacts)
    expect(file.entries[0]).toEqual({
      code: 'file_import',
      at: created.toISOString(),
      facts: { row: 7 },
    })
  })

  it('keeps a picture fact without claiming to know how the contact was created', () => {
    const origin = presentOrigin(person({ avatar_source: 'duckduckgo' }), noFacts)
    expect(origin.quality).toBe('unknown')
    expect(origin.entries.map((entry) => entry.code)).toEqual(['picture_web_search'])
  })
})


describe('1.78 automatic source origin', () => {
  it('names the exact question turn without putting provenance into the person name', () => {
    expect(presentOrigin(person({ source: 'chat_question', chat_turn_id: 'turn-1',
      chat_thread_id: 'thread-1', created_by_agent_id: 'agent-1' }), noFacts)).toEqual({
      quality: 'complete', entries: [{ code: 'chat_question', at: created.toISOString(),
        facts: { turn_id: 'turn-1', thread_id: 'thread-1' } }],
    })
  })
  it('keeps a mail candidate origin separate from an explicit sent-mail acceptance', () => {
    expect(presentOrigin(person({ source: 'email_contact_import', candidate_id: 'candidate-1' }),
      noFacts).entries[0]).toEqual({ code: 'mail_candidate', at: created.toISOString(),
        facts: { candidate_id: 'candidate-1' } })
  })
})
