import { expect, it } from 'vitest'
import { bindKnowledgeCitations, focusSourcesFromReceipts } from '../session/knowledgeCitations'
import { attachAutoSourcesToChatPayload } from './chatSourceAttachment'

const card = { title: 'Source actually returned', entity_type: 'atomic_unit', entity_id: 'atomic_unit:read',
  kind: 'atomic_unit', evidence_ids: ['atomic_unit:read'], tool: 'workspace_read' as const, purpose: 'result' as const }

function present(language: string, title: string) {
  const sources = bindKnowledgeCitations([card.title, title], [card])
  const store = { currentTurnWorkspaceSources: [card], currentTurnWebSources: [] } as never
  return attachAutoSourcesToChatPayload({ content: 'Result.', response_language: language, sources }, store)
}

it.each([
  ['de', 'get_my_capabilities · Werkzeugkatalog 2026-12-23 21:45 UTC', 'Werkzeugkatalog'],
  ['en', 'Missing activity report', 'Missing activity report'],
])('names the unread selection only in the localized omission names (%s)', (language, title, label) => {
  const out = present(language, title)
  expect(out.source_omission_names?.join(' · ')).toContain(label)
  expect(out.content).not.toMatch(/get_my_capabilities|ohne Titel|without a title/)
  expect(out.source_omissions).toMatchObject([{ reason: 'no_match' }])
  expect(out.sources).toEqual([expect.objectContaining({ title: card.title })])
  expect(focusSourcesFromReceipts(out.sources)).toEqual([{ reference: card.title, as_of: null }])
})

it.each(['T13', 'record_email_message_12', 'broker_reference_9', 'https://example.test/secret',
  'Private path /root/data', 'Tag 43e45ecb-89a8-4528-9d98-1367bbfe4a57', 'Wrong 551e573e2aa23ef5',
  'Private [link](https://example.test)', 'Source\n# Heading', 'token:secret value', 'Source user_id'])(
  'keeps technical addresses and markup out of an omission notice (%s)', ref => {
    const out = present('en', ref)
    expect(out.source_omission_names?.join(' · ')).toContain(ref.startsWith('record_email_message_') ? 'without a subject' : 'without a title')
    expect(out.source_omission_names?.join(' · ')).not.toContain(ref)
  })

it.each(['Agent report · 2026-12-22 12:03:49 Vienna', 'Development record · 2026-12-14 23:25:25 Vienna',
  'Observation · 2026-12-23 22:58:21.385 Vienna'])('names an unmatched dated selection without inferring a card (%s)', title => {
  const result = present('de', title)
  expect(result.source_omission_names?.join(' · ')).toContain(title)
  expect(result.sources).toEqual([expect.objectContaining({ title: card.title })])
  expect(result.source_omissions).toMatchObject([{ reason: 'no_match' }])
})
