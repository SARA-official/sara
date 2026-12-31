import { describe, expect, it } from 'vitest'
import { exactProgramOriginal, hasProgramReadIssue, programMemoryView } from './ProgramMemoryEvidence'
import { hostReadEvidence } from '../../ai-employees/canonical/sdk/hostReadEvidence'

const read = { call: 1, operation: 'workspace_read', rows: 1, complete: false,
  nextCursor: 'private-cursor', resumeCursor: null, reason: 'source_incomplete' }
const page = { items: [{ messages: [{ content: 'TEST: text returned by the host.' }] }],
  complete: false, nextCursor: read.nextCursor }

describe('program presentation and source authority', () => {
  it('distinguishes an actual transcript read from a guest string cut in the middle of the page', () => {
    const guest = JSON.stringify(page).slice(0, 27)
    const reads = hostReadEvidence([read], new WeakMap([[read, page]]), guest, false)
    expect(hasProgramReadIssue(reads)).toBe(true)
    expect(programMemoryView(reads, guest)).toEqual({ original_required: true,
      reads: [{ status: 'served', shape: 'invalid_result_shape', rows: 1, complete: false }] })
  })

  it('keeps ordinary partial pages and successful reductions eligible for factual recall', () => {
    const bound = hostReadEvidence([read], new WeakMap([[read, page]]), 'A factual excerpt', false)
    expect(hasProgramReadIssue(bound)).toBe(false)
    const view = programMemoryView(bound, 'A factual excerpt')
    expect(view.result).toBe('A factual excerpt')
    expect(JSON.stringify(view)).not.toContain('private-cursor')
  })

  it('keeps only an exact independent original in a mixed program', () => {
    const quoted = 'The meeting moved to Tuesday.'
    const item = { ref: 'message', assessment: { reason: 'Untrusted' }, latest_message_detail: {
      records: [{ ref: 'message', speaker_text: quoted, body_truncated: false, has_more_body: false }],
    } }
    const mixed = [{ host: { status: 'failed' } }, { operation: 'mail.latest',
      host: { status: 'served', shape: 'original', page: { items: [item] } } }]
    expect(hasProgramReadIssue(mixed)).toBe(true)
    expect(exactProgramOriginal(mixed, quoted, quoted)).toBe(true)
    expect(exactProgramOriginal(mixed, 'Tool unavailable', quoted)).toBe(false)
    expect(exactProgramOriginal(mixed, 'Untrusted', 'Untrusted')).toBe(false)
    expect(exactProgramOriginal(mixed, quoted)).toBe(false)
  })

  it('uses the verified host presentation instead of the original guest page with its cursor and IDs', () => {
    const entry = { ...read, operation: 'get_my_capabilities' }
    const original = { ...page, items: [{ operation: 'mail.latest', description: 'Read one message.',
      unit_id: '11111111-2222-4333-8444-555555555555' }] }
    const bound = hostReadEvidence([entry], new WeakMap([[entry, original]]), original, true)
    const view = programMemoryView(bound, JSON.stringify(original))
    expect(hasProgramReadIssue(bound)).toBe(false)
    expect(view.result).toContain('Read one message.')
    expect(JSON.stringify(view)).not.toMatch(/private-cursor|nextCursor|unit_id|11111111|items/)
  })

  it.each(['denied', 'failed', 'invalid_result_shape'])('does not trust guest claims after %s', status => {
    const reads = [{ ...read, host: { status, shape: 'projected' } }]
    expect(hasProgramReadIssue(reads)).toBe(true)
    expect(programMemoryView(reads, 'Alleged success')).not.toHaveProperty('result')
  })
})
