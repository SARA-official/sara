import { beforeEach, describe, expect, it, vi } from 'vitest'
import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_USER_ID = '55555555-5555-4555-8555-555555555555'
const AGENT_ID = '66666666-6666-4666-8666-666666666666'
const TASK_ID = '33333333-3333-4333-8333-333333333333'
const RESULT_ID = '77777777-7777-4777-8777-777777777777'
const HAT_ID = '44444444-4444-4444-8444-444444444444'

const state = vi.hoisted(() => ({
  update: vi.fn(),
  getResultById: vi.fn(),
  updateResult: vi.fn(),
  finalizeResult: vi.fn(),
}))

vi.mock('../../services/TaskService', () => ({
  taskService: {
    update: state.update,
    getResultById: state.getResultById,
    updateResult: state.updateResult,
    finalizeResult: state.finalizeResult,
  },
}))

import { executePlan } from './executePlan'

async function executeTaskUpdate(
  payload: Record<string, unknown>,
  actor: { type: 'user' | 'agent'; id: string } = { type: 'user', id: USER_ID }
) {
  const intent = coreIntentSchema.parse({
    intent: 'tasks.update',
    payload: {
      task_id: TASK_ID,
      ...payload,
    },
  })

  return executePlan({
    context: {
      tenant_id: TENANT_ID,
      hat_id: HAT_ID,
      actor,
      principal:
        actor.type === 'user' ? { type: 'human', id: USER_ID } : { type: 'agent', id: actor.id },
    },
    plan: buildPlanFromIntent(intent),
    gate: 'instant',
    traceId: 'trace-task-due-date',
    source: 'ui',
  })
}

async function executeTaskResultIntent(
  intentName: 'tasks.result.update' | 'tasks.result.finalize',
  payload: Record<string, unknown>,
  actor: { type: 'user' | 'agent'; id: string } = { type: 'agent', id: AGENT_ID },
  principal: { type: 'human' | 'agent'; id: string } = { type: 'human', id: USER_ID }
) {
  const intent = coreIntentSchema.parse({
    intent: intentName,
    payload: { result_id: RESULT_ID, ...payload },
  })

  return executePlan({
    context: {
      tenant_id: TENANT_ID,
      hat_id: HAT_ID,
      actor,
      principal,
    },
    plan: buildPlanFromIntent(intent),
    gate: 'instant',
    traceId: 'trace-task-result-artifact-authority',
    source: 'ui',
  })
}

describe('executePlan tasks.update due-date mapping', () => {
  beforeEach(() => {
    state.update.mockReset()
    state.update.mockResolvedValue({ id: TASK_ID, title: 'Task' })
    state.getResultById.mockReset()
    state.getResultById.mockResolvedValue({ id: RESULT_ID, task_id: TASK_ID })
    state.updateResult.mockReset()
    state.updateResult.mockResolvedValue({ id: RESULT_ID, task_id: TASK_ID, title: 'Result' })
    state.finalizeResult.mockReset()
    state.finalizeResult.mockResolvedValue({ id: RESULT_ID, task_id: TASK_ID, title: 'Result' })
  })

  it.each([
    ['omitted', {}, undefined],
    ['cleared', { due_date: null }, null],
    ['set', { due_date: '2026-09-01T00:00:00.000Z' }, new Date('2026-09-01T00:00:00.000Z')],
  ])('preserves a %s due date when calling TaskService', async (_, payload, expectedDueDate) => {
    await executeTaskUpdate(payload)

    expect(state.update).toHaveBeenCalledTimes(1)
    expect(state.update.mock.calls[0]?.[1]).toMatchObject({ dueDate: expectedDueDate })
  })
})

describe('executePlan tasks.update responsibility authority', () => {
  beforeEach(() => {
    state.update.mockReset()
    state.update.mockResolvedValue({ id: TASK_ID, title: 'Task' })
  })

  it('passes only an explicit user command to the Task writer', async () => {
    await executeTaskUpdate({ assigned_agent_id: USER_ID })
    expect(state.update.mock.calls[0]?.[1].responsibility).toBeUndefined()

    await executeTaskUpdate({
      responsibility: {
        responsible_employee_id: USER_ID,
        expected_mandate_version: 0,
      },
    })
    expect(state.update.mock.calls[1]?.[1].responsibility).toEqual({
      responsibleEmployeeId: USER_ID,
      expectedMandateVersion: 0,
    })
  })

  it('rejects an agent responsibility command before calling the Task writer', async () => {
    await expect(
      executeTaskUpdate(
        {
          responsibility: {
            responsible_employee_id: USER_ID,
            expected_mandate_version: 0,
          },
        },
        { type: 'agent', id: USER_ID }
      )
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' })
    expect(state.update).not.toHaveBeenCalled()
  })
})

describe('executePlan Task result mutation actor context', () => {
  beforeEach(() => {
    state.update.mockReset()
    state.update.mockResolvedValue({ id: TASK_ID, title: 'Task' })
    state.getResultById.mockReset()
    state.getResultById.mockResolvedValue({ id: RESULT_ID, task_id: TASK_ID })
    state.updateResult.mockReset()
    state.updateResult.mockResolvedValue({ id: RESULT_ID, task_id: TASK_ID, title: 'Result' })
    state.finalizeResult.mockReset()
    state.finalizeResult.mockResolvedValue({ id: RESULT_ID, task_id: TASK_ID, title: 'Result' })
  })

  it('passes the server-resolved human principal for an agent acting under that human context', async () => {
    await executeTaskResultIntent('tasks.result.update', {
      content_json: { principalUserId: OTHER_USER_ID },
    })

    expect(state.updateResult).toHaveBeenCalledTimes(1)
    expect(state.updateResult.mock.calls[0]?.[3]).toMatchObject({
      tenantId: TENANT_ID,
      actorType: 'ai_employee',
      actorId: AGENT_ID,
      principalUserId: USER_ID,
    })
    expect(state.updateResult.mock.calls[0]?.[2].contentJson).toEqual({
      principalUserId: OTHER_USER_ID,
    })
  })

  it('passes the same server principal to finalize and keeps ordinary user identity server-owned', async () => {
    await executeTaskResultIntent(
      'tasks.result.finalize',
      {},
      { type: 'user', id: USER_ID },
      { type: 'human', id: USER_ID }
    )

    expect(state.finalizeResult).toHaveBeenCalledTimes(1)
    expect(state.finalizeResult.mock.calls[0]?.[3]).toMatchObject({
      tenantId: TENANT_ID,
      actorType: 'user',
      actorId: USER_ID,
      principalUserId: USER_ID,
    })
  })
})
