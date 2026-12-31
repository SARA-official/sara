import { beforeEach, describe, expect, it, vi } from 'vitest'
import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const TASK_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const OWNER_ID = '44444444-4444-4444-8444-444444444444'

const state = vi.hoisted(() => ({
  getTaskForTenant: vi.fn(),
  loadTaskResponsibilityMandate: vi.fn(),
  inspectTaskSessionEvidence: vi.fn(),
}))

vi.mock('../../services/TaskService', () => ({
  taskService: { getTaskForTenant: state.getTaskForTenant },
}))
vi.mock('../../coordination/shared-work/responsibilityReadAdapter', () => ({
  TaskResponsibilityMandateReadAdapter: class {
    loadTaskResponsibilityMandate = state.loadTaskResponsibilityMandate
  },
}))
vi.mock('../../services/AgentSessionService', () => ({
  agentSessionService: { inspectTaskSessionEvidence: state.inspectTaskSessionEvidence },
}))

import { executePlan } from './executePlan'

async function readCurrentTask() {
  const intent = coreIntentSchema.parse({
    intent: 'tasks.read_current',
    payload: { task_id: TASK_ID },
  })
  return executePlan({
    context: {
      tenant_id: TENANT_ID,
      hat_id: '55555555-5555-4555-8555-555555555555',
      actor: { type: 'agent', id: AGENT_ID },
      principal: { type: 'agent', id: AGENT_ID },
    },
    plan: buildPlanFromIntent(intent),
    gate: 'instant',
    traceId: 'task-responsibility-read-test',
    source: 'agent_runtime',
  })
}

describe('tasks.read_current persisted responsibility', () => {
  beforeEach(() => {
    state.getTaskForTenant.mockReset().mockResolvedValue({
      id: TASK_ID,
      title: 'Current task',
      assigned_agent_id: AGENT_ID,
    })
    state.loadTaskResponsibilityMandate.mockReset().mockResolvedValue({
      taskExists: true,
      mandate: {
        responsibilityRef: `responsibility:${TASK_ID}`,
        responsibleEmployeeId: OWNER_ID,
        mandateVersion: 3,
      },
    })
    state.inspectTaskSessionEvidence.mockReset().mockResolvedValue({
      observedAt: '2026-09-29T01:00:00.000Z',
      evidence: [
        { kind: 'durable_queue', ref: 'event:event-1', reasonRef: null, reevaluateAt: null },
      ],
    })
  })

  it('shows the exact persisted mandate to the Task agent, never the assignee as owner', async () => {
    const result = await readCurrentTask()

    expect(state.getTaskForTenant).toHaveBeenCalledWith(TASK_ID, TENANT_ID)
    expect(state.loadTaskResponsibilityMandate).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      taskId: TASK_ID,
    })
    expect(result.data[0]).toMatchObject({
      type: 'tasks.read_current.result',
      task: {
        assigned_agent_id: AGENT_ID,
        responsibility_mandate: {
          responsibility_ref: `responsibility:${TASK_ID}`,
          responsible_employee_id: OWNER_ID,
          mandate_version: 3,
        },
        agent_session_evidence: {
          scope: 'partial',
          globalLiveness: 'not_assessed',
          coveredSources: [
            'agent_session',
            'agent_session_run',
            'agent_session_pending_event',
            'agent_session_step',
            'wait_request',
          ],
          pendingSources: ['P19_assignment', 'monitor', 'decision'],
          evidence: [{ kind: 'durable_queue', source: 'agent_session_pending_event' }],
        },
      },
    })
    expect(state.inspectTaskSessionEvidence).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      taskId: TASK_ID,
      responsibleEmployeeId: OWNER_ID,
    })
    expect(result.assistant_text).toContain('explicit responsibility mandate version 3')
    expect(result.assistant_text).toContain('no global liveness verdict')
  })

  it('discloses an absent explicit mandate instead of deriving it from assignment', async () => {
    state.loadTaskResponsibilityMandate.mockResolvedValue({ taskExists: true, mandate: null })

    const result = await readCurrentTask()
    expect(result.data[0]).toMatchObject({
      task: {
        assigned_agent_id: AGENT_ID,
        responsibility_mandate: null,
        agent_session_evidence: { scope: 'partial', evidence: [], globalLiveness: 'not_assessed' },
      },
    })
    expect(state.inspectTaskSessionEvidence).not.toHaveBeenCalled()
    expect(result.assistant_text).toContain('no explicit responsibility mandate')
  })

  it('fails closed when the canonical Task disappeared before the mandate read', async () => {
    state.loadTaskResponsibilityMandate.mockResolvedValue({ taskExists: false, mandate: null })

    await expect(readCurrentTask()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('does not read a mandate when the Task is absent from the actor tenant', async () => {
    state.getTaskForTenant.mockResolvedValue(null)

    await expect(readCurrentTask()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(state.getTaskForTenant).toHaveBeenCalledWith(TASK_ID, TENANT_ID)
    expect(state.loadTaskResponsibilityMandate).not.toHaveBeenCalled()
    expect(state.inspectTaskSessionEvidence).not.toHaveBeenCalled()
  })

  it('withholds partial evidence if mandate ownership changes during the read', async () => {
    state.loadTaskResponsibilityMandate
      .mockResolvedValueOnce({
        taskExists: true,
        mandate: {
          responsibilityRef: `responsibility:${TASK_ID}`,
          responsibleEmployeeId: OWNER_ID,
          mandateVersion: 3,
        },
      })
      .mockResolvedValueOnce({
        taskExists: true,
        mandate: {
          responsibilityRef: `responsibility:${TASK_ID}`,
          responsibleEmployeeId: AGENT_ID,
          mandateVersion: 4,
        },
      })

    await expect(readCurrentTask()).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(state.inspectTaskSessionEvidence).toHaveBeenCalledTimes(1)
  })

  it('does not surface cross-tenant AgentSession evidence when its source rejects the read', async () => {
    state.inspectTaskSessionEvidence.mockRejectedValue(
      Object.assign(new Error('Runtime liveness evidence crossed tenants.'), {
        code: 'RESPONSIBILITY_TENANT_MISMATCH',
      })
    )
    await expect(readCurrentTask()).rejects.toMatchObject({
      code: 'RESPONSIBILITY_TENANT_MISMATCH',
    })
  })
})
