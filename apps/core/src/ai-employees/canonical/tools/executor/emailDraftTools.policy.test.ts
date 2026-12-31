import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ assessment: vi.fn(), gate: vi.fn(), execute: vi.fn(), bindings: vi.fn(), get: vi.fn(), patch: vi.fn(), replyThread: vi.fn(), openDraft: vi.fn(), info: vi.fn() }))
vi.mock('../../../../services/EmailMessageAssessmentRead', () => ({ readCurrentMailAssessments: state.assessment }))
vi.mock('../../../../services/TenantAccessService', () => ({ tenantAccessService: {} }))
vi.mock('../../../../services/outbound/delivery/OutboundHardGateSettingService', () => ({ evaluateOutboundGateForSender: state.gate }))
vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: state.execute } }))
vi.mock('../../../../services/ProactivePolicy', async original => ({
  ...(await original<typeof import('../../../../services/ProactivePolicy')>()),
  readProactiveOperationBindings: state.bindings, proactiveOperationRefusal: async () => null,
}))
vi.mock('../../../../services/outbound/drafts/OutboundDraftService', () => ({
  DraftError: class extends Error { constructor(readonly code: string, readonly statusCode: number, message: string) { super(message) } },
  outboundDraftService: { get: state.get, patch: state.patch },
}))
vi.mock('../../../../services/ProactiveResponsibility', () => ({ readBackgroundReplyThread: state.replyThread, findOpenBackgroundThreadDraft: state.openDraft }))
vi.mock('../../../../toolbroker/writes/SaraInfoCapability', () => ({ executeSaraInfoCapability: state.info }))
vi.mock('../../sources/mail-compose/compose', () => ({ previewMailCompose: vi.fn(async (input: { intent: string; subject?: string }) => ({
  subject: input.subject, body_text: input.intent, recipient: 'test@example.com', workload: 'mail.compose', model: 'fixture', provider: 'fixture', prompt_id: 'fixture', trace_id: 'fixture', formality_source: 'proposal', thread_grounding: { reference_warnings: [], intent_corrections: [] },
  evidence: { examples: [], sample_scope: 'owner_across_recipients' },
})) }))
vi.mock('../../sources/mail-compose/validation', async original => ({
  ...(await original<typeof import('../../sources/mail-compose/validation')>()),
  judgeMailDraftText: vi.fn(),
}))
vi.mock('./principalMailExposure', () => ({ principalMailRefusal: async () => null, recordPrincipalMailRead: vi.fn() }))
vi.mock('./shared', async () => ({ ...(await import('./errors')), isChatThreadTenantVisible: async () => false, MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE: 'mail unavailable' }))
import { evaluateOutboundGate } from '../../../../services/outbound/delivery/OutboundHardGate'
import { DraftError } from '../../../../services/outbound/drafts/OutboundDraftService'
import { previewMailCompose } from '../../sources/mail-compose/compose'
import { judgeMailDraftText } from '../../sources/mail-compose/validation'
import { emailDraftRequestId, executeCanonicalAgentEmailDraftTool } from './emailDraftTools'
import type { CanonicalAgentExecutorContext } from './shared'
const ACCOUNT = '44444444-4444-4444-8444-444444444444'
const input: CanonicalAgentExecutorContext['input'] = { tenantId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', agentId: '33333333-3333-4333-8333-333333333333', toolName: 'email_draft_create', payload: {}, runtime: { sessionId: 'session', runId: 'run', stepId: 'step', toolCallId: 'provider-call' } }
const payload = { body_text: 'Bitte um Rückmeldung.', subject: 'Abnahme', to_addrs: [{ email: 'test@example.com' }] }
function ctx(overrides: Partial<typeof input> = {}, data: Record<string, unknown> = payload): CanonicalAgentExecutorContext {
  return { input: { ...input, ...overrides }, db: {} as CanonicalAgentExecutorContext['db'], parsed: { data } }
}

function ownerChatReply(data: Record<string, unknown> = payload, reads: unknown[] = []) {
  const context = ctx({ runtime: { ...input.runtime!, readSurface: 'chat', chatTurnId: ACCOUNT } },
    { ...data, mode: 'preview', reply_message_id: ACCOUNT })
  const query = {
    innerJoin: () => query, select: () => query, where: () => query, whereRef: () => query,
    executeTakeFirst: async () => ({ role: 'user', content: 'Beantworte bitte alle sechs Fragen in der Mail.' }),
    execute: async () => reads.map(read => ({ tool_result: JSON.stringify(read) })),
  }
  context.db = { selectFrom: () => query } as unknown as CanonicalAgentExecutorContext['db']
  return context
}

beforeEach(() => {
  state.gate.mockReset().mockResolvedValue({ allowed: true })
  vi.mocked(judgeMailDraftText).mockReset().mockResolvedValue({ placeholder: false, missing: [], judged: true })
})

describe('9.8 living mail draft boundary', () => {
  beforeEach(() => {
    state.assessment.mockReset().mockResolvedValue(new Map())
    state.bindings.mockReset().mockResolvedValue([])
    state.get.mockReset()
    state.patch.mockReset()
    state.replyThread.mockReset().mockResolvedValue('55555555-5555-4555-8555-555555555555')
    state.openDraft.mockReset().mockResolvedValue(undefined)
    state.info.mockReset().mockResolvedValue(JSON.stringify({ outcome: 'executed', id: 'info' }))
    state.execute.mockReset()
    vi.mocked(previewMailCompose).mockClear()
  })
  it.each(['preview', 'draft'])('denies assessed unimportant/no-decision background %s before composing or saving', async mode => {
    state.bindings.mockResolvedValue([{ userId: input.userId, settings: {} }])
    state.assessment.mockResolvedValue(new Map([[`email_message:${ACCOUNT}`, { status: 'complete', important: false,
      urgent: false, needs_decision: false, reason: 'Kaltakquise' }]]))
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx({}, { ...payload, mode, reply_message_id: ACCOUNT })))!)
    expect(observed).toMatchObject({ error_code: 'POLICY_DENIED', detected: { reason: 'proactive_mail_assessed_no_reply' },
      runtime_retryable: false, planner_retryable: false })
    expect(state.assessment).toHaveBeenCalledWith(expect.anything(), input.tenantId, input.userId, [`email_message:${ACCOUNT}`])
    expect(previewMailCompose).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
  })
  it.each([
    { status: 'complete', important: false, needs_decision: true },
    { status: 'complete', important: true, needs_decision: false },
    { status: 'pending', important: null, needs_decision: null },
    { status: 'unavailable', important: null, needs_decision: null },
  ])('keeps background replies allowed for assessment %j', async assessment => {
    state.bindings.mockResolvedValue([{ userId: input.userId, settings: {} }])
    state.assessment.mockResolvedValue(new Map([[`email_message:${ACCOUNT}`, assessment]]))
    const query: any = { select: () => query, where: () => query, executeTakeFirst: async () => ({ id: ACCOUNT, source_account_id: ACCOUNT, thread_id: ACCOUNT }) }
    const context = ctx({}, { ...payload, mode: 'preview', source_account_id: ACCOUNT, reply_message_id: ACCOUNT })
    context.db = { selectFrom: () => query } as any
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
    expect(observed.state).toBe('preview')
    expect(previewMailCompose).toHaveBeenCalledOnce()
  })
  it('keeps an explicit Chat reply outside the background assessment gate', async () => {
    const query: any = { select: () => query, where: () => query, executeTakeFirst: async () => ({ id: ACCOUNT, source_account_id: ACCOUNT, thread_id: ACCOUNT }) }
    const context = ctx({ runtime: { ...input.runtime!, readSurface: 'chat' } }, { ...payload, mode: 'preview', source_account_id: ACCOUNT, reply_message_id: ACCOUNT })
    context.db = { selectFrom: () => query } as any
    state.execute.mockResolvedValue({ status: 'success', execution: { status: 'success' }, data: [{ type: 'email.draft.create.result', state: 'created', draft_id: ACCOUNT, provider_draft: { id: 'TEST-provider-draft' } }] })
    expect(JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!).state).toBe('created')
    expect(state.assessment).not.toHaveBeenCalled()
  })
  it('refuses disabled B before composing or persisting', async () => {
    state.bindings.mockResolvedValue([{ userId: input.userId, settings: { prepare_mail_drafts: false } }])
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
    expect(observed.error_code).toBe('POLICY_DENIED')
    expect(observed.message).toBe('Mail draft preparation is disabled in your Proactive settings. Use user_info_send to explain what needs a reply and why.')
    expect(observed.recovery.tool_name).toBe('user_info_send')
    expect(previewMailCompose).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
  })
  it.each([{}, { prepare_mail_drafts: true }])('keeps draft creation enabled for legacy/on settings %j', async settings => {
    state.bindings.mockResolvedValue([{ userId: input.userId, settings }])
    state.execute.mockResolvedValue({ status: 'success', execution: { status: 'success' }, action_log_id: 'audit',
      data: [{ type: 'email.draft.create.result', state: 'created', draft_id: ACCOUNT,
        provider_draft: { id: 'provider-draft', provider: 'google', account_id: ACCOUNT, account_email: 'test@example.com' } }] })
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
    expect(observed).toMatchObject({ state: 'created', draft_id: ACCOUNT, sent: false })
    expect(state.execute).toHaveBeenCalledOnce()
  })
  it('saves the full six-question Holzbaum fixture from Chat in one draft call', async () => {
    const body = [
      'Danke für deine sechs Fragen zur Zusammenfassung.',
      '1. Wir starten mit der Bestandsaufnahme.',
      '2. Ich schicke dir anschließend die Prioritätenliste.',
      '3. Punkt 3 liefert die Tracking-Infrastruktur mit Google Tag Manager und Lead-Attribution (PDF, Seite 1). Eine fertige Kampagne entsteht dabei nicht.',
      '4. Wir stimmen die Zielgruppen gemeinsam ab.',
      '5. Die nächsten Schritte gehen wir beim nächsten Termin durch.',
      '6. Punkt 6 liefert die Keyword-Recherche für Google Ads (PDF, Seite 2). Die Kampagne ist ein eigener Schritt.',
    ].join('\n\n')
    const context = ownerChatReply({ ...payload, body_text: body }, [
      { mail_writing_context: { recipient: 'test@example.com', instruction: 'Keep it brief.', instruction_origin: 'stored' } },
      { result: { read_adapter_meta: { query_shape: 'email.message_detail' }, records: [
        { ref: 'email_message:sample', subject: 'TEST Sent sample', direction: 'outbound', to_addrs: payload.to_addrs,
          segments: [{ kind: 'own_text', author: { role: 'me' }, confidence: 'high', quoted: false, text: 'My message' }] },
      ] } },
    ])
    const threadId = '55555555-5555-4555-8555-555555555555'
    state.execute.mockImplementation(async ({ raw_intent }) => ({ status: 'success', execution: { status: 'success' },
      data: [{ type: 'email.draft.create.result', state: 'created', draft_id: ACCOUNT, provider_draft: { id: 'TEST-provider-draft' },
        draft_snapshot: { id: ACCOUNT, version: 1, subject: raw_intent.payload.subject, body_text: raw_intent.payload.body_text,
          body_html: raw_intent.payload.body_html, bcc_addrs: [], attachments: [], to_addrs: payload.to_addrs, cc_addrs: [],
          reply_message_id: ACCOUNT, thread_id: threadId, source_account_id: ACCOUNT } }] }))

    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)

    expect(observed).toMatchObject({ state: 'created', saved: true, sent: false, authoring_source: 'chat',
      send_requires_owner_click: true, style_source: { kind: 'exact_recipient_sent', style_samples: 1, instruction_origin: 'stored' },
      mail_compose: { draft_id: ACCOUNT, draft_version: 1, thread_id: threadId, body_text: body } })
    expect(state.execute).toHaveBeenCalledOnce()
    expect(state.execute.mock.calls[0][0].raw_intent).toMatchObject({ intent: 'email.draft.create', payload: { body_text: body } })
    expect(state.replyThread).toHaveBeenCalledOnce()
    expect(judgeMailDraftText).toHaveBeenCalledOnce()
    expect(judgeMailDraftText).toHaveBeenCalledWith(expect.objectContaining({ placeholderOnly: true }))
    expect(previewMailCompose).not.toHaveBeenCalled()
  })
  it.each(['[Tag]', '[Uhrzeit]', '[Name]'])('rejects the judged placeholder %s in the finished Chat body', async slot => {
    vi.mocked(judgeMailDraftText).mockResolvedValue({ placeholder: true, missing: [], judged: true })
    const context = ownerChatReply({ ...payload, body_text: `Treffen am ${slot}.` })
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
    expect(observed.detected.composition_error_code).toBe('MAIL_DRAFT_PLACEHOLDER')
    expect(judgeMailDraftText).toHaveBeenCalledWith(expect.objectContaining({ text: `Abnahme\n\nTreffen am ${slot}.`, placeholderOnly: true }))
    expect(previewMailCompose).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
  })
  it('updates the same open draft instead of creating a parallel one', async () => {
    const id = '66666666-6666-4666-8666-666666666666'
    state.openDraft.mockResolvedValue({ id })
    state.get.mockResolvedValue({ id, version: 2 })
    state.patch.mockResolvedValue({ id, version: 3 })
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx({}, { ...payload, reply_message_id: ACCOUNT })))!)
    expect(observed).toMatchObject({ state: 'updated', draft_id: id, draft_version: 3, sent: false })
    expect(state.patch).toHaveBeenCalledWith({ tenantId: input.tenantId, userId: input.userId }, id,
      expect.objectContaining({ expected_version: 2, subject: payload.subject, body_text: payload.body_text }))
    expect(state.execute).not.toHaveBeenCalled()
  })
  it.each(['existing thread draft', 'create lock collision'])(
    'saves a complete Chat revision in place via %s',
    async (discoveredAt) => {
      const threadId = '55555555-5555-4555-8555-555555555555'
      const id = '66666666-6666-4666-8666-666666666666'
      const before = {
        id, version: 1, subject: payload.subject,
        body_text: 'Punkt 3: Das Tracking steht. Punkt 6: Die Keywords sind recherchiert.',
        body_html: null, bcc_addrs: [], attachments: [],
        to_addrs: payload.to_addrs, cc_addrs: [],
        reply_message_id: ACCOUNT, thread_id: threadId, source_account_id: ACCOUNT,
      }
      const creation = ownerChatReply({ ...payload, body_text: before.body_text })
      state.execute.mockResolvedValueOnce({
        status: 'success', execution: { status: 'success' },
        data: [{ type: 'email.draft.create.result', state: 'created', draft_id: id,
          draft_snapshot: before, provider_draft: { id: 'TEST-provider-draft' } }],
      })
      const first = JSON.parse((await executeCanonicalAgentEmailDraftTool(creation))!)
      expect(first).toMatchObject({ state: 'created', draft_id: id, draft_version: 1 })

      const body = 'Punkt 6: Keywords recherchiert. Punkt 3: Tracking steht.'
      const revision = ownerChatReply({ body_text: body })
      revision.input.runtime = { ...creation.input.runtime!, runId: 'revision-run', stepId: 'revision-step' }
      if (discoveredAt === 'existing thread draft') {
        state.openDraft.mockResolvedValueOnce({ id })
      } else {
        state.execute.mockResolvedValueOnce({
          status: 'success', execution: { status: 'success' },
          data: [{ type: 'email.draft.create.result', state: 'refused',
            error: { code: 'PROACTIVE_THREAD_DRAFT_EXISTS', existing_draft_id: id, thread_id: threadId } }],
        })
      }
      state.get.mockResolvedValueOnce(before)
      state.patch.mockResolvedValueOnce({ ...before, version: 2, body_text: body, body_html: `<p>${body}</p>` })
      const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(revision))!)
      expect(observed).toMatchObject({
        state: 'updated', draft_id: id, draft_version: 2, saved: true, sent: false, authoring_source: 'chat',
        mail_compose: { draft_id: id, draft_version: 2, thread_id: threadId, subject: before.subject, body_text: body },
      })
      expect(state.patch).toHaveBeenCalledOnce()
      expect(state.patch).toHaveBeenCalledWith({ tenantId: input.tenantId, userId: input.userId }, id, {
        request_id: emailDraftRequestId(revision.input), expected_version: 1, body_text: body, body_html: `<p>${body}</p>`,
      })
      expect(state.execute).toHaveBeenCalledTimes(discoveredAt === 'existing thread draft' ? 1 : 2)
      expect(previewMailCompose).not.toHaveBeenCalled()
    }
  )
  it('preserves a human edit and sends a decision Info through the existing capability', async () => {
    const id = '66666666-6666-4666-8666-666666666666'
    state.bindings.mockResolvedValue([{ userId: input.userId, settings: {} }])
    state.openDraft.mockResolvedValue({ id })
    state.get.mockResolvedValue({ id, version: 2 })
    state.patch.mockRejectedValue(new DraftError('SARA_DRAFT_HUMAN_EDITED', 409, 'Human edit'))
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx({}, { ...payload, reply_message_id: ACCOUNT })))!)
    expect(observed).toMatchObject({ outcome: 'executed_no_effect', draft_id: id, reason: 'SARA_DRAFT_HUMAN_EDITED', info_result: { outcome: 'executed' } })
    expect(state.info).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ toolName: 'user_info_send' }),
      parsed: { data: expect.objectContaining({ needs_decision: true, source_ref: 'email_thread:55555555-5555-4555-8555-555555555555' }) } }))
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('refuses a draft with no SARA creator evidence in Chat', async () => {
    state.openDraft.mockResolvedValue({ id: ACCOUNT })
    state.get.mockResolvedValue({ id: ACCOUNT, version: 1 })
    state.patch.mockRejectedValue(new DraftError('SARA_DRAFT_NOT_OWNED', 403, 'SARA may only revise a draft she created.'))
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ownerChatReply()))!)
    expect(observed).toMatchObject({ error_code: 'POLICY_DENIED', detected: { reason: 'SARA_DRAFT_NOT_OWNED' } })
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('keeps a proposal preview as text only until the owner accepts it', async () => {
    // An explicit own account keeps this fixture fully local; no save or mailbox transport is called.
    const query: any = { select: () => query, where: () => query, executeTakeFirst: async () => ({ id: ACCOUNT, source_account_id: ACCOUNT, thread_id: ACCOUNT }) }
    const db = { selectFrom: () => query }
    const context = ctx({ runtime: { ...input.runtime!, readSurface: 'task' } }, { ...payload, mode: 'preview', source_account_id: ACCOUNT })
    context.db = db as any
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
    expect(observed).toMatchObject({ state: 'preview', saved: false, sent: false })
    expect(state.execute).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
  })
})

describe('10.72 options belong to the saved draft version, never to preview receipts', () => {
  beforeEach(() => {
    state.assessment.mockReset().mockResolvedValue(new Map())
    state.bindings.mockReset().mockResolvedValue([])
    state.get.mockReset(); state.patch.mockReset(); state.execute.mockReset()
    state.replyThread.mockReset().mockResolvedValue('55555555-5555-4555-8555-555555555555')
    state.openDraft.mockReset().mockResolvedValue(undefined)
    vi.mocked(previewMailCompose).mockClear()
  })
  it.each([{ background: true, mode: 'full' }, { background: false, mode: 'reasons' }])(
    'requests $mode in the same compose call and stores once after the canonical create result', async ({ background, mode }) => {
      state.bindings.mockResolvedValue(background ? [{ userId: input.userId, settings: {} }] : [])
      state.openDraft.mockResolvedValue(undefined)
      const source = { subject: payload.subject, body_text: payload.body_text, recipient: 'test@example.com',
        workload: 'mail.compose', model: 'fixture', provider: 'fixture', prompt_id: 'test1072', trace_id: ACCOUNT,
        evidence: { examples: [], sample_scope: 'owner_across_recipients' },
        formality_source: 'proposal', thread_grounding: { reference_warnings: [], intent_corrections: [] }, alternatives: background ? [{ label: 'Absage', subject: 'Absage', body_text: 'Leider nicht.' }] : [],
        rejection_reasons: ['Zu förmlich'], compose_trace_id: ACCOUNT,
        stage_timings_ms: { context_ms: 5, resolver_ms: 1, writing_ms: 10, checking_ms: 2, rewriting_ms: 0, total_ms: 18 } }
      vi.mocked(previewMailCompose).mockResolvedValueOnce(source as any)
      const draft = { id: ACCOUNT, version: 1, subject: source.subject, body_text: source.body_text,
        body_html: null, bcc_addrs: [], attachments: [], to_addrs: payload.to_addrs, cc_addrs: [],
        reply_message_id: null, thread_id: null, source_account_id: ACCOUNT }
      const order: string[] = [], queries: string[] = []
      state.execute.mockImplementationOnce(async () => {
        order.push('draft_committed')
        return { status: 'success', execution: { status: 'success' }, data: [{ type: 'email.draft.create.result',
          state: 'created', draft_id: ACCOUNT, draft_snapshot: draft,
          provider_draft: { provider: 'google', id: 'provider-test', account_id: ACCOUNT, account_email: 'test@example.com' } }] }
      })
      const executor = { transformQuery: (q: unknown) => q, compileQuery: (q: unknown) => q,
        executeQuery: async (q: unknown) => { order.push('options_insert'); queries.push(JSON.stringify(q)); return { rows: [{ id: ACCOUNT }] } } }
      const context = ctx({ runtime: { ...input.runtime!, readSurface: 'task' } }, { ...payload, mode: 'draft' })
      context.db = { getExecutor: () => executor } as any
      const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
      expect(previewMailCompose).toHaveBeenLastCalledWith(expect.objectContaining({ options: mode }))
      expect(order).toEqual(['draft_committed', 'options_insert'])
      expect(observed.decision_options_storage).toEqual({ state: 'stored', option_set_id: ACCOUNT })
      expect(observed.stage_timings_ms).toEqual(source.stage_timings_ms)
      expect(observed.compose_trace_id).toBe(ACCOUNT)
      expect(queries).toHaveLength(1)
      expect(queries[0]).toContain('decision_option_set')
      expect(queries[0]).toContain('target_version')
      expect(queries[0]).not.toContain('result_snapshot')
    }
  )
  it('requests no options for preview and never inserts an option set', async () => {
    state.bindings.mockResolvedValue([])
    state.openDraft.mockResolvedValue(undefined)
    const query: any = { select: () => query, where: () => query, executeTakeFirst: async () => ({ id: ACCOUNT, source_account_id: ACCOUNT, thread_id: ACCOUNT }) }
    const getExecutor = vi.fn()
    const context = ctx({ runtime: { ...input.runtime!, readSurface: 'task' } }, { ...payload, mode: 'preview', source_account_id: ACCOUNT })
    context.db = { selectFrom: () => query, getExecutor } as any
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
    expect(observed.state).toBe('preview')
    expect(previewMailCompose).toHaveBeenLastCalledWith(expect.objectContaining({ options: 'none' }))
    expect(getExecutor).not.toHaveBeenCalled()
  })
})


describe('8.34 preview uses the canonical sender gate', () => {
  const own = 'sara.test_user+97@gmail.com'
  it.each([
    { name: 'foreign to', to: 'test834-block@example.invalid', cc: [], hardOff: false, allowed: false },
    { name: 'foreign cc', to: own, cc: [{ email: 'test834-block@example.invalid' }], hardOff: false, allowed: false },
    { name: 'own plus', to: own, cc: [], hardOff: false, allowed: true },
    { name: 'hard off', to: own, cc: [], hardOff: true, allowed: false },
  ])('$name retains the preview without saving or sending', async ({ to, cc, hardOff, allowed }) => {
    state.execute.mockReset()
    state.gate.mockImplementation(async (_db, scope) => evaluateOutboundGate({
      mode: 'own_addresses_only', hardOff, recipients: scope.recipients, ownAddresses: ['sara.test_user@gmail.com'],
    }))
    const query: any = { select: () => query, where: () => query, executeTakeFirst: async () => ({ id: ACCOUNT }) }
    const context = ctx({ runtime: { ...input.runtime!, readSurface: 'task' } }, { ...payload, mode: 'preview', source_account_id: ACCOUNT, to_addrs: [{ email: to }], cc_addrs: cc })
    context.db = { selectFrom: () => query } as any
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
    expect(state.gate).toHaveBeenCalledWith(context.db, {
      tenantId: input.tenantId, userId: input.userId, recipients: { to: [{ email: to }], cc },
    })
    expect(observed).toMatchObject({ state: 'preview', saved: false, sent: false,
      mail_compose: { send_available: allowed, body_text: payload.body_text, subject: payload.subject } })
    if (allowed) expect(observed.mail_compose).not.toHaveProperty('send_unavailable_reason')
    else expect(observed.mail_compose.send_unavailable_reason).toBe(hardOff
      ? 'Gesperrt: Der Umgebungsschalter schaltet ausgehende Mails aus.'
      : 'Gesperrt: Empfänger test834-block@example.invalid ist keine deiner eigenen Adressen.')
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('fails closed on unreadable gate state and retains the German explanation', async () => {
    state.gate.mockResolvedValue({ allowed: false, reason_code: 'state_unreadable', offending: [] })
    const query: any = { select: () => query, where: () => query, executeTakeFirst: async () => ({ id: ACCOUNT }) }
    const context = ctx({ runtime: { ...input.runtime!, readSurface: 'task' } }, { ...payload, mode: 'preview', source_account_id: ACCOUNT })
    context.db = { selectFrom: () => query } as any
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
    expect(observed.mail_compose).toMatchObject({ send_available: false,
      send_unavailable_reason: 'Gesperrt: Die Versandeinstellung oder eigenen Postfächer konnten nicht gelesen werden.' })
  })
})

describe('TEST 8.39 SARA text-to-HTML draft boundary', () => {
  beforeEach(() => {
    state.bindings.mockReset().mockResolvedValue([])
    state.openDraft.mockReset().mockResolvedValue(undefined)
    state.assessment.mockReset().mockResolvedValue(new Map())
    state.execute.mockReset(); state.get.mockReset(); state.patch.mockReset()
  })
  const cases = [
    { text: 'TEST 8.39 body\nNext\n\nParagraph', html: '<p>TEST 8.39 body<br>Next</p><p>Paragraph</p>' },
    { text: 'TEST 8.39 <3 & Grüße € 😀', html: '<p>TEST 8.39 &lt;3 &amp; Grüße € 😀</p>' },
    { text: 'TEST 8.39 prepared, not sent.', html: '<p>TEST 8.39 prepared, not sent.</p>' },
  ]
  it.each(cases)('persists code-generated HTML and keeps the saved signature/card/version aligned ($text)', async ({ text, html }) => {
    const composed = { subject: 'TEST 8.39', body_text: text, workload: 'mail.compose', provider: 'fixture', model: 'fixture',
      prompt_id: 'fixture', trace_id: ACCOUNT, formality_source: 'proposal', alternatives: [], rejection_reasons: [],
      evidence: { examples: [], sample_scope: 'owner_across_recipients' },
      thread_grounding: { reference_warnings: [], intent_corrections: [] } }
    vi.mocked(previewMailCompose).mockResolvedValueOnce(composed as any)
    const savedHtml = html + '<!--sara-signature:start--><p>TEST Sig G</p><!--sara-signature:end-->'
    const saved = { id: ACCOUNT, version: 1, subject: composed.subject, body_text: text + '\n\nTEST Sig G',
      body_html: savedHtml, bcc_addrs: [], attachments: [], to_addrs: [{ email: 'owner+test839@example.test' }],
      cc_addrs: [], reply_message_id: null, thread_id: null, source_account_id: ACCOUNT }
    state.execute.mockResolvedValueOnce({ status: 'success', execution: { status: 'success' }, data: [{ type: 'email.draft.create.result',
      state: 'created', draft_id: ACCOUNT, draft_snapshot: saved,
      provider_draft: { provider: 'google', id: 'TEST-provider-draft', account_id: ACCOUNT, account_email: 'owner@example.test' } }] })
    const statements: unknown[] = []
    const executor = { transformQuery: (q: unknown) => q, compileQuery: (q: unknown) => q,
      executeQuery: async (q: unknown) => { statements.push(q); return { rows: [{ id: ACCOUNT }] } } }
    const context = ctx({}, { ...payload, mode: 'draft', subject: composed.subject, body_text: text, source_account_id: ACCOUNT })
    context.db = { getExecutor: () => executor } as any
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
    expect(state.execute).toHaveBeenCalledTimes(1)
    expect(state.execute.mock.calls[0][0].raw_intent).toMatchObject({ intent: 'email.draft.create',
      payload: { body_text: text, body_html: html } })
    expect(observed).toMatchObject({ sent: false, mail_compose: { draft_id: ACCOUNT, draft_version: 1,
      body_text: saved.body_text, send_available: false } })
    expect(observed.decision_options_storage.state).toBe('stored')
    expect(JSON.stringify(statements)).toContain(savedHtml)
    expect(state.execute.mock.calls.some(([call]) => call.raw_intent.intent === 'email.send')).toBe(false)
  })
  it.each(['preview', 'draft', undefined])('saves an owner Chat draft despite model mode %s', async mode => {
    state.execute.mockResolvedValue({ status: 'success', execution: { status: 'success' }, data: [{
      type: 'email.draft.create.result', state: 'created', draft_id: ACCOUNT,
      provider_draft: { id: 'TEST-provider-draft' },
    }] })
    const context = ctx({ runtime: { ...input.runtime!, readSurface: 'chat' } }, { ...payload, mode })
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(context))!)
    expect(observed).toMatchObject({ state: 'created', saved: true, sent: false, draft_id: ACCOUNT })
    expect(state.execute).toHaveBeenCalledOnce()
    expect(state.execute.mock.calls[0][0].raw_intent.intent).toBe('email.draft.create')
  })

  it('returns the same saved composer card when revising an existing SARA reply draft', async () => {
    const saved = { id: ACCOUNT, version: 3, subject: payload.subject, body_text: payload.body_text,
      body_html: '<p>Bitte um Rückmeldung.</p>', to_addrs: payload.to_addrs, cc_addrs: [], bcc_addrs: [],
      attachments: [], reply_message_id: ACCOUNT, thread_id: ACCOUNT, source_account_id: ACCOUNT }
    state.openDraft.mockResolvedValue({ id: ACCOUNT })
    state.get.mockResolvedValue({ ...saved, version: 2 })
    state.patch.mockResolvedValue(saved)
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx({}, { ...payload, reply_message_id: ACCOUNT })))!)
    expect(observed).toMatchObject({ state: 'updated', saved: true, sent: false, draft_id: ACCOUNT,
      mail_compose: { draft_id: ACCOUNT, draft_version: 3, body_text: payload.body_text, reply_message_id: ACCOUNT } })
    expect(state.execute).not.toHaveBeenCalled()
  })

})
