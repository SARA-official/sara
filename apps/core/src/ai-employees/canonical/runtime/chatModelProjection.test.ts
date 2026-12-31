import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({
  env: {},
  workerQueueGateValues: ['chat'],
  heartbeatLaneGateValues: ['chat'],
  preparedAdvanceWorkLaneGateValues: ['chat'],
}))
vi.mock('../../../config/env-loader', () => ({
  loadEnv: () => ({ NODE_ENV: 'test' }),
  workerQueueGateValues: ['chat'],
  heartbeatLaneGateValues: ['chat'],
  preparedAdvanceWorkLaneGateValues: ['chat'],
}))

import { chatMemoryItems, compactChatMemory } from '../sources/chat/ChatMemoryRuleContext'
import { renderChatMemoryForModel } from '../sources/chat/chatMemoryModelView'

describe('chat memory scope ordering', () => {
  it.each(['snapshot', 'delta'])('moves user facts and rules first in a %s', (mode) => {
    const statement = (id: string, scope: 'user' | 'chat_thread', text: string, group?: string) => ({
      scope: { type: scope, id: scope },
      head: { exposure_state: group ? 'contested' : 'active' },
      contradiction_group_id: group,
      assertion: { unit_id: id, value: { value: text }, assessment: { authority_class: 'user_explicit' } },
    })
    const items = chatMemoryItems({
      source: { actor_user_id: 'user', thread_id: 'chat_thread' },
      rule_representations: {
        rules: [statement('r1', 'chat_thread', 'TEST thread rule'), statement('r2', 'user', 'TEST user rule')],
        facts: [
          statement('f1', 'chat_thread', 'TEST thread fact', 'a'),
          statement('f2', 'user', 'TEST first user fact', 'b'),
          statement('f3', 'chat_thread', 'TEST second thread fact', 'b'),
          statement('f4', 'user', 'TEST second user fact', 'a'),
          statement('f5', 'chat_thread', 'TEST third thread fact'),
        ],
      },
    })
    const stored = JSON.stringify({
      mode,
      coverage: { rules: { shown: 3, of: 4 }, facts: { shown: 5, of: 6 } },
      remaining: ['+1 further rules', '+1 further facts'],
      handles: { k1: 'r1', k2: 'r2', k3: 'r3', k4: 'f1', k5: 'f2', k6: 'f3', k7: 'f4', k8: 'f5' },
      items: [
        ...items,
        { part: 'rules', ref: 'r3', line: 'rule | user | TEST rule without structured scope' },
      ],
    }) + '\n{}'
    const sections = [
      '## rules (3 of 4)',
      '[k2] user | origin unknown | unknown | TEST user rule',
      '[k1] thread | origin unknown | unknown | TEST thread rule',
      '[k3] user | TEST rule without structured scope',
      '## facts (5 shown + 1 not loaded = 6 known)',
      '[k5] contested 2 | user | origin unknown | unknown | TEST first user fact',
      '[k7] contested 1 | user | origin unknown | unknown | TEST second user fact',
      '[k4] contested 1 | thread | origin unknown | unknown | TEST thread fact',
      '[k6] contested 2 | thread | origin unknown | unknown | TEST second thread fact',
      '[k8] thread | origin unknown | unknown | TEST third thread fact',
      'Facts about other subjects: 0 (not listed here; read with workspace_read domain=knowledge)',
      '## not shown',
      '+1 further rules',
      '+1 further facts',
    ]
    const displayedSections = (handles: boolean) =>
      renderChatMemoryForModel(stored, { handles }).split('\n').slice(handles ? 3 : 2).filter(Boolean)

    expect(displayedSections(true)).toEqual(sections)
    expect(displayedSections(false)).toEqual(sections.map(line => line.replace(/^\[k\d+\]/, '-')))
  })
})

it.each([true, false])('renders the available memory attribution on each row (handles: %s)', (handles) => {
  const ownerStatement = { unit_id: 'owner-statement', value: { value: 'TEST Owner statement.' } }
  const documentFact = { unit_id: 'document-fact', value: { value: 'TEST Document fact.' },
    assessment: { authority_class: 'sara_research' } }
  const preference = { unit_id: 'preference', label_key: 'user.communication_preference',
    sentence: 'TEST Preference with ambiguous authorship.' }
  const priority = { unit_id: 'priority', label_key: 'user.weekly_priority', sentence: 'TEST Weekly priority.' }
  const snapshot = compactChatMemory({
    source: { actor_user_id: 'owner', thread_id: 'thread' },
    source_attributions: new Map([
      [ownerStatement.unit_id, { speaker: 'said by you' }],
      [documentFact.unit_id, { speaker: 'document' }],
      [preference.unit_id, {}],
      [priority.unit_id, { speaker: 'said by you' }],
    ]),
    rule_representations: {
      rules: [{ scope: { type: 'user', id: 'owner' }, head: { exposure_state: 'active' }, assertion: ownerStatement }],
      facts: [{ scope: { type: 'chat_thread' }, assertion: documentFact }],
      notebook: { notes: [{ unit_id: 'note', text: 'TEST SARA note.' }] },
    },
    preferences: { preferences: [preference], weekly_priorities: [priority] },
  })
  const active = { weekly_priorities: { items: [{ ...priority, instruction: priority.sentence }] } }
  const model = renderChatMemoryForModel(JSON.stringify(snapshot) + '\n' + JSON.stringify(active), { handles })

  expect(model).toContain('user | said by you | unknown | TEST Owner statement.')
  expect(model).toContain('thread | SARA | unknown | TEST SARA note.')
  expect(model).toContain('thread | document | unknown | TEST Document fact.')
  expect(model).toContain('communication | user | origin unknown | TEST Preference with ambiguous authorship.')
  expect(model).toContain('weekly_priority | said by you | TEST Weekly priority.')
})

describe.each([true, false])('chat memory read coverage (handles: %s)', (handles) => {
  const render = (memory: Record<string, unknown>) => renderChatMemoryForModel(
    JSON.stringify({ format: 'compact_memory_v1', mode: 'snapshot', ...memory }) + '\n{}',
    { handles },
  )

  it('reports verified emptiness for fully read sections', () => {
    const empty = { shown: 0, of: 0 }
    const view = render({ conventions: true, coverage: { rules: empty, preferences: empty, terminology: empty } })
    expect(view).toContain('Nothing in: rules (0 of 0); preferences (0 of 0); terminology (0 of 0)')
    expect(view).toContain('No current conventions in this scope.')
    expect(view).not.toContain('Incomplete memory reads')
  })

  it('reports a zero-row interrupted read as unchecked', () => {
    const view = render({ conventions: true, coverage: {
      preferences: { shown: 0, of: null, known: 0, reader: 'unavailable', omitted: null },
      terminology: { shown: 0, of: null, known: 0, reader: 'partial', omitted: 1 },
    }, remaining: ['+1 withheld terminology (1 source no longer available; not readable)'] })
    expect(view).toContain('preferences: Not checked (reader unavailable; 0 entries loaded, known count not reported)')
    expect(view).toContain('terminology: Not checked (1 source no longer available)')
    expect(view).not.toContain('Nothing in:')
    expect(view).not.toContain('No current conventions in this scope.')
  })

  it('keeps confirmed rows and continuation paths after a partial read', () => {
    const subjectId = 'c0ffee00-0000-4000-8000-000000000022'
    const view = render({
      coverage: {
        open_questions: { shown: 1, of: null, known: 2, reader: 'partial', omitted: null },
        facts: { shown: 0, of: 2 },
        working_state_reader: { omitted: 1 },
      },
      handles: { k1: 'question', k2: subjectId },
      items: [{ part: 'open_questions', ref: 'question', line: 'open_questions | TEST: Who takes the next step?' }],
      remaining: [
        `+1 weitere open_questions (lesen: workspace_read domain=knowledge, label chat.open_question, subject chat_thread:${subjectId})`,
        '+1 withheld working_state (1 source no longer available; not readable)',
      ],
    })
    expect(view).toContain('## open questions (1 shown, 2 known)')
    expect(view).toContain('Read incomplete (working-state coverage: 1 source no longer available).')
    expect(view).toContain('TEST: Who takes the next step?')
    expect(view).toContain('## not shown\nfacts (2 not loaded = 2 known)\n')
    if (handles) expect(view).toContain('workspace_read domain=knowledge, label chat.open_question, subject chat_thread k2')
    expect(view).not.toContain('Nothing in:')
  })

  it('adds no read status for a cleanly exhausted follow-up', () => {
    const view = render({ mode: 'delta', conventions: true, coverage: {
      rules: { shown: 0, of: 0 },
      facts: { shown: 1, of: 1 },
    } })
    expect(view).toContain('Everything not named below still applies')
    expect(view).not.toMatch(/Nothing in:|Incomplete memory reads|Not checked|not shown/)
  })
})

describe('chat memory rule and working method authority', () => {
  const wording = 'TEST: Use the review queue for this thread.\nKeep a copy of the input.'
  const rule = (id: string, value: string, validUntil?: string) => ({
    scope: { type: 'chat_thread', id: 'thread' },
    head: { exposure_state: 'active' },
    assertion: {
      unit_id: id, label_key: 'chat.stable_constraint', value: { value },
      valid_until: validUntil, observed_at: '2026-01-01T10:00:00Z',
    },
  })
  const note = (id: string, sentence: string, lineage: unknown, origin: string | null = null) => ({
    unit_id: id, kind: 'working_method', sentence, lineage,
    provenance: { source: 'sara', form: 'inferred', origin },
    observed_at: '2026-01-01T10:00:00Z',
  })
  const memory = {
    source: { actor_user_id: 'owner', thread_id: 'thread' },
    source_attributions: new Map([
      ['owner', { speaker: 'confirmed by you', owner_rule: 'confirmed' }],
      ['expired', { speaker: 'said by you', owner_rule: 'stated' }],
      ['relay', { speaker: 'attributed via harness' }],
      ['legacy', { speaker: 'SARA' }],
    ]),
    rule_representations: { complete: true, rules: [
      { ...rule('owner', wording), fixed_rule: {
        wording, rule_number: 'R18', valid_from: '2026-01-01T10:00:00Z', valid_until: null,
      } },
      rule('expired', 'TEST: Expired rule stays readable.', '2026-01-02T10:00:00Z'),
      rule('relay', 'TEST: Relayed rule stays readable.'),
    ] },
    working_notes: { complete: true, notes: [
      note('method', 'TEST: Use the direct queue by default.', { origin_ref: 'method-run', evidence_refs: [{
        object_ref_id: 'other-run', object_type: 'chat_run', role: 'supporting', source_state: 'available',
        provenance: { source: 'sara', form: 'inferred', origin: 'proactive_wake' },
      }, {
        object_ref_id: 'method-run', object_type: 'chat_run', role: 'supporting', source_state: 'available',
        provenance: { source: 'sara', form: 'inferred', origin: 'chat' },
      }] }, 'proactive_wake'),
      note('legacy-proven', 'TEST: Earlier method with a bound chat source.', { origin_ref: 'legacy-message', evidence_refs: [{
        object_ref_id: 'legacy-message', object_type: 'chat_message', role: 'supporting', source_state: 'available',
      }] }),
      note('legacy', 'TEST: Method without proof stays readable.', null),
      note('contradicted', 'TEST: Method with mismatched provenance stays readable.', { origin_ref: 'owner-message', evidence_refs: [{
        object_ref_id: 'owner-message', object_type: 'chat_message', role: 'supporting', source_state: 'available',
        provenance: { source: 'owner', form: 'literal', origin: 'chat' },
      }] }, 'chat'),
    ] },
  }

  it.each([true, false])('shows both sources with full wording (handles: %s)', (handles) => {
    const snapshot = compactChatMemory(memory)
    expect(snapshot.coverage.rules).toEqual({ shown: 3, of: 3 })
    expect(snapshot.coverage.notes).toEqual({ shown: 4, of: 4 })
    expect(snapshot.items.flatMap((item: any) => item.authority ? [[item.ref, item.authority]] : [])).toEqual([
      ['owner', 'fixed_owner_rule'], ['method', 'sara_working_method'], ['legacy-proven', 'sara_working_method'],
    ])
    const view = renderChatMemoryForModel(JSON.stringify(snapshot) + '\n{}', { handles })
    expect(view).toContain('### Fixed Owner rules\n')
    expect(view).toContain('confirmed by you | Rule number R18')
    expect(view).toContain(wording.replace('\n', '\n  '))
    expect(view).toMatch(/### Other stored rules\n[^#]+TEST: Expired rule stays readable\.[^#]+TEST: Relayed rule stays readable\./)
    expect(view).toContain('### SARA’s editable working methods\n')
    expect(view).toMatch(/SARA \(source: chat\) [^\n]+TEST: Use the direct queue by default\./)
    expect(view).toMatch(/SARA \(source: chat message\) [^\n]+TEST: Earlier method with a bound chat source\./)
    expect(view).toMatch(/### Other working notes\n[^\n]+TEST: Method without proof stays readable\./)
    expect(view).toMatch(/### Other working notes\n[^#]+TEST: Method with mismatched provenance stays readable\./)
    expect(view).toContain('hold that step and any effects that depend on it')
    expect(view).toContain('including in the tool batch that asks the question')
    expect(view).toContain('Ask one question about the conflict.')
    expect(view).toContain('Apply safety rules, permissions, and required human actions after any answer.')
  })

  it('keeps the clarification instruction in a delta when the rule and method are unchanged', () => {
    const previous = new Map(chatMemoryItems(memory).map(item => [item.ref, item]))
    const delta = compactChatMemory(memory, previous)
    expect(delta.mode).toBe('delta')
    expect(delta.items).toEqual([])
    const view = renderChatMemoryForModel(JSON.stringify(delta) + '\n{}', { handles: true })
    expect(view).toContain('Use the existing internal clarification reply.')
    expect(view).toContain('A new conflicting instruction or a bare yes leaves the fixed rule in force.')
  })

  it('keeps user rules before thread rules when their authority differs', () => {
    const snapshot = compactChatMemory({
      ...memory,
      rule_representations: { ...memory.rule_representations, rules: [
        ...memory.rule_representations.rules,
        { ...rule('user', 'TEST: User-scope candidate.'), scope: { type: 'user', id: 'owner' } },
      ] },
    })
    const view = renderChatMemoryForModel(JSON.stringify(snapshot) + '\n{}', { handles: true })
    expect(view.indexOf('TEST: User-scope candidate.')).toBeLessThan(view.indexOf(wording.split('\n')[0]!))
  })
})
