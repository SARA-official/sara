import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  const service = {
    list: vi.fn(),
    decide: vi.fn(),
    revoke: vi.fn(),
    addEvidence: vi.fn(),
    revokeEvidence: vi.fn(),
  }

  return {
    service,
    construct: vi.fn(),
  }
})

vi.mock('../../../../services/DeliveryAcceptanceService', () => ({
  DeliveryAcceptanceService: vi.fn(function (this: unknown, db: unknown) {
    state.construct(db)
    return state.service
  }),
}))

import { OperationError } from '../../../../utils/errors'
import { executeCanonicalAgentCompanyAcceptanceTool } from './companyAcceptanceTools'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const AGENT_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const COMPANY_ID = '44444444-4444-4444-8444-444444444444'
const SUBJECT_ID = '55555555-5555-4555-8555-555555555555'
const DECISION_ID = '66666666-6666-4666-8666-666666666666'
const EVIDENCE_ID = '77777777-7777-4777-8777-777777777777'

function context(
  toolName: string,
  payload: Record<string, unknown>,
  overrides: Partial<CanonicalAgentExecutorInput> = {}
): CanonicalAgentExecutorContext {
  const input: CanonicalAgentExecutorInput = {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: USER_ID,
    toolName: toolName as CanonicalAgentExecutorInput['toolName'],
    payload,
    ...overrides,
  }

  return {
    input,
    db: { testDatabase: true } as unknown as CanonicalAgentExecutorContext['db'],
    parsed: { data: payload },
  }
}

function serviceMethods() {
  return [
    state.service.list,
    state.service.decide,
    state.service.revoke,
    state.service.addEvidence,
    state.service.revokeEvidence,
  ]
}

describe('executeCanonicalAgentCompanyAcceptanceTool', () => {
  beforeEach(() => {
    state.construct.mockReset()
    for (const method of serviceMethods()) method.mockReset()
  })

  it('does not construct the service for an unrecognized tool', async () => {
    await expect(
      executeCanonicalAgentCompanyAcceptanceTool(context('other_tool', {}))
    ).resolves.toBe(null)
    expect(state.construct).not.toHaveBeenCalled()
  })

  it.each([
    {
      toolName: 'company_acceptance_list',
      method: state.service.list,
      payload: { company_id: COMPANY_ID, page: 2, page_size: 7 },
      expected: { companyId: COMPANY_ID, page: 2, pageSize: 7 },
      response: {
        items: [{ subject_type: 'task', subject_id: SUBJECT_ID }],
        page_info: { page: 2, page_size: 7, total: 13, has_next_page: true },
      },
    },
    {
      toolName: 'company_acceptance_decide',
      method: state.service.decide,
      payload: {
        company_id: COMPANY_ID,
        subject_type: 'task',
        subject_id: SUBJECT_ID,
        decision: 'accepted',
        reason: 'Verified delivery',
        accepted_contact_id: USER_ID,
      },
      expected: {
        companyId: COMPANY_ID,
        subjectType: 'task',
        subjectId: SUBJECT_ID,
        decision: 'accepted',
        reason: 'Verified delivery',
        acceptedContactId: USER_ID,
      },
      response: { id: DECISION_ID, decision: 'accepted' },
    },
    {
      toolName: 'company_acceptance_revoke_decision',
      method: state.service.revoke,
      payload: { company_id: COMPANY_ID, decision_id: DECISION_ID, reason: 'Superseded' },
      expected: { companyId: COMPANY_ID, decisionId: DECISION_ID, reason: 'Superseded' },
      response: { id: 'decision-revocation', decision: 'revoked' },
    },
    {
      toolName: 'company_acceptance_add_evidence',
      method: state.service.addEvidence,
      payload: {
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'text',
        text_value: 'Checked by reviewer',
      },
      expected: {
        companyId: COMPANY_ID,
        decisionId: DECISION_ID,
        evidenceType: 'text',
        textValue: 'Checked by reviewer',
        sourceId: undefined,
      },
      response: { id: EVIDENCE_ID, evidence_type: 'text', text_value: 'Checked by reviewer' },
    },
    {
      toolName: 'company_acceptance_revoke_evidence',
      method: state.service.revokeEvidence,
      payload: { company_id: COMPANY_ID, evidence_id: EVIDENCE_ID, reason: 'No longer relevant' },
      expected: { companyId: COMPANY_ID, evidenceId: EVIDENCE_ID, reason: 'No longer relevant' },
      response: { id: EVIDENCE_ID, revoked_at: '2026-10-08T12:00:00.000Z' },
    },
  ])(
    'maps $toolName fields to its exact service method and preserves service output',
    async (test) => {
      const db = { database: 'server-owned' }
      const modelPayload = {
        ...test.payload,
        tenant_id: 'forged-tenant',
        actor_id: 'forged-agent',
        principal_user_id: 'forged-user',
        actor: { actorType: 'user', actorId: 'forged-user' },
      }
      test.method.mockResolvedValue(test.response)

      const ctx = context(test.toolName, modelPayload, {
        userId: USER_ID,
        tenantId: TENANT_ID,
        agentId: AGENT_ID,
      })
      ctx.db = db as unknown as CanonicalAgentExecutorContext['db']
      const result = await executeCanonicalAgentCompanyAcceptanceTool(ctx)

      expect(result).toBe(JSON.stringify(test.response, null, 2))
      expect(state.construct).toHaveBeenCalledTimes(1)
      expect(state.construct).toHaveBeenCalledWith(db)
      expect(test.method).toHaveBeenCalledTimes(1)
      const serviceInput = test.method.mock.calls[0]?.[0]
      expect(serviceInput).toMatchObject({
        tenantId: TENANT_ID,
        ...test.expected,
        actor: {
          source: 'canonical-agent',
          actorType: 'ai_employee',
          actorId: AGENT_ID,
          tenantId: TENANT_ID,
          principalUserId: USER_ID,
        },
      })
      expect(serviceInput).not.toHaveProperty('tenant_id')
      expect(serviceInput).not.toHaveProperty('actor_id')
      expect(serviceInput.actor).not.toHaveProperty('principal_user_id')
      expect(serviceInput.actor.traceId).toEqual(expect.any(String))
    }
  )

  it('passes no principal when the server context has no authenticated user', async () => {
    state.service.list.mockResolvedValue({ items: [], page_info: { has_next_page: false } })

    await executeCanonicalAgentCompanyAcceptanceTool(
      context(
        'company_acceptance_list',
        { company_id: COMPANY_ID, page: 1, page_size: 10 },
        {
          userId: null,
        }
      )
    )

    expect(state.service.list.mock.calls[0]?.[0].actor).toMatchObject({
      actorId: AGENT_ID,
      principalUserId: null,
      tenantId: TENANT_ID,
    })
  })

  it.each([
    {
      code: 'NOT_FOUND',
      toolName: 'company_acceptance_decide',
      method: state.service.decide,
      payload: {
        company_id: COMPANY_ID,
        subject_type: 'task',
        subject_id: SUBJECT_ID,
        decision: 'accepted',
      },
      expectedCode: 'NOT_FOUND',
    },
    {
      code: 'FORBIDDEN',
      toolName: 'company_acceptance_list',
      method: state.service.list,
      payload: { company_id: COMPANY_ID, page: 1, page_size: 10 },
      expectedCode: 'POLICY_DENIED',
    },
    {
      code: 'ACCEPTANCE_PRODUCER_UNKNOWN',
      toolName: 'company_acceptance_decide',
      method: state.service.decide,
      payload: {
        company_id: COMPANY_ID,
        subject_type: 'deliverable',
        subject_id: SUBJECT_ID,
        decision: 'accepted',
      },
      expectedCode: 'EXECUTION_ERROR',
    },
    {
      code: 'EVIDENCE_UNAVAILABLE',
      toolName: 'company_acceptance_add_evidence',
      method: state.service.addEvidence,
      payload: {
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'email',
        source_id: 'private-message-id',
      },
      expectedCode: 'NOT_FOUND',
    },
    {
      code: 'ACCEPTANCE_DECISION_STALE',
      toolName: 'company_acceptance_add_evidence',
      method: state.service.addEvidence,
      payload: {
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'text',
        text_value: 'evidence',
      },
      expectedCode: 'OCC_ERROR',
    },
    {
      code: 'ACCEPTANCE_REVOKED',
      toolName: 'company_acceptance_add_evidence',
      method: state.service.addEvidence,
      payload: {
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'text',
        text_value: 'evidence',
      },
      expectedCode: 'OCC_ERROR',
    },
    {
      code: 'EVIDENCE_REVOKED',
      toolName: 'company_acceptance_revoke_evidence',
      method: state.service.revokeEvidence,
      payload: { company_id: COMPANY_ID, evidence_id: EVIDENCE_ID },
      expectedCode: 'OCC_ERROR',
    },
    {
      code: 'INVALID_ACCEPTANCE_CONTACT',
      toolName: 'company_acceptance_decide',
      method: state.service.decide,
      payload: {
        company_id: COMPANY_ID,
        subject_type: 'task',
        subject_id: SUBJECT_ID,
        decision: 'rejected',
        accepted_contact_id: USER_ID,
      },
      expectedCode: 'SCHEMA_VALIDATION_FAILED',
    },
  ])('returns a safe $code refusal rather than success', async (test) => {
    test.method.mockRejectedValue(
      new OperationError('raw service message with private-source-detail', test.code, 409, {
        source_id: 'private-message-id',
      })
    )

    const result = await executeCanonicalAgentCompanyAcceptanceTool(
      context(test.toolName, test.payload)
    )
    const response = JSON.parse(result as string)

    expect(response.error_code).toBe(test.expectedCode)
    expect(response.message).toEqual(expect.any(String))
    expect(JSON.stringify(response)).not.toContain('raw service message')
    expect(JSON.stringify(response)).not.toContain('private-source-detail')
    expect(JSON.stringify(response)).not.toContain('private-message-id')
  })

  it('returns an unknown non-retryable outcome without exposing thrown diagnostics', async () => {
    state.service.revoke.mockRejectedValue(
      new Error('database statement failed with private-email@example.test')
    )

    const result = await executeCanonicalAgentCompanyAcceptanceTool(
      context('company_acceptance_revoke_decision', {
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
      })
    )
    const response = JSON.parse(result as string)

    expect(response).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      detected: { acceptance_outcome: 'unknown' },
      runtime_retryable: false,
      planner_retryable: false,
    })
    expect(JSON.stringify(response)).not.toContain('database statement failed')
    expect(JSON.stringify(response)).not.toContain('private-email@example.test')
  })
})
