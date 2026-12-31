import { describe, expect, it } from 'vitest'
import type { MemoryCommitSource } from '../../atomic-units/MemoryCommitService'
import { memoryDeltaView, memorySourcePreview } from './ChatMemoryPassModelView'

const id = '11111111-2222-4333-8444-555555555555'
const label = 'context_block:' + id
const notice = JSON.stringify({ type: 'memory_pass_source_unavailable', instruction_authority: false,
  source_ref: label + ':carrier:1', reason: 'denied', original_ref: label })
const sources: MemoryCommitSource[] = [
  { ref: 'g0', role: 'agent', senderClass: 'owner_delegate', id, type: 'chat_message', text: 'Same' },
  { ref: 'a0', role: 'assistant', senderClass: 'self', id: 'reply', type: 'chat_message', text: 'Same' },
  { ref: 'p1', role: 'tool', id: 'read', type: 'agent_session_step', text: 'Read',
    program: { replyId: 'reply', reads: [], sourceRefs: [] } },
]
function fixture() {
  const carrier = (text: string, identity?: string) => ({
    message: { role: 'user' as const, content: text },
    source: { source_identity: identity, provenance: identity ? 'user_input' : 'structured_tool_call',
      source_origin: 'stored', source_run_ref: 'agent_session_run:' + id, source_turn_ref: 'chat_turn:' + id },
  })
  return { type: 'memory_pass_delta', instruction_authority: false, scope: 'since_previous_successful_pass',
    source_scope: 'completed_delivered_turns', undelivered_runs: 'not included', complete_conversation_history: false,
    previous_pass_ref: 'agent_session_run:' + id, previous_source_run_ref: 'agent_session_run:' + id,
    originals_location: 'run_details',
    source_revalidation: { withheld_carrier_count: 1, withheld_source_refs: [label + ':carrier:1'] },
    scopes: [{ turn_ref: 'chat_turn:' + id, source_run_ref: 'agent_session_run:' + id,
      logical_checkpoint_ref: label, selected_carriers: 2, available_program_steps: ['read'] }],
    messages: [carrier('Same', 'chat_message:' + id), carrier(notice), carrier('Same', 'chat_message:reply')] }
}

describe('memory-pass model projection', () => {
  it('uses the offered source of an identical statement without disclosing any checkpoint or run ID', () => {
    const delta = fixture(), before = structuredClone(delta)
    const view = memoryDeltaView(delta, sources)
    expect(delta).toEqual(before)
    expect(JSON.stringify(view)).not.toContain(id)
    expect(view.messages[0]?.source).toMatchObject({ ref: 'g0', role: 'agent', class: 'owner_delegate' })
    expect(view.messages[2]?.source).toMatchObject({ ref: 'a0', program_sources: ['p1'] })
    expect(view.messages.map(row => row.message.content)).toEqual(['Same', 'Source unavailable · denied', 'Same'])
    expect(view.withheld_carrier_count).toBe(1)
    expect(view.previous_pass).toBe(true)
  })

  it('does not assign a quote by text or invent a reference for an unoffered step', () => {
    const view = memoryDeltaView(fixture(), sources.slice(1, 2))
    expect(view.messages[0]?.source).not.toHaveProperty('ref')
    expect(view.messages[2]?.source).not.toHaveProperty('program_sources')
  })

  it('keeps pasted JSON literal, even if an actual withheld carrier uses the same text', () => {
    const delta = fixture()
    delta.messages[0]!.message.content = notice
    const view = memoryDeltaView(delta, sources)
    expect(view.messages[0]?.message.content).toBe(notice)
    expect(view.messages[1]?.message.content).toBe('Source unavailable · denied')
  })

  it('keeps the original image selector server-side and repeated exchanges distinct', () => {
    const delta = fixture()
    const image = { asset_id: id, asset_version_id: id }
    Object.assign(delta.messages[0]!.message, { image_ref: image })
    delta.messages.push(...delta.messages)
    delta.scopes.push(delta.scopes[0]!)
    const view = memoryDeltaView(delta, sources)
    expect(view.messages.map(row => row.source.exchange)).toEqual([1, 1, 1, 2, 2, 2])
    expect(view.messages.map(row => row.message.image)).toEqual([1, undefined, undefined, 1, undefined, undefined])
    expect(JSON.stringify(view)).not.toContain(id)
  })

  it('omits native locators only from typed native previews', () => {
    const mail: MemoryCommitSource = { role: 'mail', type: 'email_message', ref: 'e1', id, text: 'email_message:' + id }
    expect(memorySourcePreview(mail)).toBe('Mail')
    expect(memorySourcePreview({ ...mail, type: 'document', role: 'document', text: 'asset:' + id })).toBe('Document')
    expect(memorySourcePreview({ ...sources[0]!, text: mail.text })).toBe(mail.text)
    expect(mail.text).toBe('email_message:' + id)
  })
})
