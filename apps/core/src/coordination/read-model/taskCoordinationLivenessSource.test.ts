import { describe, expect, it, vi } from 'vitest'

import type { SharedWorkResponsibilityBinding } from '../shared-work'
import { AgentSessionService } from '../../services/AgentSessionService'
import type { TaskCoordinationBaseProjectionSource } from './contracts'
import type {
  TeamCapabilityReadPort,
  TeamReadAuthorizationPort,
  TeamReadModelSourcePort,
} from './ports'
import { TeamReadModelService } from './service'
import {
  TaskCoordinationLivenessSourcePort,
  type TaskCoordinationBaseSourcePort,
} from './taskCoordinationLivenessSource'

const context = { tenantId: 'tenant-1', actorId: 'operator-1' }

function taskSource(
  overrides: Partial<TaskCoordinationBaseProjectionSource> = {}
): TaskCoordinationBaseProjectionSource {
  return {
    tenantId: 'tenant-1',
    taskRef: 'task:one',
    requesterEmployeeId: 'employee-1',
    responsibleEmployeeId: 'employee-1',
    reviewerEmployeeId: null,
    responseOwnerEmployeeId: 'employee-1',
    delegatedChildRefs: [],
    subprocessRefs: [],
    waits: [],
    results: [],
    dependencies: [],
    review: null,
    completionBlockers: [],
    claimBlockers: [],
    ...overrides,
  }
}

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
      assignmentMode: 'explicit',
      assignedEmployeeId: 'employee-1',
      assignmentSource: 'explicit',
      state: 'active',
      blocked: false,
      routingKeys: [],
      priority: 50,
      dueAt: null,
      expectedEffort: null,
      updatedAt: '2026-09-25T00:00:00.000Z',
      version: 1,
      reviewerEmployeeId: null,
    },
    evidence: [],
    ...overrides,
  }
}

function basePort(
  source: TaskCoordinationBaseProjectionSource | null
): TaskCoordinationBaseSourcePort {
  return {
    loadOverview: vi.fn(async () => ({
      employees: [],
      delegatedWork: [],
      subprocesses: [],
      appliedCursor: null,
      nextCursor: null,
    })),
    loadMailbox: vi.fn(async () => null),
    loadTaskCoordination: vi.fn(async () => source),
    loadSubprocess: vi.fn(async () => null),
    loadClaimCandidates: vi.fn(async () => null),
  }
}

function realLivenessService() {
  return new AgentSessionService({
    loadRuntimeFacts: vi.fn(async () => ({
      sessions: [],
      runs: [],
      queuedEvents: [],
      recoverySteps: [],
    })),
    waitRequests: { listOpenWaits: vi.fn(async () => []) },
  })
}

function readModel(sources: TeamReadModelSourcePort): TeamReadModelService {
  const authorization: TeamReadAuthorizationPort = { canRead: vi.fn(async () => true) }
  const capabilities: TeamCapabilityReadPort = {
    loadProducerAvailability: vi.fn(async () => []),
  }
  return new TeamReadModelService({ authorization, sources, capabilities })
}

describe('task coordination liveness source composition', () => {
  it('rejects a malformed task id before calling the base source', async () => {
    const base = basePort(null)
    const responsibilities = { loadTaskResponsibility: vi.fn() }
    const sessions = { inspectTaskLiveness: vi.fn() }
    const sources = new TaskCoordinationLivenessSourcePort(base, responsibilities, sessions)

    await expect(
      sources.loadTaskCoordination({ tenantId: 'tenant-1', taskId: '../one' })
    ).rejects.toMatchObject({ code: 'RESPONSIBILITY_REF_INVALID' })
    expect(base.loadTaskCoordination).not.toHaveBeenCalled()
    expect(responsibilities.loadTaskResponsibility).not.toHaveBeenCalled()
    expect(sessions.inspectTaskLiveness).not.toHaveBeenCalled()
  })

  it('composes the existing shared-work and AgentSession owners into loadTaskCoordination', async () => {
    const base = basePort(taskSource())
    const responsibilities = { loadTaskResponsibility: vi.fn(async () => binding()) }
    const sources = new TaskCoordinationLivenessSourcePort(
      base,
      responsibilities,
      realLivenessService()
    )

    const result = await readModel(sources).taskCoordination(context, 'one')

    expect(base.loadTaskCoordination).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      taskId: 'one',
    })
    expect(responsibilities.loadTaskResponsibility).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      taskRef: 'task:one',
    })
    expect(result.liveness).toMatchObject({
      schemaVersion: 'task_liveness.v1',
      responsibilityRef: 'responsibility:research',
      mandateVersion: 3,
      state: 'stranded',
    })
  })

  it('fails before responsibility/runtime reads when the base source crosses tenants', async () => {
    const responsibilities = { loadTaskResponsibility: vi.fn(async () => binding()) }
    const sessions = { inspectTaskLiveness: vi.fn() }
    const sources = new TaskCoordinationLivenessSourcePort(
      basePort(taskSource({ tenantId: 'tenant-2' })),
      responsibilities,
      sessions
    )

    await expect(
      sources.loadTaskCoordination({ tenantId: 'tenant-1', taskId: 'one' })
    ).rejects.toMatchObject({
      code: 'READ_MODEL_TENANT_MISMATCH',
    })
    expect(responsibilities.loadTaskResponsibility).not.toHaveBeenCalled()
    expect(sessions.inspectTaskLiveness).not.toHaveBeenCalled()
  })

  it('rejects a missing or stale responsibility mandate instead of projecting false liveness', async () => {
    const missing = new TaskCoordinationLivenessSourcePort(
      basePort(taskSource()),
      { loadTaskResponsibility: vi.fn(async () => null) },
      realLivenessService()
    )
    await expect(
      missing.loadTaskCoordination({ tenantId: 'tenant-1', taskId: 'one' })
    ).rejects.toMatchObject({ code: 'RESPONSIBILITY_MANDATE_MISSING' })

    const stale = new TaskCoordinationLivenessSourcePort(
      basePort(taskSource()),
      {
        loadTaskResponsibility: vi.fn(async () => binding({ expectedMandateVersion: 2 })),
      },
      realLivenessService()
    )
    await expect(
      stale.loadTaskCoordination({ tenantId: 'tenant-1', taskId: 'one' })
    ).rejects.toMatchObject({ code: 'RESPONSIBILITY_VERSION_STALE' })
  })

  it('rejects a responsibility for another coordination owner before runtime inspection', async () => {
    const sessions = { inspectTaskLiveness: vi.fn() }
    const sources = new TaskCoordinationLivenessSourcePort(
      basePort(taskSource()),
      {
        loadTaskResponsibility: vi.fn(async () =>
          binding({
            mandate: { ...binding().mandate, responsibleEmployeeId: 'employee-2' },
          })
        ),
      },
      sessions
    )

    await expect(
      sources.loadTaskCoordination({ tenantId: 'tenant-1', taskId: 'one' })
    ).rejects.toMatchObject({ code: 'RESPONSIBILITY_SCOPE_MISMATCH' })
    expect(sessions.inspectTaskLiveness).not.toHaveBeenCalled()
  })

  it('rejects a responsibility from another tenant before runtime inspection', async () => {
    const sessions = { inspectTaskLiveness: vi.fn() }
    const crossTenantBinding = binding({
      mandate: { ...binding().mandate, tenantId: 'tenant-2' },
      task: { ...binding().task, tenantId: 'tenant-2' },
    })
    const sources = new TaskCoordinationLivenessSourcePort(
      basePort(taskSource()),
      { loadTaskResponsibility: vi.fn(async () => crossTenantBinding) },
      sessions
    )

    await expect(
      sources.loadTaskCoordination({ tenantId: 'tenant-1', taskId: 'one' })
    ).rejects.toMatchObject({ code: 'RESPONSIBILITY_TENANT_MISMATCH' })
    expect(sessions.inspectTaskLiveness).not.toHaveBeenCalled()
  })
})
