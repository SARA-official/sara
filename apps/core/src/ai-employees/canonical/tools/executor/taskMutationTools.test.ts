import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  execute: vi.fn(),
  readExactSubject: vi.fn(),
  readTaskContactIds: vi.fn(),
  closedTasks: vi.fn(async (_db: unknown, _tenant: string, _ids: readonly string[]) => new Set<string>()),
  provenanceWhere: [] as unknown[][],
}))
vi.mock('../../../../coreengine', () => ({ coreEngine: { execute: state.execute } }))
// The real statement runs in src/tests/work/task-tools.integration.spec.ts.
vi.mock('../../../../db/repositories/taskContacts', () => ({ readTaskContactIds: state.readTaskContactIds }))
vi.mock('../../../../db/repositories/objectRef', async original => ({ ...await original<object>(), findTasksClosedToAi: state.closedTasks }))
vi.mock('../../../../services/read-adapters/KnowledgeAtomicReadGateway', () => ({
  KnowledgeAtomicReadGateway: class { readExactSubject = state.readExactSubject },
}))

vi.mock('../../../../records/task/links', () => ({ refusedTaskLink: async () => undefined }))
import {
  canonicalTaskMutationIdempotencyKey,
  executeCanonicalAgentTaskMutationTool,
} from './taskMutationTools'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const AGENT = '33333333-3333-4333-8333-333333333333'
const TASK = '44444444-4444-4444-8444-444444444444'
const FOREIGN = '55555555-5555-4555-8555-555555555555'
const CONTACT = '66666666-6666-4666-8666-666666666666'
const SECOND_CONTACT = '77777777-7777-4777-8777-777777777777'

function agreement(wording: string, validUntil: string | null) {
  return {
    qualifiers: { schema_id: 'agreement.v1', schema_version: 1,
      fields: { confirmation: 'confirmed', confirmed_by_class: 'owner' } },
    value: { type: 'structured', schema_id: 'decision.v1', fields: { summary: wording } },
    valid_until: validUntil,
    confirmation_state: 'confirmed',
  }
}

function context(
  toolName: 'task_update' | 'task_delete',
  payload: Record<string, unknown>,
  options: {
    owner?: string | null
    assignee?: string | null
    exists?: boolean
    userId?: string | null
    stepId?: string
    chat?: boolean
    creatorAgentId?: string | null
    chatOriginUserId?: string | null
  } = {}
): CanonicalAgentExecutorContext {
  const task =
    options.exists === false
      ? undefined
      : {
          id: TASK,
          created_by_user_profile_id: options.owner === undefined ? USER : options.owner,
          assignee_user_profile_id: options.assignee ?? null,
          created_by_agent_id:
            options.creatorAgentId === undefined ? AGENT : options.creatorAgentId,
        }
  const provenanceQuery = {
    innerJoin() {
      return this
    },
    select() {
      return this
    },
    where(...args: unknown[]) {
      state.provenanceWhere.push(args)
      return this
    },
    whereRef(...args: unknown[]) {
      state.provenanceWhere.push(args)
      return this
    },
    executeTakeFirst: async () =>
      options.chatOriginUserId === input.userId ? { id: 'original-task-create-step' } : undefined,
  }
  const db = {
    selectFrom(table: string) {
      if (table === 'agent_session_step as step') return provenanceQuery
      return {
        select() {
          return this
        },
        where() {
          return this
        },
        executeTakeFirst: async () => (table === 'task' ? task : undefined),
      }
    },
  }
  const input: CanonicalAgentExecutorInput = {
    tenantId: TENANT,
    userId: options.userId === undefined ? USER : options.userId,
    agentId: AGENT,
    toolName,
    payload,
    runtime: {
      sessionId: 'session-1',
      runId: 'run-1',
      stepId: options.stepId ?? 'step-1',
      chatThreadId: options.chat === false ? null : 'thread-1',
      chatTurnId: options.chat === false ? null : 'turn-1',
    },
  }
  return {
    db: db as unknown as CanonicalAgentExecutorContext['db'],
    input,
    parsed: { data: payload },
  }
}

describe('canonical task mutation tools', () => {
  beforeEach(() => {
    state.readTaskContactIds.mockReset().mockResolvedValue([])
    state.readExactSubject.mockReset().mockResolvedValue({
      records: [], omittedCount: 0, exactSubject: { complete: true, limitations: [] },
    })
    state.execute.mockReset().mockImplementation(async (command) => ({
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data:
        command.raw_intent.intent === 'tasks.update'
          ? [{ type: 'tasks.update.result', task: { id: TASK } }]
          : [{ type: 'tasks.delete.result', task_id: TASK }],
    }))
    state.provenanceWhere.length = 0
  })

  it.each(['TEST changed description', ''])('passes an explicit description through the existing writer and returns the committed value: %j', async description => {
    state.execute.mockResolvedValue({status:'success',execution:{status:'executed'},data:[
      {type:'tasks.update.result',task:{id:TASK,title:'Authoritative TEST title',description,updated_at:'2026-11-08T01:00:00Z'}},
    ]})
    const result = JSON.parse((await executeCanonicalAgentTaskMutationTool(context('task_update',{task_id:TASK,description})))!)
    expect(state.execute.mock.calls[0][0].raw_intent).toEqual({intent:'tasks.update',payload:{task_id:TASK,description}})
    expect(result).toMatchObject({status:'updated',what:'task',where:`task:${TASK}`,id:TASK,outcome:'executed',state_after:{description,updated_at:'2026-11-08T01:00:00Z'},transition:'updated'})
    expect(result.display_labels).toEqual({de:{name:'Authoritative TEST title'},en:{name:'Authoritative TEST title'}})
  })

  it('does not claim an update when CoreEngine reports no effect', async () => {
    state.execute.mockResolvedValue({status:'success',execution:{status:'noop',mutation_count:0},data:[
      {type:'tasks.update.result',task:{id:TASK,description:'TEST unchanged'}},
    ]})
    const result = await executeCanonicalAgentTaskMutationTool(context('task_update',{task_id:TASK,description:'TEST unchanged'}))
    expect(JSON.parse(result!)).toMatchObject({status:'executed_no_effect',outcome:'executed_no_effect',transition:'none'})
  })

  it('refuses description changes for another workspace user before dispatch', async () => {
    const result = await executeCanonicalAgentTaskMutationTool(context('task_update',
      {task_id:TASK,description:'TEST forbidden'}, {owner:FOREIGN}))
    expect(JSON.parse(result!)).toMatchObject({error_code:'POLICY_DENIED'})
    expect(state.readExactSubject).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('reads current agreements for the authorized task and its stored contact before writing', async () => {
    state.readTaskContactIds.mockResolvedValue([CONTACT])
    const expires = '2027-01-08T12:00:00Z'
    state.readExactSubject.mockImplementation(async ({ subject }) => ({
      records: subject.type === 'task'
        ? [agreement('The task agreement.', expires), { qualifiers: { schema_id: 'empty.v1' } }]
        : [agreement('The linked contact agreement.', null)],
      omittedCount: 0,
      exactSubject: { complete: true, limitations: [] },
    }))
    state.execute.mockImplementationOnce(async () => {
      expect(state.readExactSubject).toHaveBeenCalledTimes(2)
      return { status: 'success', execution: { status: 'executed' },
        data: [{ type: 'tasks.update.result', task: { id: TASK, priority: 'high' } }] }
    })
    const result = await executeCanonicalAgentTaskMutationTool(context('task_update',
      { task_id: TASK, priority: 'high', contact_id: FOREIGN }))
    // A contact named in the change is linked (after the check that task creation makes too). The
    // agreements are still those of the stored contact.
    expect(state.readTaskContactIds).toHaveBeenCalledWith(expect.anything(), TENANT, TASK)
    for (const subject of [{ type: 'task', id: TASK }, { type: 'contact', id: CONTACT }]) {
      expect(state.readExactSubject).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT, userId: USER, subject, label: 'chat.confirmed_decision', sourceState: 'active',
      }))
    }
    expect(state.execute.mock.calls[0][0].raw_intent).toEqual({
      intent: 'tasks.update', payload: { task_id: TASK, priority: 'high', contact_id: FOREIGN },
    })
    expect(JSON.parse(result!)).toMatchObject({
      status: 'updated', state_after: { priority: 'high' },
      agreement_advice: { advisory: true, records: [
        { handle: 'Agreement 1', reason: 'Matches the task being updated', scope: 'Task being updated',
          valid_until: expires, alternative: null, wording: 'The task agreement.' },
        { handle: 'Agreement 2', reason: 'Matches the linked contact', scope: 'Linked contact',
          valid_until: null, alternative: null, wording: 'The linked contact agreement.' },
      ] },
    })
  })

  it('keeps the existing write outcome when an advisory read fails or a source is unavailable', async () => {
    state.readTaskContactIds.mockResolvedValue([CONTACT])
    state.readExactSubject.mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce(null)
    const result = await executeCanonicalAgentTaskMutationTool(context('task_update',
      { task_id: TASK, priority: 'high' }))

    expect(JSON.parse(result!)).toMatchObject({
      status: 'updated',
      agreement_advice: { advisory: true, checks: [
        { scope: 'Task being updated', status: 'not_checked' },
        { scope: 'Linked contact', status: 'unavailable' },
      ], records: [] },
    })
    expect(state.execute).toHaveBeenCalledTimes(1)
  })

  it('reads the agreements of every contact of the task', async () => {
    state.readTaskContactIds.mockResolvedValue([CONTACT, SECOND_CONTACT])
    state.readExactSubject.mockImplementation(async ({ subject }) => ({
      records: [agreement(`Agreed about ${subject.id}`, null)], omittedCount: 0,
      exactSubject: { complete: true, limitations: [] },
    }))
    const result = await executeCanonicalAgentTaskMutationTool(context('task_update', { task_id: TASK, priority: 'high' }))
    expect(JSON.parse(result!).agreement_advice.records.map((record: { subject_ref: string }) => record.subject_ref))
      .toEqual([`task:${TASK}`, `contact:${CONTACT}`, `contact:${SECOND_CONTACT}`])
  })

  it('changes the task and says so when its contacts cannot be read', async () => {
    state.readTaskContactIds.mockRejectedValue(new Error('read failed'))
    const result = await executeCanonicalAgentTaskMutationTool(context('task_update', { task_id: TASK, priority: 'high' }))
    expect(JSON.parse(result!)).toMatchObject({
      status: 'updated',
      agreement_advice: { checks: [
        { scope: 'Task being updated', status: 'complete' },
        { scope: 'Linked contact', status: 'not_checked' },
      ] },
    })
  })

  it('updates only the requested fields through CoreEngine using server authority', async () => {
    const result = await executeCanonicalAgentTaskMutationTool(
      context('task_update', {
        task_id: TASK,
        priority: 'high',
        due_date: '2026-10-02T09:00:00Z',
        tenant_id: FOREIGN,
        actor_id: FOREIGN,
        responsibility: { responsible_employee_id: FOREIGN },
      })
    )
    expect(JSON.parse(result as string)).toMatchObject({ status: 'updated', task_id: TASK })
    expect(state.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: TENANT,
        actor: { type: 'agent', id: AGENT },
        idempotency_key: expect.any(String),
        raw_intent: {
          intent: 'tasks.update',
          payload: { task_id: TASK, priority: 'high', due_date: '2026-10-02T09:00:00Z' },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: TENANT })
    )
  })

  it('passes explicit queue routing through the existing Task update intent', async () => {
    await executeCanonicalAgentTaskMutationTool(
      context('task_update', {
        task_id: TASK,
        ai_assignment_mode: 'team_queue',
        ai_routing_keys: ['research'],
      })
    )
    expect(state.execute.mock.calls[0][0].raw_intent).toEqual({
      intent: 'tasks.update',
      payload: {
        task_id: TASK,
        ai_assignment_mode: 'team_queue',
        ai_routing_keys: ['research'],
      },
    })
  })

  it('deletes through the canonical soft-delete operation', async () => {
    const result = await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK })
    )
    expect(JSON.parse(result as string)).toMatchObject({ status: 'deleted', task_id: TASK })
    expect(state.readExactSubject).not.toHaveBeenCalled()
    expect(state.execute.mock.calls[0][0].raw_intent).toEqual({
      intent: 'tasks.delete',
      payload: { task_id: TASK },
    })
    expect(state.execute.mock.calls[0][0]).toMatchObject({
      source: 'chat',
      principal_type: 'human',
      principal_id: USER,
      thread_id: 'thread-1',
    })
    expect(state.execute.mock.calls[0][1]).toMatchObject({
      authenticatedUserId: USER,
      authenticatedChatTurnId: 'turn-1',
    })
  })

  it('leaves a background delete under agent autonomy', async () => {
    await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK }, { chat: false })
    )
    expect(state.execute.mock.calls[0][0]).toMatchObject({ principal_type: 'agent' })
    expect(state.execute.mock.calls[0][1].authenticatedChatTurnId).toBeUndefined()
  })

  it('allows explicit owner Chat deletion of a Task created for that user by SARA', async () => {
    const result = await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK }, { owner: null, chatOriginUserId: USER })
    )
    expect(JSON.parse(result as string)).toMatchObject({ status: 'deleted', task_id: TASK })
    expect(state.provenanceWhere).toEqual(
      expect.arrayContaining([
        ['turn.requested_by_user_id', '=', USER],
        ['thread.owner_user_id', '=', USER],
        ['action.actor_id', '=', AGENT],
        ['step.tool_key', '=', 'task_create'],
      ])
    )
    expect(state.execute).toHaveBeenCalledTimes(1)
  })

  it('types the Task ID bound inside the PostgreSQL JSON provenance predicate', async () => {
    await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK }, { owner: null, chatOriginUserId: USER })
    )
    const predicate = state.provenanceWhere.find(
      ([value]) => value && typeof value === 'object' && 'toOperationNode' in value
    )?.[0] as
      | { toOperationNode: () => { sqlFragments: string[]; parameters: unknown[] } }
      | undefined

    const node = predicate?.toOperationNode()
    expect(node?.sqlFragments.join('?')).toContain("jsonb_build_object('id', ?::text)")
    expect(node?.parameters[0]).toMatchObject({ kind: 'ValueNode', value: TASK })
  })

  it('does not mistake another member using the same employee for the task owner', async () => {
    const foreignMember = await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK }, { owner: null, chatOriginUserId: FOREIGN })
    )
    const background = await executeCanonicalAgentTaskMutationTool(
      context(
        'task_delete',
        { task_id: TASK },
        { owner: null, chatOriginUserId: USER, chat: false }
      )
    )
    expect(JSON.parse(foreignMember as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(JSON.parse(background as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(foreignMember).toContain('task_requester_unverified')
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('does not lock the acting user out of a task assigned to them by another member', async () => {
    const result = await executeCanonicalAgentTaskMutationTool(
      context(
        'task_update',
        { task_id: TASK, priority: 'medium' },
        { owner: FOREIGN, assignee: USER }
      )
    )
    expect(JSON.parse(result as string)).toMatchObject({ status: 'updated', task_id: TASK })
    expect(state.execute).toHaveBeenCalledTimes(1)
  })

  it('refuses another user, missing tasks, absent actor, and ambiguous assignees', async () => {
    const foreign = await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK }, { owner: FOREIGN })
    )
    const missing = await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK }, { exists: false })
    )
    const anonymous = await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK }, { userId: null })
    )
    const doubleAssignee = await executeCanonicalAgentTaskMutationTool(
      context('task_update', {
        task_id: TASK,
        assignee_user_profile_id: USER,
        assigned_agent_id: AGENT,
      })
    )
    const ownerless = await executeCanonicalAgentTaskMutationTool(
      context('task_delete', { task_id: TASK }, { owner: null })
    )
    expect(JSON.parse(foreign as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(JSON.parse(missing as string)).toMatchObject({ error_code: 'NOT_FOUND' })
    expect(JSON.parse(anonymous as string)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
    })
    expect(JSON.parse(doubleAssignee as string)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
    })
    expect(JSON.parse(ownerless as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('deduplicates one step replay but not a new step, and never claims a missing result', async () => {
    const first = context('task_delete', { task_id: TASK })
    const next = context('task_delete', { task_id: TASK }, { stepId: 'step-2' })
    expect(canonicalTaskMutationIdempotencyKey(first.input, first.parsed.data)).not.toBe(
      canonicalTaskMutationIdempotencyKey(next.input, next.parsed.data)
    )
    state.execute.mockResolvedValueOnce({
      status: 'success',
      execution: { status: 'executed' },
      data: [],
    })
    const missing = await executeCanonicalAgentTaskMutationTool(first)
    expect(JSON.parse(missing as string)).toMatchObject({ error_code: 'EXECUTION_ERROR' })
  })

  it.each(['task_update', 'task_delete'] as const)('answers %s of a task that is closed to AI like a closed contact, and changes nothing', async (tool) => {
    state.closedTasks.mockResolvedValueOnce(new Set([TASK]))
    const result = JSON.parse((await executeCanonicalAgentTaskMutationTool(context(tool, { task_id: TASK, ...(tool === 'task_update' ? { description: 'x' } : {}) })))!)
    expect(result.message).toContain('The selected task is not available to this workspace AI context.')
    expect(state.closedTasks).toHaveBeenCalledWith(expect.anything(), TENANT, [TASK])
    expect(state.execute).not.toHaveBeenCalled()
  })
})
