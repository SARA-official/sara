import { expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({ generate: vi.fn(), native: vi.fn(), context: {} as any }))
vi.mock('../../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../../../services/DatabaseTenantContext', () => ({ getDatabaseTenantContext: () => undefined }))
vi.mock('../../../../services/TenantSettingsService', () => ({
  TenantSettingsService: class {}, TenantSettingMutationError: class extends Error {},
}))
vi.mock('./context', async () => ({
  MailComposeError: (await import('./errors')).MailComposeError,
  loadMailComposeContext: async () => ports.context,
  mailSentEvidenceForModel: (evidence: unknown) => evidence,
}))
vi.mock('../../../../ai-runtime/gateway', () => ({
  AIModelGateway: class { generate = ports.generate; evaluateNativeIntent = ports.native },
  rebindResolvedProfileToModel: vi.fn(),
}))
vi.mock('../../../../ai-runtime/profiles', () => ({
  runtimeProfileResolver: { resolve: async () => ({ profile: { model: 'fixture', max_tokens: 512 } }) },
}))
vi.mock('../../../../ai-runtime/workloads', () => ({
  persistentAIWorkloadResolver: { resolve: async () => ({ metadata: { model: 'fixture' } }) },
}))

import { previewMailCompose } from './compose'

const body = 'Guten Tag,\n\nvielen Dank für Ihre Nachricht.'
const fixtureContext = () => ({
  recipient: 'recipient@example.test',
  settings: { instruction: { effective_text: '' }, rules: [], supporting_read_timeout_ms: 15_000,
    composer: { function_prompt: 'Write the requested mail.', adaptation_prompt: '' } },
  me: { name: 'Owner', display_name: 'Owner', email: 'owner@example.test' },
  counterpart: { name: 'Recipient', email: 'recipient@example.test',
    knowledge: { contact: { status: 'unavailable', reason: 'No fixture contact knowledge.', receipts: [] }, companies: [] } },
  contact: null, confirmed_profile: null, identity: 'Owner', signature: '', user_language: 'de',
  recent_sent: { examples: [], sample_scope: 'exact_recipient' }, reply: null, conversation: null,
  reply_thread_state: { latest_message: null, latest_own_message: null, latest_counterpart_message: null },
  appointment_counterpart_text: '', calendar_availability: { coverage_complete: true, slots: [] },
  base_communication_tone: null,
})

it('finishes a Composer revision at 10s with one unchecked notice instead of accepting a late 11s Jev answer', async () => {
  vi.useFakeTimers()
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    // The same public revision contract must disclose either a pre-writer or a C-claims timeout.
    for (const delayedQuestion of ['shorter', 'appointment_integrity'] as const) {
      ports.context = fixtureContext()
      ports.generate.mockReset().mockResolvedValue({
        final_text: JSON.stringify({ subject: 'TEST deadline proof', body_text: body,
          profile: { formality: 'Sie', salutation: 'Guten Tag,', closing: '', tone_note: '' },
          style_check: { no_sarcasm: true, no_stock_phrases: true, uses_recipient_voice: true },
          requested_character_checks: [], thread_grounding: { intent_corrections: [],
            appointment_action: 'none', appointment_choices: [], appointment_proposal_paragraphs: [] } }),
        stop_reason: 'final', model: 'fixture', provider: 'fixture', trace_id: 'fixture-writer',
      })
      let lateAnswers = 0
      let delayedSignal: AbortSignal | undefined
      ports.native.mockReset().mockImplementation((request: {
        questions: Record<string, { criteria: Record<string, string> }>; signal?: AbortSignal
      }) => {
        const choices: Record<string, string> = { shorter: 'no', address_form: 'default_Sie',
          address_form_consistency: 'consistent', appointment_request: 'other', owner_requests_decline: 'other',
          appointment_integrity: 'consistent' }
        const answer = () => ({ status: 'completed', trace_id: 'fixture-native', model: 'fixture-jev',
          answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, {
            type: 'choice', choice: choices[key] ?? 'supported', confidence: 1,
          }])) })
        if (!Object.hasOwn(request.questions, delayedQuestion)) return Promise.resolve(answer())
        delayedSignal = request.signal
        // Deliberately ignore cancellation: an eventual remote response must not win after the deadline.
        return new Promise(resolve => setTimeout(() => { lateAnswers += 1; resolve(answer()) }, 11_000))
      })
      let completed = false
      const revision = previewMailCompose({ tenantId: '00000000-0000-4000-8000-000000000001',
        userId: '11111111-1111-4111-8111-111111111111', recipient: 'recipient@example.test',
        composer: true, mode: 'revise', currentDraftText: body, intent: 'Thank the recipient for their message.' })
      void revision.then(() => { completed = true }, () => { completed = true })

      await vi.advanceTimersByTimeAsync(0)
      expect(delayedSignal).toBeDefined()
      await vi.advanceTimersByTimeAsync(9_999)
      expect(completed).toBe(false)
      expect(lateAnswers).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(completed).toBe(true)
      const result = await revision
      expect(result.workload).toBe('mail.composer')
      expect(result.body_text).toBe(body)
      expect(result.draft_notices).toHaveLength(1)
      expect(result.draft_notices[0]).toContain('nicht innerhalb von 10 Sekunden geantwortet und wurde ausgelassen')
      if (delayedQuestion === 'appointment_integrity')
        expect(result.draft_notices[0]).toContain('Der Entwurf wurde nicht abschließend auf erfundene Aussagen geprüft.')
      expect(delayedSignal?.aborted).toBe(true)
      expect(ports.generate).toHaveBeenCalledTimes(1)
      expect(ports.native.mock.calls.filter(([request]) => Object.hasOwn(request.questions, delayedQuestion))).toHaveLength(1)
      const delivered = { body: result.body_text, notices: [...result.draft_notices] }

      await vi.advanceTimersByTimeAsync(1_000)
      expect(lateAnswers).toBe(1)
      expect(result.body_text).toBe(delivered.body)
      expect(result.draft_notices).toEqual(delivered.notices)
    }
  } finally {
    vi.clearAllTimers()
    vi.useRealTimers()
    info.mockRestore()
    warn.mockRestore()
  }
})
