import { describe, expect, it } from 'vitest'

import {
  buildEmployeeMailboxFixture,
  buildOrderedEventTailFixture,
  buildTaskCoordinationFixture,
  buildTeamOverviewFixture,
} from './fixtures'
import {
  projectEmployeeMailbox,
  projectCapabilityPresence,
  projectClaimExplanation,
  projectOrderedEventTail,
  projectSubprocessDetail,
  projectTaskCoordination,
  projectTeamOverview,
} from './projectors'
import { compareCodeUnits } from './ordering'
import type {
  ClaimCandidateProjectionSource,
  MailboxMessageProjectionSource,
  MessageReplyWaitProjectionSource,
  SubprocessProjectionSource,
} from './contracts'

describe('P20 team coordination read-model foundation', () => {
  it('keeps employees, delegated work, and subprocess trees structurally distinct', () => {
    const overview = buildTeamOverviewFixture()
    expect(overview.employees).toHaveLength(2)
    expect(overview.employees.map(({ kind }) => kind)).toEqual(['employee', 'employee'])
    expect(
      overview.employees.find(({ employeeId }) => employeeId === 'florence')?.delegatedWork
    ).toEqual([
      expect.objectContaining({ kind: 'delegated_work', responsibleEmployeeId: 'florence' }),
    ])
    expect(
      overview.employees.find(({ employeeId }) => employeeId === 'sherlock')?.subprocesses
    ).toEqual([expect.objectContaining({ kind: 'subprocess', ownerEmployeeId: 'sherlock' })])
  })

  it('derives capability presence only from real available producers and defaults every flag false', () => {
    expect(projectCapabilityPresence()).toEqual({
      subprocess: false,
      employee_mailbox: false,
      employee_delegation: false,
      team_gates: false,
      team_self_claim: false,
    })
    expect(
      projectCapabilityPresence([
        {
          capability: 'team_self_claim',
          producerId: 'reserved-only',
          featureEnabled: true,
          authorityReady: true,
          producerAvailable: false,
          projectionReady: true,
        },
        {
          capability: 'team_gates',
          producerId: '',
          featureEnabled: true,
          authorityReady: true,
          producerAvailable: true,
          projectionReady: true,
        },
        {
          capability: 'employee_mailbox',
          producerId: 'mailbox-v1',
          featureEnabled: true,
          authorityReady: true,
          producerAvailable: true,
          projectionReady: true,
        },
      ])
    ).toMatchObject({ team_self_claim: false, team_gates: false, employee_mailbox: true })
  })

  it('groups safe mailbox display records into stable conversations', () => {
    expect(buildEmployeeMailboxFixture()).toMatchObject({
      schemaVersion: 'team_coordination_read.v1',
      employeeId: 'sherlock',
      conversations: [
        {
          conversationRef: 'conversation:1',
          participantEmployeeIds: ['florence', 'sherlock'],
          messages: [{ safeDisplayText: 'Result is ready for review.' }],
        },
      ],
    })
  })

  it('projects requester, responsible, reviewer, response owner, waits, results, review, completion, and claim blockers', () => {
    expect(buildTaskCoordinationFixture()).toMatchObject({
      requesterEmployeeId: 'sherlock',
      responsibleEmployeeId: 'sherlock',
      reviewerEmployeeId: null,
      responseOwnerEmployeeId: 'sherlock',
      waits: [{ waitRef: 'wait:child-result', state: 'open' }],
      results: [{ resultRef: 'result:child', state: 'pending' }],
      completionBlockers: [{ code: 'REQUIRED_DELEGATION_OPEN' }],
      claimBlockers: [],
      liveness: {
        responsibilityRef: 'responsibility:task-runtime',
        mandateVersion: 1,
        state: 'waiting',
        evidence: [{ kind: 'typed_wait', ref: 'wait:child-result' }],
      },
    })
  })

  it('rejects malformed, cross-tenant, or self-contradicting task liveness sources', () => {
    const fixture = buildTaskCoordinationFixture()
    const source = fixture
    expect(() =>
      projectTaskCoordination({
        ...source,
        liveness: { ...fixture.liveness, tenantId: 'tenant-2' },
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_TENANT_MISMATCH' }))
    expect(() =>
      projectTaskCoordination({
        ...source,
        liveness: {
          ...fixture.liveness,
          state: 'live',
          evidence: [],
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' }))
    expect(() =>
      projectTaskCoordination({
        ...source,
        liveness: {
          ...fixture.liveness,
          state: 'parked',
          evidence: [
            {
              kind: 'deliberate_park',
              ref: 'park:one',
              reasonRef: 'reason:quiet_hours',
              reevaluateAt: fixture.liveness.observedAt,
            },
          ],
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' }))
    expect(() =>
      projectTaskCoordination({
        ...source,
        liveness: { ...fixture.liveness, responsibleEmployeeId: 'employee-other' },
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' }))
  })

  it('deduplicates exact replay and returns a contiguous ordered ref-only event tail', () => {
    const fixture = buildOrderedEventTailFixture()
    const first = fixture.events[0]
    expect(
      projectOrderedEventTail({
        tenantId: fixture.tenantId,
        afterSequence: fixture.afterSequence,
        events: [
          { ...first, tenantId: fixture.tenantId },
          { ...fixture.events[1], tenantId: fixture.tenantId },
          { ...first, tenantId: fixture.tenantId },
        ],
      })
    ).toEqual(fixture)
    expect(Object.keys(fixture.events[0]).sort()).toEqual([
      'eventId',
      'eventType',
      'occurredAt',
      'sequence',
      'subjectRef',
    ])
  })

  it('fails closed on reconnect gaps and cross-tenant projection sources', () => {
    expect(() =>
      projectOrderedEventTail({
        tenantId: 'tenant-1',
        afterSequence: 10,
        events: [
          {
            tenantId: 'tenant-1',
            sequence: 12,
            eventId: 'event-12',
            eventType: 'team.work.claimed',
            subjectRef: 'task:1',
            occurredAt: '2026-08-14T10:00:00.000Z',
          },
        ],
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_EVENT_GAP' }))

    expect(() =>
      projectTeamOverview({
        tenantId: 'tenant-1',
        employees: [
          {
            tenantId: 'tenant-2',
            employeeId: 'foreign',
            displayName: 'Foreign',
            roleKey: 'employee.role.foreign',
            state: 'active',
            activeWorkRefs: [],
          },
        ],
        delegatedWork: [],
        subprocesses: [],
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_TENANT_MISMATCH' }))
  })

  it('uses locale-independent UTF-16 code-unit ordering for every canonical permutation', () => {
    const values = ['z', '\u00e4', 'a', '\u{1f600}', '\uffff']
    const expected = [...values].sort(compareCodeUnits)
    expect([...values].reverse().sort(compareCodeUnits)).toEqual(expected)
    expect([values[2], values[4], values[0], values[3], values[1]].sort(compareCodeUnits)).toEqual(
      expected
    )
  })

  it('fails closed on orphaned, cyclic, cross-owner, or conflicting subprocess graphs', () => {
    const source: SubprocessProjectionSource = {
      tenantId: 'tenant-1',
      subprocessRef: 'subprocess:one',
      ownerEmployeeId: 'employee-1',
      workRef: 'task:one',
      parentSubprocessRef: null,
      state: 'running' as const,
      resultRef: null,
      deliveryState: 'not_ready' as const,
      deliveryBlockedReasonCode: null,
    }
    const detail = (sources: Array<typeof source>) =>
      projectSubprocessDetail({
        tenantId: 'tenant-1',
        subprocessRef: 'subprocess:one',
        sources,
        requesterEmployeeId: 'employee-1',
        responseOwnerEmployeeId: 'employee-1',
      })

    expect(() => detail([{ ...source, parentSubprocessRef: 'subprocess:missing' }])).toThrowError(
      expect.objectContaining({ code: 'READ_MODEL_SUBPROCESS_ORPHAN' })
    )
    expect(() =>
      detail([
        { ...source, parentSubprocessRef: 'subprocess:two' },
        { ...source, subprocessRef: 'subprocess:two', parentSubprocessRef: 'subprocess:one' },
      ])
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_SUBPROCESS_CYCLE' }))
    expect(() =>
      detail([
        source,
        {
          ...source,
          subprocessRef: 'subprocess:two',
          ownerEmployeeId: 'employee-2',
          parentSubprocessRef: 'subprocess:one',
        },
      ])
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_SUBPROCESS_OWNER_MISMATCH' }))
    expect(() => detail([source, { ...source, state: 'completed' }])).toThrowError(
      expect.objectContaining({ code: 'READ_MODEL_SOURCE_CONFLICT' })
    )
  })

  it('keeps subprocess reporting owner-only and validates active work refs', () => {
    const subprocess: SubprocessProjectionSource = {
      tenantId: 'tenant-1',
      subprocessRef: 'subprocess:one',
      ownerEmployeeId: 'employee-1',
      workRef: 'task:one',
      parentSubprocessRef: null,
      state: 'running' as const,
      resultRef: null,
      deliveryState: 'not_ready' as const,
      deliveryBlockedReasonCode: null,
    }
    expect(() =>
      projectSubprocessDetail({
        tenantId: 'tenant-1',
        subprocessRef: 'subprocess:one',
        sources: [subprocess],
        requesterEmployeeId: 'employee-2',
        responseOwnerEmployeeId: 'employee-2',
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' }))

    expect(() =>
      projectTeamOverview({
        tenantId: 'tenant-1',
        employees: [
          {
            tenantId: 'tenant-1',
            employeeId: 'employee-1',
            displayName: 'Employee',
            roleKey: 'employee.role.test',
            state: 'active',
            activeWorkRefs: ['not-a-ref' as never],
          },
        ],
        delegatedWork: [],
        subprocesses: [],
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' }))
  })

  it('authorizes mailbox membership and preserves default or explicit reply deadlines', () => {
    const base: MailboxMessageProjectionSource = {
      tenantId: 'tenant-1',
      messageRef: 'message:one',
      conversationRef: 'conversation:one',
      senderEmployeeId: 'employee-1',
      recipientEmployeeId: 'employee-2',
      kind: 'question' as const,
      safeDisplayText: 'Question',
      interactionState: 'open' as const,
      deliveryState: 'delivered' as const,
      deliveryBlockedReasonCode: null,
      expectsReply: true,
      replyWait: {
        waitRef: 'wait:one',
        state: 'open' as const,
        deadlineAt: null,
        escalation: 'notify' as const,
      },
      createdAt: '2026-08-14T10:00:00.000Z',
      relatedObjectRef: 'task:one',
    }
    expect(
      projectEmployeeMailbox({ tenantId: 'tenant-1', employeeId: 'employee-1', messages: [base] })
        .conversations[0]?.messages[0]?.replyWait?.deadlineAt
    ).toBeNull()
    const explicitDeadlineReplyWait: MessageReplyWaitProjectionSource = {
      waitRef: 'wait:one',
      state: 'open',
      deadlineAt: '2026-08-15T12:00:00.000Z',
      escalation: 'notify',
    }
    expect(
      projectEmployeeMailbox({
        tenantId: 'tenant-1',
        employeeId: 'employee-2',
        messages: [{ ...base, replyWait: explicitDeadlineReplyWait }],
      }).conversations[0]?.messages[0]?.replyWait?.deadlineAt
    ).toBe('2026-08-15T12:00:00.000Z')
    expect(() =>
      projectEmployeeMailbox({ tenantId: 'tenant-1', employeeId: 'employee-3', messages: [base] })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_MAILBOX_SUBJECT_MISMATCH' }))
    expect(() =>
      projectEmployeeMailbox({
        tenantId: 'tenant-1',
        employeeId: 'employee-1',
        messages: [
          {
            ...base,
            replyWait: { ...explicitDeadlineReplyWait, deadlineAt: 'not-a-date' },
          },
        ],
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_REPLY_WAIT_INVALID' }))
  })

  it('requires exact replay identity across sequence, type, time, and event id', () => {
    const event = {
      tenantId: 'tenant-1',
      sequence: 1,
      eventId: 'event-1',
      eventType: 'team.work.claimed',
      subjectRef: 'task:one' as const,
      occurredAt: '2026-08-14T10:00:00.000Z',
    }
    for (const conflicting of [
      { ...event, eventType: 'team.work.released' },
      { ...event, occurredAt: '2026-08-14T10:00:01.000Z' },
    ]) {
      expect(() =>
        projectOrderedEventTail({
          tenantId: 'tenant-1',
          afterSequence: 0,
          events: [event, conflicting],
        })
      ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_EVENT_CONFLICT' }))
    }
    expect(() =>
      projectOrderedEventTail({
        tenantId: 'tenant-1',
        afterSequence: 0,
        events: [event, { ...event, sequence: 2 }],
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_EVENT_CONFLICT' }))
  })

  it('maps cyclic non-JSON replay sources to a bounded typed source error', () => {
    const cyclic: Record<string, unknown> = {
      tenantId: 'tenant-1',
      employeeId: 'employee-1',
      displayName: 'Employee',
      roleKey: 'employee.role.test',
      state: 'active',
      activeWorkRefs: [],
    }
    cyclic.self = cyclic
    expect(() =>
      projectTeamOverview({
        tenantId: 'tenant-1',
        employees: [cyclic as never],
        delegatedWork: [],
        subprocesses: [],
      })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' }))
  })

  it('bounds claim priority, routing keys, and reason-code arrays', () => {
    const candidate: ClaimCandidateProjectionSource = {
      tenantId: 'tenant-1',
      employeeId: 'employee-1',
      taskRef: 'task:one',
      routingKeys: ['research'],
      eligibilityReasons: ['CAPABILITY_MATCH'],
      blockingReasons: [] as string[],
      priority: 80,
      dueAt: null,
      expectedUpdatedAt: '2026-08-14T10:00:00.000Z',
    }
    const project = (overrides: Partial<typeof candidate>) =>
      projectClaimExplanation({
        tenantId: 'tenant-1',
        employeeId: 'employee-1',
        capabilityAvailable: true,
        candidates: [{ ...candidate, ...overrides }],
      })

    expect(() => project({ priority: 101 })).toThrowError(
      expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' })
    )
    expect(() => project({ eligibilityReasons: ['not_canonical'] })).toThrowError(
      expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' })
    )
    expect(() =>
      project({ routingKeys: Array.from({ length: 33 }, (_, index) => `route-${index}`) })
    ).toThrowError(expect.objectContaining({ code: 'READ_MODEL_INVALID_SOURCE' }))
  })
})
