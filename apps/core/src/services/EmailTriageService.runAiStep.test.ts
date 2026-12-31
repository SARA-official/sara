import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EmailTriageService } from './EmailTriageService'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { aiModelRuntimeResolver } from './AIModelRuntimeResolver'

/**
 * (email-inbound): an ENABLED AI step with NO model configured must be a
 * deterministic fallback (fallback_reason 'no_model_configured'), not a runtime failure.
 * 441 rows starved in ai_processing_state='failed' on dev-preview (2026-08-14 drain burst)
 * because the executor treated the config-absence error like a genuine model error.
 *
 * Only the transport boundary is faked (persistentAIWorkloadResolver / model resolver);
 * the service under test is the real module.
 */

const message = {
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  id: 'msg-1',
  subject: 'Project update',
  snippet: 'Please review',
  body_text: 'Action: send draft',
  from_addr: { email: 'sender@example.com' },
  to_addrs: [{ email: 'user@example.com' }],
  cc_addrs: [],
  received_at: new Date(),
  sent_at: null,
}

const deterministic = {
  sender_known: true,
  spam_score: 5,
  keyword_score: 20,
  attachment_score: 0,
  urgent_score: 20,
  important_score: 30,
  triage_score: 35,
  route: 'needs_ai' as const,
  reasons: [],
  sender_policy: { action: null, scope: null, selector: null, source: null, reason: null },
  lexical_signals: [],
}

describe('EmailTriageService.runAiStep fallback classification', () => {
  let service: EmailTriageService

  beforeEach(() => {
    // The db handle is never reached in these paths; a throwing proxy proves it.
    service = new EmailTriageService(
      new Proxy(
        {},
        {
          get: () => {
            throw new Error('db must not be touched')
          },
        }
      ) as any
    )
    vi.spyOn(aiModelRuntimeResolver, 'getStandardModel').mockResolvedValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function settingsWith(overrides: Record<string, unknown>) {
    return { ...service.getDefaultSettings(), enabled: true, ai_step_enabled: true, ...overrides }
  }

  it('asks for reply evidence in the existing full-body summary call without enabling M7', async () => {
    vi.spyOn(persistentAIWorkloadResolver, 'resolve').mockRejectedValue(new Error('offline'))
    const settings = settingsWith({ ai_model_mode: 'workspace_default', ai_model: '' })
    const result = await service.runAiStep({
      message, deterministic, settings, summary: null, action_items: [], summaryRequested: true,
    })
    expect(result.m7).toBeUndefined()
    expect(result.trace?.user_prompt).toContain(message.body_text)
    expect(result.trace?.system_prompt).toContain('reply_obligation')
    expect(result.trace?.system_prompt).toContain('required|resolved|unassessed')
  })

  it('classifies enabled-but-no-model-configured as deterministic fallback no_model_configured', async () => {
    const resolveSpy = vi
      .spyOn(persistentAIWorkloadResolver, 'resolve')
      .mockRejectedValue(
        new Error('No AI model configured. Set the model in Settings > Integrations.')
      )

    const result = await service.runAiStep({
      message,
      deterministic,
      settings: settingsWith({ ai_model_mode: 'workspace_default', ai_model: '' }) as any,
      summary: 'summary',
      action_items: [],
    })

    expect(result.trace?.fallback_used).toBe(true)
    expect(result.trace?.fallback_reason).toBe('no_model_configured')
    // The raw config-absence message stays visible in reasoning for transparency.
    expect(result.reasoning).toContain('No AI model configured')
    expect(resolveSpy).toHaveBeenCalledTimes(1)
  })

  it('classifies the resolver-variant message ("standard model") the same way', async () => {
    vi.spyOn(persistentAIWorkloadResolver, 'resolve').mockRejectedValue(
      new Error('No AI model configured. Set the standard model in Settings > Integrations.')
    )

    const result = await service.runAiStep({
      message,
      deterministic,
      settings: settingsWith({ ai_model_mode: 'workspace_default', ai_model: '' }) as any,
      summary: 'summary',
      action_items: [],
    })

    expect(result.trace?.fallback_used).toBe(true)
    expect(result.trace?.fallback_reason).toBe('no_model_configured')
  })

  it('keeps genuine runtime errors as non-deterministic fallback (raw reason preserved)', async () => {
    vi.spyOn(persistentAIWorkloadResolver, 'resolve').mockRejectedValue(
      new Error('429 rate limited by provider')
    )

    const result = await service.runAiStep({
      message,
      deterministic,
      settings: settingsWith({ ai_model_mode: 'custom', ai_model: 'gpt-4o-mini' }) as any,
      summary: 'summary',
      action_items: [],
    })

    expect(result.trace?.fallback_used).toBe(true)
    expect(result.trace?.fallback_reason).toBe('429 rate limited by provider')
    expect(result.trace?.fallback_reason).not.toBe('no_model_configured')
  })

  it('keeps ai_step_disabled as the fallback reason when the step is disabled', async () => {
    const resolveSpy = vi.spyOn(persistentAIWorkloadResolver, 'resolve')

    const result = await service.runAiStep({
      message,
      deterministic,
      settings: settingsWith({ ai_step_enabled: false, ai_model_mode: 'workspace_default' }) as any,
      summary: 'summary',
      action_items: [],
    })

    expect(result.trace?.fallback_used).toBe(true)
    expect(result.trace?.fallback_reason).toBe('ai_step_disabled')
    expect(resolveSpy).not.toHaveBeenCalled()
  })
})
