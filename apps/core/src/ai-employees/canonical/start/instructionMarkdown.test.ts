import { expect, it } from 'vitest'
import { constraintSection, preferenceSection, precedingExchange } from './instructionMarkdown'

const key = { actorId: 'hidden-actor', threadId: 'here' }
const evidence = { status: 'available', complete: true, omitted_count: 0, omissions: { other: 0 }, origin_filtered: { planner: 0, test: 0 },
  limitations: [], factual_memory: { status: 'unread', complete: false, negative_claims_allowed: false, read: 'workspace_read' } }
const rule = { authority: 'fixed_owner_rule', candidate_only: false, exposure_state: 'active',
  scope: { type: 'user', id: 'hidden-actor' }, observed_at: '2026-03-01', valid_until: '2027-01-01',
  value: { value: 'Respect holidays' }, unit_id: 'hidden-unit',
  lineage: { source_hash: 'hidden-hash' }, assessment: { support_state: 'supported',
    confirmation_state: 'user_confirmed', limitations: [] as string[] } }

it('separates active rules, contested candidates and matching scope from the server proof', () => {
  const text = constraintSection({ ...evidence, rules: [rule, { ...rule, candidate_only: true },
    { ...rule, exposure_state: 'contested' }, { ...rule, scope: { type: 'chat_thread', id: 'other' }, value: { value: 'Elsewhere' } }] }, key)
  const [rules, open] = text.split('Stored but unconfirmed.')
  expect(rules!.match(/Respect holidays/g)).toHaveLength(1)
  expect(open!.match(/Respect holidays/g)).toHaveLength(2)
  for (const part of ['2027-01-01', 'contested']) expect(open).toContain(part)
  // Bound to another chat: kept in full, but never among the rules or open statements of this one.
  const [here, elsewhere] = text.split('Said in other chats.')
  expect(elsewhere).toContain(': `Elsewhere`')
  expect(here).not.toContain('Elsewhere')
  // A missing scope is said, not guessed.
  expect(constraintSection({ ...evidence, rules: [{ ...rule, scope: undefined }] }, key)).toMatch(/unconfirmed[\s\S]*scope unknown/)
  expect(text).not.toContain('hidden-')
})

it('says what is missing in words and stays silent about empty counters and server codes', () => {
  const notice = 'OWNER_CORRECTION_EVIDENCE_LINKS_ARE_PROVENANCE_NOT_SUPERSESSION'
  const whole = constraintSection({ ...evidence, status: 'partial', complete: false, limitations: [notice], rules: [rule] }, key)
  expect(whole).not.toMatch(/could not be read|[A-Z]+_[A-Z]+|: 0|null/)
  const cut = constraintSection({ ...evidence, complete: false, omitted_count: 3, limitations: ['SCAN_BOUND_REACHED'],
    origin_filtered: { planner: 11, test: 0 }, rules: [{ ...rule, assessment: { ...rule.assessment,
      limitations: ['POSSIBLY_OUTDATED', 'KNOWLEDGE_CONTRADICTION:hidden-a', 'KNOWLEDGE_CONTRADICTION:hidden-b'] } }] }, key)
  for (const part of ['3 more rules could not be read', '11 from planner chats', 'possibly outdated', 'contradicted by 2 other'])
    expect(cut).toContain(part)
  expect(cut).not.toMatch(/hidden-|[A-Z]+_[A-Z]+|test chats/)
})

const preferences = (preferences: string[], priorities: string[] = [], omitted = 0) => preferenceSection({ status: 'available', type: 'active_user_response_instructions',
  authority: 'user_explicit', apply_to: 'response_organization_and_style', permission_effect: 'never_grants_permissions_or_changes_safety',
  precedence: { below: ['safety_and_permissions','owner_sara_settings'], above: ['chat_defaults','sara_working_notes'] },
  preferences: preferences.map(instruction => ({ instruction, observed_at: '2026-10-31T23:17:09.173Z', valid_until: null,
    label_key: 'user.communication_preference', unit_id: 'hidden-unit' })),
  weekly_priorities: { effect: 'rank_and_order_valid_suggestions_only', items: priorities.map(instruction => ({ instruction,
    observed_at: '2026-12-21', valid_until: '2026-12-27T22:59:59.999Z', label_key: 'user.weekly_priority', unit_id: 'hidden-unit' })) },
  completeness: { complete: !omitted, omitted_count: omitted, limitations: ['PREPARED_GENERATION_MISSING'] } })

it('keeps every preference and priority with its day and names a missing remainder', () => {
  const text = preferences(['Use plain words', 'First\n## Second'], ['Book train first'], 2)
  expect(text).toContain('2026-11-01, communication preference: `Use plain words`')
  // Stored text keeps its lines and cannot open a section.
  expect(text).toContain('\n  > First\n  > ## Second')
  expect(text).toContain('valid until 2026-12-27 23:59:59 Vienna, weekly priority: `Book train first`')
  expect(text).toContain('2 more preferences are missing here')
  expect(text).not.toMatch(/hidden-|PREPARED_/)
  expect(preferences([])).toBe('## Preferences\nNone stored.')
})

it('shows the preceding exchange as written, without a second heading or a server address', () => {
  const history = precedingExchange({ status: 'incomplete', scope: 'preceding_text_exchange', earlierTurnsUnread: true,
    olderBeforeTurn: 'hidden-cursor', request: { id: 'hidden-id', sender: 'owner', text: 'A\n## B # C' }, answer: null })
  expect(history).toContain('The owner wrote:\n> A\n> ## B\n> # C')
  expect(history.match(/^#/gm)).toHaveLength(1)
  expect(history).toContain('Your answer to it is not available.')
  expect(history).toContain('Earlier turns of this chat exist and are not shown. workspace_read domain chat, read_mode transcript, record_ref "this chat"')
  expect(history).not.toContain('hidden-')
  expect(precedingExchange(null)).toContain('None available.')
  const withheld = precedingExchange({ status: 'incomplete', scope: 'preceding_text_exchange', earlierTurnsUnread: false,
    olderBeforeTurn: null, request: { id: 'hidden-id', sender: 'owner', text: 'Who?' }, answer: null }, 'a task was deleted')
  expect(withheld).toContain('> Who?\nYou answered, but that answer is no longer shown to you: a task was deleted. Do not guess its words.')
})
