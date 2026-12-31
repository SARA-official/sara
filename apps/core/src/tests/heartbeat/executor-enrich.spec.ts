import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockDbRef = vi.hoisted(() => ({ current: undefined as any }))
let mockStore: any
let mockQualificationBuilder: any
let mockUpdateBuilder: any
const mockReleaseEnrichLease = vi.fn()

vi.mock('../../config/database', () => ({
  getDatabase: () => mockDbRef.current,
}))

vi.mock('../../services/email-index/EmailIndexReleaseExecution', () => ({
  emailIndexExecutionAllowed: vi.fn(async () => true),
}))

vi.mock('../../services/EmailReplyJudgmentService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/EmailReplyJudgmentService')>(),
  EmailReplyJudgmentService: class {
    recordObserved = vi.fn(async () => undefined)
  },
}))

vi.mock('../../heartbeat/config', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    createHeartbeatConfig: () => ({
      retryScheduleSeconds: [0, 30, 120],
      maxAttempts: 5,
    }),
  }
})

vi.mock('../../heartbeat/pipelineRunStore', () => ({
  createPipelineRunStore: () => mockStore,
}))

vi.mock('../../heartbeat/lease', () => ({
  releaseEnrichLease: (...args: any[]) => mockReleaseEnrichLease(...args),
}))

vi.mock('../../services/EmailTriageService', () => ({
  emailTriageService: {
    getEffectiveSettings: vi.fn(async () => ({
      enabled: true,
      ai_step_enabled: true,
      ai_model: '',
      spam_threshold: 85,
      urgent_threshold: 75,
      important_threshold: 70,
      feed_limit: 50,
    })),
    evaluateMessage: vi.fn(async () => ({
      sender_known: true,
      spam_score: 5,
      keyword_score: 20,
      attachment_score: 0,
      urgent_score: 20,
      important_score: 30,
      triage_score: 35,
      route: 'needs_ai',
      reasons: [],
    })),
    runAiStep: vi.fn(async () => ({
      urgent_score: 30,
      important_score: 45,
      category: 'support',
      intent: 'follow_up',
      suggested_owner_hat: null,
      suggested_next_action: 'reply',
      confidence: 0.7,
      reasoning: 'Mock triage step B',
      model: '',
      generated_at: new Date().toISOString(),
    })),
  },
}))

vi.mock('../../services/EmailSenderPolicyService', () => ({
  emailSenderPolicyService: {
    resolvePolicyForSender: vi.fn(async () => ({
      sender_email_norm: 'sender@example.com',
      action: null,
      reason: null,
      source: null,
      policy_id: null,
    })),
    resolveSenderEmail: vi.fn(async () => 'sender@example.com'),
    createSuggestionFromClassification: vi.fn(async () => undefined),
  },
}))

import { executeEmailEnrich } from '../../heartbeat/executors/emailEnrichExecutor'

describe('Enrich executor', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    const selectBuilder: any = {
      selectAll: vi.fn(() => selectBuilder),
      select: vi.fn(() => selectBuilder),
      where: vi.fn(() => selectBuilder),
      executeTakeFirst: vi.fn(async () => ({
        id: 'msg-1',
        message_kind: 'received',
        ai_allowed: true,
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        subject: 'Project update',
        snippet: 'Please review TODO items',
        body_text: 'Action: send draft\nNext step: review budget',
        from_addr: { email: 'sender@example.com' },
        to_addrs: [{ email: 'user@example.com' }],
        cc_addrs: [],
        flags: {},
        received_at: new Date(),
        sent_at: null,
        thread_id: null,
        source_provider: 'imap',
      })),
    }

    const updateBuilder: any = {
      set: vi.fn(() => updateBuilder),
      where: vi.fn(() => updateBuilder),
      execute: vi.fn(async () => []),
    }
    mockUpdateBuilder = updateBuilder

    // The executor reads the latest email_qualification row for the bulk-band gate;
    // no row means no band, which keeps the message eligible.
    mockQualificationBuilder = {
      select: vi.fn(() => mockQualificationBuilder),
      where: vi.fn(() => mockQualificationBuilder),
      orderBy: vi.fn(() => mockQualificationBuilder),
      limit: vi.fn(() => mockQualificationBuilder),
      executeTakeFirst: vi.fn(async () => undefined),
    }

    mockDbRef.current = {
      selectFrom: vi.fn((table: string) =>
        table === 'email_qualification' ? mockQualificationBuilder : selectBuilder
      ),
      updateTable: vi.fn(() => updateBuilder),
    }

    mockStore = {
      claimEnrich: vi.fn(async () => ({
        claimed: true,
        reason: 'new',
        run_id: 'run-1',
        attempt: 1,
      })),
      markSuccess: vi.fn(async () => true),
      markError: vi.fn(async () => true),
    }
  })

  it('processes enrich success path', async () => {
    const result = await executeEmailEnrich({
      data: {
        tenant_id: 'tenant-1',
        item_id: 'msg-1',
        worker_id: 'worker-1',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(true)
    expect(result.summary).toBeTruthy()
    expect(result.action_items.length).toBeGreaterThan(0)
    expect(mockStore.claimEnrich).toHaveBeenCalledTimes(1)
    expect(mockStore.markSuccess).toHaveBeenCalledTimes(1)
    expect(mockReleaseEnrichLease).toHaveBeenCalledTimes(1)
  })

  it('finishes bulk mail enrichment and feed as skipped with a bulk_band reason and no model call', async () => {
    mockQualificationBuilder.executeTakeFirst = vi.fn(async () => ({
      mailbox_context_json: { bulk_band: 'bulk', bulk_signals: ['list_unsubscribe'] },
    }))

    const result = await executeEmailEnrich({
      data: {
        tenant_id: 'tenant-1',
        item_id: 'msg-1',
        worker_id: 'worker-1',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(true)
    expect(mockStore.markSuccess).toHaveBeenCalledTimes(1)
    expect(mockUpdateBuilder.set).toHaveBeenCalledWith(
      expect.objectContaining({ ai_processing_state: 'skipped', feed_state: 'skipped' })
    )
    const flags = mockUpdateBuilder.set.mock.calls[0][0].flags.toOperationNode()
    expect(JSON.stringify(flags)).toContain('bulk_band')
    expect(mockUpdateBuilder.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-1')
    expect(mockUpdateBuilder.where).toHaveBeenCalledWith('id', '=', 'msg-1')
    const { emailTriageService } = await import('../../services/EmailTriageService')
    expect(emailTriageService.runAiStep).not.toHaveBeenCalled()
    expect(mockReleaseEnrichLease).toHaveBeenCalledTimes(1)
  })

  // An ENABLED AI step with NO model configured is a configuration
  // state, not a runtime failure — it must complete deterministically like
  // ai_step_disabled, with its own fallback_reason 'no_model_configured'.
  it('completes deterministically when the AI step is enabled but no model is configured', async () => {
    const { emailTriageService } = await import('../../services/EmailTriageService')
    ;(emailTriageService.runAiStep as any).mockResolvedValueOnce({
      urgent_score: 20,
      important_score: 30,
      category: 'general',
      intent: 'triage',
      suggested_owner_hat: null,
      suggested_next_action: 'none',
      confidence: 0.4,
      reasoning:
        'Fallback AI step: No AI model configured. Set the model in Settings > Integrations.',
      model: '',
      generated_at: new Date().toISOString(),
      trace: {
        system_prompt: '',
        user_prompt: '',
        rendered_at: new Date().toISOString(),
        raw_output: '',
        parsed_output: null,
        fallback_used: true,
        fallback_reason: 'no_model_configured',
        db_write_targets: [],
      },
    })

    const result = await executeEmailEnrich({
      data: {
        tenant_id: 'tenant-1',
        item_id: 'msg-1',
        worker_id: 'worker-1',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(true)
    expect(mockStore.markSuccess).toHaveBeenCalledTimes(1)
    expect(mockStore.markError).not.toHaveBeenCalled()
    expect(mockUpdateBuilder.set).toHaveBeenCalledWith(
      expect.objectContaining({ ai_processing_state: 'completed', ai_error: null })
    )
    expect(mockReleaseEnrichLease).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      'msg-1',
      'worker-1',
      true
    )
  })

  it('still fails when a configured model errors at runtime (genuine STEP_B_FALLBACK)', async () => {
    const { emailTriageService } = await import('../../services/EmailTriageService')
    ;(emailTriageService.runAiStep as any).mockResolvedValueOnce({
      urgent_score: 20,
      important_score: 30,
      category: 'general',
      intent: 'triage',
      suggested_owner_hat: null,
      suggested_next_action: 'none',
      confidence: 0.4,
      reasoning: 'Fallback AI step: 429 rate limited by provider',
      model: 'gpt-4o-mini',
      generated_at: new Date().toISOString(),
      trace: {
        system_prompt: '',
        user_prompt: '',
        rendered_at: new Date().toISOString(),
        raw_output: '',
        parsed_output: null,
        fallback_used: true,
        fallback_reason: '429 rate limited by provider',
        db_write_targets: [],
      },
    })

    const result = await executeEmailEnrich({
      data: {
        tenant_id: 'tenant-1',
        item_id: 'msg-1',
        worker_id: 'worker-1',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(false)
    expect(mockStore.markSuccess).not.toHaveBeenCalled()
    expect(mockStore.markError).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ code: 'STEP_B_FALLBACK' }),
      expect.anything()
    )
    expect(mockUpdateBuilder.set).toHaveBeenCalledWith(
      expect.objectContaining({ ai_processing_state: 'failed' })
    )
  })
})
