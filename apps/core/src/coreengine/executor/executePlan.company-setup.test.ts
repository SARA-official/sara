import { beforeEach, describe, expect, it, vi } from 'vitest'

import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'
import { OperationError } from '../../utils/errors'

const state = vi.hoisted(() => ({ applyFindings: vi.fn() }))

vi.mock('../../services/CompanySetupService', () => ({
  companySetupService: { applyFindings: state.applyFindings },
}))

import type { CompanySetupTaskContext } from '../types'
import { executePlan } from './executePlan'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const AGENT_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const TASK_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'

const findings = [
  {
    field: 'name',
    proposedValue: 'Example Company',
    observedCurrentValue: null,
    confidenceScore: 0.94,
    source: { kind: 'web', url: 'https://example.test/company' },
  },
]

function taskContext(overrides: Partial<CompanySetupTaskContext> = {}): CompanySetupTaskContext {
  return {
    taskId: TASK_ID,
    companyId: COMPANY_ID,
    creatorUserId: USER_ID,
    sessionId: '66666666-6666-4666-8666-666666666666',
    runId: '77777777-7777-4777-8777-777777777777',
    actorContext: {
      traceId: 'setup-step-1',
      actorType: 'ai_employee',
      actorId: AGENT_ID,
      principalUserId: USER_ID,
      source: 'company_setup_agent_tool',
      tenantId: TENANT_ID,
    },
    ...overrides,
  }
}

function plan(finalSubmission = false, submissionFindings = findings) {
  const intent = coreIntentSchema.parse({
    intent: 'company.setup.apply_findings',
    payload: { findings: submissionFindings, final_submission: finalSubmission },
  })
  return buildPlanFromIntent(intent)
}

describe('executePlan company.setup.apply_findings', () => {
  beforeEach(() => {
    state.applyFindings.mockReset()
    state.applyFindings.mockResolvedValue({ fields_filled: 1, suggestions_created: 0 })
  })

  it('routes the strict intent to CompanySetupService with the resolved Task and AI actor', async () => {
    const setup = taskContext()
    const result = await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: null,
        actor: { type: 'agent', id: AGENT_ID },
        principal: { type: 'agent', id: AGENT_ID },
      },
      plan: plan(),
      gate: 'instant',
      traceId: 'trace-company-setup',
      source: 'agent',
      lane: 'execution',
      idempotencyKey: 'stable-step-key',
      actionLogId: 'action-log-id',
      companySetupTaskContext: setup,
    })

    expect(state.applyFindings).toHaveBeenCalledWith(
      TENANT_ID,
      TASK_ID,
      findings,
      setup.actorContext,
      { finalSubmission: false }
    )
    expect(result).toMatchObject({
      execution: { status: 'executed', mutation_count: 1 },
      data: [
        {
          type: 'company.setup.apply_findings.result',
          final_submission: false,
          filled_fields_total: 1,
          suggestions_created: 0,
        },
      ],
      system_actions: [
        {
          type: 'company.setup.findings.applied',
          entity_type: 'company',
          entity_id: COMPANY_ID,
        },
      ],
    })
  })

  it('allows an empty final submission without granting coverage or terminality authority', async () => {
    const setup = taskContext()
    const result = await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: null,
        actor: { type: 'agent', id: AGENT_ID },
        principal: { type: 'agent', id: AGENT_ID },
      },
      plan: plan(true, []),
      gate: 'instant',
      traceId: 'trace-company-setup-final',
      source: 'agent',
      lane: 'execution',
      idempotencyKey: 'stable-final-step-key',
      actionLogId: 'final-action-log-id',
      companySetupTaskContext: setup,
    })

    expect(state.applyFindings).toHaveBeenCalledWith(TENANT_ID, TASK_ID, [], setup.actorContext, {
      finalSubmission: true,
    })
    expect(result.data).toContainEqual({
      type: 'company.setup.apply_findings.result',
      final_submission: true,
      filled_fields_total: 1,
      suggestions_created: 0,
    })
    expect(JSON.stringify(result.data)).not.toContain('terminal')
    expect(JSON.stringify(result.data)).not.toContain('source_progress')
  })

  it('preserves the service denial when selected source receipts are not terminal', async () => {
    state.applyFindings.mockRejectedValueOnce(
      new OperationError(
        'Company Setup sources are not terminal',
        'COMPANY_SETUP_SOURCES_NOT_TERMINAL',
        409
      )
    )
    await expect(
      executePlan({
        context: {
          tenant_id: TENANT_ID,
          hat_id: null,
          actor: { type: 'agent', id: AGENT_ID },
          principal: { type: 'agent', id: AGENT_ID },
        },
        plan: plan(true, []),
        gate: 'instant',
        traceId: 'trace-company-setup-premature-final',
        source: 'agent',
        lane: 'execution',
        idempotencyKey: 'stable-premature-final-step-key',
        actionLogId: 'premature-final-action-log-id',
        companySetupTaskContext: taskContext(),
      })
    ).rejects.toMatchObject({ code: 'COMPANY_SETUP_SOURCES_NOT_TERMINAL' })
  })

  it('fails before service mutation when the trusted Task/run context is absent or foreign', async () => {
    const base = {
      context: {
        tenant_id: TENANT_ID,
        hat_id: null,
        actor: { type: 'agent' as const, id: AGENT_ID },
        principal: { type: 'agent' as const, id: AGENT_ID },
      },
      plan: plan(),
      gate: 'instant' as const,
      traceId: 'trace-company-setup-denied',
      source: 'agent',
      lane: 'execution' as const,
      idempotencyKey: 'stable-step-key',
      actionLogId: 'action-log-id',
    }

    await expect(executePlan(base)).rejects.toMatchObject({
      code: 'COMPANY_SETUP_AUTHORITY_REQUIRED',
    })
    expect(state.applyFindings).not.toHaveBeenCalled()

    await expect(
      executePlan({
        ...base,
        companySetupTaskContext: taskContext({
          actorContext: {
            ...taskContext().actorContext,
            actorId: '88888888-8888-4888-8888-888888888888',
          },
        }),
      })
    ).rejects.toMatchObject({ code: 'COMPANY_SETUP_AUTHORITY_REQUIRED' })
    expect(state.applyFindings).not.toHaveBeenCalled()
  })
})
