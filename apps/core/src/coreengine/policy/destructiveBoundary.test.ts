import { describe, expect, it } from 'vitest'
import {
  isConfirmedDirectHumanInitiativeArchive,
  shouldApplyManualAutonomyBlock,
} from './destructiveBoundary'

describe('shouldApplyManualAutonomyBlock', () => {
  const ownerChatDelete = {
    command: {
      source: 'chat' as const,
      lane: 'execution' as const,
      tenant_id: 'tenant-1',
      thread_id: 'thread-1',
    },
    principalType: 'human' as const,
    principalId: 'owner-1',
    actorType: 'user',
    actorId: 'owner-1',
    intentRisk: 'destructive' as const,
    intent: 'tasks.delete',
    hatId: 'hat-1',
    requestContext: {
      authenticatedTenantId: 'tenant-1',
      authenticatedUserId: 'owner-1',
      authenticatedChatTurnId: 'turn-1',
      actorContext: {
        traceId: 'trace-1',
        source: 'canonical-agent',
        actorType: 'ai_employee' as const,
        actorId: 'agent-1',
        tenantId: 'tenant-1',
      },
    },
  }

  it('lets an authenticated owner Chat turn soft-delete its own Task', () => {
    expect(shouldApplyManualAutonomyBlock(ownerChatDelete)).toBe(false)
  })

  it('lets the same Chat turn archive a project, but only a confirmed one', () => {
    const archive = { ...ownerChatDelete, intent: 'initiative.archive', confirmed: true }
    expect(shouldApplyManualAutonomyBlock(archive)).toBe(false)
    expect(isConfirmedDirectHumanInitiativeArchive(archive)).toBe(true)
    for (const other of [
      { ...archive, confirmed: false },
      { ...archive, command: { ...archive.command, thread_id: undefined } },
      { ...archive, principalType: 'agent' as const },
      { ...archive, requestContext: { ...archive.requestContext, authenticatedUserId: 'foreign-1' } },
      { ...archive, requestContext: { ...archive.requestContext, authenticatedChatTurnId: undefined } },
    ]) {
      expect(shouldApplyManualAutonomyBlock(other)).toBe(true)
      expect(isConfirmedDirectHumanInitiativeArchive(other)).toBe(false)
    }
  })

  it('keeps autonomous and foreign-member destructive execution governed', () => {
    expect(
      shouldApplyManualAutonomyBlock({
        ...ownerChatDelete,
        command: { ...ownerChatDelete.command, thread_id: undefined },
      })
    ).toBe(true)
    expect(
      shouldApplyManualAutonomyBlock({
        ...ownerChatDelete,
        requestContext: { ...ownerChatDelete.requestContext, authenticatedUserId: 'foreign-1' },
      })
    ).toBe(true)
    expect(
      shouldApplyManualAutonomyBlock({
        ...ownerChatDelete,
        requestContext: { ...ownerChatDelete.requestContext, authenticatedChatTurnId: undefined },
      })
    ).toBe(true)
  })

  it('allows an explicit direct-human destructive UI action', () => {
    expect(
      shouldApplyManualAutonomyBlock({
        command: { source: 'ui', lane: 'execution' },
        principalType: 'human',
        intentRisk: 'destructive',
        intent: 'tasks.delete',
        hatId: 'hat-1',
      })
    ).toBe(false)
  })

  it.each(['proposals.reject', 'proposals.cancel'])('%s accepts a direct human UI decision', (intent) => {
    expect(
      shouldApplyManualAutonomyBlock({
        command: { source: 'ui', lane: 'execution' },
        principalType: 'human',
        intentRisk: 'destructive',
        intent,
        hatId: 'hat-1',
      })
    ).toBe(false)
  })

  it.each(['proposals.reject', 'proposals.cancel'])(
    '%s remains governed outside the direct human UI path',
    (intent) => {
      expect(
        shouldApplyManualAutonomyBlock({
          command: { source: 'agent', lane: 'execution' },
          principalType: 'agent',
          intentRisk: 'destructive',
          intent,
          hatId: 'hat-1',
        })
      ).toBe(true)
    }
  )

  it.each([['agent', 'agent'] as const, ['automation', 'system'] as const])(
    'keeps %s destructive execution governed',
    (source, principalType) => {
      expect(
        shouldApplyManualAutonomyBlock({
          command: { source, lane: 'execution' },
          principalType,
          intentRisk: 'destructive',
          intent: 'tasks.delete',
          hatId: 'hat-1',
        })
      ).toBe(true)
    }
  )

  it('allows a confirmed direct-human initiative archive', () => {
    expect(
      shouldApplyManualAutonomyBlock({
        command: { source: 'ui', lane: 'execution' },
        principalType: 'human',
        intentRisk: 'destructive',
        intent: 'initiative.archive',
        hatId: 'hat-1',
        confirmed: true,
      })
    ).toBe(false)
  })

  const ineligibleArchives = [
    {
      source: 'ui' as const,
      lane: 'execution' as const,
      principalType: 'human' as const,
      confirmed: false,
    },
    {
      source: 'agent' as const,
      lane: 'execution' as const,
      principalType: 'agent' as const,
      confirmed: true,
    },
    {
      source: 'automation' as const,
      lane: 'execution' as const,
      principalType: 'system' as const,
      confirmed: true,
    },
    {
      source: 'ui' as const,
      lane: 'advisor' as const,
      principalType: 'human' as const,
      confirmed: true,
    },
  ]

  it.each(ineligibleArchives)(
    'keeps an ineligible initiative archive governed: %j',
    (candidate) => {
      expect(
        shouldApplyManualAutonomyBlock({
          command: { source: candidate.source, lane: candidate.lane },
          principalType: candidate.principalType,
          intentRisk: 'destructive',
          intent: 'initiative.archive',
          hatId: 'hat-1',
          confirmed: candidate.confirmed,
        })
      ).toBe(true)
      expect(
        isConfirmedDirectHumanInitiativeArchive({
          command: { source: candidate.source, lane: candidate.lane },
          principalType: candidate.principalType,
          intent: 'initiative.archive',
          confirmed: candidate.confirmed,
        })
      ).toBe(false)
    }
  )

  it('identifies only the confirmed direct-human archive boundary', () => {
    expect(
      isConfirmedDirectHumanInitiativeArchive({
        command: { source: 'ui', lane: 'execution' },
        principalType: 'human',
        intent: 'initiative.archive',
        confirmed: true,
      })
    ).toBe(true)
  })
})
