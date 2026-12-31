import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import type { ChatMessage } from '../../../services/AIService'
import { buildInitialAtomicUnitChatCompactionMessageInputs, type AtomicUnitChatCompactionMessageInput } from '../../../services/atomic-units/AtomicUnitChatCompactionHost'
import { preservedTailFromCompactionBlock } from '../sources/chat/compaction'
import type { CanonicalAgentContextDeliveryManifestItem } from '../../../toolbroker/harness/CanonicalAgentContextBuilder'
import { aggregateDeliveryItemsByTurn, buildChatCompactionTurnBlocks, recentChatUserTurnMessages } from './chatCompactionTurnBlocks'
import { withTurnBlockReceiptDetails } from '../../../services/atomic-units/AtomicUnitCompactionTurnBlocks'
import { buildAtomicUnitAssertionDeltaCompaction, type AtomicUnitCompactionDelta } from '../../../services/atomic-units/AtomicUnitAssertionDeltaCompactionService'
import { buildCanonicalAgentContextDeliveryManifest, renderCanonicalAgentContextDeliveryPage } from '../../../toolbroker/harness/CanonicalAgentContextBuilder'
import { pageProactiveCompactionManifest } from './proactiveCompactionManifest'

const identity = (source: string) => `source_identity_sha256:${createHash('sha256').update(source).digest('hex')}`
const item = (id: string, refs: string[], delivery: 'full' | 'partial' | 'omitted' = 'full', layer: 'source_population' | 'working_set' = 'source_population'): CanonicalAgentContextDeliveryManifestItem => ({
  id, generation: 3, layer, delivery, refs, reason_code: delivery === 'full' ? null : 'COMPACTED_TO_SUMMARY',
  recovery: delivery === 'full' ? null : { kind: 'unavailable', code: 'REOPEN_DESCRIPTOR_UNAVAILABLE' },
})

describe('last twelve genuine persisted user turns', () => {
  function fixture() {
    const messages: ChatMessage[] = [], metadata = new WeakMap<ChatMessage, Partial<Omit<AtomicUnitChatCompactionMessageInput, 'message'>>>()
    const add = (role: ChatMessage['role'], content: string, source: Partial<Omit<AtomicUnitChatCompactionMessageInput, 'message'>>) => {
      const message: ChatMessage = { role, content }; messages.push(message); metadata.set(message, source); return message
    }
    const user = (index: number, extra: Partial<Omit<AtomicUnitChatCompactionMessageInput, 'message'>> = {}) => add('user', `TEST human ${index}`, {
      provenance: 'user_authored', source_origin: 'persisted_chat_message', source_identity: `chat_message:user-${index}`, ...extra })
    return { messages, metadata, add, user }
  }

  it('retains the exact last twelve source blocks among fourteen humans, tools, controls and system wakes', () => {
    const { messages, metadata, add, user } = fixture(), groups: ChatMessage[][] = [], wakes: ChatMessage[] = []
    for (let index = 0; index < 14; index++) {
      const source_run_ref = `agent_session_run:human-${index}`, source_turn_ref = `chat_turn:human-${index}`
      groups.push([
        user(index, { source_run_ref, source_turn_ref }),
        add('assistant', `TEST answer ${index}`, { provenance: 'assistant_output', source_run_ref }),
        add('user', `TEST control ${index}`, { provenance: 'runtime_context', source_run_ref }),
        add('assistant', `TEST tool call ${index}`, { provenance: 'structured_tool_call', source_run_ref }),
        add('user', `TEST user-shaped tool result ${index}`, { provenance: 'structured_tool_result', source_run_ref }),
      ])
      const wakeRun = `agent_session_run:wake-${index}`, wakeTurn = `chat_turn:wake-${index}`
      wakes.push(add('system', `TEST wake ${index}`, { provenance: 'runtime_instruction', source_origin: 'persisted_chat_message',
        source_identity: `chat_message:wake-${index}`, source_run_ref: wakeRun, source_turn_ref: wakeTurn }))
      wakes.push(add('user', `TEST wake control ${index}`, { provenance: 'runtime_context', source_run_ref: wakeRun }))
    }
    const before = JSON.stringify(messages), beforeMetadata = messages.map(message => JSON.stringify(metadata.get(message)))
    const selected = recentChatUserTurnMessages(messages, metadata), expected = groups.slice(2).flat()
    expect(selected.size).toBe(expected.length)
    for (const message of expected) expect(selected.has(message)).toBe(true)
    for (const message of [...groups.slice(0, 2).flat(), ...wakes]) expect(selected.has(message)).toBe(false)
    expect([...selected]).toEqual(expected)
    expect(JSON.stringify(messages)).toBe(before)
    expect(messages.map(message => JSON.stringify(metadata.get(message)))).toEqual(beforeMetadata)
  })

  it('does not collapse shared-run legacy sources or count duplicate source copies as new turns', () => {
    const { messages, metadata, add, user } = fixture(), users: ChatMessage[] = [], members: ChatMessage[] = []
    const source_run_ref = 'agent_session_run:ambiguous-shared-run'
    const coarse = add('user', 'TEST coarse runtime mapping', { provenance: 'runtime_context', source_run_ref, source_turn_ref: 'chat_turn:coarse' })
    let otherTurn: ChatMessage | undefined
    for (let index = 0; index < 14; index++) {
      users.push(user(index, { source_run_ref }))
      if (index === 6) otherTurn = add('user', 'TEST explicitly other turn', { provenance: 'runtime_context', source_turn_ref: 'chat_turn:outside' })
      members.push(add('assistant', `TEST legacy answer ${index}`, { provenance: 'assistant_output', source_run_ref }))
    }
    const duplicateLatest = user(13, { source_run_ref }), duplicateOldest = user(0, { source_run_ref })
    const selected = recentChatUserTurnMessages(messages, metadata)
    for (let index = 0; index < 14; index++) {
      expect(selected.has(users[index]!)).toBe(index >= 2)
      expect(selected.has(members[index]!)).toBe(index >= 2)
    }
    expect(selected.has(duplicateLatest)).toBe(true); expect(selected.has(duplicateOldest)).toBe(false)
    expect(selected.has(coarse)).toBe(false); expect(selected.has(otherTurn!)).toBe(false)
  })

  it('uses known chat-turn mappings for members and stops unbound legacy membership at proven wake boundaries', () => {
    const { messages, metadata, add, user } = fixture()
    const prelude = add('user', 'TEST source-bound prelude', { provenance: 'runtime_context', source_run_ref: 'agent_session_run:known', source_turn_ref: 'chat_turn:known' })
    const known = user(0, { source_run_ref: 'agent_session_run:known' })
    const answer = add('assistant', 'TEST known-run answer', { provenance: 'assistant_output', source_run_ref: 'agent_session_run:known' })
    const legacy = user(1), legacyControl = add('user', 'TEST legacy control', { provenance: 'runtime_context' })
    const other = add('user', 'TEST old explicit source', { provenance: 'runtime_context', source_turn_ref: 'chat_turn:old-outside' })
    const legacyAnswer = add('assistant', 'TEST still legacy answer', { provenance: 'assistant_output' })
    const wake = add('user', 'TEST typed session wake', { provenance: 'runtime_instruction', source_identity: 'session_wake_cause:verified' })
    const wakeControl = add('user', 'TEST wake-only control', { provenance: 'runtime_context' })
    const lateKnown = add('assistant', 'TEST late explicit known member', { provenance: 'assistant_output', source_turn_ref: 'chat_turn:known' })
    const selected = recentChatUserTurnMessages(messages, metadata)
    for (const message of [prelude, known, answer, legacy, legacyControl, legacyAnswer, lateKnown]) expect(selected.has(message)).toBe(true)
    for (const message of [other, wake, wakeControl]) expect(selected.has(message)).toBe(false)
  })

  it('requires all four real-source fields and never counts runtime or tool prose as human turns', () => {
    const { messages, metadata, add } = fixture()
    const typed = { provenance: 'user_authored' as const, source_origin: 'persisted_chat_message' as const, source_identity: 'chat_message:not-a-source' }
    add('user', 'TEST tool result', { ...typed, provenance: 'structured_tool_result' })
    add('user', 'TEST runtime data', { ...typed, source_origin: 'runtime_transcript' })
    add('assistant', 'TEST non-human role', typed)
    add('user', 'TEST non-message identity', { ...typed, source_identity: 'agent_session_step:not-human' })
    add('user', 'TEST empty source identity', { ...typed, source_identity: 'chat_message:' })
    expect(recentChatUserTurnMessages(messages, metadata).size).toBe(0)
  })
})

describe('10.57 canonical turn-block receipt accounting', () => {
  it('hands unknown oversized working receipts to checkpoint paging without guessing turn identity or swallowing integrity errors', () => {
    const deltas: AtomicUnitCompactionDelta[] = Array.from({ length: 2_050 }, (_, index) => ({
      delta_id: `unproven-${index}`, kind: 'user_message', source_role: 'user', exact_text: `TEST unknown ${index}`,
      object_ref: null, run_ref: null, run_status: null, coverage: null, context_enabled: true, output_state: 'eligible',
    }))
    const compacted = buildAtomicUnitAssertionDeltaCompaction(deltas, 3)
    expect(compacted.delivery_pending_checkpoint).toEqual({ item_count: 2_050 })
    expect(compacted.delivery_manifest.items[0]).toMatchObject({ delivery: 'omitted', reason_code: 'WORKING_SET_RECEIPT_PENDING_CHECKPOINT' })
    const paged = pageProactiveCompactionManifest({ generation: 3,
      receiptRef: 'context_delivery_receipt:11111111-1111-4111-8111-111111111111:0', prior: null,
      items: compacted.delivery_items!, pageId: index => `22222222-2222-4222-8222-${String(index).padStart(12, '0')}` })
    const retained = [...paged.pages.flatMap(page => page.manifest.items), ...paged.manifest.items]
    expect(retained).toHaveLength(2_050)
    expect(new Set(retained.map(item => item.id))).toEqual(new Set(compacted.delivery_items!.map(item => item.id)))
    expect(retained.some(item => item.reason_code === 'WORKING_SET_RECEIPT_PENDING_CHECKPOINT')).toBe(false)
    expect(() => buildAtomicUnitAssertionDeltaCompaction(deltas, -1)).toThrow('CONTEXT_DELIVERY_GENERATION_INVALID')
  })
  it('groups the Atomic working set before its own manifest cap, without changing semantic text', () => {
    const deltas: AtomicUnitCompactionDelta[] = Array.from({ length: 3_360 }, (_, index) => ({
      delta_id: `delta-${index}`, source_turn_ref: `chat_turn:turn-${Math.floor(index / 28)}`,
      kind: 'user_message', source_role: 'user', exact_text: `TEST exact statement ${index}`, object_ref: null,
      run_ref: null, run_status: null, coverage: null, context_enabled: true, output_state: 'eligible',
    }))
    const compacted = buildAtomicUnitAssertionDeltaCompaction(deltas, 3)
    expect(compacted.delivery_manifest.items).toHaveLength(120)
    expect(compacted.delivery_turn_blocks?.flatMap(group => group.member_items)).toHaveLength(3_360)
    expect(compacted.content).toContain('TEST exact statement 3359')
    expect(compacted.content).not.toContain('source_turn_ref')
  })
  it('keeps proven run-to-turn identity when later rows lack it and leaves conflicting unknown rows separate', () => {
    const base: AtomicUnitCompactionDelta = { delta_id: 'explicit', source_turn_ref: 'chat_turn:first',
      kind: 'user_message', source_role: 'user', exact_text: 'TEST first', object_ref: null,
      run_ref: 'agent_session_run:run', run_status: null, coverage: null, context_enabled: true, output_state: 'eligible' }
    const unknown = { ...base, delta_id: 'unknown', source_turn_ref: undefined, exact_text: 'TEST unknown' }
    expect(buildAtomicUnitAssertionDeltaCompaction([base, unknown], 3).delivery_manifest.items).toHaveLength(1)
    const conflict = { ...base, delta_id: 'conflict', source_turn_ref: 'chat_turn:second', exact_text: 'TEST second' }
    const result = buildAtomicUnitAssertionDeltaCompaction([base, unknown, conflict], 3)
    expect(result.delivery_manifest.items).toHaveLength(3)
    expect(result.delivery_turn_blocks?.flatMap(group => group.member_items)).toHaveLength(2)
  })
  it('exposes every full and partial original member through existing bounded receipt row fragments', () => {
    const originals = Array.from({ length: 170 }, (_, index) => item(`member-${index}`, [identity('source'), `original:${index}`], index % 2 ? 'partial' : 'full'))
    const grouped = aggregateDeliveryItemsByTurn(originals, new Map([[identity('source'), 'chat_turn:turn']]))
    const manifest = buildCanonicalAgentContextDeliveryManifest({ generation: 3,
      receipt_ref: 'context_delivery_receipt:11111111-1111-4111-8111-111111111111:0', items: grouped.items })
    const view = withTurnBlockReceiptDetails(manifest, grouped.groups)
    let offset = 0, fragment = 0, pages = 0, combined = ''
    for (;;) {
      const page = renderCanonicalAgentContextDeliveryPage(view, offset, fragment)
      expect(Buffer.byteLength(page.receipt, 'utf8')).toBeLessThanOrEqual(32_000)
      combined += page.receipt
      pages++
      if (!page.next_record_ref) break
      const parts = page.next_record_ref.split(':'); offset = Number(parts[2]); fragment = Number(parts[3] ?? 0)
    }
    expect(pages).toBeGreaterThan(1)
    expect(combined).toContain('member-169')
    expect(JSON.stringify(view.items)).toContain('member-0')
    expect(grouped.groups[0].member_counts).toEqual({ full: 85, partial: 85, omitted: 0 })
  })
  it('counts 120 turns across both layers as 240 items while preserving every exact member receipt', () => {
    const messages: ChatMessage[] = [], metadata = new WeakMap<ChatMessage, AtomicUnitChatCompactionMessageInput>()
    const receipts: CanonicalAgentContextDeliveryManifestItem[] = []
    for (let turn = 0; turn < 120; turn++) for (let wire = 0; wire < 14; wire++) {
      const message = { role: wire === 0 ? 'user' : 'assistant', content: `TEST ${turn}/${wire}` } as ChatMessage
      const source = `agent_session_step:turn-${turn}-wire-${wire}`
      messages.push(message)
      metadata.set(message, { message, provenance: wire === 0 ? 'user_authored' : 'structured_tool_result',
        source_identity: source, source_run_ref: `agent_session_run:run-${turn}`, source_turn_ref: `chat_turn:turn-${turn}` })
      for (const layer of ['source_population', 'working_set'] as const)
        receipts.push(item(`${layer}:${source}`, [identity(source), `agent_session_run:run-${turn}`], wire === 3 ? 'partial' : 'full', layer))
    }
    const before = JSON.stringify(receipts), index = buildChatCompactionTurnBlocks(messages, metadata)
    const grouped = aggregateDeliveryItemsByTurn(receipts, index.identityHashToTurn, index.runToTurn)
    expect(grouped.originalItemCount).toBe(3_360)
    expect(grouped.items).toHaveLength(240)
    expect(grouped.groups.flatMap(group => group.member_items)).toHaveLength(receipts.length)
    expect(new Set(grouped.groups.flatMap(group => group.member_items.map(member => member.id)))).toEqual(new Set(receipts.map(receipt => receipt.id)))
    expect(grouped.items.every(receipt => receipt.delivery === 'partial' && receipt.recovery?.kind === 'continuation')).toBe(true)
    expect(grouped.groups.every(group => group.member_counts.partial === 1 && group.member_counts.full === 13)).toBe(true)
    expect(JSON.stringify(receipts)).toBe(before)
    const again = aggregateDeliveryItemsByTurn(grouped.items, index.identityHashToTurn, index.runToTurn)
    expect(again.items).toEqual(grouped.items)
    expect(again.groups).toEqual([])
  })

  it('does not hide unknown or conflicting origins and preserves omission accounting', () => {
    const known = new Map([[identity('a'), 'chat_turn:a'], [identity('b'), 'chat_turn:b']])
    const unknown = item('unknown', ['original:unknown'])
    const ambiguous = item('ambiguous', [identity('a'), identity('b')])
    const omitted = item('omitted', [identity('a')], 'omitted')
    const grouped = aggregateDeliveryItemsByTurn([unknown, ambiguous, omitted], known)
    expect(grouped.items.slice(0, 2)).toEqual([unknown, ambiguous])
    expect(grouped.items[2]).toMatchObject({ delivery: 'omitted', refs: ['chat_turn:a'],
      recovery: { kind: 'continuation', ref: 'chat_turn:a' } })
    expect(grouped.groups[0].member_items).toEqual([omitted])
    expect(grouped.groups[0].member_counts).toEqual({ full: 0, partial: 0, omitted: 1 })
  })

  it('uses explicit turn/run metadata before actual protocol boundaries, never a tool-result user role', () => {
    const messages = ['prefix', 'question', 'tool-result', 'next question', 'answer', 'current', 'summary'].map(content => ({ role: 'user', content }) as ChatMessage)
    const metadata = new WeakMap<ChatMessage, AtomicUnitChatCompactionMessageInput>()
    const set = (index: number, value: Partial<AtomicUnitChatCompactionMessageInput>) => metadata.set(messages[index], {
      message: messages[index], provenance: 'structured_tool_result', source_identity: `chat_message:${index}`, ...value })
    set(0, {})
    set(1, { provenance: 'user_authored' })
    set(2, {})
    set(3, { provenance: 'user_authored', source_run_ref: 'agent_session_run:run', source_turn_ref: 'chat_turn:next' })
    set(4, { source_run_ref: 'agent_session_run:run' })
    set(5, { source_run_ref: 'agent_session_run:unknown-run' })
    set(6, { provenance: 'runtime_summary', source_identity: 'context_block:summary', source_origin: 'persisted_compaction_summary' })
    const blocks = buildChatCompactionTurnBlocks(messages, metadata)
    expect(blocks.messageTurns.has(messages[0])).toBe(false)
    expect(blocks.messageTurns.get(messages[1])).toBe('chat_message:1')
    expect(blocks.messageTurns.get(messages[2])).toBe('chat_message:1')
    expect(blocks.messageTurns.get(messages[3])).toBe('chat_turn:next')
    expect(blocks.messageTurns.get(messages[4])).toBe('chat_turn:next')
    expect(blocks.messageTurns.get(messages[5])).toBe('agent_session_run:unknown-run')
    expect(blocks.messageTurns.has(messages[6])).toBe(false)
  })

  it('forwards turn/run identity through initial metadata and preserved checkpoint tails', () => {
    const message: ChatMessage = { role: 'user', content: 'TEST persisted question' }
    const entry = { message, source_identity: 'chat_message:message', source_origin: 'persisted_chat_message' as const,
      provenance: 'user_authored' as const, source_turn_ref: 'chat_turn:turn', source_run_ref: 'agent_session_run:run' }
    const tail = preservedTailFromCompactionBlock({ metadata: { preserved_tail: [entry] } } as never)
    expect(tail[0]).toEqual(entry)
    const [input] = buildInitialAtomicUnitChatCompactionMessageInputs([message], [{ message_index: 0,
      source_identity: entry.source_identity, origin: entry.source_origin, provenance: entry.provenance,
      source_turn_ref: entry.source_turn_ref, source_run_ref: entry.source_run_ref }])
    expect(input).toMatchObject({ source_turn_ref: 'chat_turn:turn', source_run_ref: 'agent_session_run:run' })
  })
})
