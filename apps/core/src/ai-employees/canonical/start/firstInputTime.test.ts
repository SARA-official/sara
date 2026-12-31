import { expect, it } from 'vitest'
import { messageMoment } from '../runtime/knowledgePresentation'
import { prepareFirstInput } from './firstInput'
import { CHAT_RUNTIME_CONTRACT } from '../sharedVoice'

it('names weekday, day, clock and offset on both sides of midnight and of the clock change', () => {
  expect(messageMoment('2026-12-25T00:06:16.397Z')).toBe('Friday, 2026-12-25 01:06:16 Vienna (UTC+01:00)')
  expect(messageMoment('2026-07-31T22:30:00.000Z')).toBe('Saturday, 2026-08-01 00:30:00 Vienna (UTC+02:00)')
})

function firstInput(safetyAndEvidence: string, previousEvidence?: string, ids?: { previous?: string; selected?: string }, chatInContext = false) {
  const key = { tenantId: 't', actorId: 'a', threadId: 'h', turnId: 'u', messageId: 'm', sessionId: 's', agentId: 'g' }
  return prepareFirstInput({ key, content: 'Hallo', sender: 'owner', displayName: 'Fabian', primaryLanguage: 'de',
    timeZone: null, hasEarlierMessages: Boolean(ids?.previous), selectedAnswerId: ids?.selected, sentAt: '2026-12-25T00:06:16.397Z' }, {
    key, chatInContext, ownerRules: 'Owner', safetyAndEvidence, previousEvidence, toolNames: ['workspace_read'],
    continuity: ids?.previous ? JSON.stringify({ status: 'available', answer: { id: ids.previous, text: 'Previous' } }) : null,
    selectedAnswer: ids?.selected ? { id: ids.selected, text: 'Selected' } : undefined,
    responsePreferences: JSON.stringify({ status: 'available', completeness: { complete: true, omitted_count: 0, limitations: [] },
      preferences: [], weekly_priorities: { items: [] } }),
    memoryEvidence: JSON.stringify({ status: 'available', complete: true, omitted_count: 0, omissions: {}, origin_filtered: {}, limitations: [],
      rules: [], factual_memory: { status: 'unread', complete: false, negative_claims_allowed: false, read: 'workspace_read' } }) })
}

it('keeps a release-note-only report distinct from observations made in this turn', () => {
  const report = 'Release note: the text search is faster.'
  const input = firstInput(CHAT_RUNTIME_CONTRACT, report)
  expect(input.turn).toContain(report)
  expect(input.policyText).toContain('A release note alone proves neither deployment nor improvement.')
  expect(input.policyText).toContain('observed in this turn only what its actual steps show')
  expect(input.coverage.status).toBe('unread')
})

it('states in the chat prompt that a short current release note stays current while requested history and scope take precedence', () => {
  const { policyText } = firstInput(CHAT_RUNTIME_CONTRACT)
  expect(policyText).toContain('A brief current release note is authoritative as the current release note, even when short; older replaced originals are history, not current evidence.')
  expect(policyText).toContain('Do not open older originals solely to enrich or concretize the current note; explicit historical requests, concrete claims, or a requested scope (including an inventory or date range) take precedence.')
  expect(policyText).toContain('When such a request, claim or scope needs them, open older originals, label them historical/replaced, and never present them as current.')
  expect(policyText).toContain('Read all pages/originals needed for the requested scope')
  expect(policyText).toContain('For a requested inventory, exhaust every relevant readable page.')
})

it('requires complete coverage for exhaustive claims and an authoritative owner source for personal rules', () => {
  const { policyText } = firstInput(CHAT_RUNTIME_CONTRACT)
  expect(policyText).toContain('Claim that a result is the only one, that all results are covered, or that none remain only when the authorized search and every applicable continuation establish complete coverage.')
  expect(policyText).toContain('a delegate cannot establish the owner’s personal rule by confirming it in chat.')
})

it('gives the model the current time once and a zone even when the settings name none', () => {
  const { turn } = firstInput('Safety')
  expect(turn.match(/2026-12-25/g)).toHaveLength(1)
  expect(turn).toContain('Friday, 2026-12-25 01:06:16 Vienna (UTC+01:00)')
  expect(turn).toContain('time zone Europe/Vienna')
  expect(turn).not.toMatch(/timeZone: null|T\d\d:\d\d/)
  expect(turn).toContain('Nothing from the workspace')
})

// Decided 2026-12-30 15:24: no tool returns the current chat (0fd93d4116).
it('names the app profile and never offers measurement shortcuts for the current chat', () => {
  const starts = [undefined, { previous: 'old' }, { previous: 'old', selected: 'other' }]
    .map(ids => firstInput('Safety', undefined, ids, true))
  for (const input of starts) {
    expect(input.turn).not.toMatch(/Chat run_summary|answer shortcut|"previous answer"|"selected answer"/)
    expect(input.profile).toBe(starts[0]!.profile)
    expect(input.profile.split('\n').slice(0, 2)).toEqual(['The app supplies this profile. It is not a message from the user.', '## Owner'])
    expect(input.policyText).toContain('this whole chat, from its first message on, with your replies and tool results in order')
    expect(input.policyText).toContain('Never write a server line or a bracketed server note yourself.')
  }
  expect(starts[2]!.turn).toContain('The user selected your complete answer')
})

it('separates persisted message time, observation time and measured response time', () => {
  const { turn, policyText } = firstInput(CHAT_RUNTIME_CONTRACT, 'Evidence from the earlier exchange')
  expect(turn).toContain('Current message recorded from')
  expect(turn).not.toContain('sent the current message then')
  expect(turn).toContain('Earlier results were checked for access')
  expect(turn).not.toContain('Not read yet')
  expect(policyText).toContain('measured endpoints for the same run')
  expect(policyText).not.toContain('compute it from the message timestamp')
})

it('distinguishes an earlier failed check from an explicitly selected different answer', () => {
  const hint = 'The preceding reply is not the selected answer'
  expect(firstInput('Safety', undefined, { previous: 'old', selected: 'other' }).turn).toContain(hint)
  expect(firstInput('Safety', undefined, { previous: 'old', selected: 'old' }).turn).not.toContain(hint)
  expect(firstInput('Safety', undefined, { previous: 'old' }).turn).not.toContain(hint)
})
