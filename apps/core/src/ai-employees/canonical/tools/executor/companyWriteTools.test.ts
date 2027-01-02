import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  execute: vi.fn(),
  companyList: vi.fn(),
  sourceAdmission: vi.fn(),
  resolveTenantContext: vi.fn(),
  ensureCompanyForPrincipal: vi.fn(),
}))

vi.mock('../../../../services/CompanyService', () => ({ companyService: { list: state.companyList } }))
vi.mock('../../../../services/semantic-memory/admission/SemanticSourceAdmissionService', () => ({
  createSemanticSourceAdmissionService: () => ({ read: state.sourceAdmission }),
}))

vi.mock('../../../../coreengine', () => ({
  coreEngine: { execute: state.execute },
}))

vi.mock('../../../../services/TenantAccessService', () => ({
  TenantAccessError: class TenantAccessError extends Error {},
  tenantAccessService: { resolveTenantContext: state.resolveTenantContext },
}))

vi.mock('../../../../services/contacts/relations/ContactRelationWriteService', () => ({
  getContactRelationWriteService: () => ({
    ensureCompanyForPrincipal: state.ensureCompanyForPrincipal,
  }),
}))

import {
  canonicalCompanyWriteIdempotencyKey,
  executeCanonicalAgentCompanyWriteTool,
} from './companyWriteTools'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const HAT_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const CONTACT_ID = '66666666-6666-4666-8666-666666666666'
const COMPANY_LINK_ID = '77777777-7777-4777-8777-777777777777'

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
    runtime: { sessionId: 'session-1', runId: 'run-1', stepId: 'step-1', activeHatId: HAT_ID },
    ...overrides,
  }
  return {
    input,
    db: {} as CanonicalAgentExecutorContext['db'],
    parsed: { data: payload },
  }
}

function dataChangeContext(toolName: string, payload: Record<string, unknown>) {
  const ctx = context(toolName, payload)
  ctx.input.runtime = { ...ctx.input.runtime!, dataChangeContract: true }
  const query = {
    select: () => query, where: () => query,
    executeTakeFirst: async () => ({ id: 'company-object-ref' }),
  }
  ctx.db = { selectFrom: () => query } as unknown as CanonicalAgentExecutorContext['db']
  return ctx
}

describe('executeCanonicalAgentCompanyWriteTool', () => {
  beforeEach(() => {
    state.companyList.mockReset().mockResolvedValue([])
    state.sourceAdmission.mockReset().mockResolvedValue({ admitted: true })
    state.ensureCompanyForPrincipal.mockReset().mockResolvedValue({
      id: COMPANY_LINK_ID,
      company_id: COMPANY_ID,
      person_id: CONTACT_ID,
      is_primary: true,
    })
    state.resolveTenantContext.mockReset().mockResolvedValue({
      tenantId: TENANT_ID,
      tenantRole: 'user',
      isPlatformAdmin: false,
      memberships: [{ tenant_id: TENANT_ID, tenant_name: 'Owner workspace', role: 'user' }],
    })
    state.execute.mockReset().mockResolvedValue({
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [{ type: 'company.create.result', company: { id: COMPANY_ID, name: 'Northwind' } }],
    })
  })

  it('reuses an exact normalized name even when its company is inactive', async () => {
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'TEST 1.78 Company', is_active: false }])
    const result = JSON.parse((await executeCanonicalAgentCompanyWriteTool(dataChangeContext('company_create', {
      name: '  test  1.78 company  ',
    })))!)
    expect(result).toEqual({ status: 'existing_company', outcome: 'executed_no_effect',
      company_id: COMPANY_ID, record_ref: `company:${COMPANY_ID}` })
    expect(state.companyList).toHaveBeenCalledWith(TENANT_ID, 'all')
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('deduplicates the exact route-normalized domain and explicitly discloses an unapplied link', async () => {
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'Different legal name',
      website: 'https://www.test.example/old' }])
    const result = JSON.parse((await executeCanonicalAgentCompanyWriteTool(dataChangeContext('company_create', {
      name: 'TEST 1.78 Company', domain: 'test.example/new', contact_id: CONTACT_ID,
    })))!)
    expect(result).toMatchObject({ status: 'existing_company', outcome: 'executed_no_effect',
      company_id: COMPANY_ID, link_not_applied: true })
    expect(result.reason).toContain('contact_company')
    expect(state.execute).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('refuses ambiguous exact identity matches before any write or company ID echo', async () => {
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'TEST company' },
      { id: COMPANY_LINK_ID, name: 'TEST company' }])
    const result = (await executeCanonicalAgentCompanyWriteTool(dataChangeContext('company_create', { name: 'TEST company' })))!
    expect(JSON.parse(result).error_code).toBe('VALIDATION_ERROR')
    expect(result).not.toContain(COMPANY_ID)
    expect(result).not.toContain(COMPANY_LINK_ID)
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('does not echo or reuse an exact company whose source is blocked for AI', async () => {
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'TEST company' }])
    state.sourceAdmission.mockResolvedValue({ admitted: false })
    const result = (await executeCanonicalAgentCompanyWriteTool(dataChangeContext('company_create', { name: 'TEST company' })))!
    expect(JSON.parse(result).error_code).toBe('POLICY_DENIED')
    expect(result).not.toContain(COMPANY_ID)
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('refuses another-company identity collisions on data.change updates', async () => {
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'Current company' },
      { id: COMPANY_LINK_ID, name: 'Other company', website: 'https://test.example' }])
    const result = (await executeCanonicalAgentCompanyWriteTool(dataChangeContext('company_update', {
      company_id: COMPANY_ID, website: 'https://www.test.example/path',
    })))!
    expect(JSON.parse(result).error_code).toBe('VALIDATION_ERROR')
    expect(result).not.toContain(COMPANY_LINK_ID)
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('denies a reading-only principal before identity lookup or reuse', async () => {
    state.resolveTenantContext.mockResolvedValue({ tenantId: TENANT_ID, tenantRole: 'viewer' })
    const result = (await executeCanonicalAgentCompanyWriteTool(dataChangeContext('company_create', { name: 'TEST company' })))!
    expect(JSON.parse(result).error_code).toBe('POLICY_DENIED')
    expect(state.companyList).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('retains CoreEngine as the sole writer for data.change without a matching company', async () => {
    const result = (await executeCanonicalAgentCompanyWriteTool(dataChangeContext('company_create', { name: 'TEST company' })))!
    expect(JSON.parse(result).status).toBe('created')
    expect(state.execute).toHaveBeenCalledWith(expect.objectContaining({ raw_intent: {
      intent: 'company.create', payload: expect.objectContaining({ name: 'TEST company' }),
    } }), expect.anything())
  })

  it('retains internal native caller behavior without running the data.change lookup', async () => {
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'TEST company' }])
    await executeCanonicalAgentCompanyWriteTool(context('company_create', { name: 'TEST company' }))
    expect(state.companyList).not.toHaveBeenCalled()
    expect(state.execute).toHaveBeenCalled()
  })

  it('creates through CoreEngine for the owner using verified tenant and actor context', async () => {
    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_create', {
        name: 'Northwind',
        domain: 'www.northwind.example/path',
        industry: 'Logistics',
        tenant_id: 'attacker-tenant',
        actor_id: 'attacker-actor',
      })
    )

    expect(state.resolveTenantContext).toHaveBeenCalledWith({
      userId: USER_ID,
      requestedTenantId: TENANT_ID,
    })
    expect(state.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'chat',
        lane: 'execution',
        tenant_id: TENANT_ID,
        actor: { type: 'agent', id: AGENT_ID },
        principal_type: 'agent',
        principal_id: AGENT_ID,
        active_hat_id: HAT_ID,
        idempotency_key: expect.any(String),
        raw_intent: {
          intent: 'company.create',
          payload: {
            name: 'Northwind',
            website: 'https://www.northwind.example/path',
            industry: 'Logistics',
            size: null,
          },
        },
      }),
      expect.objectContaining({
        authenticatedTenantId: TENANT_ID,
        actorContext: expect.objectContaining({
          actorType: 'ai_employee',
          actorId: AGENT_ID,
          tenantId: TENANT_ID,
        }),
      })
    )
    expect(JSON.parse(result as string)).toEqual({
      status: 'created',
      company_id: COMPANY_ID,
      record_ref: `company:${COMPANY_ID}`,
    })
  })

  it('updates one company through CoreEngine with omitted fields left untouched', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [{ type: 'company.update.result', company: { id: COMPANY_ID, name: 'Northwind LLC' } }],
    })

    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_update', { company_id: COMPANY_ID, name: 'Northwind LLC', website: null })
    )

    expect(state.execute.mock.calls[0]?.[0].raw_intent).toEqual({
      intent: 'company.update',
      payload: { company_id: COMPANY_ID, name: 'Northwind LLC', website: null },
    })
    expect(JSON.parse(result as string)).toEqual({
      status: 'updated',
      company_id: COMPANY_ID,
      record_ref: `company:${COMPANY_ID}`,
    })
  })

  it('restores the exact Company through CoreEngine using server-owned tenant and actor context', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [{ type: 'company.restore.result', company: { id: COMPANY_ID } }],
    })

    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_restore', {
        company_id: COMPANY_ID,
        tenant_id: 'attacker-tenant',
        actor_id: 'attacker-actor',
      })
    )

    expect(state.resolveTenantContext).toHaveBeenCalledWith({
      userId: USER_ID,
      requestedTenantId: TENANT_ID,
    })
    expect(state.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'chat',
        lane: 'execution',
        tenant_id: TENANT_ID,
        actor: { type: 'agent', id: AGENT_ID },
        principal_type: 'agent',
        principal_id: AGENT_ID,
        active_hat_id: HAT_ID,
        idempotency_key: expect.any(String),
        raw_intent: {
          intent: 'company.restore',
          payload: { company_id: COMPANY_ID },
        },
      }),
      expect.objectContaining({
        authenticatedTenantId: TENANT_ID,
        actorContext: expect.objectContaining({
          actorType: 'ai_employee',
          actorId: AGENT_ID,
          tenantId: TENANT_ID,
        }),
      })
    )
    expect(JSON.parse(result as string)).toEqual({
      status: 'restored',
      company_id: COMPANY_ID,
      record_ref: `company:${COMPANY_ID}`,
    })
  })

  it('maps only allowlisted restore error details and never forwards raw CoreEngine text', async () => {
    const rawDatabaseMessage = 'secret SQL detail must not reach the model'
    state.execute.mockResolvedValueOnce({
      status: 'failed',
      execution: { status: 'error' },
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: rawDatabaseMessage,
          details: {
            name: 'OperationError',
            code: 'COMPANY_NAME_EXISTS',
            params: { existing_company_id: CONTACT_ID },
          },
        },
      ],
      data: [],
    })

    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_restore', { company_id: COMPANY_ID })
    )
    const parsed = JSON.parse(result as string)

    expect(parsed).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'A Company with this name is already active in the workspace.',
      detected: {
        company_restore_error_code: 'COMPANY_NAME_EXISTS',
        existing_company_ref: `company:${CONTACT_ID}`,
      },
    })
    expect(result).not.toContain(rawDatabaseMessage)
  })

  it('omits a malformed existing Company identifier from a restore-conflict correction', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'failed',
      execution: { status: 'error' },
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: 'raw internal message',
          details: {
            name: 'OperationError',
            code: 'COMPANY_NAME_EXISTS',
            params: { existing_company_id: 'private-invalid-id' },
          },
        },
      ],
      data: [],
    })

    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_restore', { company_id: COMPANY_ID })
    )

    expect(JSON.parse(result as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      detected: { company_restore_error_code: 'COMPANY_NAME_EXISTS' },
    })
    expect(result).not.toContain('private-invalid-id')
    expect(result).not.toContain('raw internal message')
  })

  it.each([
    [
      'expired restore period',
      { name: 'OperationError', code: 'COMPANY_RESTORE_EXPIRED', statusCode: 409 },
      'EXECUTION_ERROR',
      'COMPANY_RESTORE_EXPIRED',
    ],
    [
      'missing trash record',
      { name: 'NotFoundError', code: 'NOT_FOUND', statusCode: 404 },
      'NOT_FOUND',
      'Company not found in this workspace Trash.',
    ],
  ])(
    'returns a safe typed restore response for %s',
    async (_label, details, errorCode, expected) => {
      state.execute.mockResolvedValueOnce({
        status: 'failed',
        execution: { status: 'error' },
        errors: [
          {
            code: 'EXECUTION_ERROR',
            message: 'raw internal message',
            details,
          },
        ],
        data: [],
      })

      const result = await executeCanonicalAgentCompanyWriteTool(
        context('company_restore', { company_id: COMPANY_ID })
      )
      const parsed = JSON.parse(result as string)

      expect(parsed.error_code).toBe(errorCode)
      if (errorCode === 'NOT_FOUND') {
        expect(parsed.message).toBe(expected)
      } else {
        expect(parsed.detected.company_restore_error_code).toBe(expected)
      }
      expect(result).not.toContain('raw internal message')
    }
  )

  it('keeps unknown restore failures generic and drops untrusted detail fields', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'failed',
      execution: { status: 'error' },
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: 'secret internal failure',
          details: { code: 'UNEXPECTED_SQL_FAILURE', detail: 'private database detail' },
        },
      ],
      data: [],
    })

    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_restore', { company_id: COMPANY_ID })
    )
    const parsed = JSON.parse(result as string)

    expect(parsed).toEqual({
      error_code: 'EXECUTION_ERROR',
      message:
        'The Company restore result could not be confirmed. Refresh the workspace record before retrying.',
      runtime_retryable: false,
      planner_retryable: true,
    })
    expect(result).not.toContain('private database detail')
    expect(result).not.toContain('secret internal failure')
  })

  it('does not expose a thrown CoreEngine failure or claim the restore outcome is known', async () => {
    state.execute.mockRejectedValueOnce(new Error('secret database stack detail'))

    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_restore', { company_id: COMPANY_ID })
    )

    expect(JSON.parse(result as string)).toEqual({
      error_code: 'EXECUTION_ERROR',
      message:
        'The Company restore result could not be confirmed. Refresh the workspace record before retrying.',
      runtime_retryable: false,
      planner_retryable: true,
    })
    expect(result).not.toContain('secret database stack detail')
  })

  it('links the exact requested contact through the CRM writer after CoreEngine saves the company', async () => {
    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_create', { name: 'Northwind', contact_id: CONTACT_ID })
    )

    expect(state.execute.mock.calls[0]?.[0].raw_intent.payload).not.toHaveProperty('contact_id')
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        principalId: USER_ID,
        tenantRole: 'user',
        actorContext: expect.objectContaining({
          source: 'canonical-agent',
          actorType: 'user',
          actorId: USER_ID,
          tenantId: TENANT_ID,
        }),
      }),
      CONTACT_ID,
      { company_id: COMPANY_ID }
    )
    expect(JSON.parse(result as string)).toEqual({
      status: 'created',
      company_id: COMPANY_ID,
      record_ref: `company:${COMPANY_ID}`,
      contact_link: { id: COMPANY_LINK_ID, company_id: COMPANY_ID, contact_id: CONTACT_ID },
    })
  })

  it('permits a link-only company update through the idempotent CRM relation service', async () => {
    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_update', { company_id: COMPANY_ID, contact_id: CONTACT_ID })
    )

    expect(state.execute).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, principalId: USER_ID, tenantRole: 'user' }),
      CONTACT_ID,
      { company_id: COMPANY_ID }
    )
    expect(JSON.parse(result as string)).toEqual({
      status: 'linked',
      company_id: COMPANY_ID,
      record_ref: `company:${COMPANY_ID}`,
      contact_link: { id: COMPANY_LINK_ID, company_id: COMPANY_ID, contact_id: CONTACT_ID },
    })
  })

  it('allows active tenant members and denies mismatched tenant access before CoreEngine writes', async () => {
    state.resolveTenantContext.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      tenantRole: 'viewer',
      isPlatformAdmin: false,
      memberships: [{ tenant_id: TENANT_ID, tenant_name: 'Owner workspace', role: 'viewer' }],
    })
    const viewer = await executeCanonicalAgentCompanyWriteTool(
      context('company_create', { name: 'Northwind' })
    )

    state.resolveTenantContext.mockResolvedValueOnce({
      tenantId: '66666666-6666-4666-8666-666666666666',
      tenantRole: 'admin',
      isPlatformAdmin: false,
      memberships: [],
    })
    const wrongTenant = await executeCanonicalAgentCompanyWriteTool(
      context('company_update', { company_id: COMPANY_ID, name: 'Other tenant' })
    )
    state.resolveTenantContext.mockResolvedValueOnce({
      tenantId: '66666666-6666-4666-8666-666666666666',
      tenantRole: 'admin',
      isPlatformAdmin: false,
      memberships: [],
    })
    const wrongTenantRestore = await executeCanonicalAgentCompanyWriteTool(
      context('company_restore', { company_id: COMPANY_ID })
    )

    expect(JSON.parse(viewer as string)).toMatchObject({
      status: 'created',
      company_id: COMPANY_ID,
    })
    expect(JSON.parse(wrongTenant as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(JSON.parse(wrongTenantRestore as string)).toMatchObject({
      error_code: 'POLICY_DENIED',
    })
    expect(state.execute).toHaveBeenCalledTimes(1)
  })

  it('refuses a viewer who creates or changes the further company fields in the chat, and writes nothing', async () => {
    const viewer = { tenantId: TENANT_ID, tenantRole: 'viewer', isPlatformAdmin: false,
      memberships: [{ tenant_id: TENANT_ID, tenant_name: 'Owner workspace', role: 'viewer' }] }
    for (const [tool, payload] of [['company_create', { name: 'TEST Musterwerk', postal_addresses: [{ locality: 'Wien' }] }],
      ['company_update', { company_id: COMPANY_ID, phones: [{ number: '+43 1 5550100' }], relationship_type: 'customer' }]] as const) {
      state.resolveTenantContext.mockResolvedValueOnce(viewer)
      const result = await executeCanonicalAgentCompanyWriteTool(dataChangeContext(tool, payload))
      expect(JSON.parse(result as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    }
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('refuses contact linking for a viewer before creating or updating a company', async () => {
    state.resolveTenantContext.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      tenantRole: 'viewer',
      isPlatformAdmin: false,
      memberships: [{ tenant_id: TENANT_ID, tenant_name: 'Owner workspace', role: 'viewer' }],
    })

    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_create', { name: 'Northwind', contact_id: CONTACT_ID })
    )

    expect(JSON.parse(result as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(state.execute).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('reports a retryable partial result when contact linking fails after the company write', async () => {
    state.ensureCompanyForPrincipal.mockRejectedValueOnce(
      Object.assign(new Error('Contact not found.'), { code: 'not_found' })
    )

    const result = await executeCanonicalAgentCompanyWriteTool(
      context('company_create', { name: 'Northwind', contact_id: CONTACT_ID })
    )
    const parsed = JSON.parse(result as string)

    expect(state.execute).toHaveBeenCalledTimes(1)
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledTimes(1)
    expect(parsed).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      detected: {
        outcome: 'company_saved_contact_link_failed',
        company_ref: `company:${COMPANY_ID}`,
        contact_ref: `contact:${CONTACT_ID}`,
        failure_code: 'not_found',
      },
      runtime_retryable: true,
      planner_retryable: true,
    })
    expect(parsed.message).toContain('do not create another Company')
  })

  it('requires a workspace user and durable step identity before writing', async () => {
    const noUser = await executeCanonicalAgentCompanyWriteTool(
      context('company_create', { name: 'Northwind' }, { userId: null })
    )
    const noStep = await executeCanonicalAgentCompanyWriteTool(
      context(
        'company_create',
        { name: 'Northwind' },
        {
          runtime: { sessionId: 'session-1', runId: 'run-1' },
        }
      )
    )
    const noRestoreUser = await executeCanonicalAgentCompanyWriteTool(
      context('company_restore', { company_id: COMPANY_ID }, { userId: null })
    )
    const noRestoreStep = await executeCanonicalAgentCompanyWriteTool(
      context(
        'company_restore',
        { company_id: COMPANY_ID },
        { runtime: { sessionId: 'session-1', runId: 'run-1' } }
      )
    )

    expect(JSON.parse(noUser as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(JSON.parse(noStep as string)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(JSON.parse(noRestoreUser as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(JSON.parse(noRestoreStep as string)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
    })
    expect(state.resolveTenantContext).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('returns a typed failure rather than claiming an unreturned company write succeeded', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'error',
      execution: { status: 'error' },
      errors: [{ message: 'Company name already exists.' }],
      data: [],
    })
    const failed = await executeCanonicalAgentCompanyWriteTool(
      context('company_create', { name: 'Northwind' })
    )

    state.execute.mockResolvedValueOnce({
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [],
    })
    const missing = await executeCanonicalAgentCompanyWriteTool(
      context('company_update', { company_id: COMPANY_ID, name: 'Missing result' })
    )

    expect(JSON.parse(failed as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'Company name already exists.',
    })
    expect(JSON.parse(missing as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'Company update completed without returning the company ID.',
    })
  })

  it('deduplicates one step retry but keeps a separate run or company update distinct', () => {
    const payload = { company_id: COMPANY_ID, name: 'New name' }
    const first = context('company_update', payload).input
    const sameStepRetry = context('company_update', payload).input
    const separateRun = context('company_update', payload, {
      runtime: { sessionId: 'session-1', runId: 'run-2', stepId: 'step-1', activeHatId: HAT_ID },
    }).input
    const separateTarget = context('company_update', {
      company_id: '66666666-6666-4666-8666-666666666666',
      name: 'New name',
    }).input
    const separateContact = context('company_update', {
      ...payload,
      contact_id: CONTACT_ID,
    }).input

    expect(canonicalCompanyWriteIdempotencyKey(first, 'company_update', payload)).toBe(
      canonicalCompanyWriteIdempotencyKey(sameStepRetry, 'company_update', payload)
    )
    expect(canonicalCompanyWriteIdempotencyKey(first, 'company_update', payload)).not.toBe(
      canonicalCompanyWriteIdempotencyKey(separateRun, 'company_update', payload)
    )
    expect(canonicalCompanyWriteIdempotencyKey(first, 'company_update', payload)).not.toBe(
      canonicalCompanyWriteIdempotencyKey(separateTarget, 'company_update', {
        company_id: '66666666-6666-4666-8666-666666666666',
        name: 'New name',
      })
    )
    expect(canonicalCompanyWriteIdempotencyKey(first, 'company_update', payload)).not.toBe(
      canonicalCompanyWriteIdempotencyKey(separateContact, 'company_update', {
        ...payload,
        contact_id: CONTACT_ID,
      })
    )
  })
})
