import { describe, expect, it } from 'vitest'
import { projectSavedMailDraftModelView } from './mailDraftModelView'
const receipt = { state: 'created', saved: true, sent: false, draft_id: 'TEST-draft', draft_ref: 'outbound_draft:TEST-draft',
  provider_draft: { id: 'TEST-provider-draft' }, mail_compose: { schema: 'sara.mail-compose-preview.v1',
    draft_id: 'TEST-draft', draft_version: 2, request_id: 'TEST-request', subject: 'TEST 8.39 signature',
    body_text: 'Requested text.\n\nTEST PRIVATE SIGNATURE', to_addrs: [{ email: 'owner+test839@example.test' }] } }
describe('saved mail model egress', () => {
  it.each(['created', 'replayed', 'updated'])('withholds signed %s text while preserving identity and the source snapshot', state => {
    const input = { ...receipt, state }
    const before = JSON.stringify(input)
    const projected = JSON.parse(projectSavedMailDraftModelView(before))
    expect(projected.mail_compose).not.toHaveProperty('body_text')
    expect(projected.mail_compose).toMatchObject({ draft_id: 'TEST-draft', draft_version: 2, subject: receipt.mail_compose.subject })
    expect(projected.content_presentation).toContain('do not recreate, duplicate, quote, or discuss')
    expect(JSON.stringify(projected)).not.toContain('TEST PRIVATE SIGNATURE')
    expect(JSON.stringify(input)).toBe(before)
  })
  it('covers string and object results on the fixed broker rail without changing call IDs', () => {
    const input = { type: 'tool_results', tool_results: [
      { tool: 'execute', tool_use_id: 'call-1', result: JSON.stringify(receipt) },
      { tool: 'email_draft_create', tool_use_id: 'call-2', result: receipt },
    ] }
    const projected = JSON.parse(projectSavedMailDraftModelView(JSON.stringify(input)))
    expect(projected.tool_results.map((entry: any) => entry.tool_use_id)).toEqual(['call-1', 'call-2'])
    expect(JSON.stringify(projected)).not.toContain('TEST PRIVATE SIGNATURE')
    expect(projected.tool_results[0].tool).toBe('execute')
  })
  it('covers a singular result and is idempotent', () => {
    const once = projectSavedMailDraftModelView(JSON.stringify({ type: 'tool_result', tool_use_id: 'call', result: receipt }))
    expect(once).not.toContain('TEST PRIVATE SIGNATURE')
    expect(projectSavedMailDraftModelView(once)).toBe(once)
  })
  it('preserves unsigned Task previews and unrelated/malformed content byte-for-byte', () => {
    for (const input of ['ordinary prose', '{broken', JSON.stringify({ state: 'preview', saved: false, sent: false,
      mail_compose: { ...receipt.mail_compose, body_text: 'Unsigned Task writer text' } }),
      JSON.stringify({ type: 'tool_result', result: { task: { title: 'TEST task' } } })])
      expect(projectSavedMailDraftModelView(input)).toBe(input)
  })
  it('does not claim a card is saved when its identity does not match the receipt', () => {
    const input = JSON.stringify({ ...receipt, draft_id: 'another-draft' })
    expect(projectSavedMailDraftModelView(input)).toBe(input)
  })
})
