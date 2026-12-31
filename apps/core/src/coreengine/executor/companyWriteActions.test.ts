import { beforeEach, describe, expect, it, vi } from 'vitest'
import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'
import { DEFAULT_POLICY_MATRIX } from '../policy/policyMatrix'
import { OperationError } from '../../utils/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'

const state = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  restore: vi.fn(),
}))

vi.mock('../../services/CompanyService', () => ({
  companyService: {
    create: state.create,
    update: state.update,
    restore: state.restore,
  },
}))

import { executeCompanyWriteAction } from './companyWriteActions'
import { executePlan } from './executePlan'
import type { RequestActorContext } from '../../services/logging/types'

const actorContext: RequestActorContext = {
  traceId: 'trace-company-write',
  actorType: 'ai_employee',
  actorId: AGENT_ID,
  source: 'chat',
  tenantId: TENANT_ID,
}

function planFor(rawIntent: unknown) {
  return buildPlanFromIntent(coreIntentSchema.parse(rawIntent))
}

describe('CoreEngine company write action adapter', () => {
  beforeEach(() => {
    state.create.mockReset().mockResolvedValue({
      id: COMPANY_ID,
      tenant_id: TENANT_ID,
      name: 'Acme Logistics',
    })
    state.update.mockReset().mockResolvedValue({
      id: COMPANY_ID,
      tenant_id: TENANT_ID,
      name: 'Acme Group',
    })
    state.restore.mockReset().mockResolvedValue({
      id: COMPANY_ID,
      tenant_id: TENANT_ID,
      name: 'Acme Restored',
    })
  })

  it('keeps company writes at the existing authenticated-route policy tier', () => {
    expect(DEFAULT_POLICY_MATRIX['company.create']).toBe('instant')
    expect(DEFAULT_POLICY_MATRIX['company.update']).toBe('instant')
    expect(DEFAULT_POLICY_MATRIX['company.restore']).toBe('instant')
  })

  it('plans create and delegates to CompanyService with resolved tenant and agent audit context', async () => {
    const plan = planFor({
      intent: 'company.create',
      payload: { name: ' Acme Logistics ', domain: 'www.acme.example/path' },
    })
    const action = plan.actions[0]

    expect(action?.type).toBe('company.create')
    if (!action || action.type !== 'company.create') {
      throw new Error('Expected company.create action')
    }
    await executeCompanyWriteAction(action, TENANT_ID, actorContext)

    expect(state.create).toHaveBeenCalledWith(
      {
        tenant_id: TENANT_ID,
        name: 'Acme Logistics',
        website: 'https://www.acme.example/path',
        industry: null,
        size: null,
      },
      actorContext
    )
  })

  it('plans update, preserves omitted fields, and passes an explicit website clear', async () => {
    const plan = planFor({
      intent: 'company.update',
      payload: { company_id: COMPANY_ID, name: ' Acme Group ', website: null },
    })
    const action = plan.actions[0]

    expect(action?.type).toBe('company.update')
    if (!action || action.type !== 'company.update') {
      throw new Error('Expected company.update action')
    }
    await executeCompanyWriteAction(action, TENANT_ID, actorContext)

    expect(state.update).toHaveBeenCalledWith(
      COMPANY_ID,
      TENANT_ID,
      { name: 'Acme Group', website: null },
      actorContext
    )
  })

  it('preserves structured UID/services and exact stored source references through create and update', async () => {
    const fields = { vat_id: ['ATU', '57096109'].join(''), services: ['Strategieentwicklung', 'Controlling'],
      source_refs: [{ ref: 'https://firmen.wko.at/source', run_id: '66666666-6666-4666-8666-666666666666', step_id: '77777777-7777-4777-8777-777777777777' }] }
    const create = planFor({ intent: 'company.create', payload: { name: 'RTU-Consulting', ...fields } }).actions[0]!
    if (create.type !== 'company.create') throw new Error('Expected company create')
    await executeCompanyWriteAction(create, TENANT_ID, actorContext, USER_ID)
    expect(state.create).toHaveBeenCalledWith(expect.objectContaining(fields), expect.objectContaining({ principalUserId: USER_ID }))
    const update = planFor({ intent: 'company.update', payload: { company_id: COMPANY_ID, ...fields } }).actions[0]!
    if (update.type !== 'company.update') throw new Error('Expected company update')
    await executeCompanyWriteAction(update, TENANT_ID, actorContext, USER_ID)
    expect(state.update).toHaveBeenCalledWith(COMPANY_ID, TENANT_ID, fields, expect.objectContaining({ principalUserId: USER_ID }))
  })

  it('plans restore and delegates only the exact id with server-resolved tenant and actor', async () => {
    const plan = planFor({
      intent: 'company.restore',
      payload: { company_id: COMPANY_ID },
    })
    const action = plan.actions[0]

    expect(action?.type).toBe('company.restore')
    if (!action || action.type !== 'company.restore') {
      throw new Error('Expected company.restore action')
    }
    await executeCompanyWriteAction(action, TENANT_ID, actorContext)

    expect(state.restore).toHaveBeenCalledWith(COMPANY_ID, TENANT_ID, actorContext)
  })

  it('executes restore through the CoreEngine action result and standard link/action outputs', async () => {
    const plan = planFor({
      intent: 'company.restore',
      payload: { company_id: COMPANY_ID },
    })

    const result = await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: '44444444-4444-4444-8444-444444444444',
        actor: { type: 'agent', id: AGENT_ID },
        principal: { type: 'agent', id: AGENT_ID },
      },
      plan,
      gate: 'instant',
      traceId: 'trace-company-restore',
      source: 'chat',
      lane: 'execution',
    })

    expect(state.restore).toHaveBeenCalledWith(
      COMPANY_ID,
      TENANT_ID,
      expect.objectContaining({ actorType: 'ai_employee', actorId: AGENT_ID, tenantId: TENANT_ID })
    )
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.data).toEqual([
      {
        type: 'company.restore.result',
        company: { id: COMPANY_ID, tenant_id: TENANT_ID, name: 'Acme Restored' },
      },
    ])
    expect(result.links).toEqual([
      { type: 'company', id: COMPANY_ID, url: `/companies/${COMPANY_ID}` },
    ])
    expect(result.system_actions).toEqual([
      {
        type: 'company.restored',
        entity_type: 'company',
        entity_id: COMPANY_ID,
        summary: 'Restored company "Acme Restored"',
      },
    ])
    expect(result.assistant_text).toBe('Restored company "Acme Restored".')
  })

  it('passes a known CompanyService restore error through unchanged', async () => {
    const restoreError = new OperationError(
      'Company with this name already exists for this tenant',
      'COMPANY_NAME_EXISTS',
      409,
      { existing_company_id: '66666666-6666-4666-8666-666666666666' }
    )
    state.restore.mockRejectedValueOnce(restoreError)
    const plan = planFor({
      intent: 'company.restore',
      payload: { company_id: COMPANY_ID },
    })
    const action = plan.actions[0]

    if (!action || action.type !== 'company.restore') {
      throw new Error('Expected company.restore action')
    }
    await expect(executeCompanyWriteAction(action, TENANT_ID, actorContext)).rejects.toBe(
      restoreError
    )
    expect(restoreError.code).toBe('COMPANY_NAME_EXISTS')
    expect(restoreError.params).toEqual({
      existing_company_id: '66666666-6666-4666-8666-666666666666',
    })
  })

  it('rejects model-supplied authority fields and does not call the CompanyService', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'company.create',
        payload: { name: 'Acme', tenant_id: TENANT_ID, actor_id: USER_ID },
      }).success
    ).toBe(false)
    expect(
      coreIntentSchema.safeParse({
        intent: 'company.update',
        payload: { company_id: COMPANY_ID },
      }).success
    ).toBe(false)
    expect(
      coreIntentSchema.safeParse({
        intent: 'company.restore',
        payload: { company_id: COMPANY_ID, tenant_id: TENANT_ID, actor_id: USER_ID },
      }).success
    ).toBe(false)
    expect(state.create).not.toHaveBeenCalled()
    expect(state.restore).not.toHaveBeenCalled()
  })
})
