import { beforeEach, describe, expect, it, vi } from 'vitest'

const { native, trace } = vi.hoisted(() => ({ native: vi.fn(), trace: vi.fn() }))
vi.mock('../../../../ai-runtime/gateway', () => ({ AIModelGateway: class { evaluateNativeIntent = native } }))
vi.mock('../../../../ai-runtime/traces/AICallTraceService', () => ({ AICallTraceService: class { record = trace } }))
vi.mock('../../../../config/database', () => ({ getDatabase: () => ({}) }))

import { assertNoJudgedMailDraftPlaceholder, judgeMailDraftText } from './validation'

const input = { tenantId: 'tenant', userId: 'owner', runId: 'run', outgoingAttachmentCount: 0, isReply: false }
const choice = (yes: boolean) => ({ type: 'choice', choice: yes ? 'yes' : 'no', confidence: 1 })

beforeEach(() => {
  native.mockReset()
  trace.mockReset()
})

describe('mail draft completeness', () => {
  it('uses the Jev placeholder verdict for the existing refusal', async () => {
    native.mockResolvedValue({ status: 'completed', model: 'jev-test',
      answers: { unfilled_placeholder: choice(true), missing_link: choice(true), missing_attachment: choice(false) } })
    const judgment = await judgeMailDraftText({ ...input, text: 'Rendez-vous [à préciser]. Voir le lien.' })

    expect(judgment).toEqual({ placeholder: true, missing: ['link'], judged: true })
    expect(() => assertNoJudgedMailDraftPlaceholder(judgment)).toThrow(expect.objectContaining({ code: 'MAIL_DRAFT_PLACEHOLDER' }))
    expect(native).toHaveBeenCalledTimes(1)
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({
      request_summary: { utility: 'mail_draft_check', question_count: 3 },
      response_summary: { judged: true, answers: { unfilled_placeholder: 'yes', missing_link: 'yes', missing_attachment: 'no' } },
    }))
  })

  it('keeps normalized URLs and asks about outgoing attachments but skips links for replies', async () => {
    native.mockResolvedValue({ status: 'completed', model: 'jev-test',
      answers: { unfilled_placeholder: choice(false), missing_attachment: choice(false) } })
    const text = 'Danke für deinen Anhang. [Dokument](https://example.com/book)'
    const judgment = await judgeMailDraftText({ ...input, text, isReply: true, outgoingAttachmentCount: 1 })

    expect(judgment).toEqual({ placeholder: false, missing: [], judged: true })
    const request = native.mock.calls[0][0]
    expect(request.state).toMatchObject({ text, urls: ['https://example.com/book'], outgoing_attachment_count: 1, is_reply: true })
    expect(Object.keys(request.questions)).toEqual(['unfilled_placeholder', 'missing_attachment'])
    expect(request.runtime_context).toMatchObject({
      tenant_id: input.tenantId, user_id: input.userId, run_id: input.runId,
      runtime_key: 'canonical_agent.tool_intent_normalizer', metadata: { utility: 'mail_draft_check' },
    })
  })

  it('records an unavailable verdict without rejecting the unchecked text', async () => {
    native.mockRejectedValue(new Error('Unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const judgment = await judgeMailDraftText({ ...input, text: 'Treffen am [Datum].' })
      expect(judgment).toEqual({ placeholder: false, missing: [], judged: false })
      expect(() => assertNoJudgedMailDraftPlaceholder(judgment)).not.toThrow()
      expect(trace).toHaveBeenCalledWith(expect.objectContaining({
        model: 'mail-draft-check-unavailable', status: 'error',
        request_summary: { utility: 'mail_draft_check', question_count: 3 },
        response_summary: { judged: false, answers: null, reason: 'provider_error' },
      }))
      expect(warn).toHaveBeenCalledWith('[mail draft check unavailable]', expect.objectContaining({ tenant_id: input.tenantId }))
    } finally { warn.mockRestore() }
  })
})
