import { describe, expect, it, vi } from 'vitest'

import type { WaitRequest } from '../ai-employees/canonical/runtime/WaitRequestService'
import type { SharedWorkResponsibilityBinding } from '../coordination/shared-work'
import { AgentSessionService, type AgentTaskLivenessRuntimeFacts } from './AgentSessionService'

const observedAt = new Date('2026-09-25T00:00:00.000Z')

function binding(
  overrides: Partial<SharedWorkResponsibilityBinding> = {}
): SharedWorkResponsibilityBinding {
  return {
    mandate: {
      schemaVersion: 'shared_work_responsibility.v1',
      tenantId: 'tenant-1',
      responsibilityRef: 'responsibility:research',
      responsibleEmployeeId: 'employee-1',
      mandateVersion: 3,
      scope: { kind: 'task', taskRef: 'task:one' },
    },
    expectedMandateVersion: 3,
    task: {
      tenantId: 'tenant-1',
      taskRef: 'task:one',
      assignmentMode: 'team_queue',
      assignedEmployeeId: 'employee-1',
      assignmentSource: 'self_claim',
      state: 'active',
      blocked: false,
      routingKeys: ['research'],
      priority: 80,
      dueAt: null,
      expectedEffort: 'small',
      updatedAt: observedAt.toISOString(),
      version: 4,
      reviewerEmployeeId: null,
    },
    evidence: [],
    ...overrides,
  }
}

function runtime(
  overrides: Partial<AgentTaskLivenessRuntimeFacts> = {}
): AgentTaskLivenessRuntimeFacts {
  return {
    sessions: [
      {
        tenantId: 'tenant-1',
        sessionId: 'session-1',
        agentId: 'employee-1',
        status: 'active',
        decisionState: null,
        lockStatus: 'idle',
        activeRunId: null,
        lockExpiresAt: null,
        nextRecheckAt: null,
        lastForcedYieldReason: null,
      },
    ],
    runs: [],
    queuedEvents: [],
    recoverySteps: [],
    ...overrides,
  }
}

function openWait(overrides: Partial<WaitRequest> = {}): WaitRequest {
  return {
    requestId: 'wait-1',
    tenantId: 'tenant-1',
    sessionId: 'session-1',
    runId: null,
    stepId: null,
    callId: null,
    kind: 'dependency',
    payload: {},
    wakeAt: null,
    deadlineAt: null,
    escalation: 'none',
    resumeToken: null,
    expectedSessionVersion: 1,
    status: 'open',
    resolution: null,
    createdAt: observedAt,
    updatedAt: observedAt,
    resolvedAt: null,
    ...overrides,
  }
}

function service(
  input: {
    runtime?: AgentTaskLivenessRuntimeFacts
    waits?: WaitRequest[]
  } = {}
) {
  const loadRuntimeFacts = vi.fn(async () => input.runtime ?? runtime())
  const listOpenWaits = vi.fn(async () => input.waits ?? [])
  return {
    instance: new AgentSessionService({
      loadRuntimeFacts,
      waitRequests: { listOpenWaits },
    }),
    loadRuntimeFacts,
    listOpenWaits,
  }
}

describe('AgentSessionService task liveness inspection', () => {
  it('reports only AgentSession-owned evidence without inferring global stranded state', async () => {
    const empty = service({ runtime: runtime({ sessions: [] }) })
    const emptyResult = await empty.instance.inspectTaskSessionEvidence({
      tenantId: 'tenant-1',
      taskId: 'one',
      responsibleEmployeeId: 'employee-1',
      observedAt,
    })
    expect(emptyResult).toEqual({ observedAt: observedAt.toISOString(), evidence: [] })
    expect(emptyResult).not.toHaveProperty('state')
    expect(empty.loadRuntimeFacts).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      taskId: 'one',
      responsibleEmployeeId: 'employee-1',
    })

    const queued = service({
      runtime: runtime({
        queuedEvents: [{ tenantId: 'tenant-1', eventId: 'event-1', sessionId: 'session-1' }],
      }),
      waits: [openWait()],
    })
    const result = await queued.instance.inspectTaskSessionEvidence({
      tenantId: 'tenant-1',
      taskId: 'one',
      responsibleEmployeeId: 'employee-1',
      observedAt,
    })
    expect(result.evidence.map(({ kind }) => kind)).toEqual(['durable_queue', 'typed_wait'])
    expect(result).not.toHaveProperty('state')
  })

  it('rejects cross-tenant session evidence in the partial read', async () => {
    const harness = service({
      runtime: runtime({ sessions: [{ ...runtime().sessions[0]!, tenantId: 'tenant-2' }] }),
    })
    await expect(
      harness.instance.inspectTaskSessionEvidence({
        tenantId: 'tenant-1',
        taskId: 'one',
        responsibleEmployeeId: 'employee-1',
        observedAt,
      })
    ).rejects.toMatchObject({ code: 'RESPONSIBILITY_TENANT_MISMATCH' })
  })

  it('uses exact tenant/task/responsibility reads and leaves status-only nonterminal work stranded', async () => {
    const harness = service()
    const projection = await harness.instance.inspectTaskLiveness({
      binding: binding(),
      observedAt,
    })

    expect(harness.loadRuntimeFacts).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      taskId: 'one',
      responsibleEmployeeId: 'employee-1',
    })
    expect(harness.listOpenWaits).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sessionId: 'session-1',
    })
    expect(projection).toMatchObject({
      taskRef: 'task:one',
      responsibilityRef: 'responsibility:research',
      mandateVersion: 3,
      state: 'stranded',
      evidence: [],
    })
  })

  it.each([
    [
      'live active run',
      service({
        runtime: runtime({
          sessions: [
            {
              ...runtime().sessions[0]!,
              lockStatus: 'processing',
              activeRunId: 'run-1',
              lockExpiresAt: new Date('2026-09-25T00:05:00.000Z'),
            },
          ],
          runs: [
            {
              tenantId: 'tenant-1',
              runId: 'run-1',
              sessionId: 'session-1',
              finishedAt: null,
            },
          ],
        }),
      }),
      'live',
      'active_run',
    ],
    ['waiting typed wait', service({ waits: [openWait()] }), 'waiting', 'typed_wait'],
    [
      'deliberately parked session',
      service({
        runtime: runtime({
          sessions: [
            {
              ...runtime().sessions[0]!,
              status: 'yielding',
              decisionState: 'needs_follow_up',
              lockStatus: 'yielding',
              nextRecheckAt: new Date('2026-09-25T01:00:00.000Z'),
              lastForcedYieldReason: 'scheduled_follow_up',
            },
          ],
        }),
      }),
      'parked',
      'deliberate_park',
    ],
  ])('projects %s from existing runtime evidence', async (_label, harness, state, kind) => {
    const projection = await harness.instance.inspectTaskLiveness({
      binding: binding(),
      observedAt,
    })
    expect(projection.state).toBe(state)
    expect(projection.evidence).toContainEqual(expect.objectContaining({ kind }))
  })

  it('projects canonical shared-work blockers without inventing a runtime path', async () => {
    const harness = service({ runtime: runtime({ sessions: [] }) })
    const projection = await harness.instance.inspectTaskLiveness({
      binding: binding({ task: { ...binding().task, blocked: true } }),
      observedAt,
    })
    expect(projection.state).toBe('blocked')
    expect(projection.evidence).toEqual([
      { kind: 'blocker', ref: 'task:one', reasonRef: null, reevaluateAt: null },
    ])
  })

  it('rejects cross-tenant or cross-owner runtime evidence', async () => {
    const crossTenant = service({
      runtime: runtime({
        sessions: [{ ...runtime().sessions[0]!, tenantId: 'tenant-2' }],
      }),
    })
    await expect(
      crossTenant.instance.inspectTaskLiveness({ binding: binding(), observedAt })
    ).rejects.toMatchObject({ code: 'RESPONSIBILITY_TENANT_MISMATCH' })

    const crossOwner = service({
      runtime: runtime({
        sessions: [{ ...runtime().sessions[0]!, agentId: 'employee-2' }],
      }),
    })
    await expect(
      crossOwner.instance.inspectTaskLiveness({ binding: binding(), observedAt })
    ).rejects.toMatchObject({ code: 'RESPONSIBILITY_EVIDENCE_INVALID' })
  })
})
