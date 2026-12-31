import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  resolve: vi.fn(),
  execute: vi.fn(),
  fingerprints: vi.fn(),
}))

vi.mock('../../../../services/CompanyProfileService', () => ({
  companyProfileService: { getActiveFingerprints: state.fingerprints },
}))

vi.mock('../../../../coreengine', () => ({ coreEngine: { execute: state.execute } }))
vi.mock('./companySetupReadContext', () => ({
  resolveCompanySetupTaskContext: state.resolve,
}))

import { OperationError } from '../../../../utils/errors'
import { isMutatingTool } from '../../runtime/loopToolSupport'
import { canonicalAgentToolSchemas } from '../schemas'
import { getCanonicalAgentToolRegistryEntry } from '../registry'
import {
  canonicalCompanySetupApplyFindingsIdempotencyKey,
  executeCanonicalAgentCompanySetupTool,
} from './companySetupTools'
import type { CompanySetupTaskContext } from './companySetupReadContext'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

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
] as const

const noFindings: [] = []

function setupContext(overrides: Partial<CompanySetupTaskContext> = {}): CompanySetupTaskContext {
  return {
    taskId: TASK_ID,
    companyId: COMPANY_ID,
    creatorUserId: USER_ID,
    sessionId: '66666666-6666-4666-8666-666666666666',
    runId: '77777777-7777-4777-8777-777777777777',
    actorContext: {
      traceId: 'step-setup-1',
      actorType: 'ai_employee',
      actorId: AGENT_ID,
      principalUserId: USER_ID,
      source: 'company_setup_agent_tool',
      tenantId: TENANT_ID,
    },
    ...overrides,
  }
}

function input(overrides: Partial<CanonicalAgentExecutorInput> = {}): CanonicalAgentExecutorInput {
  return {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: USER_ID,
    toolName: 'company_setup_apply_findings',
    payload: { findings, final_submission: false },
    runtime: {
      sessionId: '66666666-6666-4666-8666-666666666666',
      runId: '77777777-7777-4777-8777-777777777777',
      stepId: 'step-setup-1',
      activeHatId: null,
    },
    ...overrides,
  }
}

function executorContext(toolInput = input()): CanonicalAgentExecutorContext {
  return {
    input: toolInput,
    db: { testDatabase: true } as unknown as CanonicalAgentExecutorContext['db'],
    parsed: { data: toolInput.payload },
  }
}

function successfulCoreResult(finalSubmission = false) {
  return {
    status: 'success',
    execution: { status: 'executed', mutation_count: 1 },
    errors: [],
    data: [
      {
        type: 'company.setup.apply_findings.result',
        final_submission: finalSubmission,
        filled_fields_total: 1,
        suggestions_created: 0,
      },
    ],
  }
}

describe('Company Setup findings tool contract', () => {
  beforeEach(() => {
    state.resolve.mockReset()
    state.execute.mockReset()
  })

  it('requires findings only plus the submission flag and rejects scope or duplicates', () => {
    const schema = canonicalAgentToolSchemas.company_setup_apply_findings
    expect(schema.safeParse({ findings, final_submission: false }).success).toBe(true)
    expect(schema.safeParse({ findings, final_submission: false, task_id: TASK_ID }).success).toBe(
      false
    )
    expect(
      schema.safeParse({ findings, final_submission: false, company_id: COMPANY_ID }).success
    ).toBe(false)
    expect(schema.safeParse({ findings: [], final_submission: false }).success).toBe(false)
    expect(schema.safeParse({ findings: [], final_submission: true }).success).toBe(true)
    expect(
      schema.safeParse({
        findings: [findings[0], { ...findings[0], proposedValue: 'Other Company' }],
        final_submission: false,
      }).success
    ).toBe(false)
  })

  it('keeps the Setup contact-page selector server-owned and outside paging inputs', () => {
    const schema = canonicalAgentToolSchemas.email_message_lookup_many
    expect(schema.safeParse({ selector_type: 'company_setup_next_contact' }).success).toBe(true)
    expect(
      schema.safeParse({ selector_type: 'company_setup_next_contact', cursor: 'model-cursor' })
        .success
    ).toBe(false)
    expect(
      schema.safeParse({ selector_type: 'company_setup_next_contact', company_id: COMPANY_ID })
        .success
    ).toBe(false)
    expect(
      schema.safeParse({ selector_type: 'contact_id', contact_id: COMPANY_ID, limit: 3 }).success
    ).toBe(true)
    expect(
      schema.safeParse({
        selector_type: 'contact_id',
        contact_id: COMPANY_ID,
        email_address: 'other@example.test',
        message_ids: ['66666666-6666-4666-8666-666666666666'],
      }).success
    ).toBe(true)
    expect(getCanonicalAgentToolRegistryEntry('company_setup_apply_findings').scopes).toEqual([
      'task',
    ])
    expect(isMutatingTool('company_setup_apply_findings')).toBe(true)
  })

  it('derives one stable CoreEngine identity from the durable Task step and exact findings', () => {
    const task = setupContext()
    const first = canonicalCompanySetupApplyFindingsIdempotencyKey(input(), task, findings, false)
    const samePayloadWithDifferentObjectOrder = canonicalCompanySetupApplyFindingsIdempotencyKey(
      input(),
      task,
      [
        {
          field: 'name',
          source: { url: 'https://example.test/company', kind: 'web' },
          confidenceScore: 0.94,
          observedCurrentValue: null,
          proposedValue: 'Example Company',
        },
      ] as never,
      false
    )
    expect(first).toBeTruthy()
    expect(samePayloadWithDifferentObjectOrder).toBe(first)
    expect(
      canonicalCompanySetupApplyFindingsIdempotencyKey(input(), task, findings, true)
    ).not.toBe(first)
    expect(
      canonicalCompanySetupApplyFindingsIdempotencyKey(
        input(),
        task,
        [{ ...findings[0], proposedValue: 'Another Company' }],
        false
      )
    ).not.toBe(first)
    expect(
      canonicalCompanySetupApplyFindingsIdempotencyKey(
        input({ runtime: { ...input().runtime!, stepId: null } }),
        task,
        findings,
        false
      )
    ).toBeNull()
  })
})

describe('executeCanonicalAgentCompanySetupTool', () => {
  beforeEach(() => {
    state.resolve.mockReset()
    state.execute.mockReset()
    state.resolve.mockResolvedValue(setupContext())
    state.execute.mockResolvedValue(successfulCoreResult())
  })

  it('routes findings through CoreEngine with server-bound Task and actor context', async () => {
    const ctx = executorContext()
    const first = await executeCanonicalAgentCompanySetupTool(ctx)
    const second = await executeCanonicalAgentCompanySetupTool(ctx)

    expect(first).toContain('"status": "applied"')
    expect(second).toContain('"status": "applied"')
    expect(state.execute).toHaveBeenCalledTimes(2)
    const [command, requestContext] = state.execute.mock.calls[0]
    expect(command).toMatchObject({
      source: 'agent',
      lane: 'execution',
      tenant_id: TENANT_ID,
      actor: { type: 'agent', id: AGENT_ID },
      principal_type: 'agent',
      principal_id: AGENT_ID,
      raw_intent: {
        intent: 'company.setup.apply_findings',
        payload: { findings, final_submission: false },
      },
    })
    expect(command.raw_intent.payload).not.toHaveProperty('task_id')
    expect(command.raw_intent.payload).not.toHaveProperty('company_id')
    expect(command.raw_intent.payload.final_submission).toBe(false)
    expect(requestContext).toMatchObject({
      authenticatedTenantId: TENANT_ID,
      authenticatedUserId: USER_ID,
      companySetupTaskContext: {
        taskId: TASK_ID,
        companyId: COMPANY_ID,
        creatorUserId: USER_ID,
        sessionId: ctx.input.runtime?.sessionId,
        runId: ctx.input.runtime?.runId,
        actorContext: {
          actorType: 'ai_employee',
          actorId: AGENT_ID,
          tenantId: TENANT_ID,
        },
      },
    })
    expect(state.execute.mock.calls[1][0].idempotency_key).toBe(command.idempotency_key)
  })

  it('submits an empty final payload and preserves the service source-terminal refusal', async () => {
    const emptyFinalInput = input({ payload: { findings: noFindings, final_submission: true } })
    state.execute.mockResolvedValueOnce(successfulCoreResult(true))
    const raw = await executeCanonicalAgentCompanySetupTool(executorContext(emptyFinalInput))
    expect(raw).toContain('"status": "submitted"')
    expect(raw).toContain('"final_submission": true')
    expect(state.execute).toHaveBeenCalledTimes(1)
    expect(state.execute.mock.calls[0][0].raw_intent.payload).toEqual({
      findings: [],
      final_submission: true,
    })

    state.execute.mockReset()
    state.execute.mockResolvedValueOnce({
      ...successfulCoreResult(),
      status: 'failed',
      execution: { status: 'error', mutation_count: 0 },
      errors: [{ code: 'COMPANY_SETUP_SOURCES_NOT_TERMINAL', message: 'not terminal' }],
    })
    const denied = await executeCanonicalAgentCompanySetupTool(executorContext(emptyFinalInput))
    const parsedDenied = JSON.parse(denied!)
    expect(parsedDenied.error_code).toBe('EXECUTION_ERROR')
    expect(parsedDenied.detected.core_error_code).toBe('COMPANY_SETUP_SOURCES_NOT_TERMINAL')
    expect(parsedDenied.runtime_retryable).toBe(false)
    expect(parsedDenied.planner_retryable).toBe(true)

    state.execute.mockResolvedValueOnce({
      ...successfulCoreResult(),
      status: 'failed',
      execution: { status: 'error', mutation_count: 0 },
      errors: [{ code: 'COMPANY_SETUP_SOURCE_OBSERVATION_REQUIRED', message: 'not observed' }],
    })
    const unobserved = JSON.parse(
      (await executeCanonicalAgentCompanySetupTool(executorContext(emptyFinalInput)))!
    )
    expect(unobserved.detected.core_error_code).toBe('COMPANY_SETUP_SOURCE_OBSERVATION_REQUIRED')
    expect(unobserved.detected.outcome).toBe('not_applied')
    expect(unobserved.runtime_retryable).toBe(false)
    expect(unobserved.planner_retryable).toBe(true)
  })

  it('refuses a missing, stale, or foreign Task/run binding before CoreEngine mutation', async () => {
    state.resolve.mockResolvedValueOnce(null)
    await expect(executeCanonicalAgentCompanySetupTool(executorContext())).resolves.toContain(
      'POLICY_DENIED'
    )
    expect(state.execute).not.toHaveBeenCalled()

    state.resolve.mockResolvedValueOnce(setupContext({ sessionId: 'other-session' }))
    await expect(executeCanonicalAgentCompanySetupTool(executorContext())).resolves.toContain(
      'POLICY_DENIED'
    )
    expect(state.execute).not.toHaveBeenCalled()

    state.resolve.mockResolvedValueOnce(setupContext({ runId: 'other-run' }))
    await expect(executeCanonicalAgentCompanySetupTool(executorContext())).resolves.toContain(
      'POLICY_DENIED'
    )
    expect(state.execute).not.toHaveBeenCalled()

    state.resolve.mockRejectedValueOnce(new OperationError('stale binding', 'FORBIDDEN', 403))
    await expect(executeCanonicalAgentCompanySetupTool(executorContext())).resolves.toContain(
      'POLICY_DENIED'
    )
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('fills the compared current Company state on the server and discards model-supplied state', async () => {
    state.resolve.mockResolvedValue(setupContext())
    state.execute.mockResolvedValue(successfulCoreResult(true))
    state.fingerprints.mockResolvedValue({
      addresses: 'server-address-fingerprint',
      phones: null,
      logo_asset_id: '99999999-9999-4999-8999-999999999999',
    })
    const payload = {
      findings: [
        {
          field: 'address',
          proposedValue: { line_1: 'Ring 1', postal_code: '1010', locality: 'Wien' },
          observedCurrentFingerprint: 'model-invented',
          confidenceScore: 0.9,
          source: { kind: 'web', url: 'https://example.test/impressum' },
        },
        {
          field: 'phone',
          proposedValue: { value: '+43 1 000' },
          confidenceScore: 0.9,
          source: { kind: 'web', url: 'https://example.test/impressum' },
        },
        {
          field: 'logo',
          proposedValue: { sourceUrl: 'https://example.test/logo.svg' },
          confidenceScore: 0.8,
        },
      ],
      final_submission: true,
    }
    expect(canonicalAgentToolSchemas.company_setup_apply_findings.safeParse(payload).success).toBe(
      true
    )

    const output = JSON.parse(
      (await executeCanonicalAgentCompanySetupTool(executorContext(input({ payload }))))!
    )

    expect(output.status).toBe('submitted')
    const sent = state.execute.mock.calls[0]![0].raw_intent.payload
    expect(sent.final_submission).toBe(true)
    expect(sent.findings).toEqual([
      expect.objectContaining({
        field: 'address',
        observedCurrentFingerprint: 'server-address-fingerprint',
      }),
      expect.objectContaining({ field: 'phone', observedCurrentFingerprint: null }),
      expect.objectContaining({
        field: 'logo',
        observedCurrentAssetId: '99999999-9999-4999-8999-999999999999',
        source: { kind: 'web', url: 'https://example.test/logo.svg' },
      }),
    ])
  })

  it('reports a rolled-back service refusal as correctable, from the service code CoreEngine keeps in details', async () => {
    state.resolve.mockResolvedValue(setupContext())
    state.execute.mockResolvedValue({
      status: 'failed',
      execution: { status: 'error', mutation_count: 0 },
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: 'This Company Setup source is not available to the authorized reader',
          details: new OperationError('not available', 'COMPANY_SETUP_SOURCE_UNAVAILABLE', 409),
        },
      ],
      data: [],
    })

    const output = JSON.parse((await executeCanonicalAgentCompanySetupTool(executorContext()))!)

    expect(output.error_code).toBe('EXECUTION_ERROR')
    expect(output.planner_retryable).toBe(true)
    expect(output.detected).toMatchObject({
      outcome: 'not_applied',
      core_error_code: 'COMPANY_SETUP_SOURCE_UNAVAILABLE',
    })
  })
})
