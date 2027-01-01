import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('kysely', () => ({
  sql: vi.fn((_strings: TemplateStringsArray, ...values: unknown[]) => {
    const fragment: any = {
      mockValue: values[0],
      as: vi.fn(() => fragment),
      execute: vi.fn(async () => ({ rows: [{ present: 1 }] })),
    }
    return fragment
  }),
}))
vi.mock('../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('./workflow/WorkflowRuntimeService', () => ({
  workflowRuntimeService: { resumeBlockedRunFromApproval: vi.fn() },
}))
vi.mock('./AgenticEngineService', () => ({
  agenticEngineService: { publishEvent: vi.fn() },
}))

const { emitLifecycle } = vi.hoisted(() => ({
  emitLifecycle: vi.fn(async () => 'event-1'),
}))
vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: emitLifecycle },
}))

import type { Database } from '../config/database'
import type { Kysely } from 'kysely'
import { coreEngine } from '../coreengine'
import { workflowRuntimeService } from './workflow/WorkflowRuntimeService'
import { ActionApprovalService } from './ActionApprovalService'
import {
  buildActionApprovalPredictionCapture,
  type ActionApprovalPredictionSource,
  type DecisionObservationService,
} from './DecisionObservationService'

/** Keep the observation spy's first call typed for the existing action-approval capture contract. */
type ApprovalChoiceCapture = Parameters<
  DecisionObservationService['captureActionApprovalDecisionBestEffort']
>[0]

function captureSpy(committed?: () => boolean) {
  return vi.fn(async (_capture: ApprovalChoiceCapture) => {
    if (committed && !committed()) throw new Error('choice transaction has not committed')
    return 'recorded' as const
  })
}

function firstCapture(spy: ReturnType<typeof captureSpy>): ApprovalChoiceCapture {
  const capture = spy.mock.calls[0]?.[0]
  if (!capture) throw new Error('expected a decision observation capture')
  return capture
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const ACTION = '33333333-3333-4333-8333-333333333333'
const REVISION = '2026-10-08 09:30:00.123456+00'

function database(
  intentJson: unknown = { intent: 'email.send', payload: {} },
  options: { agenticNeedsInput?: boolean } = {}
) {
  const row = {
    id: ACTION,
    tenant_id: TENANT,
    hat_id: null,
    source: 'agentic',
    actor_type: 'user',
    actor_id: USER,
    status: 'queued',
    approval_state: 'pending',
    approval_revision_token: REVISION,
    updated_at: new Date('2026-10-08T09:30:00.123Z'),
    plan_json: {},
    intent_json: intentJson,
  }
  const state = { committed: false, failNextUpdateExecute: false }
  let selectedTable = ''
  const select = {
    selectAll: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    forUpdate: vi.fn().mockReturnThis(),
    forNoKeyUpdate: vi.fn().mockReturnThis(),
    executeTakeFirst: vi.fn(async () => {
      if (selectedTable === 'automation_run_item as item') return undefined
      if (selectedTable === 'agent_steps as step') {
        return options.agenticNeedsInput ? { id: 'step-1', run_status: 'needs_input' } : undefined
      }
      return row.approval_state === 'pending' ? row : undefined
    }),
  }
  const update: any = {
    set: vi.fn((values: Record<string, unknown>) => {
      const normalized = Object.fromEntries(
        Object.entries(values).map(([key, value]) => {
          const mockValue = (value as { mockValue?: unknown } | null)?.mockValue
          return [key, typeof mockValue === 'string' ? JSON.parse(mockValue) : value]
        })
      )
      Object.assign(row, normalized)
      return update
    }),
    where: vi.fn().mockReturnThis(),
    returning: vi.fn().mockReturnThis(),
    executeTakeFirst: vi.fn(async () => ({ id: ACTION })),
    execute: vi.fn(async () => {
      if (state.failNextUpdateExecute) {
        state.failNextUpdateExecute = false
        throw new Error('simulated result write failure')
      }
      return []
    }),
  }
  const trx = {
    selectFrom: vi.fn((table: string) => {
      selectedTable = table
      return select
    }),
    updateTable: vi.fn(() => update),
  }
  return {
    state,
    row,
    db: {
      transaction: vi.fn(() => ({
        execute: async (callback: (transaction: typeof trx) => Promise<unknown>) => {
          const result = await callback(trx)
          state.committed = true
          return result
        },
      })),
      updateTable: vi.fn(() => update),
      selectFrom: vi.fn((table: string) => {
        selectedTable = table
        return select
      }),
    } as unknown as Kysely<Database>,
  }
}

describe('ActionApprovalService decision observation capture', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(coreEngine.execute).mockReset()
    vi.mocked(workflowRuntimeService.resumeBlockedRunFromApproval).mockReset()
    vi.mocked(workflowRuntimeService.resumeBlockedRunFromApproval).mockResolvedValue({
      resumed: false,
      reason: 'no_workflow_run',
    } as never)
  })

  it('captures an approval only after the record-only grant commits', async () => {
    const { db, state } = database()
    const captureChoice = captureSpy(() => state.committed)
    const service = new ActionApprovalService(db, {
      captureActionApprovalDecisionBestEffort: captureChoice,
    })

    await service.approveAction({
      tenantId: TENANT,
      userId: USER,
      actionLogId: ACTION,
      executionMode: 'record_only',
      comment: 'This exact send is expected.',
    })

    expect(captureChoice).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        userId: USER,
        actionLogId: ACTION,
        options: ['approved', 'denied'],
        actualChoice: 'approved',
        explicitRationale: 'This exact send is expected.',
        sourceRefs: expect.arrayContaining([`action_approval:${ACTION}`]),
        idempotencyKey: expect.stringContaining('action_approval_prediction'),
        decisionContextHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
    )
  })

  it('records an edited payload as a standalone choice context, not against the original prediction', async () => {
    const originalIntent = { intent: 'tasks.update', payload: { task_id: 'old-task' } }
    const { db } = database(originalIntent)
    const captureChoice = captureSpy()
    const service = new ActionApprovalService(db, {
      captureActionApprovalDecisionBestEffort: captureChoice,
    })
    const originalCapture = buildActionApprovalPredictionCapture({
      tenantId: TENANT,
      userId: USER,
      action: {
        id: ACTION,
        tenant_id: TENANT,
        hat_id: null,
        source: 'agentic',
        actor_type: 'user',
        actor_id: USER,
        status: 'queued',
        approval_state: 'pending',
        intent_json: originalIntent,
        approval_revision_token: REVISION,
      } satisfies ActionApprovalPredictionSource,
    })

    await service.approveAction({
      tenantId: TENANT,
      userId: USER,
      actionLogId: ACTION,
      modifiedPayload: { task_id: 'new-task' },
      executionMode: 'record_only',
    })

    const editedChoice = firstCapture(captureChoice)
    expect(editedChoice.decisionContextHash).not.toBe(originalCapture.decisionContextHash)
    expect(editedChoice.idempotencyKey).not.toBe(originalCapture.idempotencyKey)
    expect(editedChoice.sourceRefs).toEqual(originalCapture.sourceRefs)
    expect(editedChoice.situation.intent_json).toEqual({
      intent: 'tasks.update',
      payload: { task_id: 'new-task' },
    })
    expect(editedChoice.objectRefs).toEqual(['task:new-task'])
  })

  it('rejects a stale displayed revision before claiming or capturing the owner choice', async () => {
    const { db, state } = database()
    const captureChoice = captureSpy()
    const service = new ActionApprovalService(db, {
      captureActionApprovalDecisionBestEffort: captureChoice,
    })

    await expect(
      service.rejectAction({
        tenantId: TENANT,
        userId: USER,
        actionLogId: ACTION,
        expectedRevision: '2026-10-08 09:29:59.999999+00',
        expectedSourceHash: 'a'.repeat(64),
      })
    ).rejects.toThrow('Approval source changed')
    expect(state.committed).toBe(false)
    expect(captureChoice).not.toHaveBeenCalled()
  })

  it('makes repeated choices idempotent by allowing only the first pending-to-choice claim', async () => {
    const { db } = database()
    const captureChoice = captureSpy()
    const service = new ActionApprovalService(db, {
      captureActionApprovalDecisionBestEffort: captureChoice,
    })

    await service.rejectAction({ tenantId: TENANT, userId: USER, actionLogId: ACTION })
    await expect(
      service.rejectAction({ tenantId: TENANT, userId: USER, actionLogId: ACTION })
    ).rejects.toThrow('no longer pending')
    expect(captureChoice).toHaveBeenCalledOnce()
  })

  it('executes only after the claim commits and never executes a repeated approval choice', async () => {
    const { db, state } = database()
    const service = new ActionApprovalService(db)
    vi.mocked(coreEngine.execute).mockResolvedValue({
      status: 'success',
      execution: { status: 'success' },
      trace_id: 'trace-1',
    } as never)

    await service.approveAction({ tenantId: TENANT, userId: USER, actionLogId: ACTION })
    await expect(
      service.approveAction({ tenantId: TENANT, userId: USER, actionLogId: ACTION })
    ).rejects.toThrow('no longer pending')

    expect(state.committed).toBe(true)
    expect(coreEngine.execute).toHaveBeenCalledOnce()
  })

  it('preserves known CoreEngine success when the final action-log write fails', async () => {
    const { db, row, state } = database()
    const service = new ActionApprovalService(db)
    state.failNextUpdateExecute = true
    vi.mocked(coreEngine.execute).mockResolvedValue({
      status: 'success',
      execution: { status: 'success' },
      trace_id: 'trace-known-success',
    } as never)

    await expect(
      service.approveAction({ tenantId: TENANT, userId: USER, actionLogId: ACTION })
    ).rejects.toThrow('simulated result write failure')

    expect(row.status).toBe('error')
    expect(row.result_json).toMatchObject({
      execution_status: 'success',
      executed: true,
      trace_id: 'trace-known-success',
      recovery_state: 'result_persistence_failed',
      workflow_resume: { resumed: false, reason: 'no_workflow_run' },
      agentic_resume: { resumed: false, reason: 'no_agentic_run' },
    })
    expect(coreEngine.execute).toHaveBeenCalledOnce()
  })

  it('marks a thrown CoreEngine attempt unknown instead of claiming it did not execute', async () => {
    const { db, row } = database()
    const service = new ActionApprovalService(db)
    vi.mocked(coreEngine.execute).mockRejectedValue(new Error('uncertain execution failure'))

    await expect(
      service.approveAction({ tenantId: TENANT, userId: USER, actionLogId: ACTION })
    ).rejects.toThrow('uncertain execution failure')

    expect(row.status).toBe('error')
    expect(row.result_json).toMatchObject({
      execution_status: 'unknown',
      executed: null,
      recovery_state: 'approval_execution_failed',
    })
    expect(coreEngine.execute).toHaveBeenCalledOnce()
  })

  it('marks a thrown resume-only workflow attempt unknown instead of claiming no effect', async () => {
    const { db, row } = database(undefined, { agenticNeedsInput: true })
    const service = new ActionApprovalService(db)
    vi.mocked(workflowRuntimeService.resumeBlockedRunFromApproval).mockRejectedValue(
      new Error('uncertain workflow resume')
    )

    await expect(
      service.approveAction({
        tenantId: TENANT,
        userId: USER,
        actionLogId: ACTION,
        executionMode: 'resume_only',
      })
    ).rejects.toThrow('uncertain workflow resume')

    expect(row.status).toBe('error')
    expect(row.result_json).toMatchObject({
      execution_status: 'unknown',
      executed: null,
      recovery_state: 'approval_execution_failed',
      workflow_resume: { resumed: false, reason: 'outcome_unknown' },
      agentic_resume: { resumed: false, reason: 'not_attempted' },
    })
    expect(coreEngine.execute).not.toHaveBeenCalled()
  })

  it('keeps the legacy permission object while exposing the canonical approval destination', async () => {
    const { db } = database({ intent: 'email.send', payload: { subject: 'Launch update' } })
    const service = new ActionApprovalService(db)

    await service.approveAction({
      tenantId: TENANT,
      userId: USER,
      actionLogId: ACTION,
      executionMode: 'record_only',
    })

    expect(emitLifecycle).toHaveBeenCalledOnce()
    expect(emitLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'sara.permission.approved',
        objectType: 'permission_request',
        objectId: ACTION,
        destinationHref: `/approvals?status=approved&approval=${ACTION}`,
        metadata: expect.objectContaining({
          approval_id: ACTION,
          destination_object_type: 'approval',
          destination_object_id: ACTION,
          destination_href: `/approvals?status=approved&approval=${ACTION}`,
        }),
      })
    )
  })

  it('exposes the canonical approval destination on denial without duplicating the outcome event', async () => {
    const { db } = database()
    const service = new ActionApprovalService(db)

    await service.rejectAction({
      tenantId: TENANT,
      userId: USER,
      actionLogId: ACTION,
    })

    expect(emitLifecycle).toHaveBeenCalledOnce()
    expect(emitLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'sara.permission.denied',
        objectType: 'permission_request',
        objectId: ACTION,
        destinationHref: `/approvals?status=rejected&approval=${ACTION}`,
        metadata: expect.objectContaining({
          approval_id: ACTION,
          destination_object_type: 'approval',
          destination_object_id: ACTION,
          destination_href: `/approvals?status=rejected&approval=${ACTION}`,
        }),
      })
    )
  })

  it('captures a denial with the same closed approval choice family', async () => {
    const { db } = database()
    const captureChoice = captureSpy()
    const service = new ActionApprovalService(db, {
      captureActionApprovalDecisionBestEffort: captureChoice,
    })

    await service.rejectAction({
      tenantId: TENANT,
      userId: USER,
      actionLogId: ACTION,
      comment: 'Do not send externally.',
    })

    expect(captureChoice).toHaveBeenCalledWith(
      expect.objectContaining({
        actionLogId: ACTION,
        actualChoice: 'denied',
        explicitRationale: 'Do not send externally.',
        idempotencyKey: expect.stringContaining('action_approval_prediction'),
      })
    )
  })

  it('records a situation risk that varies with the action, not a constant', async () => {
    async function captureFor(intentJson: unknown) {
      const { db } = database(intentJson)
      const captureChoice = captureSpy()
      const service = new ActionApprovalService(db, {
        captureActionApprovalDecisionBestEffort: captureChoice,
      })
      await service.approveAction({
        tenantId: TENANT,
        userId: USER,
        actionLogId: ACTION,
        executionMode: 'record_only',
      })
      return firstCapture(captureChoice)
    }

    const destructive = await captureFor({ intent: 'tasks.delete', payload: { task_id: 't-1' } })
    const mutation = await captureFor({ intent: 'email.send', payload: {} })
    const unknownIntent = await captureFor({ payload: {} })

    expect(destructive.situation.risk).toBe('destructive')
    expect(mutation.situation.risk).toBe('mutation')
    expect(unknownIntent.situation.risk).toBeNull()
    expect(destructive.situation.risk).not.toBe(mutation.situation.risk)

    expect(destructive.situation.reversibility).toBe(false)
    expect(mutation.situation.reversibility).toBeNull()

    // The literal P13 shipped, for every approval regardless of the action.
    expect(destructive.situation.risk).not.toBe('external_irreversible')
    expect(mutation.situation.risk).not.toBe('external_irreversible')
  })

  it('captures the business object, not a third copy of the approval record id', async () => {
    const { db } = database({
      intent: 'tasks.update',
      payload: { task_id: 't-1', contact_id: 'c-77' },
    })
    const captureChoice = captureSpy()
    const service = new ActionApprovalService(db, {
      captureActionApprovalDecisionBestEffort: captureChoice,
    })

    await service.rejectAction({ tenantId: TENANT, userId: USER, actionLogId: ACTION })

    const capture = firstCapture(captureChoice)
    expect(capture.objectRefs).toEqual(['contact:c-77', 'task:t-1'])
    expect(capture.sourceRefs).toEqual(expect.arrayContaining([`action_approval:${ACTION}`]))
    for (const ref of capture.objectRefs) {
      expect(capture.sourceRefs).not.toContain(ref)
      expect(ref).not.toContain(ACTION)
    }
  })

  it('writes an empty object-ref list rather than a misleading one', async () => {
    const { db } = database({ intent: 'email.send', payload: {} })
    const captureChoice = captureSpy()
    const service = new ActionApprovalService(db, {
      captureActionApprovalDecisionBestEffort: captureChoice,
    })

    await service.rejectAction({ tenantId: TENANT, userId: USER, actionLogId: ACTION })

    expect(firstCapture(captureChoice).objectRefs).toEqual([])
  })
})
