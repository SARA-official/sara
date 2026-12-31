import { describe, expect, it, vi } from 'vitest'

import type { EvidenceResearchFindingInput } from '../../workplanner/EvidenceResearchStore'
import type { EvidenceResearchChildBinding } from '../../ai-employees/canonical/subprocess/contracts'
import {
  ProviderCallError,
  ProviderFailoverError,
} from '../../ai-runtime/gateway/ProviderClientDispatcher'
import { ModelEvidenceResearchAnswerSynthesizer } from './EvidenceResearchModelStages'
import { EvidenceResearchDateRangeError } from '../../workplanner/EvidenceResearchPlanBuilder'

const COMPLETE_MARKER = '<!-- SARA_EVIDENCE_SYNTHESIS_COMPLETE -->'
const SOURCE_REF = 'email_message:44444444-4444-4444-8444-444444444444'
const SECOND_SOURCE_REF = 'email_message:55555555-5555-4555-8555-555555555555'

function synthesisCompletion(answer: string) {
  return {
    provider: 'openai',
    content: `${answer}${COMPLETE_MARKER}`,
    toolCalls: [],
    stopReason: 'stop',
  }
}

function reviewCompletion(verdict: 'pass' | 'repair', issues: string[] = []) {
  return {
    provider: 'openai',
    content: '',
    toolCalls: [
      {
        name: 'submit_evidence_review',
        arguments: { verdict, issues },
      },
    ],
    stopReason: 'tool_calls',
  }
}

function evaluationCompletion(argumentsValue: unknown, stopReason = 'tool_calls') {
  return {
    provider: 'openai',
    content: '',
    stopReason,
    toolCalls: [
      {
        name: 'submit_evidence_evaluation',
        arguments: argumentsValue,
      },
    ],
  }
}

function evaluationInput() {
  return {
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorUserId: '22222222-2222-4222-8222-222222222222',
    researchRunId: '33333333-3333-4333-8333-333333333333',
    question: 'What is supported by the evidence?',
    findings: [
      {
        candidate_id: '44444444-4444-4444-8444-444444444444',
        finding_key: 'source-finding-1',
        finding_kind: 'fact' as const,
        summary_text: 'A supplied source-backed fact.',
        source_refs: [SOURCE_REF],
      },
    ],
    signal: new AbortController().signal,
  }
}

function synthesisInput(sourceRefs: string[] = [SOURCE_REF]) {
  return {
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorUserId: '22222222-2222-4222-8222-222222222222',
    researchRunId: '33333333-3333-4333-8333-333333333333',
    question: 'Was ist belegt?',
    interim: {
      user_language: 'de',
      reduction_chunks: [
        {
          claims: sourceRefs.map((sourceRef, index) => ({
            summary: `Belegte Aussage ${index + 1}.`,
            source_refs: [sourceRef],
            claim_status: 'supported',
          })),
        },
      ],
    },
    signal: new AbortController().signal,
  }
}

function synthesisHarness(input: {
  synthesis: ReturnType<typeof synthesisCompletion>[]
  reviews: ReturnType<typeof reviewCompletion>[]
}) {
  const synthesisChat = vi.fn()
  for (const completion of input.synthesis) synthesisChat.mockResolvedValueOnce(completion)
  const reviewChat = vi.fn()
  for (const completion of input.reviews) reviewChat.mockResolvedValueOnce(completion)
  const create = vi.fn().mockImplementation(({ workload }: { workload: string }) =>
    Promise.resolve({
      chatCompletionWithTools:
        workload === 'evidence_research.synthesis' ? synthesisChat : reviewChat,
    })
  )
  return {
    synthesizer: new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create } as never
    ),
    synthesisChat,
    reviewChat,
    create,
  }
}

function proposedAnswer(reviewChat: ReturnType<typeof vi.fn>, callIndex: number): string {
  const request = reviewChat.mock.calls[callIndex]![0] as {
    messages: Array<{ content: string }>
  }
  return JSON.parse(request.messages[0]!.content).proposed_answer as string
}

describe('Evidence Research synthesis diagnostics', () => {
  it('reports why a provider-success response had no deliverable text', async () => {
    const chatCompletionWithTools = vi.fn().mockResolvedValue({
      provider: 'openai',
      content: '',
      toolCalls: [],
      stopReason: 'length',
      usage: {
        prompt_tokens: 69_273,
        completion_tokens: 6_000,
        reasoning_tokens: 6_000,
        total_tokens: 75_273,
      },
    })
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      {
        create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never),
      }
    )

    await expect(
      synthesizer.synthesize({
        tenantId: '11111111-1111-4111-8111-111111111111',
        actorUserId: '22222222-2222-4222-8222-222222222222',
        researchRunId: '33333333-3333-4333-8333-333333333333',
        question: 'Was ist belegt?',
        interim: {
          user_language: 'de',
          reduction_chunks: [
            {
              claims: [
                {
                  summary: 'Eine belegte Aussage.',
                  source_refs: ['email_message:44444444-4444-4444-8444-444444444444'],
                  claim_status: 'supported',
                },
              ],
            },
          ],
        },
        signal: new AbortController().signal,
      })
    ).rejects.toThrow(
      /stop_reason=length, content_characters=0, prompt_tokens=69273, completion_tokens=6000, reasoning_tokens=6000/
    )
    expect(chatCompletionWithTools).toHaveBeenCalledTimes(4)
  })
})

describe('Evidence Research reviewed delivery identity', () => {
  it('forwards the private child binding to synthesis and review while preserving native calls', async () => {
    const childBinding = {
      schema: 'sara.evidence-research.child-binding.v1',
      tenant_id: '11111111-1111-4111-8111-111111111111',
      agent_id: '22222222-2222-4222-8222-222222222222',
      dispatch_id: '33333333-3333-4333-8333-333333333333',
      child_session_id: '44444444-4444-4444-8444-444444444444',
      child_run_id: '55555555-5555-4555-8555-555555555555',
      parent_session_id: '66666666-6666-4666-8666-666666666666',
      parent_run_id: '77777777-7777-4777-8777-777777777777',
      source_chat_turn_id: '88888888-8888-4888-8888-888888888888',
      requested_by_user_id: '99999999-9999-4999-8999-999999999999',
      capability_graph_snapshot_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
      data_scopes: ['email.read'],
      budget_reserved: { input_tokens: 100, output_tokens: 200, tool_calls: 1, cost_micros: 10 },
      deadline_at: '2026-10-06T05:00:00.000Z',
    } satisfies EvidenceResearchChildBinding
    const nativeHarness = synthesisHarness({
      synthesis: [synthesisCompletion('Belegt [S1].')],
      reviews: [reviewCompletion('pass')],
    })
    await nativeHarness.synthesizer.synthesize(synthesisInput())
    const nativeCreateCalls = nativeHarness.create.mock.calls as unknown as Array<
      [Record<string, unknown>]
    >
    expect(nativeCreateCalls).toHaveLength(2)
    expect(nativeCreateCalls[0]![0]).not.toHaveProperty('childBinding')
    expect(nativeCreateCalls[1]![0]).not.toHaveProperty('childBinding')

    const childHarness = synthesisHarness({
      synthesis: [synthesisCompletion('Belegt [S1].')],
      reviews: [reviewCompletion('pass')],
    })
    await childHarness.synthesizer.synthesize({ ...synthesisInput(), childBinding })
    const childCreateCalls = childHarness.create.mock.calls as unknown as Array<
      [Record<string, unknown>]
    >
    expect(childCreateCalls).toHaveLength(2)
    expect(childCreateCalls[0]![0]).toEqual(
      expect.objectContaining({
        workload: 'evidence_research.synthesis',
        actorUserId: '22222222-2222-4222-8222-222222222222',
        childBinding,
      })
    )
    expect(childCreateCalls[1]![0]).toEqual(
      expect.objectContaining({
        workload: 'evidence_research.review',
        actorUserId: '22222222-2222-4222-8222-222222222222',
        childBinding,
      })
    )
  })

  it('reviews and returns the exact bytes the existing handoff projection would deliver', async () => {
    const authored = ` \n\t# Überprüfung\r\n\r\nCafe\u0301 [S1]\r\n${'x'.repeat(24_500)}\u00a0 `
    const expected = authored.replace('[S1]', '[Source 1]').trim().slice(0, 24_000)
    const harness = synthesisHarness({
      synthesis: [synthesisCompletion(authored)],
      reviews: [reviewCompletion('pass')],
    })

    const result = await harness.synthesizer.synthesize(synthesisInput())
    const reviewed = proposedAnswer(harness.reviewChat, 0)

    expect(Buffer.from(reviewed, 'utf8')).toEqual(Buffer.from(expected, 'utf8'))
    expect(Buffer.from(result.answer, 'utf8')).toEqual(Buffer.from(reviewed, 'utf8'))
    expect(result.answer).toHaveLength(24_000)
    expect(harness.synthesisChat).toHaveBeenCalledTimes(1)
    expect(harness.reviewChat).toHaveBeenCalledTimes(1)
  })

  it('returns only evidence references whose citations survive the delivery boundary', async () => {
    const authored = `Belegt [S1].\n${'x'.repeat(24_050)}\nNicht geliefert [S2].`
    const harness = synthesisHarness({
      synthesis: [synthesisCompletion(authored)],
      reviews: [reviewCompletion('pass')],
    })

    const result = await harness.synthesizer.synthesize(
      synthesisInput([SOURCE_REF, SECOND_SOURCE_REF])
    )
    const reviewed = proposedAnswer(harness.reviewChat, 0)

    expect(result.answer).toBe(reviewed)
    expect(reviewed).toContain('[Source 1]')
    expect(reviewed).not.toContain('[Source 2]')
    expect(result.evidence_refs).toEqual([SOURCE_REF])
  })

  it('repairs a rejected answer and returns the byte-identical later answer after approval', async () => {
    const first = 'Erster Entwurf [S1].'
    const repaired = ` \n## Repariert\r\n\r\nCafe\u0301 bleibt unverändert [S1].\t `
    const expected = repaired.replace('[S1]', '[Source 1]').trim()
    const harness = synthesisHarness({
      synthesis: [synthesisCompletion(first), synthesisCompletion(repaired)],
      reviews: [
        reviewCompletion('repair', ['Die Antwort muss repariert werden.']),
        reviewCompletion('pass'),
      ],
    })

    const result = await harness.synthesizer.synthesize(synthesisInput())

    expect(proposedAnswer(harness.reviewChat, 0)).not.toBe(expected)
    expect(proposedAnswer(harness.reviewChat, 1)).toBe(expected)
    expect(Buffer.from(result.answer, 'utf8')).toEqual(
      Buffer.from(proposedAnswer(harness.reviewChat, 1), 'utf8')
    )
    expect(harness.synthesisChat).toHaveBeenCalledTimes(2)
    expect(harness.reviewChat).toHaveBeenCalledTimes(2)
  })

  it('delivers the byte-identical best answer with visible unresolved review after the fourth rejection', async () => {
    const harness = synthesisHarness({
      synthesis: Array.from({ length: 4 }, () => synthesisCompletion('Belegt [S1].')),
      reviews: Array.from({ length: 4 }, () =>
        reviewCompletion('repair', ['Die unabhängige Prüfung lehnt die Antwort ab.'])
      ),
    })

    const result = await harness.synthesizer.synthesize(synthesisInput())

    expect(Buffer.from(result.answer, 'utf8')).toEqual(
      Buffer.from(proposedAnswer(harness.reviewChat, 3), 'utf8')
    )
    expect(result.limitations).toContain(
      'The independent review did not clear this answer after 4 attempts and it is delivered unresolved: Die unabhängige Prüfung lehnt die Antwort ab.'
    )
    expect(harness.synthesisChat).toHaveBeenCalledTimes(4)
    expect(harness.reviewChat).toHaveBeenCalledTimes(4)
  })
})

describe('Created report artifact summary review', () => {
  it('passes the same artifact manifest to synthesis and review and delivers the exact reviewed summary', async () => {
    const reportDocument = {
      title: 'Chronological report', note_url: '/notes?note=report-note', pdf_url: '/dam?asset=report-pdf',
      entry_count: 400, source_ref_count: 401,
      source_review: { reviewed_thread_ids: Array.from({ length: 401 }, (_, index) => `thread-${index}`), unavailable_count: 1 },
    }
    const answer = `Summary with evidence [S1]. [Markdown](${reportDocument.note_url}) · [PDF](${reportDocument.pdf_url})`
    const harness = synthesisHarness({ synthesis: [synthesisCompletion(answer)], reviews: [reviewCompletion('pass')] })
    const input = synthesisInput()
    const result = await harness.synthesizer.synthesize({ ...input, interim: { ...input.interim, report_document: reportDocument } })
    const synthesisTask = JSON.parse(harness.synthesisChat.mock.calls[0]![0].messages[0].content)
    const reviewTask = JSON.parse(harness.reviewChat.mock.calls[0]![0].messages[0].content)
    expect(synthesisTask.report_document).toEqual(reportDocument)
    expect(reviewTask.report_document).toEqual(reportDocument)
    expect(synthesisTask.report_summary_task).toContain('concise SARA chat summary')
    expect(reviewTask.report_summary_task).toContain('both exact')
    expect(result.answer).toBe(reviewTask.proposed_answer)
    expect(result.answer).toContain(reportDocument.note_url)
    expect(result.answer).toContain(reportDocument.pdf_url)
  })
})

describe('Evidence evaluation citation identity', () => {
  it('carries subject and date from the cited finding onto the evaluated fact', async () => {
    // Measured 2026-08-06: 216 of 216 evaluated facts persisted metadata_json = {} while
    // their source candidates carried subjects, across every run since 2026-07-28. The
    // evaluator emitted only evaluated_by and supporting_finding_keys, the finding
    // allowlist admits neither, and evidenceCitationLabel fell back to "Source N".
    const chatCompletionWithTools = vi.fn().mockResolvedValue({
      provider: 'deepseek',
      content: '',
      stopReason: 'tool_calls',
      toolCalls: [
        {
          name: 'submit_evidence_evaluation',
          arguments: {
            findings: [
              {
                summary: 'The commission rate is stated as 3 % of net.',
                claim_status: 'supported',
                citation_keys: ['E1'],
              },
            ],
          },
        },
      ],
    })
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never) }
    )

    const evaluated = await synthesizer.evaluateEvidence({
      tenantId: '11111111-1111-4111-8111-111111111111',
      actorUserId: '22222222-2222-4222-8222-222222222222',
      researchRunId: '33333333-3333-4333-8333-333333333333',
      question: 'What commission was agreed?',
      findings: [
        {
          candidate_id: '44444444-4444-4444-8444-444444444444',
          finding_key: 'finding-a',
          finding_kind: 'fact',
          summary_text: 'Matching indexed email message.',
          source_refs: ['email_message:55555555-5555-4555-8555-555555555555'],
          metadata: {
            subject: 'Provision Abrechnung Mai',
            sent_at: '2026-05-06T09:12:00.000Z',
            participant_count: 3,
          },
        },
      ],
      signal: new AbortController().signal,
    })

    expect(evaluated).toHaveLength(1)
    expect(evaluated[0]!.metadata).toMatchObject({
      evaluated_by: 'llm',
      subject: 'Provision Abrechnung Mai',
      sent_at: '2026-05-06T09:12:00.000Z',
    })
  })
})

describe('Evidence evaluation contract', () => {
  it('accepts an explicitly empty findings array and preserves a complete summary', async () => {
    const emptyCompletion = evaluationCompletion({ findings: [] })
    const longSummary = 'A'.repeat(4_001)
    const completeFinding = evaluationCompletion({
      findings: [
        {
          summary: longSummary,
          claim_status: 'partially_supported',
          citation_keys: ['E1'],
        },
      ],
    })
    const chatCompletionWithTools = vi
      .fn()
      .mockResolvedValueOnce(emptyCompletion)
      .mockResolvedValueOnce(completeFinding)
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never) }
    )

    await expect(synthesizer.evaluateEvidence(evaluationInput())).resolves.toEqual([])
    const evaluated = await synthesizer.evaluateEvidence(evaluationInput())

    expect(evaluated).toHaveLength(1)
    expect(evaluated[0]!.summary_text).toBe(longSummary)
    expect(evaluated[0]!.claim_status).toBe('partially_supported')
    expect(evaluated[0]!.source_refs).toEqual([SOURCE_REF])
    expect(chatCompletionWithTools).toHaveBeenCalledTimes(2)
  })

  it.each([
    {
      label: 'missing findings',
      argumentsValue: {},
      reason: 'invalid findings contract',
    },
    {
      label: 'non-array findings',
      argumentsValue: { findings: null },
      reason: 'invalid findings contract',
    },
    {
      label: 'empty summary',
      argumentsValue: {
        findings: [{ summary: '  ', claim_status: 'supported', citation_keys: ['E1'] }],
      },
      reason: 'has no summary',
    },
    {
      label: 'unsupported status',
      argumentsValue: {
        findings: [{ summary: 'A finding.', claim_status: 'unknown', citation_keys: ['E1'] }],
      },
      reason: 'invalid claim status',
    },
    {
      label: 'undelivered evidence key',
      argumentsValue: {
        findings: [{ summary: 'A finding.', claim_status: 'supported', citation_keys: ['E2'] }],
      },
      reason: 'undelivered evidence key',
    },
    {
      label: 'a malformed later finding after a valid one',
      argumentsValue: {
        findings: [
          { summary: 'A valid first finding.', claim_status: 'supported', citation_keys: ['E1'] },
          { summary: '', claim_status: 'supported', citation_keys: ['E1'] },
        ],
      },
      reason: 'finding 2 has no summary',
    },
  ])(
    'fails visibly for $label instead of returning a partial or empty success',
    async ({ argumentsValue, reason }) => {
      const chatCompletionWithTools = vi
        .fn()
        .mockResolvedValue(evaluationCompletion(argumentsValue))
      const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
        { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
        { create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never) }
      )

      await expect(synthesizer.evaluateEvidence(evaluationInput())).rejects.toThrow(
        new RegExp(`Evidence evaluation failed after 4 model attempts:.*${reason}`)
      )
      expect(chatCompletionWithTools).toHaveBeenCalledTimes(4)
    }
  )

  it.each(['length', 'max_tokens'])(
    'treats provider stop reason %s as incomplete through the existing retry failure path',
    async (stopReason) => {
      const chatCompletionWithTools = vi.fn().mockResolvedValue(
        evaluationCompletion(
          {
            findings: [{ summary: 'A finding.', claim_status: 'supported', citation_keys: ['E1'] }],
          },
          stopReason
        )
      )
      const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
        { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
        { create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never) }
      )

      await expect(synthesizer.evaluateEvidence(evaluationInput())).rejects.toThrow(
        new RegExp(
          `Evidence evaluation failed after 4 model attempts: Evidence evaluation returned an incomplete response \\(provider=openai, stop_reason=${stopReason}`
        )
      )
      expect(chatCompletionWithTools).toHaveBeenCalledTimes(4)
    }
  )
})

describe('Evidence Research provider-chain ownership', () => {
  const planningInput = () => ({
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorUserId: '22222222-2222-4222-8222-222222222222',
    researchRunId: '33333333-3333-4333-8333-333333333333',
    request: { question: 'Which evidence answers this question?' },
    signal: new AbortController().signal,
  })

  it.each([
    new ProviderCallError('PROVIDER_HTTP_ERROR', 'Billing unavailable.', 402),
    new ProviderCallError('PROVIDER_RESPONSE_INVALID', 'Invalid provider response.'),
    new ProviderFailoverError(
      'primary',
      'fallback',
      new ProviderCallError('PROVIDER_HTTP_ERROR', 'Billing unavailable.', 402),
      new ProviderCallError('PROVIDER_HTTP_ERROR', 'Fallback unavailable.', 503)
    ),
  ])('does not restart the provider chain after terminal failure: %s', async (error) => {
    const completion = vi.fn().mockRejectedValue(error)
    const create = vi.fn().mockResolvedValue({ chatCompletionWithTools: completion })
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create } as never
    )
    await expect(synthesizer.planRequest(planningInput())).rejects.toBe(error)
    expect(completion).toHaveBeenCalledOnce()
    expect(create).toHaveBeenCalledOnce()
  })

  it('retains model contract repair after a delivered malformed planning answer', async () => {
    const completion = vi
      .fn()
      .mockResolvedValueOnce({ provider: 'openai', content: 'Missing contract.', toolCalls: [] })
      .mockResolvedValueOnce({
        provider: 'openai',
        content: '',
        toolCalls: [
          {
            name: 'submit_evidence_research_plan',
            arguments: { should_any_terms: ['evidence subject'] },
          },
        ],
      })
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create: vi.fn().mockResolvedValue({ chatCompletionWithTools: completion }) } as never
    )
    await expect(synthesizer.planRequest(planningInput())).resolves.toMatchObject({
      should_any_terms: ['evidence subject'],
    })
    expect(completion).toHaveBeenCalledTimes(2)
  })
})


describe('Evidence Research relative-date planning contract', () => {
  const input = () => ({
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorUserId: '22222222-2222-4222-8222-222222222222',
    researchRunId: '33333333-3333-4333-8333-333333333333',
    request: { question: 'Recherchiere LKV in den letzten 30 Tagen.' },
    signal: new AbortController().signal,
  })
  const contract = (extra: Record<string, unknown> = {}) => ({
    user_language: 'de', entities: [], must_all_terms: [], should_any_terms: ['LKV'],
    exclude_terms: [], direction: 'all', include_document_text: true,
    queue_extraction_if_missing: true, ...extra,
  })
  const completion = (argumentsValue: unknown) => ({
    provider: 'openai', content: '', stopReason: 'tool_calls',
    toolCalls: [{ name: 'submit_evidence_research_plan', arguments: argumentsValue }],
  })
  const synthesizer = (chatCompletionWithTools: ReturnType<typeof vi.fn>) =>
    new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create: vi.fn().mockResolvedValue({ chatCompletionWithTools }) } as never
    )

  it('supplies one canonical server clock and repairs placeholders within the existing model attempts', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-27T12:00:00Z'))
    try {
      const dateRange = { from: '2026-09-27T14:00:00+02:00', to: '2026-10-27T13:00:00+01:00' }
      const chat = vi.fn()
        .mockImplementationOnce(async () => {
          vi.setSystemTime(new Date('2026-10-27T12:00:05Z'))
          return completion(contract({ date_range: { from: '2025-XX-XX', to: '2025-XX-XX' } }))
        })
        .mockResolvedValueOnce(completion(contract({ date_range: dateRange })))
      await expect(synthesizer(chat).planRequest(input())).resolves.toMatchObject({ date_range: dateRange })
      expect(chat).toHaveBeenCalledTimes(2)
      for (const [request] of chat.mock.calls) {
        expect(request.systemPrompt).toContain('<instant_utc>2026-10-27T12:00:00.000Z</instant_utc>')
        expect(request.systemPrompt).toContain('<time_zone>Europe/Vienna</time_zone>')
        expect(request.systemPrompt).toContain('Resolve every relative time constraint')
      }
      expect(chat.mock.calls[1]![0].systemPrompt).toContain('previous plan had an invalid date range')
    } finally { vi.useRealTimers() }
  })

  it.each([
    { from: '2025-XX-XX', to: '2025-XX-XX' },
    { from: '2026-02-30' }, { from: null },
    { from: '2026-10-27', to: '2026-09-27' },
  ])('does not send an unresolved interval to discovery after exhausted repairs: %j', async dateRange => {
    const chat = vi.fn().mockResolvedValue(completion(contract({ date_range: dateRange })))
    await expect(synthesizer(chat).planRequest(input())).rejects.toBeInstanceOf(EvidenceResearchDateRangeError)
    expect(chat).toHaveBeenCalledTimes(4)
  })

  it('hands an ambiguous interval to the existing Ask path with the model-authored question', async () => {
    const question = 'Ab welchem Datum soll ich die Recherche beginnen?'
    const chat = vi.fn().mockResolvedValue(completion(contract({ date_range_question: question })))
    await expect(synthesizer(chat).planRequest(input())).rejects.toMatchObject({
      code: 'EVIDENCE_RESEARCH_DATE_RANGE_INVALID', question,
    })
    expect(chat).toHaveBeenCalledOnce()
  })

  it('retains an authoritative caller interval rather than the model’s different interval', async () => {
    const dateRange = { from: '2026-09-27T00:00:00+02:00', to: '2026-10-27T23:59:59+01:00' }
    const chat = vi.fn().mockResolvedValue(completion(contract({
      date_range: { from: '2025-XX-XX', to: '2025-XX-XX' },
    })))
    await expect(synthesizer(chat).planRequest({ ...input(), request: { ...input().request, date_range: dateRange } }))
      .resolves.toMatchObject({ date_range: dateRange })
  })
})

describe('Chronological report evidence evaluation', () => {
  const reportEntry = (date: string | null = '2023-06-01') => ({
    date, participants: ['A', 'B'], topics: ['Project'], activity: 'Reviewed the agreement.',
    service_type: 'Review', relevance: 'Project decision', classification: 'Supported activity',
  })

  it('retains separate events, all cited provenance and reader-owned completeness', async () => {
    const chatCompletionWithTools = vi.fn().mockResolvedValue(evaluationCompletion({
      findings: [reportEntry('2023-06-01'), reportEntry('2023-06-02')].map((report_entry) => ({
        summary: 'Reviewed the agreement.', citation_keys: ['E1', 'E2'], claim_status: 'supported', report_entry,
      })),
    }))
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never) }
    )
    const input = evaluationInput()
    const findings = [
      { ...input.findings[0]!, metadata: { thread_id: 'thread-one', message_id: 'message-one', source_read_complete: true, body_source: 'canonical_full' } },
      { ...input.findings[0]!, finding_key: 'source-two', source_refs: [SECOND_SOURCE_REF], metadata: { thread_id: 'thread-two', message_id: 'message-two', source_read_complete: false, read_limitation: 'Attachment text unavailable' } },
    ]
    const evaluated = await synthesizer.evaluateEvidence({ ...input, findings, reportFormat: 'chronological_activity' })
    expect(evaluated).toHaveLength(2)
    expect(evaluated[0]!.finding_key).not.toBe(evaluated[1]!.finding_key)
    for (const finding of evaluated) {
      expect(finding.source_refs).toEqual([SOURCE_REF, SECOND_SOURCE_REF])
      expect(finding.candidate_id).toBe(input.findings[0]!.candidate_id)
      expect(finding.metadata).toMatchObject({
        thread_ids: ['thread-one', 'thread-two'], message_ids: ['message-one', 'message-two'],
        source_read_complete: false, body_sources: ['canonical_full'],
        read_limitations: ['Attachment text unavailable'], supporting_finding_keys: ['source-finding-1', 'source-two'],
      })
    }
    const request = chatCompletionWithTools.mock.calls[0]![0]
    expect(JSON.parse(request.messages[0].content).report_task.format).toBe('chronological_activity')
  })

  it.each([
    { date: '2023-02-30' },
    { source_read_complete: true },
    { activity: '' },
  ])('rejects invalid or model-invented entry fields rather than empty success: %s', async (invalid) => {
    const chatCompletionWithTools = vi.fn().mockResolvedValue(evaluationCompletion({
      findings: [{ summary: 'Event.', citation_keys: ['E1'], claim_status: 'supported', report_entry: { ...reportEntry(), ...invalid } }],
    }))
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never) }
    )
    await expect(synthesizer.evaluateEvidence({ ...evaluationInput(), reportFormat: 'chronological_activity' }))
      .rejects.toThrow('invalid report entry')
    expect(chatCompletionWithTools).toHaveBeenCalledTimes(4)
  })
})


describe('Evidence evaluation typed CRM observations', () => {
  const sourceUrl = 'https://example.test/test-178'
  const sourceQuote = 'Dr. TEST 1.78 1530, MBA — TEST Firma, https://example.test.'
  const observation = {
    kind: 'person', first_name: 'TEST', last_name: '1.78 1530',
    title_before: 'Dr.', title_after: 'MBA', company_name: 'TEST Firma',
    source_ref: SOURCE_REF, source_url: sourceUrl, source_quote: sourceQuote,
  }

  it.each([undefined, 'chronological_activity'] as const)(
    'adds grounded observations within the single existing %s evaluation call', async (reportFormat) => {
      const reportEntry = reportFormat ? {
        date: null, participants: [], topics: [], activity: 'A sourced activity.',
        service_type: 'Unknown', relevance: 'Relevant', classification: 'Unknown',
      } : undefined
      const chatCompletionWithTools = vi.fn().mockResolvedValue(evaluationCompletion({
        findings: [{
          summary: 'A grounded finding.', claim_status: 'supported', citation_keys: ['E1'],
          crm_entities: [observation], ...(reportEntry ? { report_entry: reportEntry } : {}),
        }],
      }))
      const create = vi.fn().mockResolvedValue({ chatCompletionWithTools } as never)
      const bindContactFindings = vi.fn(async (_scope: unknown, findings: EvidenceResearchFindingInput[]) => findings)
      const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
        { listSynthesisFindings: vi.fn().mockResolvedValue([]) }, { create }, bindContactFindings
      )
      const input = evaluationInput()
      const evaluated = await synthesizer.evaluateEvidence({ ...input, reportFormat, findings: [{
        ...input.findings[0]!, summary_text: sourceQuote, metadata: { source_url: sourceUrl },
      }] })
      expect(evaluated[0]!.metadata).toEqual(expect.objectContaining({
        crm_entities: [observation],
        crm_observation_contract: 'sara.research-contact-observation.v1',
      }))
      expect(bindContactFindings).toHaveBeenCalledTimes(1)
      expect(create).toHaveBeenCalledTimes(1)
      expect(chatCompletionWithTools).toHaveBeenCalledTimes(1)
      const request = chatCompletionWithTools.mock.calls[0]![0]
      expect(request.requiredToolName).toBe('submit_evidence_evaluation')
      expect(request.tools).toHaveLength(1)
      expect(request.tools[0].inputSchema.properties.findings.items.properties.crm_entities.maxItems).toBe(16)
      expect(request.systemPrompt).toContain('source_quote')
      expect(JSON.stringify(request.tools)).not.toContain('source_version')
      expect(JSON.stringify(request.tools)).not.toContain('source_hash')
    }
  )

  it('does not retry the existing model if the optional native binder is unavailable', async () => {
    const chatCompletionWithTools = vi.fn().mockResolvedValue(evaluationCompletion({
      findings: [{ summary: 'Research survives.', claim_status: 'supported', citation_keys: ['E1'],
        crm_entities: [observation] }],
    }))
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never) },
      vi.fn().mockRejectedValue(new Error('Native read unavailable'))
    )
    const input = evaluationInput()
    const evaluated = await synthesizer.evaluateEvidence({ ...input, findings: [{
      ...input.findings[0]!, summary_text: sourceQuote, metadata: { source_url: sourceUrl },
    }] })
    expect(evaluated[0]!.summary_text).toBe('Research survives.')
    expect(evaluated[0]!.metadata?.crm_entities).toBeUndefined()
    expect(evaluated[0]!.metadata?.crm_observation_contract).toBeUndefined()
    expect(evaluated[0]!.metadata?.crm_entity_rejections).toEqual(['crm_entity_native_source_unavailable'])
    expect(chatCompletionWithTools).toHaveBeenCalledTimes(1)
  })

  it.each([
    { value: [{ ...observation, phone: '+43 invented' }], reason: 'crm_entity_field_not_in_quote' },
    { value: [{ ...observation, source_ref: SECOND_SOURCE_REF }], reason: 'crm_entity_source_not_cited' },
    { value: 'invalid optional array', reason: 'crm_entities_invalid_shape' },
  ])('keeps supported research and never repairs malformed optional CRM ($reason)', async ({ value, reason }) => {
    const chatCompletionWithTools = vi.fn().mockResolvedValue(evaluationCompletion({
      findings: [{
        summary: 'An existing valid finding.', claim_status: 'supported', citation_keys: ['E1'],
        crm_entities: value,
      }],
    }))
    const synthesizer = new ModelEvidenceResearchAnswerSynthesizer(
      { listSynthesisFindings: vi.fn().mockResolvedValue([]) },
      { create: vi.fn().mockResolvedValue({ chatCompletionWithTools } as never) }
    )
    const input = evaluationInput()
    const evaluated = await synthesizer.evaluateEvidence({ ...input, findings: [{
      ...input.findings[0]!, summary_text: sourceQuote, metadata: { source_url: sourceUrl },
    }] })
    expect(evaluated).toHaveLength(1)
    expect(evaluated[0]!.summary_text).toBe('An existing valid finding.')
    expect(evaluated[0]!.metadata?.crm_entities).toBeUndefined()
    expect(evaluated[0]!.metadata?.crm_observation_contract).toBeUndefined()
    expect(evaluated[0]!.metadata?.crm_entity_rejections).toEqual([reason])
    expect(chatCompletionWithTools).toHaveBeenCalledTimes(1)
  })
})
