import type {
  EmployeeMailboxDto,
  OrderedEventTailDto,
  TaskCoordinationDto,
  TeamOverviewDto,
} from './contracts'
import {
  projectEmployeeMailbox,
  projectOrderedEventTail,
  projectTaskCoordination,
  projectTeamOverview,
} from './projectors'

/** Stable backend fixtures for design/UI handoff; they do not constitute UI acceptance. */
export function buildTeamOverviewFixture(): TeamOverviewDto {
  return projectTeamOverview({
    tenantId: 'fixture-tenant',
    employees: [
      {
        tenantId: 'fixture-tenant',
        employeeId: 'sherlock',
        displayName: 'Sherlock',
        roleKey: 'employee.role.research_lead',
        state: 'active',
        activeWorkRefs: ['task:root'],
      },
      {
        tenantId: 'fixture-tenant',
        employeeId: 'florence',
        displayName: 'Florence',
        roleKey: 'employee.role.researcher',
        state: 'active',
        activeWorkRefs: ['task:child'],
      },
    ],
    delegatedWork: [
      {
        tenantId: 'fixture-tenant',
        delegationRef: 'delegation:child',
        workRef: 'task:child',
        parentWorkRef: 'task:root',
        requesterEmployeeId: 'sherlock',
        responsibleEmployeeId: 'florence',
        reviewerEmployeeId: 'sherlock',
        responseOwnerEmployeeId: 'sherlock',
        state: 'in_progress',
        resultRefs: [],
      },
    ],
    subprocesses: [
      {
        tenantId: 'fixture-tenant',
        subprocessRef: 'subprocess:source-check',
        ownerEmployeeId: 'sherlock',
        workRef: 'task:root',
        parentSubprocessRef: null,
        state: 'running',
        resultRef: null,
        deliveryState: 'not_ready',
        deliveryBlockedReasonCode: null,
      },
    ],
    // Producer contracts exist, but productive creation remains feature-off on this integration
    // head. Fixtures must not advertise reserved contracts as live capabilities.
    producers: [],
  })
}

export function buildEmployeeMailboxFixture(): EmployeeMailboxDto {
  return projectEmployeeMailbox({
    tenantId: 'fixture-tenant',
    employeeId: 'sherlock',
    messages: [
      {
        tenantId: 'fixture-tenant',
        messageRef: 'message:1',
        conversationRef: 'conversation:1',
        senderEmployeeId: 'florence',
        recipientEmployeeId: 'sherlock',
        kind: 'review_request',
        safeDisplayText: 'Result is ready for review.',
        interactionState: 'open',
        deliveryState: 'delivered',
        deliveryBlockedReasonCode: null,
        expectsReply: false,
        replyWait: null,
        createdAt: '2026-08-14T10:00:00.000Z',
        relatedObjectRef: 'task:child',
      },
    ],
  })
}

export function buildTaskCoordinationFixture(): TaskCoordinationDto {
  return projectTaskCoordination({
    tenantId: 'fixture-tenant',
    taskRef: 'task:root',
    requesterEmployeeId: 'sherlock',
    responsibleEmployeeId: 'sherlock',
    reviewerEmployeeId: null,
    responseOwnerEmployeeId: 'sherlock',
    delegatedChildRefs: ['task:child'],
    subprocessRefs: ['subprocess:source-check'],
    waits: [{ waitRef: 'wait:child-result', kind: 'dependency', state: 'open' }],
    results: [{ resultRef: 'result:child', state: 'pending' }],
    dependencies: [
      {
        dependencyRef: 'delegation:child',
        state: 'open',
        blockingReasonCode: 'REQUIRED_DELEGATION_OPEN',
      },
    ],
    review: null,
    completionBlockers: [{ code: 'REQUIRED_DELEGATION_OPEN', ref: 'delegation:child' }],
    claimBlockers: [],
    liveness: {
      schemaVersion: 'task_liveness.v1',
      tenantId: 'fixture-tenant',
      taskRef: 'task:root',
      responsibilityRef: 'responsibility:task-runtime',
      responsibleEmployeeId: 'sherlock',
      mandateVersion: 1,
      observedAt: '2026-08-14T10:00:00.000Z',
      terminal: false,
      state: 'waiting',
      evidence: [
        {
          kind: 'typed_wait',
          ref: 'wait:child-result',
          reasonRef: null,
          reevaluateAt: null,
        },
      ],
    },
  })
}

export function buildOrderedEventTailFixture(): OrderedEventTailDto {
  return projectOrderedEventTail({
    tenantId: 'fixture-tenant',
    afterSequence: 40,
    events: [
      {
        tenantId: 'fixture-tenant',
        sequence: 41,
        eventId: 'event-41',
        eventType: 'team.work.delegated',
        subjectRef: 'delegation:child',
        occurredAt: '2026-08-14T10:00:00.000Z',
      },
      {
        tenantId: 'fixture-tenant',
        sequence: 42,
        eventId: 'event-42',
        eventType: 'subprocess.started',
        subjectRef: 'subprocess:source-check',
        occurredAt: '2026-08-14T10:00:01.000Z',
      },
    ],
  })
}
