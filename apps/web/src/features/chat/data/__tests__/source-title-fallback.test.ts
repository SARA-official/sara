import { describe, expect, it } from 'vitest'
import { toChatSourceViews } from '../chat-read-model'

const id = '00000000-0000-4000-8000-000000000123'
describe('source title presentation boundary', () => {
  it('keeps every citation and its original identity but uses typed neutral titles for old raw refs', () => {
    const sources = toChatSourceViews([
      { title: `asset:${id}`, kind: 'asset', entity_id: `asset:${id}`, evidence_ids: [`asset:${id}`] },
      { title: `person:${id}`, kind: 'person', entity_id: `person:${id}` },
      { title: `email_thread:${id}`, kind: 'email_thread', entity_id: `email_thread:${id}` },
      { title: 'Erhaltene Rückfrage', kind: 'email_message', entity_id: id, excerpt: 'Original quotation.' },
      { kind: 'run_attachment', run_id: id },
    ])
    expect(sources.map(s => s.title)).toEqual(['Dokument', 'Person', 'Mail-Verlauf', 'Erhaltene Rückfrage'])
    expect(sources.map(s => s.ordinal)).toEqual([1, 2, 3, 4])
    expect(sources[0].entityId).toBe(`asset:${id}`)
    expect(sources[3].excerpt).toBe('Original quotation.')
  })

  it('does not promote a bare UUID or an absent title to a visible label', () => {
    const sources = toChatSourceViews([
      { title: id, entity_type: 'contact', entity_id: id },
      { entity_type: 'asset', entity_id: id },
      { title: `unknown_type:${id}`, entity_id: id },
    ])
    expect(sources.map(s => s.title)).toEqual(['Person', 'Dokument', 'Quelle'])
  })
})
