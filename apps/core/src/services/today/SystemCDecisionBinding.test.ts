import { describe, expect, it } from 'vitest'
import type { TodayEditorial, TodayEditorialMatter } from '@sara/contracts'
import { guardSystemC } from './SystemCGuards'
import type { SystemCInput } from './SystemCInput'
import { resolveSystemC, revalidateSystemC } from './SystemCResolve'

const task = 'task:12345678-1000-4000-8000-000000000001'
const notice = 'notification:12345678-1000-4000-8000-000000000002'
const question = 'Ist die Lieferliste fertig?'
const options = [{ label: 'Abschließen', action_kind: 'task_status' }, { label: 'Offen lassen', action_kind: 'keep_as_is' }]
const now = '2026-12-28T07:00:00Z'

function fixture() {
  const title = 'Lieferliste prüfen'
  const input: SystemCInput = {
    packet: { date: '2026-12-28', snapshot_at: now, time_zone: 'Europe/Vienna', owner_importance_text: '',
      knowledge: [], feedback: [], conflict_candidates: [], limitations: [], sources: [
        { source: 1, title, kind: 'Offene Aufgabe', at: now, summary: 'Die Liste ist noch offen.' },
        { source: 2, title, kind: 'Today-Info', at: now, summary: question, needs_decision: true,
          decision_question: question, options: structuredClone(options) },
      ] },
    handle_map: {
      1: { kind: 'Offene Aufgabe', ref: task, subject_key: task, title, at: now, href: null,
        source_refs: [task], original: { status: 'in_progress', updated_at: now } },
      2: { kind: 'Today-Info', ref: notice, subject_key: task, title, at: now, href: null, source_refs: [notice, task],
        decision_origin: { notification_id: notice.slice(13), question_key: 'a'.repeat(64), source_ref: task },
        original: { entry_kind: 'sara_info', source_refs: [notice, task], decision_question: question, decision_options: options } },
    },
    input_hash: 'packet', test_count: 0, omitted_count: 0, estimated_tokens: 100,
    token_counting_strategy: 'conservative_estimate', over_budget: false,
  }
  const matter: TodayEditorialMatter = { matter_key: 'delivery', section: 'decision', title,
    summary: 'Die Lieferliste ist noch offen. Du kannst sie nach der Prüfung abschließen.',
    why_shown: 'Die Lieferung ist heute eingetroffen.', expected_action: 'decide', action_text: question,
    deadline: null, urgency: 'normal', importance: 'normal', primary_source: 1, source_refs: [1, 2],
    items: [{ source_ref: 1, role: null }], options: [],
    effects: [{ id: 'finish', target: 1, kind: 'task_status', after: 'done', retained: [], depends_on: [],
      reason: 'Die Lieferung ist eingetroffen.' }] }
  const answer: TodayEditorial = { greeting: { text: 'Guten Morgen, Alex!', source_refs: [1] },
    history: [], calendar_judgments: [], matters: [matter] }
  const check = () => guardSystemC(JSON.stringify(answer), 'stop', input)
  return { input, matter, answer, check }
}

describe('System C producer decisions', () => {
  it('keeps the question primary and the exact operation on its original across publication', () => {
    const { input, check } = fixture()
    const first = check().editorial!
    const again = revalidateSystemC(input, structuredClone(input), first)
    const guard = guardSystemC(JSON.stringify(again.editorial), 'stop', input, true)
    const cards = resolveSystemC(input, guard, now)!.sections.decision.matters
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ options, primary_refs: [notice], decision_origin: input.handle_map[2].decision_origin,
      proposed_effects: [{ kind: 'task_status', target_ref: task, after: 'done' }] })
    expect(cards[0].items.map(item => item.ref).sort()).toEqual([notice, task])
    expect(JSON.stringify(input.packet)).not.toContain('question_key')
    const changed = structuredClone(input)
    changed.handle_map[2].decision_origin!.question_key = 'b'.repeat(64)
    expect(revalidateSystemC(input, changed, first).mattersDropped).toBe(1)
  })

  it('retains the available answers without inventing a model operation', () => {
    const { matter, check } = fixture()
    delete matter.effects
    expect(check().editorial!.matters[0]).toMatchObject({ primary_source: 2, options, source_refs: [1, 2] })
    expect(check().editorial!.matters[0]!.effects).toBeUndefined()
  })

  it('does not use a matching title, changed options, withdrawn authority or missing citation as a grant', () => {
    for (const change of ['different', 'stale', 'closed', 'withdrawn']) {
      const { input, check } = fixture()
      if (change === 'different') input.handle_map[2].decision_origin!.source_ref = 'task:another'
      if (change === 'stale') input.packet.sources[1]!.options![0]!.label = 'Geändert'
      if (change === 'closed') input.handle_map[2].decision_origin = null
      if (change === 'withdrawn') input.packet.sources.pop()
      const entry = check().editorial?.matters[0]
      expect(entry?.options ?? []).toEqual([])
      expect(entry?.primary_source).not.toBe(2)
    }
  })

  it('keeps distinct questions about one subject separate and never picks between them by label', () => {
    const { input, answer, check } = fixture()
    const second = 'notification:12345678-1000-4000-8000-000000000003'
    input.packet.sources.push({ ...structuredClone(input.packet.sources[1]!), source: 3 })
    input.handle_map[3] = { ...structuredClone(input.handle_map[2]), ref: second, source_refs: [second, task],
      decision_origin: { notification_id: second.slice(13), question_key: 'b'.repeat(64), source_ref: task },
      original: { ...input.handle_map[2].original, source_refs: [second, task] } }
    expect(check().editorial!.matters[0]!.options).toEqual([])
    answer.matters = [2, 3].map(h => ({ ...answer.matters[0]!, matter_key: 'question-' + h,
      primary_source: h, source_refs: [h], items: [], effects: undefined }))
    expect(check().editorial!.matters.map(m => m.primary_source)).toEqual([2, 3])
  })
})

it('preserves a supported direct event draft without inferring a recurring series', () => {
  const { input, matter, check } = fixture()
  const ref = 'calendar_event:12345678-1000-4000-8000-000000000001'
  const choices = [{ label: 'Nachfragen', action_kind: 'reply_to_organizer_first' }, options[1]!]
  Object.assign(input.packet.sources[0]!, { kind: 'Termin' })
  Object.assign(input.packet.sources[1]!, { options: choices })
  Object.assign(input.handle_map[1], { kind: 'Termin', ref, source_refs: [ref], subject_key: ref,
    original: { supported_operations: ['email_draft'] } })
  input.handle_map[2].decision_origin!.source_ref = ref
  input.handle_map[2].source_refs = [notice, ref]
  Object.assign(input.handle_map[2].original, { source_refs: [notice, ref], decision_options: choices })
  matter.primary_source = 2
  matter.effects = [{ id: 'letter', kind: 'email_draft', subject: 'Termin', after: 'Gilt der Termin noch?',
    target: 1, retained: [], depends_on: [], reason: 'Der Termin ist noch offen.' }]
  expect(check().editorial!.matters[0]!.effects).toEqual(matter.effects)
})

it('binds a historic occurrence through its exact retained comparison, without borrowing another question on the series', () => {
  const { input, matter, check } = fixture()
  const ref = (id: number) => 'calendar_event:12345678-1000-4000-8000-' + String(id).padStart(12, '0')
  const choices = [
    { label: 'Serie prüfen', action_kind: 'clean_up_declined_recurring_series' },
    { label: 'Beibehalten', action_kind: 'keep_as_is' },
    { label: 'Nachfragen', action_kind: 'reply_to_organizer_first' },
  ]
  const primary = input.packet.sources[0]!, producer = input.packet.sources[1]!
  Object.assign(primary, { kind: 'Kalenderserie', compare_series: [3], context: { recommended_draft: 'clarify_slots' } })
  Object.assign(producer, { options: choices, related_series: [3] })
  input.handle_map[2].decision_origin!.source_ref = ref(5)
  input.handle_map[2].source_refs = [notice, ref(5)]
  input.handle_map[2].original = { ...input.handle_map[2].original, source_refs: [notice, ref(5)], decision_options: choices }
  const series = (handle: number, declined: boolean) => ({
    kind: 'Kalenderserie' as const, ref: ref(handle), title: 'Gemeinsamer Termin', at: now, href: null,
    source_refs: [ref(handle)], original: { ref: ref(handle), title: 'Gemeinsamer Termin', series_master_id: 'master-' + handle,
      start_at: now, end_at: '2026-12-28T08:00:00Z', occurrence_refs: [ref(handle), ref(handle === 1 ? 4 : 5)],
      organizer_key: 'shared-authorized-organizer', own_response_status: declined ? 'declined' : 'accepted', supported_operations: ['calendar_hide', 'email_draft'],
      recommended_draft: declined ? { reason_code: 'clarify_slots', retained_refs: [ref(3)] } : null },
  })
  input.handle_map[1] = series(1, true)
  input.handle_map[3] = series(3, false)
  input.packet.sources.push({ source: 3, kind: 'Kalenderserie', title: 'Gemeinsamer Termin', summary: '', at: now })
  matter.source_refs = [1, 2, 3]
  matter.effects = [{ id: 'letter', kind: 'email_draft', subject: 'Termine', after: 'Welcher Termin gilt?',
    target: 1, retained: [], depends_on: [], reason: 'Die Uhrzeit ist noch offen.' }]
  const result = check().editorial!.matters[0]!
  expect(result.primary_source).toBe(2)
  expect(result.options).toEqual(choices)
  expect(result.effects?.map(e => [e.target, e.kind, e.after])).toEqual([
    [1, 'email_draft', 'Welcher Termin gilt?'], [1, 'calendar_hide', 'occurrence'], [1, 'calendar_hide', 'series'],
  ])
  delete matter.effects
  input.draft_locale = 'de'
  const generated = check().editorial!
  const rebound = revalidateSystemC(input, structuredClone(input), generated)
  const published = guardSystemC(JSON.stringify(rebound.editorial), 'stop', input, true)
  const effects = resolveSystemC(input, published, now)!.sections.decision.matters[0]!.proposed_effects!
  expect(effects.map(e => e.kind)).toEqual(['email_draft', 'calendar_hide', 'calendar_hide'])
  expect(effects[0]).toMatchObject({ target_ref: ref(1), reason_code: 'clarify_slots',
    source_refs: expect.arrayContaining([ref(1), ref(3), notice]), subject: expect.stringContaining('Gemeinsamer Termin'),
    after: expect.stringContaining('Welcher Termin gilt aktuell?'), depends_on: [] })
  input.draft_locale = 'en'
  expect(check().editorial!.matters[0]!.effects![0]!.after).toContain('Which time slot is current?')
  for (const organizer of [null, 'different-organizer']) {
    input.handle_map[3].original.organizer_key = organizer
    expect(check().editorial!.matters[0]!.effects?.map(e => e.kind)).toEqual(['calendar_hide', 'calendar_hide'])
  }
  input.handle_map[3].original.organizer_key = 'shared-authorized-organizer'
  input.handle_map[1].original.supported_operations = ['calendar_hide']
  matter.primary_source = 2
  expect(check().editorial!.matters[0]!.effects?.map(e => e.kind)).toEqual(['calendar_hide', 'calendar_hide'])
  matter.primary_source = 1
  input.handle_map[1].original.supported_operations = ['calendar_hide', 'email_draft']
  input.handle_map[3].original.occurrence_refs = [ref(3)]
  expect(check().editorial!.matters[0]!.options).toEqual([])
})
