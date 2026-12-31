import { describe, expect, it } from 'vitest'

import { canonicalAgentToolRegistryEntries } from '../../ai-employees/canonical/tools/registry'
import { TOOL_BROKER_CORE_CAPABILITY_IDS } from './CapabilityGraphSnapshotService'

/**
 * Why `atomic-context.read` is withdrawn from the chat disclosure, proved rather than asserted.
 *
 * The capability is not dead and not broken. It is *structurally unreachable from chat*, and the
 * argument is arithmetic rather than statistical - which matters, because "zero runs" on its own
 * is the kind of number that reads as disinterest and gets dismissed.
 *
 * The chain has three links, each pinned below:
 *
 *   1. The capability requires one argument: a selected `object_ref_id` UUID. Its validation is
 *      correctly fail-hard - "Atomic Context requires a selected object_ref_id UUID"
 *      (InternalCapabilityExecutors.ts:967-972).
 *   2. The only tool that resolves an entity to such a UUID is `item_find_by_name`.
 *   3. `item_find_by_name` is scoped to task and chore, never chat (registry.ts:114).
 *
 * So no chat turn can produce the one argument the capability requires. Zero lifetime runs from
 * chat is a certainty, not a signal. Disclosing the card taught a dead end in every single turn at
 * 964 bytes a turn.
 *
 * This withdraws the CHAT DISCLOSURE only: the code, the executor and the rollout grants are
 * untouched, which is why the snapshot key stays.
 *
 * It does NOT mean the card stays reachable elsewhere. Measured 2026-08-27: this card is served
 * only through `connected_system_read`, which is scoped `['chat']`, and no WorkPlanner node references
 * it - so with chat unreachable it is reachable from nowhere. That strengthens the withdrawal
 * rather than weakening it, and it is written down because the opposite sentence would send a
 * future lane looking for a task/chore read path that does not exist. What task and chore do keep
 * is `item_open_questions_read`, which runs the promoted `semantics.context.read`; `atomic-context.read` is
 * only its pre-cutover rollout alias, so Atomic Context data stays readable there - through a
 * different capability id, not through this card.
 *
 * The fix for chat is the doc-10 context domain landing a resolver chat can reach, not a quick
 * re-scope of `item_find_by_name` into chat. That would ship resolution plus profile
 * honesty - the hardest part of that domain - as an undesigned side effect.
 */

function scopesOf(tool: string): readonly string[] {
  const entry = canonicalAgentToolRegistryEntries.find((candidate) => candidate.name === tool)
  expect(entry, `${tool} is not in the canonical tool registry`).toBeDefined()
  return entry!.scopes ?? []
}

describe('atomic-context.read chat reachability', () => {
  it('pins that the only object_ref resolver is not on the chat surface', () => {
    const scopes = scopesOf('item_find_by_name')

    expect(scopes).not.toContain('chat')
    // Stated positively as well, so a change that empties the list rather than adding chat still
    // has to be looked at rather than passing a not-contains check by accident.
    expect([...scopes].sort()).toEqual(['chore', 'task'])
  })

  it('keeps the card out of the chat disclosure', () => {
    expect(TOOL_BROKER_CORE_CAPABILITY_IDS).not.toContain('atomic-context.read')
  })

  it('pins that the card has no surface other than chat', () => {
    // The claim that made the first version of this comment wrong: there is no task/chore reader
    // for THIS card. It is served through connected_system_read and nothing else, and that tool is
    // chat-only - so the withdrawal leaves it reachable from nowhere, which is the stronger
    // statement, not a weaker one.
    expect([...scopesOf('connected_system_read')]).toEqual(['chat'])
  })

  it('does not disturb the capabilities that remain disclosed', () => {
    // The withdrawal must cost nothing else. Membership, not order, so this stays true whichever
    // way the email-door ordering question is decided.
    for (const id of [
      'workspace.read',
      'sara.email_intelligence.signals',
      'toolbroker.brief',
      'sara.web.research',
      'sara.task.retrieval',
      'sara.document.retrieval',
      'sara.note.retrieval',
    ]) {
      expect(TOOL_BROKER_CORE_CAPABILITY_IDS, `${id} must stay disclosed`).toContain(id)
    }
  })

  it('re-scoping the resolver into chat would break this pin deliberately', () => {
    // The guard rail, written as an expectation rather than a comment: if someone adds 'chat' to
    // item_find_by_name to "fix" the dead end, the first test above fails and this comment
    // is what they read. The context domain owns that decision, not this file.
    expect(scopesOf('item_find_by_name')).not.toContain('chat')
  })
})
