import { beforeEach, describe, expect, it, vi } from 'vitest'
import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const AGENT_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_AGENT_ID = '33333333-3333-4333-8333-333333333333'
const BOARD_ID = '44444444-4444-4444-8444-444444444444'
const TASK_ID = '55555555-5555-4555-8555-555555555555'
const HAT_ID = '66666666-6666-4666-8666-666666666666'

const state = vi.hoisted(() => ({
  create: vi.fn(),
}))

vi.mock('../../services/TaskService', () => ({
  taskService: {
    create: state.create,
  },
}))

import { executePlan } from './executePlan'

function executeTaskCreate(assignedAgentId: string | null | undefined) {
  const intent = coreIntentSchema.parse({
    intent: 'tasks.create',
    payload: {
      title: 'Prepare customer research',
      board_id: BOARD_ID,
      assigned_agent_id: assignedAgentId,
    },
  })

  return executePlan({
    context: {
      tenant_id: TENANT_ID,
      hat_id: HAT_ID,
      actor: { type: 'agent', id: AGENT_ID },
      principal: { type: 'agent', id: AGENT_ID },
    },
    plan: buildPlanFromIntent(intent),
    gate: 'instant',
    traceId: 'trace-task-create-assignment-authority',
    source: 'ui',
  })
}

describe('executePlan task.create employee assignment authority', () => {
  beforeEach(() => {
    state.create.mockReset().mockResolvedValue({
      id: TASK_ID,
      title: 'Prepare customer research',
      status: 'todo',
    })
  })

  it('allows an agent to create a task assigned to itself', async () => {
    await executeTaskCreate(AGENT_ID)

    expect(state.create).toHaveBeenCalledTimes(1)
    expect(state.create.mock.calls[0]?.[0]).toMatchObject({ assignedAgentId: AGENT_ID })
  })

  it('denies cross-employee assignment before the Task writer is called', async () => {
    await expect(executeTaskCreate(OTHER_AGENT_ID)).rejects.toMatchObject({
      code: 'POLICY_VIOLATION',
      statusCode: 403,
    })
    expect(state.create).not.toHaveBeenCalled()
  })

  it('continues to allow an unassigned agent-created task', async () => {
    await executeTaskCreate(undefined)

    expect(state.create).toHaveBeenCalledTimes(1)
    expect(state.create.mock.calls[0]?.[0]).toMatchObject({ assignedAgentId: undefined })
  })
})
