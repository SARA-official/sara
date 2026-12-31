import { describe, expect, it, vi } from 'vitest'

const rows: Array<Record<string, unknown>> = []
vi.mock('../../db/repositories/atomicUnitContext', async importOriginal => {
  const query = { select: () => query, execute: async () => rows }
  return { ...await importOriginal<object>(), readableChatMemoryMessages: () => query }
})

import { readChatMemoryAttributions, readChatMemoryOrigins } from '../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext'
import { explicitMemoryOwnerClass } from '../atomic-units/MemoryWriteJudgment'
import { chatMessageSenderAt, isAgentSenderClass, isOwnerSenderClass } from './ChatMessageSender'

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
const actor = { tenantId: id(1), userId: id(2) }
const message = (messageId: string, sender: object) => ({ id: messageId, role: 'user', semantic_type: 'plain',
  created_at: new Date(), message_params: { sender }, tenant_id: actor.tenantId, owner_user_id: actor.userId,
  title: 'Planning', category: null, confirmation_text: null })
const guest = message(id(3), { class: 'owner_delegate', role: 'Alex', guest: id(4) })
const source = { object_type: 'chat_message', object_id: guest.id, role: 'primary' }

describe("a guest's statement", () => {
  it('never becomes a rule or preference of the owner and carries the guest name', async () => {
    // Writing: rules and preferences need an owner class; a guest is stored as a delegate source.
    const sender = chatMessageSenderAt(guest, null)
    expect([isOwnerSenderClass(sender), isAgentSenderClass(sender), explicitMemoryOwnerClass(guest)]).toEqual([false, true, undefined])

    // Reading, also for a stored unit that claims the owner's authority or lacks a confirmation.
    rows.splice(0, rows.length, guest)
    const unit = (unit_id: string, label_key: string, extra: object = {}) =>
      ({ unit_id, label_key, lineage: { sources: [source] }, ...extra })
    const units = [
      unit(id(5), 'chat.stable_constraint', { assessment: { authority_class: 'user_explicit' } }),
      unit(id(6), 'chat.preference'),
      unit(id(7), 'chat.statement', { assessment: { limitations: ['MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED'] } }),
    ]
    const { attributions } = await readChatMemoryAttributions({} as never, actor, units as never)
    for (const { unit_id } of units) expect(attributions.get(unit_id)).toEqual({ speaker: 'said by guest Alex' })

    const guests = new Map<string, string>()
    const origins = await readChatMemoryOrigins({} as never, actor, units as never, undefined, guests)
    expect([...origins.values()]).toEqual(['owner', 'owner', 'owner'])
    expect([...guests.values()]).toEqual(['Alex', 'Alex', 'Alex'])
  })
})
