import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../services/ProposalService', () => ({
  proposalService: { accept: vi.fn(), getByIdForTenant: vi.fn() },
}))
vi.mock('../../services/TaskService', () => ({ taskService: { create: vi.fn() } }))

import { acceptFlorenceEmailFollowup } from './FlorenceEmailFollowupAcceptance'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const proposalId = '33333333-3333-4333-8333-333333333333'
const hatId = '44444444-4444-4444-8444-444444444444'
const emailId = '55555555-5555-4555-8555-555555555555'
const dueDate = '2026-10-08T09:30:00.000Z'

function proposal(overrides: Record<string, unknown> = {}) {
  return {
    id: proposalId,
    tenant_id: tenantId,
    interaction_id: '66666666-6666-4666-8666-666666666666',
    agent_id: '77777777-7777-4777-8777-777777777777',
    hat_id: hatId,
    person_id: null,
    project_id: null,
    type: 'next_action',
    status: 'proposed',
    title: 'Follow up by email',
    summary: null,
    original_text: 'Email follow-up',
    final_text: null,
    actions: [
      {
        tool: 'task.create',
        intent: 'tasks.create',
        requires_approval: true,
        payload_preview: { title: 'Follow up with Alex', description: 'Ask about the quote', due_date: dueDate },
      },
    ],
    plan: {
      source: {
        source_feature: 'mails',
        source_route: '/feed',
        source_entity_type: 'email_message',
        source_entity_id: emailId,
        source_type: 'email_message',
        source_id: emailId,
        tenant_id: tenantId,
        user_id: userId,
        hat_id: hatId,
      },
    },
    source_automation_run_id: null,
    auto_execute: false,
    was_edited: false,
    feedback_notes: null,
    cost_tokens: 0,
    performance_metrics: {
      source_feature: 'mails',
      source_route: '/feed',
      source_entity_type: 'email_message',
      source_entity_id: emailId,
    },
    accepted_at: null,
    executed_at: null,
    created_at: new Date('2026-09-28T00:00:00.000Z'),
    updated_at: new Date('2026-09-28T00:00:00.000Z'),
    ...overrides,
  } as any
}

function dependencies(overrides: Record<string, unknown> = {}) {
  let currentProposal = proposal()
  let task: { id: string } | undefined
  const deps = {
    withLock: vi.fn(async (_key: string, work: () => Promise<unknown>) => {
      const previousProposal = currentProposal
      const previousTask = task
      try {
        return await work()
      } catch (error) {
        // Match the production transaction: neither lifecycle row commits on a failed Task write.
        currentProposal = previousProposal
        task = previousTask
        throw error
      }
    }),
    getProposal: vi.fn(async (id: string, tenant: string) =>
      id === currentProposal.id && tenant === currentProposal.tenant_id ? currentProposal : undefined
    ),
    getSource: vi.fn(async (tenant: string, user: string, source: string) =>
      tenant === tenantId && user === userId && source === emailId ? { id: emailId } : undefined
    ),
    getTask: vi.fn(async () => task),
    acceptProposal: vi.fn(async () => {
      currentProposal = { ...currentProposal, status: 'accepted' }
      return currentProposal
    }),
    createTask: vi.fn(async () => {
      task = { id: '88888888-8888-4888-8888-888888888888' }
      return task
    }),
    afterCommit: vi.fn(async () => undefined),
    ...overrides,
  }
  return { deps: deps as any, getProposal: () => currentProposal, getTask: () => task }
}

const actorContext = { actorType: 'user', actorId: userId } as any
const input = { proposalId, tenantId, userId, reviewerUserId: userId, actorContext }

describe('acceptFlorenceEmailFollowup', () => {
  it('leaves unrelated proposals to the existing generic Accept action', async () => {
    const { deps } = dependencies({
      getProposal: vi.fn(async () => proposal({ performance_metrics: {}, plan: {} })),
    })
    await expect(acceptFlorenceEmailFollowup(input, deps)).resolves.toMatchObject({
      handled: false,
      task: null,
    })
    expect(deps.withLock).not.toHaveBeenCalled()
    expect(deps.createTask).not.toHaveBeenCalled()
  })

  it('denies a different tenant, mailbox user, or mismatched email source', async () => {
    const wrongTenant = dependencies()
    await expect(
      acceptFlorenceEmailFollowup({ ...input, tenantId: '99999999-9999-4999-8999-999999999999' }, wrongTenant.deps)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    const wrongUser = dependencies()
    await expect(
      acceptFlorenceEmailFollowup({ ...input, userId: '99999999-9999-4999-8999-999999999999' }, wrongUser.deps)
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' })
    expect(wrongUser.deps.createTask).not.toHaveBeenCalled()

    const nonUserActor = dependencies()
    await expect(
      acceptFlorenceEmailFollowup(
        { ...input, actorContext: { actorType: 'agent' } as any },
        nonUserActor.deps
      )
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' })
    expect(nonUserActor.deps.createTask).not.toHaveBeenCalled()

    const wrongSource = dependencies({
      getProposal: vi.fn(async () =>
        proposal({
          performance_metrics: { ...proposal().performance_metrics, source_entity_id: '99999999-9999-4999-8999-999999999999' },
        })
      ),
    })
    await expect(acceptFlorenceEmailFollowup(input, wrongSource.deps)).rejects.toMatchObject({
      code: 'POLICY_VIOLATION',
    })
    expect(wrongSource.deps.getSource).not.toHaveBeenCalled()
    expect(wrongSource.deps.createTask).not.toHaveBeenCalled()
  })

  it('creates the exact reviewed Task due date and carries the email reference', async () => {
    const { deps } = dependencies()

    const result = await acceptFlorenceEmailFollowup(input, deps)

    expect(result).toMatchObject({ handled: true, proposal: { status: 'accepted' }, task: { id: expect.any(String) }, taskCreated: true })
    expect(deps.createTask).toHaveBeenCalledOnce()
    const [taskInput, actor] = deps.createTask.mock.calls[0]
    expect(taskInput).toMatchObject({
      tenantId,
      originProposalId: proposalId,
      hatId,
      title: 'Follow up with Alex',
      description: `Ask about the quote\n\nSource email: email_message:${emailId}`,
      status: 'todo',
    })
    expect(taskInput.dueDate).toEqual(new Date(dueDate))
    expect(actor).toBe(actorContext)
    expect(deps.getSource).toHaveBeenCalledWith(tenantId, userId, emailId)
  })

  it('replays an accepted proposal with its existing Task without creating a duplicate', async () => {
    const { deps } = dependencies()
    const first = await acceptFlorenceEmailFollowup(input, deps)
    const second = await acceptFlorenceEmailFollowup(input, deps)

    expect(first.taskCreated).toBe(true)
    expect(second).toMatchObject({ handled: true, proposal: { status: 'accepted' }, task: first.task, taskCreated: false })
    expect(deps.acceptProposal).toHaveBeenCalledOnce()
    expect(deps.acceptProposal).toHaveBeenCalledWith(proposalId, tenantId, userId)
    expect(deps.createTask).toHaveBeenCalledOnce()
  })

  it('does not disclose an existing Task after the source email becomes unreadable', async () => {
    const { deps } = dependencies()
    await acceptFlorenceEmailFollowup(input, deps)
    deps.getSource.mockResolvedValue(undefined)

    await expect(acceptFlorenceEmailFollowup(input, deps)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(deps.createTask).toHaveBeenCalledOnce()
  })

  it('rolls back Accept with a failed Task write and retries the whole atomic action', async () => {
    const createTask = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary task write failure'))
      .mockResolvedValueOnce({ id: '88888888-8888-4888-8888-888888888888' })
    const { deps, getProposal } = dependencies({ createTask })

    await expect(acceptFlorenceEmailFollowup(input, deps)).rejects.toThrow('temporary task write failure')
    expect(getProposal()).toMatchObject({ status: 'proposed' })
    expect(deps.afterCommit).not.toHaveBeenCalled()
    const retry = await acceptFlorenceEmailFollowup(input, deps)

    expect(retry).toMatchObject({ handled: true, proposal: { status: 'accepted' }, taskCreated: true })
    expect(deps.acceptProposal).toHaveBeenCalledTimes(2)
    expect(deps.createTask).toHaveBeenCalledTimes(2)
    expect(deps.afterCommit).toHaveBeenCalledOnce()
  })
})
