import { describe, expect, it, vi } from 'vitest'
import type { GenerateInput } from '../../ai-runtime/gateway/types'
import {
  OpportunityQueryPlanningService,
  OpportunitySemanticReviewService,
} from './OpportunitySemanticReviewService'

const readWorkspaceSettings = vi.hoisted(() =>
  vi.fn(async () => ({
    fallbackModel: 'qwen3.8-flash',
    auxiliaryFallbackModel: 'qwen3.8-max',
  }))
)
vi.mock('../TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: {
    forDatabase: () => ({ resolveAIRuntimeSettings: readWorkspaceSettings }),
  },
}))

function database(rows: Array<Record<string, unknown>>) {
  const chain: Record<string, any> = {}
  chain.leftJoin = vi.fn(() => chain)
  chain.select = vi.fn(() => chain)
  chain.where = vi.fn(() => chain)
  chain.execute = vi.fn(async () => rows)
  return { selectFrom: vi.fn(() => chain), chain }
}

describe('OpportunitySemanticReviewService', () => {
  it('reviews exact bounded source excerpts and ignores invented model refs', async () => {
    const db = database([
      {
        id: '11111111-1111-4111-8111-111111111111',
        subject: 'Website implementation request',
        from_email_norm: 'buyer@example.test',
        from_name: 'Buyer',
        received_at: new Date('2026-07-09T10:00:00.000Z'),
        sent_at: null,
        snippet: null,
        body_clean_text: 'Can your team implement our new customer portal this quarter?',
        body_text: null,
        no_ai_usage: false,
      },
    ])
    const gateway = {
      generate: vi.fn(async (_input: GenerateInput) => ({
        final_text: JSON.stringify({
          reviews: [
            {
              ref: 'email_message:11111111-1111-4111-8111-111111111111',
              classification: 'paid_project_request',
              response_expected: true,
              commercial_value: 'potentially_large',
              confidence: 0.9,
              reason: 'The sender asks the recipient to implement a customer portal.',
            },
            {
              ref: 'email_message:invented',
              classification: 'paid_project_request',
              response_expected: true,
              commercial_value: 'commercial',
              confidence: 0.9,
              reason: 'Invented ref.',
            },
          ],
        }),
      })),
    }
    const service = new OpportunitySemanticReviewService(db as any, gateway as any)

    const result = await service.review({
      tenantId: 'tenant',
      mailboxOwnerUserId: '55555555-5555-4555-8555-555555555555',
      researchGoal: 'Find unanswered paid implementation requests.',
      candidates: [
        {
          ref: 'email_message:11111111-1111-4111-8111-111111111111',
          message_id: '11111111-1111-4111-8111-111111111111',
        },
      ],
    })

    expect(result.reviews.size).toBe(1)
    expect(result.reviews.get('email_message:11111111-1111-4111-8111-111111111111')).toMatchObject({
      classification: 'paid_project_request',
      commercial_value: 'potentially_large',
      confidence_kind: 'model_score_uncalibrated',
    })
    expect(result.coverage).toMatchObject({
      requested_count: 1,
      source_found_count: 1,
      reviewed_count: 1,
      complete: true,
    })
    expect(JSON.stringify(gateway.generate.mock.calls[0]?.[0])).toContain(
      'Can your team implement our new customer portal'
    )
    expect(gateway.generate.mock.calls[0]?.[0]?.runtime_context?.trace_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
  })

  it('keeps policy-blocked sources out of model input and reports missing coverage', async () => {
    const db = database([
      {
        id: '22222222-2222-4222-8222-222222222222',
        subject: 'Private',
        from_email_norm: 'private@example.test',
        from_name: 'Private',
        received_at: new Date(),
        sent_at: null,
        snippet: 'Blocked source',
        body_clean_text: 'Blocked source body',
        body_text: null,
        no_ai_usage: true,
      },
    ])
    const gateway = { generate: vi.fn() }
    const service = new OpportunitySemanticReviewService(db as any, gateway as any)

    const result = await service.review({
      tenantId: 'tenant',
      mailboxOwnerUserId: '55555555-5555-4555-8555-555555555555',
      researchGoal: 'Find opportunities.',
      candidates: [
        {
          ref: 'email_message:22222222-2222-4222-8222-222222222222',
          message_id: '22222222-2222-4222-8222-222222222222',
        },
      ],
    })

    expect(gateway.generate).not.toHaveBeenCalled()
    expect(result.coverage).toMatchObject({
      requested_count: 1,
      source_found_count: 0,
      reviewed_count: 0,
      missing_source_count: 1,
      complete: false,
    })
  })

  it('retries one invalid JSON/schema response with a bounded repair instruction', async () => {
    const ref = 'email_message:33333333-3333-4333-8333-333333333333'
    const gateway = {
      generate: vi
        .fn()
        .mockResolvedValueOnce({ final_text: '{invalid' })
        .mockResolvedValueOnce({
          final_text: JSON.stringify({
            reviews: [
              {
                ref,
                classification: 'non_project_message',
                response_expected: false,
                commercial_value: 'none',
                confidence: 0.95,
                reason: 'This is a routine provider invoice.',
              },
            ],
          }),
        }),
    }
    const service = new OpportunitySemanticReviewService(undefined, gateway as any, {
      load: async () => [
        {
          ref,
          message_id: '33333333-3333-4333-8333-333333333333',
          subject: 'Invoice for hosting',
          from_email: 'billing@example.test',
          from_name: 'Provider Billing',
          received_at: '2026-07-11T10:00:00.000Z',
          content_excerpt: 'Your automatic invoice for the hosting subscription is ready.',
        },
      ],
    })

    const result = await service.review({
      tenantId: 'tenant',
      mailboxOwnerUserId: '55555555-5555-4555-8555-555555555555',
      researchGoal: 'Find paid implementation requests.',
      candidates: [
        {
          ref,
          message_id: '33333333-3333-4333-8333-333333333333',
        },
      ],
    })

    expect(gateway.generate).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(gateway.generate.mock.calls[1]?.[0])).toContain(
      'failed JSON/schema validation'
    )
    expect(result.coverage).toMatchObject({ complete: true, failed_batch_count: 0 })
    expect(result.reviews.get(ref)?.classification).toBe('non_project_message')
  })
})

describe('opportunity attribution', () => {
  const ref = 'email_message:44444444-4444-4444-8444-444444444444'

  function reviewDatabase() {
    return database([
      {
        id: '44444444-4444-4444-8444-444444444444',
        subject: 'Portal build',
        from_email_norm: 'buyer@example.test',
        from_name: 'Buyer',
        received_at: new Date('2026-07-12T10:00:00.000Z'),
        sent_at: null,
        snippet: null,
        body_clean_text: 'Can you build our portal?',
        body_text: null,
        no_ai_usage: false,
      },
    ])
  }

  function reviewGateway() {
    return {
      generate: vi.fn(async (_input: GenerateInput) => ({
        final_text: JSON.stringify({
          reviews: [
            {
              ref,
              classification: 'paid_project_request',
              response_expected: true,
              commercial_value: 'commercial',
              confidence: 0.9,
              reason: 'Asks for a build.',
            },
          ],
        }),
      })),
    }
  }

  it('carries the research run as job_id so a verdict can be joined to the model that produced it', async () => {
    const gateway = reviewGateway()
    const service = new OpportunitySemanticReviewService(reviewDatabase() as any, gateway as any)

    await service.review({
      tenantId: 'tenant',
      mailboxOwnerUserId: '55555555-5555-4555-8555-555555555555',
      researchGoal: 'Find paid implementation requests.',
      researchRunId: 'run_abc',
      candidates: [{ ref, message_id: '44444444-4444-4444-8444-444444444444' }],
    })

    // The dispatcher reads job_id from metadata and nowhere else; without it the attribution
    // join silently returns nothing and a recorded failover cannot be traced to its run.
    expect(gateway.generate.mock.calls[0]?.[0].runtime_context.metadata).toMatchObject({
      job_id: 'run_abc',
    })
    expect(gateway.generate.mock.calls[0]?.[0].fallback_model).toBe('qwen3.8-flash')
    expect(readWorkspaceSettings).toHaveBeenCalledWith('tenant')
  })

  it('omits job_id rather than inventing one when there is no run', async () => {
    const gateway = reviewGateway()
    const service = new OpportunitySemanticReviewService(reviewDatabase() as any, gateway as any)

    await service.review({
      tenantId: 'tenant',
      mailboxOwnerUserId: '55555555-5555-4555-8555-555555555555',
      researchGoal: 'Find paid implementation requests.',
      candidates: [{ ref, message_id: '44444444-4444-4444-8444-444444444444' }],
    })

    const context = gateway.generate.mock.calls[0]?.[0].runtime_context
    expect(context?.metadata?.job_id).toBeUndefined()
  })
})

describe('OpportunityQueryPlanningService attribution', () => {
  function planningGateway() {
    return {
      generate: vi.fn(async (_input: GenerateInput) => ({
        final_text: JSON.stringify({ query_terms: ['portal build', 'implementation request'] }),
      })),
    }
  }

  it('carries the research run as job_id and always states a trace id', async () => {
    const gateway = planningGateway()
    const service = new OpportunityQueryPlanningService(gateway as any)

    await service.plan({
      tenantId: 'tenant',
      researchGoal: 'Find paid implementation requests.',
      researchRunId: 'run_xyz',
    })

    const context = gateway.generate.mock.calls[0]?.[0].runtime_context
    expect(context.metadata).toMatchObject({ job_id: 'run_xyz' })
    expect(gateway.generate.mock.calls[0]?.[0].fallback_model).toBe('qwen3.8-flash')
    expect(readWorkspaceSettings).toHaveBeenCalledWith('tenant')
    // Without a trace id the dispatcher falls back to the attempt id as the logical request id,
    // so planning attempts could not be correlated with the run at all.
    expect(typeof context.trace_id).toBe('string')
    expect(context.trace_id).not.toBe('')
  })
})

// Review of #1292: the semantic review sends body excerpts to a model, so its source read is
// owner-scoped on its own, not only through the candidate ids it was handed.
describe('OpportunitySemanticReviewService mailbox scope', () => {
  const OWNER = '55555555-5555-4555-8555-555555555555'
  const candidates = [
    {
      ref: 'email_message:44444444-4444-4444-8444-444444444444',
      message_id: '44444444-4444-4444-8444-444444444444',
    },
  ]

  it("reads source excerpts only out of the owner's mail", async () => {
    const db = database([])
    const service = new OpportunitySemanticReviewService(db as any, { generate: vi.fn() } as any)
    await service.review({
      tenantId: 'tenant',
      mailboxOwnerUserId: OWNER,
      researchGoal: 'Find paid implementation requests.',
      candidates,
    })
    expect(db.chain.where).toHaveBeenCalledWith('em.user_id', '=', OWNER)
  })

  it.each([undefined, '', 'not-a-user'])(
    'refuses before reading any source for mailboxOwnerUserId=%s',
    async (owner) => {
      const db = database([])
      const loader = { load: vi.fn(async () => []) }
      for (const service of [
        new OpportunitySemanticReviewService(db as any, { generate: vi.fn() } as any),
        new OpportunitySemanticReviewService(db as any, { generate: vi.fn() } as any, loader),
      ]) {
        await expect(
          service.review({
            tenantId: 'tenant',
            mailboxOwnerUserId: owner as any,
            researchGoal: 'Find paid implementation requests.',
            candidates,
          })
        ).rejects.toMatchObject({ name: 'EmailMailboxScopeError' })
      }
      expect(db.selectFrom).not.toHaveBeenCalled()
      expect(loader.load).not.toHaveBeenCalled()
    }
  )
})
