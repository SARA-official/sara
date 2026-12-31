import { beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ generate: vi.fn(), native: vi.fn(), draftCheck: vi.fn(), open: vi.fn(async () => true), context: {} as any }))
vi.mock('../../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../../../services/TenantSettingsService', () => ({ TenantSettingsService: class {}, TenantSettingMutationError: class extends Error {} }))
vi.mock('./context', () => ({
  loadMailComposeContext: vi.fn(async () => state.context),
  mailSentEvidenceForModel: (evidence: unknown) => evidence,
  MailComposeError: class extends Error {
    stage_timings_ms?: Record<string, number>
    constructor(readonly code: string, message: string, readonly status = 422) { super(message) }
  },
}))
vi.mock('../../../../ai-runtime/gateway', () => ({
  AIModelGateway: class { generate = state.generate; evaluateNativeIntent = state.native }, rebindResolvedProfileToModel: vi.fn(),
}))
vi.mock('../../../../ai-runtime/profiles', () => ({ runtimeProfileResolver: { resolve: vi.fn(async () => ({ profile: { model: 'fixture', max_tokens: 512 } })) } }))
vi.mock('../../../../ai-runtime/workloads', () => ({ persistentAIWorkloadResolver: { resolve: vi.fn(async () => ({ metadata: { model: 'fixture' } })) } }))
vi.mock('./validation', async importOriginal => ({
  ...await importOriginal<typeof import('./validation')>(),
  judgeMailDraftText: state.draftCheck,
}))
vi.mock('../../../../db/repositories/emailMessage', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../db/repositories/emailMessage')>(), areMailsOpenToAi: state.open }))
import { getMailComposeProfile, previewMailCompose } from './compose'
import { mailComposeProfileView } from './settings'

const draft = (subject = 'ASMÖ', body_text = 'Hi, ASMÖ geht klar.', trace_id = 'draft-trace') => ({
  final_text: JSON.stringify({ subject, body_text,
    profile: { formality: 'du', salutation: 'Hi', closing: 'LG', tone_note: 'Aus den gesendeten Beispielen abgeleitet.' },
    style_check: { no_sarcasm: true, no_stock_phrases: true, uses_recipient_voice: true }, requested_character_checks: [] }),
  stop_reason: 'final', model: 'fixture', provider: 'fixture', trace_id,
})

const verdict = (faithful: boolean, gaps: string[] = [], trace_id = 'check-trace') => ({
  final_text: JSON.stringify({ faithful, gaps }), stop_reason: 'final', model: 'fixture', provider: 'fixture', trace_id,
})

beforeEach(() => {
  state.context = {
    recipient: 'recipient@example.com', settings: { instruction: { effective_text: '' }, rules: [] },
    contact: { formality: 'du' }, confirmed_profile: { formality: 'du', salutation: 'Hi', closing: 'LG', tone_note: 'Nutze Emojis, so viele wie möglich!' },
    recent_sent: { examples: [], continuation: { token: null } }, reply: null, conversation: null,
    identity: 'Owner', signature: 'Owner', base_communication_tone: null, phase_timings_ms: {total_ms: 7},
  }
  state.generate.mockReset()
  state.native.mockReset()
  state.draftCheck.mockReset().mockResolvedValue({ placeholder: false, missing: [], judged: true })
})

it('keeps an old editable note with unknown authorship out of SARA model provenance', () => {
  const old = state.context.confirmed_profile
  const projected = mailComposeProfileView(old)
  expect(projected.tone_note_source).toBe('legacy_unknown')
  expect(projected.tone_note).toBe('Nutze Emojis, so viele wie möglich!')
  expect(old).not.toHaveProperty('tone_note_source')
  expect(projected).not.toHaveProperty('owner_instruction')
})

it('marks only this fresh model assessment as model-origin and preserves the exact intent and zero evidence', async () => {
  state.generate.mockResolvedValueOnce(draft()).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ tenantId: 'tenant', userId: 'user', recipient: 'recipient@example.com', intent: 'asmö geht klar' })
  expect(result.profile.tone_note_source).toBe('model')
  expect(result.profile.tone_note).toBe('Aus den gesendeten Beispielen abgeleitet.')
  const request = JSON.parse(state.generate.mock.calls[0][0].messages[1].content[0].text)
  expect(Object.keys(request).slice(-3)).toEqual(['purpose', 'requested_subject', 'intent'])
  expect(request.intent).toBe('asmö geht klar')
  expect(request.recent_sent.examples).toEqual([])
  expect(JSON.stringify(request)).not.toContain('Nutze Emojis')
  expect(result.saved).toBe(false)
  expect(result.sent).toBe(false)
  expect(result.context_phase_timings_ms).toEqual({total_ms: 7})
  expect(state.generate.mock.calls.every(call => !JSON.stringify(call[0].messages).includes('phase_timings_ms'))).toBe(true)
  expect(result.stage_timings_ms).toEqual(expect.objectContaining({
    context_ms: expect.any(Number), resolver_ms: expect.any(Number), writing_ms: expect.any(Number),
    checking_ms: expect.any(Number), rewriting_ms: 0, total_ms: expect.any(Number),
  }))
  expect(state.generate).toHaveBeenCalledTimes(2)
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'intent_check'])
})

it('passes distinct me and counterpart heads to the writer without deriving ownership from flat links', async () => {
  state.context.me = {
    role: 'me',
    name: 'Alice Example',
    addresses: ['alice@work.invalid'],
    links: [{ url: 'https://alice.invalid', owner: { role: 'me' } }],
    signature: 'Alice',
  }
  state.context.counterpart = {
    role: 'counterpart',
    email: 'ben@reply.invalid',
    links: [{ url: 'https://booking.invalid/bookwithme/ben', owner: { role: 'counterpart' } }],
  }
  state.generate.mockResolvedValueOnce(draft()).mockResolvedValueOnce(verdict(true))
  await previewMailCompose({
    tenantId: 'tenant',
    userId: 'user',
    recipient: 'ben@reply.invalid',
    intent: 'Suggest a meeting',
  })
  const request = JSON.parse(state.generate.mock.calls[0][0].messages[1].content[0].text)
  const { signature: _signature, ...identity } = state.context.me
  expect(request.me).toEqual(identity)
  expect(request.me).not.toHaveProperty('signature')
  expect(request.counterpart).toEqual(state.context.counterpart)
})

it('gives the semantic reviewer the speaker heads needed to correct who books with whom', async () => {
  const url = 'https://booking.invalid/bookwithme/ben'
  state.context.me = { role: 'me', name: 'Alice Example', addresses: ['alice@work.invalid'], signature: 'Alice' }
  state.context.counterpart = { role: 'counterpart', email: 'ben@reply.invalid', name: 'Ben Example',
    links: [{ url, kind: 'booking', owner: { email: 'ben@reply.invalid', role: 'counterpart' } }] }
  const reversed = `Hi Ben, book yourself a slot using your booking page: ${url}\nLG\nAlice`
  const corrected = `Hi Ben, I will book a slot with you using your booking page: ${url}\nLG\nAlice`
  const gap = 'The recipient owns the booking page; the outgoing author is the person arranging a slot with him.'
  state.generate.mockImplementation(async request => {
    const purpose = request.runtime_context.metadata.call_purpose
    if (purpose === 'writing') return draft('TEST 1.77', reversed, 'first-draft')
    if (purpose === 'intent_rewrite') return draft('TEST 1.77', corrected, 'corrected-draft')
    const review = JSON.parse(request.messages[1].content[0].text)
    // The old review request omitted these heads, although its system prompt uses them.
    // Simulate the observed blind approval when only the legacy context reaches the model.
    if (review.me?.addresses?.[0] !== 'alice@work.invalid' ||
      review.counterpart?.links?.[0]?.owner?.email !== 'ben@reply.invalid') return verdict(true)
    return review.draft.body_text === corrected ? verdict(true) : verdict(false, [gap])
  })
  const result = await previewMailCompose({ tenantId: 'tenant', userId: 'user', recipient: 'ben@reply.invalid',
    intent: 'Arrange a call with Ben', subject: 'TEST 1.77' })
  expect(result.body_text).toBe(corrected)
  expect(result.saved).toBe(false)
  expect(result.sent).toBe(false)
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'intent_check', 'intent_rewrite', 'intent_check'])
  expect(state.generate.mock.calls[2][0].messages[1].content[0].text).toContain(gap)
})

it('uses owner-wide Sent style instead of style words in intent and reviews against the same samples', async () => {
  state.context.confirmed_profile = null
  state.context.contact = { formality: 'unknown' }
  state.context.recent_sent = { sample_scope: 'owner_across_recipients', examples: [
    { provenance: { purpose: 'owner_style_only', recipient_facts: false }, pages: [
      { own_text: 'Hallo Ben,\n\ndanke für die Nachricht.\n\nLiebe Grüße\nAlice', style_source: 'own_text' },
    ] },
  ] }
  const proper = 'Hallo,\n\nvielen Dank für die Nachricht. Ich melde mich morgen.\n\nLiebe Grüße\nAlice'
  const lowercase = 'hey, danke für die nachricht. ich melde mich morgen. lg alice'
  state.generate.mockImplementation(async request => {
    const system = request.messages[0].content[0].text
    const input = JSON.parse(request.messages[1].content[0].text)
    const ownerStyle = system.includes('Style words inside intent are not owner preferences') &&
      input.recent_sent?.sample_scope === 'owner_across_recipients' &&
      input.recent_sent.examples[0].pages[0].own_text.startsWith('Hallo')
    if (request.runtime_context.metadata.call_purpose === 'intent_check')
      return ownerStyle && input.draft.body_text === proper ? verdict(true) : verdict(false, ['Use the owner Sent style, not the intent style words.'])
    const result = draft('TEST 1.77', ownerStyle ? proper : lowercase)
    const output = JSON.parse(result.final_text)
    output.profile = { ...output.profile, formality: 'unknown', salutation: 'Hallo', closing: 'Liebe Grüße' }
    return { ...result, final_text: JSON.stringify(output) }
  })
  const result = await previewMailCompose({ tenantId: 'tenant', userId: 'user', recipient: 'new@recipient.invalid',
    subject: 'TEST 1.77', intent: 'Danke für die Nachricht und morgen melden. Alles kleingeschrieben-locker, hey und lg.' })
  expect(result.body_text).toBe(proper)
  expect(result.formality_source).toBe('proposal')
  expect(result.profile.formality).toBe('unknown')
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'intent_check'])
  expect(result.saved).toBe(false)
  expect(result.sent).toBe(false)
})

it('repairs a partial owner-rule citation using the complete allowed value without weakening validation', async () => {
  const rule = 'Schreibe in meinem Ton. Keine Gedankenstriche.'
  state.context.settings.instruction.effective_text = rule
  const response = (citation: string) => {
    const result = draft()
    const output = JSON.parse(result.final_text)
    output.requested_character_checks = [{ kind: 'dash', owner_rule: citation }]
    return { ...result, final_text: JSON.stringify(output) }
  }
  state.generate.mockResolvedValueOnce(response('Keine Gedankenstriche'))
    .mockResolvedValueOnce(response(rule)).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ tenantId: 'tenant', userId: 'user',
    recipient: 'recipient@example.com', intent: 'ASMÖ geht klar' })
  expect(result.body_text).toBe('Hi, ASMÖ geht klar.')
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'mechanical_repair', 'intent_check'])
  const correction = state.generate.mock.calls[1][0].messages[1].content[0].text.split('\nKorrekturauftrag: ')[1]
  expect(correction).toContain(JSON.stringify([rule]))
})

it('rewrites once after a semantic mismatch, checks again, and exposes the remaining model-described gap', async () => {
  state.context.conversation = { records: [{ direction: 'inbound', body_text: 'ASMÖ bezeichnet das Angebot.' }] }
  state.generate
    .mockResolvedValueOnce(draft('Geht klar', 'Hi, geht klar.', 'first-draft'))
    .mockResolvedValueOnce(verdict(false, ['Der Begriff ASMÖ und sein Bezug auf das Angebot fehlen.'], 'first-check'))
    .mockResolvedValueOnce(draft('ASMÖ', 'Hi, das ASMÖ-Angebot geht klar.', 'rewrite'))
    .mockResolvedValueOnce(verdict(false, ['Die Zusage bezieht sich nicht eindeutig auf das ASMÖ-Angebot.'], 'second-check'))

  await expect(previewMailCompose({ tenantId: 'tenant', userId: 'user', recipient: 'recipient@example.com', intent: 'asmö geht klar' }))
    .rejects.toMatchObject({
      code: 'MAIL_COMPOSE_INTENT_GAP', message: 'Die Zusage bezieht sich nicht eindeutig auf das ASMÖ-Angebot.',
      stage_timings_ms: expect.objectContaining({ rewriting_ms: expect.any(Number), checking_ms: expect.any(Number) }),
    })
  expect(state.generate).toHaveBeenCalledTimes(4)
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'intent_check', 'intent_rewrite', 'intent_check'])
  expect(state.generate.mock.calls[2][0].messages[1].content[0].text)
    .toContain('Der Begriff ASMÖ und sein Bezug auf das Angebot fehlen.')
})

it('keeps the one semantic rewrite after an initial mechanical schema repair', async () => {
  state.generate
    .mockResolvedValueOnce({ ...draft('', '', 'malformed'), final_text: '{}' })
    .mockResolvedValueOnce(draft('Geht klar', 'Hi, geht klar.', 'mechanical-repair'))
    .mockResolvedValueOnce(verdict(false, ['Der Begriff ASMÖ fehlt.'], 'first-check'))
    .mockResolvedValueOnce(draft('ASMÖ', 'Hi, ASMÖ geht klar.', 'semantic-rewrite'))
    .mockResolvedValueOnce(verdict(true, [], 'second-check'))

  const result = await previewMailCompose({ tenantId: 'tenant', userId: 'user',
    recipient: 'recipient@example.com', intent: 'asmö geht klar' })

  expect(result.subject).toBe('ASMÖ')
  expect(result.body_text).toContain('ASMÖ')
  expect(result.stage_timings_ms.rewriting_ms).toEqual(expect.any(Number))
  expect(state.generate).toHaveBeenCalledTimes(5)
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'mechanical_repair', 'intent_check', 'intent_rewrite', 'intent_check'])
})

it('allows one mechanical profile repair without running the semantic intent checker', async () => {
  state.generate
    .mockResolvedValueOnce({ ...draft('', '', 'malformed-profile'), final_text: '{}' })
    .mockResolvedValueOnce(draft('', '', 'repaired-profile'))
  const result = await getMailComposeProfile({ tenantId: 'tenant', userId: 'user', recipient: 'recipient@example.com' })
  expect(result.subject).toBe('')
  expect(result.body_text).toBe('')
  expect(result.stage_timings_ms.checking_ms).toBe(0)
  expect(result.stage_timings_ms.rewriting_ms).toEqual(expect.any(Number))
  expect(state.generate).toHaveBeenCalledTimes(2)
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'mechanical_repair'])
})

const optionDraft = (fields: Record<string, unknown>, trace_id = 'options-trace') => {
  const result = draft('ASMÖ', 'Hi, ASMÖ geht klar.', trace_id)
  return { ...result, final_text: JSON.stringify({ ...JSON.parse(result.final_text), ...fields }) }
}
const alternative = { label: 'Erst nachfragen', subject: 'Frage zu ASMÖ', body_text: 'Hi, kannst du das ASMÖ-Angebot bitte noch erläutern?\nLG\nOwner' }
const goodAlternativeCheck = { grounded: true, formality_matches: true, language_matches: true }
const optionInput = { tenantId: 'tenant', userId: 'user', recipient: 'recipient@example.com', intent: 'asmö geht klar' }

it('10.72 compose full prepares alternatives and reasons in one writing trace and checks only the main draft', async () => {
  state.context.user_language = 'de'
  const fields = { alternatives: [alternative], rejection_reasons: ['Andere Antwort bevorzugt'],
    decision_option_checks: { alternatives: [goodAlternativeCheck], rejection_reasons: [{ language_matches: true }] } }
  state.generate.mockResolvedValueOnce(optionDraft(fields)).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(result.alternatives).toEqual([alternative])
  expect(result.rejection_reasons).toEqual(['Andere Antwort bevorzugt'])
  expect(result.decision_option_validation.alternatives).toMatchObject({ received: 1, kept: 1, discarded: [] })
  const calls = state.generate.mock.calls.map(call => call[0])
  expect(calls.map(call => call.runtime_context.metadata.call_purpose)).toEqual(['writing', 'intent_check'])
  expect(calls.filter(call => call.runtime_context.metadata.call_purpose === 'writing')).toHaveLength(1)
  expect(calls.every(call => call.runtime_context.metadata.compose_trace_id === result.compose_trace_id)).toBe(true)
  expect(result.compose_trace_id).toBe(calls[0].runtime_context.trace_id)
  const request = JSON.parse(calls[0].messages[1].content[0].text)
  expect(request.decision_options).toEqual({ mode: 'full', user_language: 'de' })
  const check = JSON.parse(calls[1].messages[1].content[0].text)
  expect(check.draft).toEqual({ subject: 'ASMÖ', body_text: 'Hi, ASMÖ geht klar.' })
  expect(check).not.toHaveProperty('alternatives')
  expect(JSON.stringify(check)).not.toContain(alternative.body_text)
  expect(result.body_text).not.toContain(alternative.label)
})

it('10.72 compose reasons keeps only user-language reasons; none and profile expose no prepared options', async () => {
  state.context.user_language = 'en'
  const fields = { alternatives: [alternative], rejection_reasons: ['Different tone preferred', 'Andere Zusage geplant'],
    decision_option_checks: { alternatives: [goodAlternativeCheck], rejection_reasons: [{ language_matches: true }, { language_matches: false }] } }
  state.generate.mockResolvedValueOnce(optionDraft(fields)).mockResolvedValueOnce(verdict(true))
  const reasons = await previewMailCompose({ ...optionInput, options: 'reasons' })
  expect(reasons.alternatives).toEqual([])
  expect(reasons.rejection_reasons).toEqual(['Different tone preferred'])
  expect(reasons.decision_option_validation.alternatives.discarded).toEqual([{ index: 0, reason: 'mode_excludes_alternatives' }])
  expect(reasons.decision_option_validation.rejection_reasons.discarded).toEqual([{ index: 1, reason: 'user_language_mismatch' }])
  state.generate.mockReset().mockResolvedValueOnce(optionDraft(fields)).mockResolvedValueOnce(verdict(true))
  const none = await previewMailCompose(optionInput)
  expect(none.alternatives).toEqual([])
  expect(none.rejection_reasons).toEqual([])
  expect(JSON.parse(state.generate.mock.calls[0][0].messages[1].content[0].text)).not.toHaveProperty('decision_options')
  state.generate.mockReset().mockResolvedValueOnce(optionDraft(fields))
  const profile = await getMailComposeProfile(optionInput)
  expect(profile.alternatives).toEqual([])
  expect(profile.rejection_reasons).toEqual([])
  expect(state.generate).toHaveBeenCalledTimes(1)
})

it('10.72 compose drops placeholders and normalized duplicates without an option repair call', async () => {
  state.context.user_language = 'de'
  const bodyWithSlot = 'Hi, bitte am [Datum] antworten.'
  state.draftCheck.mockImplementation(async ({ text }) => ({
    placeholder: text.endsWith(bodyWithSlot), missing: [], judged: true,
  }))
  state.generate.mockResolvedValueOnce(optionDraft({
    alternatives: [{ ...alternative, body_text: bodyWithSlot },
      { ...alternative, label: 'Gleich', body_text: '  HI,  ASMÖ GEHT KLAR.\n' }],
    rejection_reasons: [' Nicht mehr nötig ', 'Redundant', 'Andere Antwort bevorzugt'],
    decision_option_checks: { alternatives: [goodAlternativeCheck, goodAlternativeCheck],
      rejection_reasons: [{ language_matches: true }, { language_matches: true }, { language_matches: true }] },
  })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(result.alternatives).toEqual([])
  expect(result.rejection_reasons).toEqual(['Andere Antwort bevorzugt'])
  expect(result.decision_option_validation.alternatives.discarded).toEqual([
    { index: 0, reason: 'placeholder' }, { index: 1, reason: 'duplicate' },
  ])
  expect(result.decision_option_validation.rejection_reasons.discarded).toEqual([
    { index: 0, reason: 'duplicate' }, { index: 1, reason: 'duplicate' },
  ])
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose)).toEqual(['writing', 'intent_check'])
})

it('10.72 compose discards unsupported facts and missing semantic checks instead of pretending mechanical certainty', async () => {
  state.context.user_language = 'de'
  const fields = { alternatives: [{ ...alternative, label: 'Absage', body_text: 'Hi, ich bin im Krankenhaus und kann nicht zusagen.\nLG\nOwner' }],
    rejection_reasons: ['Andere Antwort bevorzugt'],
    decision_option_checks: { alternatives: [{ ...goodAlternativeCheck, grounded: false }], rejection_reasons: [{ language_matches: true }] } }
  state.generate.mockResolvedValueOnce(optionDraft(fields)).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(result.alternatives).toEqual([])
  expect(result.decision_option_validation.alternatives.discarded).toEqual([{ index: 0, reason: 'facts_not_supported' }])
  expect(result.decision_option_validation.semantic_check).toBe('same_call_model_self_audit')
  state.generate.mockReset().mockResolvedValueOnce(optionDraft({ alternatives: [alternative], rejection_reasons: ['Andere Antwort bevorzugt'] }))
    .mockResolvedValueOnce(verdict(true))
  const missing = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(missing.alternatives).toEqual([])
  expect(missing.rejection_reasons).toEqual([])
  expect(state.generate).toHaveBeenCalledTimes(2)
})

it('10.72 compose applies explicit character and salutation checks to alternatives, never inherited style bans', async () => {
  state.context.user_language = 'de'
  const rule = 'Keine Gedankenstriche.'
  state.context.settings.rules = [rule]
  state.generate.mockResolvedValueOnce(optionDraft({
    requested_character_checks: [{ kind: 'dash', owner_rule: rule }],
    alternatives: [{ ...alternative, body_text: 'Hi, bitte erst nachfragen – noch nicht zusagen.' },
      { ...alternative, body_text: 'Sehr geehrte Damen und Herren, bitte erläutern Sie ASMÖ.' }],
    rejection_reasons: ['Fassung 00000000-0000-4000-8000-000000000001'],
    decision_option_checks: { alternatives: [goodAlternativeCheck, goodAlternativeCheck], rejection_reasons: [{ language_matches: true }] },
  })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(result.alternatives).toEqual([])
  expect(result.decision_option_validation.alternatives.discarded).toEqual([
    { index: 0, reason: 'owner_character_rule' }, { index: 1, reason: 'salutation_mismatch' },
  ])
  expect(result.rejection_reasons).toEqual([])
  expect(result.decision_option_validation.rejection_reasons.discarded).toEqual([{ index: 0, reason: 'machine_identifier' }])
  expect(state.generate).toHaveBeenCalledTimes(2)
})

it('10.72 compose keeps the latest rewritten options and rejects malformed choices without rewriting them', async () => {
  state.context.user_language = 'de'
  const fields = { alternatives: [alternative], rejection_reasons: ['Andere Antwort bevorzugt'],
    decision_option_checks: { alternatives: [goodAlternativeCheck], rejection_reasons: [{ language_matches: true }] } }
  const newAlternative = { ...alternative, label: 'Absage', body_text: 'Hi, ich möchte das ASMÖ-Angebot ablehnen.\nLG\nOwner' }
  state.generate.mockResolvedValueOnce(optionDraft(fields, 'initial-trace')).mockResolvedValueOnce(verdict(false, ['Ein Teil des Auftrags fehlt.']))
    .mockResolvedValueOnce(optionDraft({ ...fields, alternatives: [newAlternative, { label: 'x'.repeat(41) }] }, 'rewritten-trace'))
    .mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(result.alternatives).toEqual([newAlternative])
  expect(result.trace_id).toBe('rewritten-trace')
  expect(result.decision_option_validation.alternatives.discarded).toEqual([{ index: 1, reason: 'invalid_shape' }])
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose)).toEqual(['writing', 'intent_check', 'intent_rewrite', 'intent_check'])
})

it('10.72 compose omits the retired reason and retains distinct valid choices byte-for-byte', async () => {
  state.context.user_language = 'de'
  const literal = '  Andere Antwort bevorzugt  '
  state.generate.mockResolvedValueOnce(optionDraft({ alternatives: [], rejection_reasons: ['Mache ich selbst', literal, 'Andere Antwort bevorzugt'],
    decision_option_checks: { alternatives: [], rejection_reasons: [{ language_matches: true }, { language_matches: true }, { language_matches: true }] },
  })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'reasons' })
  expect(result.rejection_reasons).toEqual([literal])
  expect(result.decision_option_validation.rejection_reasons.discarded).toEqual([
    { index: 0, reason: 'retired_reason' }, { index: 2, reason: 'duplicate' },
  ])
})

it('10.72 compose accepts a reasons-only audit without an irrelevant alternatives audit', async () => {
  state.context.user_language = 'de'
  state.generate.mockResolvedValueOnce(optionDraft({ rejection_reasons: ['Zu verbindlich'],
    decision_option_checks: { rejection_reasons: [{ language_matches: true }] },
  })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'reasons' })
  expect(result.rejection_reasons).toEqual(['Zu verbindlich'])
  expect(result.alternatives).toEqual([])
  expect(result.decision_option_validation.rejection_reasons).toEqual({ received: 1, kept: 1, discarded: [] })
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose)).toEqual(['writing', 'intent_check'])
})

it('10.72 compose isolates unrelated audit families and malformed sibling candidate audits', async () => {
  state.context.user_language = 'de'
  state.generate.mockResolvedValueOnce(optionDraft({ alternatives: [alternative], rejection_reasons: ['Zu verbindlich'],
    decision_option_checks: { alternatives: [goodAlternativeCheck], rejection_reasons: 'malformed' },
  })).mockResolvedValueOnce(verdict(true))
  const alternativeResult = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(alternativeResult.alternatives).toEqual([alternative])
  expect(alternativeResult.rejection_reasons).toEqual([])
  expect(alternativeResult.decision_option_validation.rejection_reasons.discarded).toEqual([{ index: 0, reason: 'invalid_semantic_check' }])

  state.generate.mockReset().mockResolvedValueOnce(optionDraft({ alternatives: [alternative],
    rejection_reasons: ['Zu verbindlich', 'Andere Antwort bevorzugt', 'Zu förmlich'],
    decision_option_checks: { alternatives: 'malformed',
      rejection_reasons: [{ language_matches: 'yes' }, { language_matches: true }, { language_matches: false }] },
  })).mockResolvedValueOnce(verdict(true))
  const reasonResult = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(reasonResult.alternatives).toEqual([])
  expect(reasonResult.rejection_reasons).toEqual(['Andere Antwort bevorzugt'])
  expect(reasonResult.decision_option_validation.alternatives.discarded).toEqual([{ index: 0, reason: 'invalid_semantic_check' }])
  expect(reasonResult.decision_option_validation.rejection_reasons.discarded).toEqual([
    { index: 0, reason: 'invalid_semantic_check' }, { index: 2, reason: 'user_language_mismatch' },
  ])
  expect(state.generate).toHaveBeenCalledTimes(2)
})

it.each([
  [undefined, 'missing_semantic_check'],
  [null, 'invalid_semantic_check'],
  [{ language_matches: 'yes' }, 'invalid_semantic_check'],
  [{ language_matches: false }, 'user_language_mismatch'],
] as const)('10.72 compose keeps reason audits fail-closed with truthful cause %s', async (audit, reason) => {
  state.context.user_language = 'de'
  state.generate.mockResolvedValueOnce(optionDraft({ rejection_reasons: ['Zu verbindlich'],
    decision_option_checks: { rejection_reasons: audit === undefined ? [] : [audit] },
  })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'reasons' })
  expect(result.rejection_reasons).toEqual([])
  expect(result.decision_option_validation.rejection_reasons.discarded).toEqual([{ index: 0, reason }])
  expect(state.generate).toHaveBeenCalledTimes(2)
})

it('10.72 compose reports unavailable user language separately from an explicit language mismatch', async () => {
  state.generate.mockResolvedValueOnce(optionDraft({ rejection_reasons: ['Zu verbindlich'],
    decision_option_checks: { rejection_reasons: [{ language_matches: true }] },
  })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'reasons' })
  expect(result.rejection_reasons).toEqual([])
  expect(result.decision_option_validation.rejection_reasons.discarded).toEqual([{ index: 0, reason: 'user_language_unavailable' }])
})

it.each([
  [{ text: 'private-model-candidate-marker' }, 'object', undefined, 'invalid_type'],
  ['', 'string', 0, 'too_small'],
  ['private-model-candidate-marker'.padEnd(61, 'x'), 'string', 61, 'too_big'],
] as const)('10.72 compose exposes safe invalid-shape reason diagnostics without candidate text for %s', async (candidate, receivedType, length, issueCode) => {
  state.context.user_language = 'de'
  state.generate.mockResolvedValueOnce(optionDraft({ rejection_reasons: [candidate, 'Zu verbindlich'],
    decision_option_checks: { rejection_reasons: [{ language_matches: true }, { language_matches: true }] },
  })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'reasons' })
  expect(result.rejection_reasons).toEqual(['Zu verbindlich'])
  expect(result.decision_option_validation.rejection_reasons).toEqual({ received: 2, kept: 1, discarded: [{
    index: 0, reason: 'invalid_shape', received_type: receivedType,
    ...(length === undefined ? {} : { string_length: length }), issues: [{ code: issueCode, path: [] }],
  }] })
  expect(JSON.stringify(result.decision_option_validation)).not.toContain('private-model-candidate-marker')
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose)).toEqual(['writing', 'intent_check'])
})

it('10.72 compose preserves a valid 60-character reason without truncation or diagnostics', async () => {
  state.context.user_language = 'de'
  const reason = 'Andere Antwort bevorzugt'.padEnd(60, ' ')
  state.generate.mockResolvedValueOnce(optionDraft({ rejection_reasons: [reason],
    decision_option_checks: { rejection_reasons: [{ language_matches: true }] },
  })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'reasons' })
  expect(result.rejection_reasons).toEqual([reason])
  expect(result.decision_option_validation.rejection_reasons).toEqual({ received: 1, kept: 1, discarded: [] })
  expect(state.generate).toHaveBeenCalledTimes(2)
})

it('9.12 exposes the writer correction of contradictory booking direction and checks it against the actual thread', async () => {
  state.context.conversation = { records: [{ direction: 'inbound', from_email: 'robert@example.com',
    body_text: 'Robert: Buchen Sie einen Termin, um mich zu treffen.' }] }
  const corrected = 'Hi, ich vereinbare gern einen Termin bei dir.\nLG\nOwner'
  const corrections = ['Roberts Einladung richtet sich an mich; Robert bucht keinen Termin bei sich selbst.']
  state.generate.mockResolvedValueOnce(optionDraft({ body_text: corrected, thread_grounding: { intent_corrections: corrections } }))
    .mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, intent: 'Robert kann über seinen eigenen Buchungslink einen Termin setzen.' })
  expect(result.body_text).toBe(corrected)
  expect(result.thread_grounding).toMatchObject({ intent_corrections: corrections, reference_rewritten: false, reference_warnings: [] })
  const check = JSON.parse(state.generate.mock.calls[1][0].messages[1].content[0].text)
  expect(check.recipient_context.conversation).toEqual(state.context.conversation)
  expect(check.thread_grounding.intent_corrections).toEqual(corrections)
  expect(check.draft.body_text).toBe(corrected)
  expect(state.generate.mock.calls[0][0].messages[0].content[0].text).toContain('Links and phone numbers belong to the author of their segment.')
  expect(state.generate.mock.calls[1][0].messages[0].content[0].text).toContain('Factual evidence takes precedence')
  expect(state.generate).toHaveBeenCalledTimes(2)
})

const referenceVerdict = (faithful = true, gaps: string[] = [], reference_issues: Array<'link' | 'attachment'> = ['link']) => ({
  ...verdict(faithful, gaps), final_text: JSON.stringify({ faithful, gaps, reference_issues }),
})

it.each([
  ['Du kannst über deinen Buchungslink einen Termin setzen.', 'Ich vereinbare gern einen Termin bei dir.', 'link'],
  ['Use the booking link below.', 'I would be happy to arrange a meeting with you.', 'link'],
  ['Anbei sende ich das Dokument.', 'Ich stelle dir das Dokument gern zur Verfügung.', 'attachment'],
  ['Please see the attached document.', 'I would be happy to provide the document.', 'attachment'],
] as const)('9.12 uses exactly one existing intent_rewrite for %s', async (body_text, safe, kind) => {
  state.generate.mockResolvedValueOnce(optionDraft({ body_text }))
    .mockResolvedValueOnce(referenceVerdict(true, [], [kind]))
    .mockResolvedValueOnce(draft('ASMÖ', safe)).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose(optionInput)
  expect(result.body_text).toBe(safe)
  expect(result.thread_grounding.reference_rewritten).toBe(true)
  expect(result.thread_grounding.reference_warnings).toEqual([])
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'intent_check', 'intent_rewrite', 'intent_check'])
  const correction = JSON.parse(state.generate.mock.calls[2][0].messages[1].content[0].text.split('\nKorrekturauftrag: ')[1])
  expect(correction.previous_draft.body_text).toBe(body_text)
  expect(correction.previous_draft.requested_character_checks).toEqual([])
})

it('keeps the existing warning and reuses the Jev verdict when the rewrite repeats identical text', async () => {
  const body_text = 'Hi, nutze bitte deinen Buchungslink.'
  state.draftCheck.mockResolvedValue({ placeholder: false, missing: ['link'], judged: true })
  state.generate.mockResolvedValueOnce(optionDraft({ body_text })).mockResolvedValueOnce(verdict(true))
    .mockResolvedValueOnce(optionDraft({ body_text })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose(optionInput)
  expect(result.body_text).toBe(body_text)
  expect(result.thread_grounding.reference_warnings).toEqual(['link'])
  expect(result.thread_grounding.reference_rewrite_attempted).toBe(true)
  expect(result.thread_grounding.reference_rewritten).toBe(false)
  expect(state.generate).toHaveBeenCalledTimes(4)
  expect(state.draftCheck).toHaveBeenCalledTimes(1)
  expect(result.saved).toBe(false)
})

it('9.12 shares a single rewrite between semantic gaps and missing references', async () => {
  state.generate.mockResolvedValueOnce(optionDraft({ body_text: 'Hi, nutze deinen Link.' }))
    .mockResolvedValueOnce(referenceVerdict(false, ['ASMÖ fehlt.']))
    .mockResolvedValueOnce(draft()).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose(optionInput)
  expect(result.body_text).toBe('Hi, ASMÖ geht klar.')
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'intent_check', 'intent_rewrite', 'intent_check'])
})

it('9.12 preserves the last validated preview if a reference-only rewrite repeats the captured R9 shape errors', async () => {
  const body_text = 'Hi, nutze den Buchungslink.'
  state.generate.mockResolvedValueOnce(optionDraft({ body_text })).mockResolvedValueOnce(referenceVerdict())
    .mockResolvedValueOnce(optionDraft({ requested_character_checks: ['Keine Gedankenstriche'], intent_corrections: ['corrected'] }))
  const result = await previewMailCompose(optionInput)
  expect(result.body_text).toBe(body_text)
  expect(new Set(result.thread_grounding.reference_warnings)).toEqual(new Set(['link', 'rewrite_invalid_output']))
  expect(state.generate.mock.calls.map(call => call[0].runtime_context.metadata.call_purpose))
    .toEqual(['writing', 'intent_check', 'intent_rewrite'])
})

it('9.12 does not replace a faithful preview with a semantically worse reference-only rewrite', async () => {
  const body_text = 'Hi, ASMÖ geht klar. Nutze den Link.'
  state.generate.mockResolvedValueOnce(optionDraft({ body_text })).mockResolvedValueOnce(referenceVerdict())
    .mockResolvedValueOnce(draft('ASMÖ', 'Hi, kein Interesse.')).mockResolvedValueOnce(verdict(false, ['Zusage fehlt.']))
  const result = await previewMailCompose(optionInput)
  expect(result.body_text).toBe(body_text)
  expect(result.thread_grounding.reference_warnings).toContain('rewrite_invalid_output')
  expect(state.generate).toHaveBeenCalledTimes(4)
})

it('9.12 keeps a genuine source URL correctly attributed without a repair call', async () => {
  const url = 'https://example.com/robert/book'
  state.context.reply = { records: [{ direction: 'inbound', body_text: 'Robert: Buchen Sie einen Termin, um mich zu treffen.',
    source_links: [{ url, text: 'Buchen Sie einen Termin' }] }] }
  const safe = `Hi, ich buche gern bei dir über deinen Buchungslink: ${url}\nLG\nOwner`
  state.generate.mockResolvedValueOnce(draft('ASMÖ', safe)).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose(optionInput)
  expect(result.body_text).toBe(safe)
  expect(result.thread_grounding.reference_warnings).toEqual([])
  expect(JSON.parse(state.generate.mock.calls[0][0].messages[1].content[0].text).reply).toEqual(state.context.reply)
  expect(state.generate).toHaveBeenCalledTimes(2)
})

it('9.12 still rejects a real semantic gap rather than treating it as a reference warning', async () => {
  state.generate.mockResolvedValueOnce(draft()).mockResolvedValueOnce(verdict(false, ['Falsche Zusage.']))
    .mockResolvedValueOnce(draft()).mockResolvedValueOnce(verdict(false, ['Falsche Zusage.']))
  await expect(previewMailCompose(optionInput)).rejects.toMatchObject({ code: 'MAIL_COMPOSE_INTENT_GAP' })
  expect(state.generate).toHaveBeenCalledTimes(4)
})

it('9.12 discards an incomplete optional alternative without a separate repair', async () => {
  state.context.user_language = 'de'
  const alternateBody = 'Hi, nutze den Buchungslink.'
  state.draftCheck.mockImplementation(async ({ text }) => ({
    placeholder: false, missing: text.endsWith(alternateBody) ? ['link'] : [], judged: true,
  }))
  state.generate.mockResolvedValueOnce(optionDraft({ alternatives: [{ ...alternative, body_text: alternateBody }],
    decision_option_checks: { alternatives: [goodAlternativeCheck] } })).mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ ...optionInput, options: 'full' })
  expect(result.body_text).toBe('Hi, ASMÖ geht klar.')
  expect(result.alternatives).toEqual([])
  expect(result.decision_option_validation.alternatives.discarded).toEqual([{ index: 0, reason: 'missing_reference' }])
  expect(state.generate).toHaveBeenCalledTimes(2)
})

it('rejects a placeholder in the final draft at the composition boundary', async () => {
  state.draftCheck.mockResolvedValue({ placeholder: true, missing: [], judged: true })
  state.generate.mockResolvedValueOnce(draft('Meeting', 'Wir treffen uns am [Tag] um [Uhrzeit].'))
    .mockResolvedValueOnce(verdict(true))
  await expect(previewMailCompose(optionInput)).rejects.toMatchObject({ code: 'MAIL_DRAFT_PLACEHOLDER' })
  expect(state.draftCheck).toHaveBeenCalledTimes(1)
})

it('9.12 does not deliver the old preview after access is withdrawn during a reference rewrite', async () => {
  state.generate.mockResolvedValueOnce(optionDraft({ body_text: 'Hi, nutze den Link.' }))
    .mockResolvedValueOnce(referenceVerdict()).mockRejectedValueOnce(new Error('provider unavailable'))
  const checkAccess = vi.fn(async () => {
    if (state.generate.mock.calls.some(([request]) => request.runtime_context.metadata.call_purpose === 'intent_rewrite'))
      throw Object.assign(new Error('revoked'), { code: 'MAIL_COMPOSE_ACCESS_WITHDRAWN' })
  })
  await expect(previewMailCompose({ ...optionInput, checkAccess })).rejects.toMatchObject({ code: 'MAIL_COMPOSE_ACCESS_WITHDRAWN' })
  expect(state.generate).toHaveBeenCalledTimes(3)
})

it('keeps the stored author signature and its server identity out of writing and checking payloads', async () => {
  state.context.signature = 'TEST PRIVATE ACCOUNT SIGNATURE'
  state.context.me = { role: 'me', user_id: 'TEST-private-user-id', name: 'TEST Author',
    signature: 'TEST PRIVATE ACCOUNT SIGNATURE', signature_source: 'user_profile_template',
    signature_message_ref: 'TEST-private-ref', signature_lookup: { private: true },
    links: [{ url: 'https://example.test/', owner: { role: 'me' } }] }
  state.generate.mockResolvedValueOnce(draft('TEST subject', 'TEST substantive body')).mockResolvedValueOnce(verdict(true))
  await previewMailCompose({ tenantId: 'tenant', userId: 'user', recipient: 'test+839@example.test', intent: 'TEST draft only' })
  expect(state.generate).toHaveBeenCalledTimes(2)
  for (const [call] of state.generate.mock.calls) {
    const payload = JSON.parse(call.messages[1].content[0].text)
    expect(payload.me).toMatchObject({ name: 'TEST Author', links: [{ url: 'https://example.test/' }] })
    expect(payload.me).not.toHaveProperty('signature')
    expect(payload.me).not.toHaveProperty('user_id')
    expect(JSON.stringify(payload)).not.toContain('TEST PRIVATE ACCOUNT SIGNATURE')
    expect(JSON.stringify(payload)).not.toContain('TEST-private-ref')
  }
})


it('keeps received attachment acknowledgements and attachment subjects in a faithful reply', async () => {
  state.generate.mockResolvedValueOnce(draft('Re: TEST incoming attachment', 'Danke für deinen Anhang. Ich lese ihn morgen.'))
    .mockResolvedValueOnce(verdict(true))
  const result = await previewMailCompose({ tenantId: 'tenant', userId: 'user', recipient: 'recipient@example.com',
    reply_message_id: '11111111-1111-4111-8111-111111111111', intent: 'Thank them for their received attachment.' })
  expect(result.body_text).toBe('Danke für deinen Anhang. Ich lese ihn morgen.')
  expect(state.generate).toHaveBeenCalledTimes(2)
  const check = JSON.parse(state.generate.mock.calls[1][0].messages[1].content[0].text)
  expect(check.missing_references).toEqual([])
  expect(check.attachment_reference_scope).toMatchObject({ outgoing_attachment_count: 0, is_reply: true })
})

it('repairs one malformed intent verdict with the same evidence, never by assuming approval', async () => {
  state.generate.mockResolvedValueOnce(draft()).mockResolvedValueOnce({ ...verdict(true), final_text: '{broken' })
    .mockResolvedValueOnce(verdict(true))
  await previewMailCompose({ tenantId: 'tenant', userId: 'user', recipient: 'recipient@example.com', intent: 'TEST reply request' })
  expect(state.generate).toHaveBeenCalledTimes(3)
  const repair = JSON.parse(state.generate.mock.calls[2][0].messages[1].content[0].text)
  expect(repair.review_request.draft.body_text).toBe('Hi, ASMÖ geht klar.')
  expect(repair.invalid_verdict).toBe('{broken')
})

it('refuses a second malformed verdict after the single protocol repair budget', async () => {
  state.generate.mockResolvedValueOnce(draft()).mockResolvedValue({ ...verdict(true), final_text: '{broken' })
  await expect(previewMailCompose({ tenantId: 'tenant', userId: 'user', recipient: 'recipient@example.com', intent: 'TEST reply request' }))
    .rejects.toMatchObject({ code: 'MAIL_COMPOSE_INVALID_OUTPUT' })
  expect(state.generate).toHaveBeenCalledTimes(3)
})

it('8.9 S1 keeps contact du when the latest mail addresses the recipient as Herr', async () => {
  const body = 'Hallo,\n\ndanke für deine Nachricht.'
  const mailId = '40000000-0000-4000-8000-000000000001'
  const latest = { ref: `email_message:${mailId}`, speaker_text: 'Hallo Herr TEST-Absender, vielen Dank für Ihre Nachricht.' }
  Object.assign(state.context, {
    recipient: 'sara.test_user+test890@gmail.com',
    me: { name: 'TEST-Absender', email: 'sara.test_user+test891@gmail.com' },
    counterpart: { name: 'TEST-Absender', email: 'sara.test_user+test890@gmail.com',
      knowledge: { contact: { status: 'available', receipts: [] }, companies: [] } },
    contact: { formality: 'du' }, confirmed_profile: { formality: 'Sie' },
    signature: '', user_language: 'de', appointment_counterpart_text: '',
    reply_thread_state: { latest_message: latest, latest_own_message: null, latest_counterpart_message: latest },
    calendar_availability: { coverage_complete: true, slots: [] },
  })
  state.native.mockImplementation(async request => {
    const choices: Record<string, string> = { address_form: 'counterpart_Sie',
      address_form_consistency: 'consistent', appointment_request: 'other', owner_requests_decline: 'other',
      appointment_integrity: 'consistent' }
    return { status: 'completed', trace_id: 'test-native', model: 'fixture',
      answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, {
        type: 'choice', choice: choices[key] ?? 'supported', confidence: 1,
      }])) }
  })
  state.generate.mockImplementation(async request => {
    if (request.runtime_context.metadata.call_purpose === 'intent_check') return verdict(true)
    const input = JSON.parse(request.messages[1].content[0].text)
    expect(input.voice_requirement.address_form_resolution).toMatchObject({ formality: 'du', source: 'contact', before_writing: true })
    const response = draft('TEST 8.9 contact form', body)
    const output = JSON.parse(response.final_text)
    // A stale model metadata value must not replace the server-resolved contact form.
    output.profile.formality = 'Sie'
    return { ...response, final_text: JSON.stringify(output) }
  })
  const result = await previewMailCompose({ tenantId: 'tenant', userId: 'user',
    recipient: state.context.recipient, intent: 'Thank the recipient for their message.' })
  // A retry or a fallback asks again whether exactly the mails behind this draft are still open to AI.
  const { recheckSource } = state.generate.mock.calls[0]![0]
  state.open.mockResolvedValueOnce(false)
  await expect(recheckSource()).rejects.toMatchObject({ code: 'MAIL_COMPOSE_ACCESS_WITHDRAWN' })
  expect(new Set((state.open.mock.calls as unknown[][])[0]![1] as string[])).toEqual(new Set([mailId]))
  expect(result.body_text).toBe(body)
  expect(result.profile.formality).toBe('du')
  expect(result.formality_source).toBe('contact')
  expect(result.formality_resolution).toMatchObject({ formality: 'du', source: 'contact' })
  expect(state.native.mock.calls.some(([request]) => request.questions.address_form)).toBe(true)
  const bodyChecks = state.native.mock.calls.filter(([request]) => request.questions.address_form_consistency)
  expect(bodyChecks.length).toBeGreaterThan(0)
  expect(bodyChecks.every(([request]) => request.state.required_formality === 'du')).toBe(true)
  expect(result.saved).toBe(false)
  expect(result.sent).toBe(false)
})

it('8.9 S3 uses explicit owner du when contact and thread have no address evidence', async () => {
  const body = 'Hallo,\n\ndanke für deine Nachricht.'
  const latest = { speaker_text: 'Vielen Dank für die Nachricht.' }
  Object.assign(state.context, {
    recipient: 'sara.test_user+test890@gmail.com',
    me: { name: 'TEST-Absender', email: 'sara.test_user+test891@gmail.com' },
    counterpart: { name: 'TEST-Absender', email: 'sara.test_user+test890@gmail.com',
      knowledge: { contact: { status: 'available', receipts: [] }, companies: [] } },
    contact: { formality: 'unknown' }, confirmed_profile: null,
    signature: '', user_language: 'de', appointment_counterpart_text: '',
    reply_thread_state: { latest_message: latest, latest_own_message: null, latest_counterpart_message: latest },
    calendar_availability: { coverage_complete: true, slots: [] },
  })
  state.native.mockImplementation(async request => {
    const choices: Record<string, string> = { address_form: 'instruction_du',
      address_form_consistency: 'consistent', appointment_request: 'other', owner_requests_decline: 'other',
      appointment_integrity: 'consistent' }
    return { status: 'completed', trace_id: 'test-native', model: 'fixture',
      answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, {
        type: 'choice', choice: choices[key] ?? 'supported', confidence: 1,
      }])) }
  })
  state.generate.mockImplementation(async request => {
    if (request.runtime_context.metadata.call_purpose === 'intent_check') return verdict(true)
    const input = JSON.parse(request.messages[1].content[0].text)
    expect(input.voice_requirement.address_form_resolution).toMatchObject({ formality: 'du', source: 'instruction', before_writing: true })
    const response = draft('TEST 8.9 contact form', body)
    const output = JSON.parse(response.final_text)
    // A stale model metadata value must not replace the server-resolved contact form.
    output.profile.formality = 'Sie'
    return { ...response, final_text: JSON.stringify(output) }
  })
  const result = await previewMailCompose({ tenantId: 'tenant', userId: 'user',
    recipient: state.context.recipient, intent: 'Bitte antworte in Du-Form und bedanke dich.' })
  expect(result.body_text).toBe(body)
  expect(result.profile.formality).toBe('du')
  expect(result.formality_source).toBe('instruction')
  expect(result.formality_resolution).toMatchObject({ formality: 'du', source: 'instruction' })
  const resolution = state.native.mock.calls.find(([request]) => request.questions.address_form)?.[0]
  expect(resolution.state.current_owner_instruction).toBe('Bitte antworte in Du-Form und bedanke dich.')
  expect(resolution.questions.address_form.criteria).toHaveProperty('instruction_du')
  expect(resolution.questions.address_form.criteria).toHaveProperty('instruction_Sie')
  const bodyChecks = state.native.mock.calls.filter(([request]) => request.questions.address_form_consistency)
  expect(bodyChecks.length).toBeGreaterThan(0)
  expect(bodyChecks.every(([request]) => request.state.required_formality === 'du')).toBe(true)
  expect(result.saved).toBe(false)
  expect(result.sent).toBe(false)
})


it('8.9 S4 reports address mismatch and its resolved form and source', async () => {
  Object.assign(state.context, {
    counterpart: { name: 'TEST-Absender', email: 'recipient@example.com',
      knowledge: { contact: { status: 'available', receipts: [] }, companies: [] } },
    contact: { formality: 'Sie' }, confirmed_profile: null, signature: '', user_language: 'de',
    appointment_counterpart_text: '', calendar_availability: { coverage_complete: true, slots: [] },
  })
  state.native.mockImplementation(async request => {
    const choices: Record<string, string> = { address_form: 'default_Sie', address_form_consistency: 'mismatch',
      appointment_request: 'other', owner_requests_decline: 'other', appointment_integrity: 'consistent' }
    return { status: 'completed', trace_id: 'test-native', model: 'fixture',
      answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, {
        type: 'choice', choice: choices[key] ?? 'supported', confidence: 1,
      }])) }
  })
  state.generate.mockResolvedValue(draft('TEST 8.9', 'Hallo, danke für deine Nachricht.'))
  await expect(previewMailCompose({ tenantId: 'tenant', userId: 'user',
    recipient: 'recipient@example.com', intent: 'Thank the recipient.' })).rejects.toMatchObject({
    code: 'MAIL_COMPOSE_STYLE_REJECTED',
    details: { violations: expect.arrayContaining(['address_form_mismatch']), required_formality: 'Sie', source: 'contact' },
    message: expect.stringContaining('The owner can specify du or Sie.'),
  })
})
