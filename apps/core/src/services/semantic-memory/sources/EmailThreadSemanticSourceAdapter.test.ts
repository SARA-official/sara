import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import {
  deriveEmailThreadGeneration,
  type EmailMessageGenerationMember,
} from './EmailSemanticSourceContracts'
import {
  EMAIL_THREAD_DISCOVERY_LOOKBACK_MS,
  EMAIL_THREAD_DISCOVERY_POLICY_HASH,
  EMAIL_THREAD_DISCOVERY_POLICY_REVISION,
  EmailThreadSemanticSourceAdapter,
  type EmailThreadDiscoveryCandidate,
  type EmailThreadDiscoverySnapshot,
  type EmailThreadSourceDiscoveryRepository,
} from './EmailThreadSemanticSourceAdapter'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const WORKSPACE = '33333333-3333-4333-8333-333333333333'
const THREAD_REF = '44444444-4444-4444-8444-444444444444'
const THREAD_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_THREAD_ID = '66666666-6666-4666-8666-666666666666'
const ACCOUNT = '77777777-7777-4777-8777-777777777777'
const POLICY_HASH = hash('current-email-thread-policy')
const POLICY = {
  revision: 'rules.sha256:email-thread.v1',
  hash: POLICY_HASH,
  historyStartAt: new Date('2026-08-07T09:00:00.000Z'),
  historyEndAt: null,
  unboundedHistory: false,
}
const SCAN_FLOOR = new Date('2026-08-07T09:00:00.000Z')
const CURSOR_AT = new Date('2026-08-07T10:00:00.000Z')

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function uuid(index: number): string {
  return `88888888-8888-4888-8${String(index % 10)}88-${String(index).padStart(12, '0')}`
}

function message(
  index: number,
  version = 1,
  value = `message-${index}`
): EmailMessageGenerationMember {
  return {
    messageObjectRefId: uuid(index * 2 + 1),
    messageObjectId: uuid(index * 2 + 2),
    sourceVersion: String(version),
    sourceHash: hash(value),
  }
}

function snapshot(
  overrides: Partial<EmailThreadDiscoverySnapshot> = {}
): EmailThreadDiscoverySnapshot {
  return {
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    scopeKind: 'tenant',
    ownerUserId: null,
    threadObjectRefId: THREAD_REF,
    threadObjectId: THREAD_ID,
    sourceAccountId: ACCOUNT,
    providerThreadId: 'provider-thread-1',
    sourceVersion: '1',
    observedAt: '2026-08-07T09:59:00.000Z',
    recordedAt: '2026-08-07T10:00:00.000Z',
    deleted: false,
    noAiUsage: false,
    cursorAt: CURSOR_AT,
    admissionPolicy: POLICY,
    orderedMessages: [message(1), message(2)],
    generationCompleteness: { state: 'complete' },
    previousTerminalGeneration: null,
    ...overrides,
  }
}

function setup(rows: readonly EmailThreadDiscoverySnapshot[] = [snapshot()]) {
  const repository = {
    listCurrentEnabledIncludeRuleTenantIds: vi.fn().mockResolvedValue([TENANT]),
    readCurrentThreadCandidates: vi.fn().mockResolvedValue(rows),
    readCurrentThread: vi.fn().mockResolvedValue(rows[0] ?? null),
    readCurrentEnabledIncludePolicy: vi.fn().mockResolvedValue(POLICY),
  } satisfies EmailThreadSourceDiscoveryRepository
  const trigger = {
    dispatch: vi.fn().mockResolvedValue({
      status: 'queued' as const,
      preparedJobId: uuid(900),
      requirementId: uuid(901),
      policyRevision: POLICY.revision,
      policyHash: POLICY.hash,
      idempotent: false,
    }),
  }
  return {
    repository,
    trigger,
    adapter: new EmailThreadSemanticSourceAdapter(repository, trigger),
  }
}

async function candidatesFor(
  fixture: ReturnType<typeof setup>,
  overrides: Partial<Parameters<EmailThreadSemanticSourceAdapter['readCandidates']>[0]> = {}
) {
  return fixture.adapter.readCandidates({
    tenantId: TENANT,
    scanFloorAt: SCAN_FLOOR,
    cursorAt: null,
    cursorSourceId: null,
    limit: 10,
    ...overrides,
  })
}

function assertCompleteCandidate(
  candidate: EmailThreadDiscoveryCandidate
): asserts candidate is EmailThreadDiscoveryCandidate & {
  readonly sourceGeneration: NonNullable<EmailThreadDiscoveryCandidate['sourceGeneration']>
  readonly threadGeneration: NonNullable<EmailThreadDiscoveryCandidate['threadGeneration']>
  readonly delta: NonNullable<EmailThreadDiscoveryCandidate['delta']>
} {
  if (!candidate.sourceGeneration || !candidate.threadGeneration || !candidate.delta) {
    throw new Error('EMAIL_THREAD_TEST_COMPLETE_CANDIDATE_REQUIRED')
  }
}

describe('EmailThreadSemanticSourceAdapter', () => {
  it('declares bounded recent discovery without a historical backfill horizon', () => {
    const { adapter } = setup()

    expect(adapter.sourceFamily).toBe('email_thread')
    expect(adapter.admissionPolicyRevision).toBe(EMAIL_THREAD_DISCOVERY_POLICY_REVISION)
    expect(adapter.admissionPolicyHash).toBe(EMAIL_THREAD_DISCOVERY_POLICY_HASH)
    expect(adapter.lookbackMs).toBe(EMAIL_THREAD_DISCOVERY_LOOKBACK_MS)
    expect('backfillHorizonMs' in adapter).toBe(false)
  })

  it('discovers tenants only from current enabled include rules and intersects explicit scope first', async () => {
    const fixture = setup()
    fixture.repository.listCurrentEnabledIncludeRuleTenantIds.mockResolvedValue([
      OTHER_TENANT,
      TENANT,
      TENANT,
      'not-a-tenant',
    ])

    await expect(
      fixture.adapter.listTenantIds({
        scanFloorAt: SCAN_FLOOR,
        limit: 25,
        tenantIds: [TENANT],
      })
    ).resolves.toEqual([TENANT])
    expect(fixture.repository.listCurrentEnabledIncludeRuleTenantIds).toHaveBeenCalledWith({
      sourceFamily: 'email_thread',
      tenantIds: [TENANT],
      limit: 25,
    })

    const denied = setup()
    await expect(
      denied.adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 25, tenantIds: [] })
    ).resolves.toEqual([])
    expect(denied.repository.listCurrentEnabledIncludeRuleTenantIds).not.toHaveBeenCalled()
  })

  it('does no work when no current enabled include rule exists', async () => {
    const fixture = setup()
    fixture.repository.listCurrentEnabledIncludeRuleTenantIds.mockResolvedValue([])

    await expect(
      fixture.adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 25, tenantIds: null })
    ).resolves.toEqual([])
    expect(fixture.repository.readCurrentThreadCandidates).not.toHaveBeenCalled()
  })

  it('fences direct scoped candidate reads before any thread work when no include rule exists', async () => {
    const fixture = setup()
    fixture.repository.readCurrentEnabledIncludePolicy.mockResolvedValue(null)

    await expect(
      candidatesFor(fixture, {
        cursorAt: CURSOR_AT,
        cursorSourceId: THREAD_ID,
      })
    ).resolves.toEqual([])
    expect(fixture.repository.readCurrentEnabledIncludePolicy).toHaveBeenCalledWith({
      tenantId: TENANT,
      sourceFamily: 'email_thread',
    })
    expect(fixture.repository.readCurrentThreadCandidates).not.toHaveBeenCalled()
    expect(fixture.repository.readCurrentThread).not.toHaveBeenCalled()
    expect(fixture.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('fails closed when an include rule disappears after tenant discovery', async () => {
    const fixture = setup()

    await expect(
      fixture.adapter.listTenantIds({
        scanFloorAt: SCAN_FLOOR,
        limit: 25,
        tenantIds: [TENANT],
      })
    ).resolves.toEqual([TENANT])
    fixture.repository.readCurrentEnabledIncludePolicy.mockResolvedValue(null)

    await expect(candidatesFor(fixture)).resolves.toEqual([])
    expect(fixture.repository.readCurrentThreadCandidates).not.toHaveBeenCalled()
    expect(fixture.repository.readCurrentThread).not.toHaveBeenCalled()
    expect(fixture.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('reads an exact bounded keyset and derives message-level thread generation identity', async () => {
    const fixture = setup()
    const [candidate] = await candidatesFor(fixture, { limit: 999 })
    assertCompleteCandidate(candidate)

    expect(fixture.repository.readCurrentThreadCandidates).toHaveBeenCalledWith({
      tenantId: TENANT,
      scanFloorAt: SCAN_FLOOR,
      cursorAt: null,
      cursorSourceId: null,
      limit: 101,
    })
    expect(
      fixture.repository.readCurrentEnabledIncludePolicy.mock.invocationCallOrder[0]
    ).toBeLessThan(fixture.repository.readCurrentThreadCandidates.mock.invocationCallOrder[0])
    expect(candidate).toMatchObject({
      tenantId: TENANT,
      sourceId: THREAD_ID,
      sourceGeneration: {
        sourceFamily: 'email_thread',
        sourceObjectId: THREAD_ID,
        sourceVersion: '1',
        sourceHash: candidate.threadGeneration.generationHash,
        admissionPolicyRevision: POLICY.revision,
        admissionPolicyHash: POLICY.hash,
      },
      includedMessageObjectIds: snapshot().orderedMessages.map((entry) => entry.messageObjectId),
    })
    expect(candidate.threadGeneration.orderedMessages).toEqual(snapshot().orderedMessages)
    expect(candidate.delta.changedMessages).toEqual(snapshot().orderedMessages)
    expect(Object.keys(candidate)).not.toEqual(
      expect.arrayContaining(['summary', 'messageCount', 'latestMessage'])
    )
  })

  it('dispatches an exact pre-registration thread snapshot without fabricating an object ref', async () => {
    const fixture = setup([snapshot({ threadObjectRefId: null })])
    const [candidate] = await candidatesFor(fixture)

    expect(candidate.sourceGeneration).toBeNull()
    expect(candidate.threadGeneration).toBeNull()
    expect(candidate.delta).toBeNull()
    expect(candidate.discoveryFingerprint).toMatch(/^[a-f0-9]{64}$/)
    await expect(fixture.adapter.dispatch(candidate)).resolves.toEqual({
      status: 'queued',
      idempotent: false,
    })
    expect(fixture.trigger.dispatch).toHaveBeenCalledWith({
      tenantId: TENANT,
      sourceFamily: 'email_thread',
      sourceObjectId: THREAD_ID,
    })
  })

  it('keeps A→B→A source versions distinct while hashing only exact ordered message generations', async () => {
    const aMessages = [message(1, 1, 'A'), message(2, 1, 'stable')]
    const bMessages = [message(1, 2, 'B'), message(2, 1, 'stable')]
    const a1 = snapshot({ sourceVersion: '1', orderedMessages: aMessages })
    const aGeneration = deriveEmailThreadGeneration({
      tenantId: TENANT,
      threadObjectRefId: THREAD_REF,
      threadObjectId: THREAD_ID,
      orderedMessages: aMessages,
    })
    const b = snapshot({
      sourceVersion: '2',
      orderedMessages: bMessages,
      previousTerminalGeneration: aGeneration,
    })
    const bGeneration = deriveEmailThreadGeneration({
      tenantId: TENANT,
      threadObjectRefId: THREAD_REF,
      threadObjectId: THREAD_ID,
      orderedMessages: bMessages,
    })
    const a2 = snapshot({
      sourceVersion: '3',
      orderedMessages: aMessages,
      previousTerminalGeneration: bGeneration,
    })

    const hashes: string[] = []
    const versions: string[] = []
    for (const current of [a1, b, a2]) {
      const fixture = setup([current])
      const [candidate] = await candidatesFor(fixture)
      assertCompleteCandidate(candidate)
      hashes.push(candidate.sourceGeneration.sourceHash)
      versions.push(candidate.sourceGeneration.sourceVersion)
    }
    expect(hashes[0]).not.toBe(hashes[1])
    expect(hashes[2]).toBe(hashes[0])
    expect(versions).toEqual(['1', '2', '3'])

    const reordered = setup([snapshot({ orderedMessages: [...aMessages].reverse() })])
    const [reorderedCandidate] = await candidatesFor(reordered)
    assertCompleteCandidate(reorderedCandidate)
    expect(reorderedCandidate.sourceGeneration.sourceHash).not.toBe(hashes[0])
  })

  it('emits bounded exact delta members with continuation at the final included message', async () => {
    const orderedMessages = Array.from({ length: 105 }, (_, index) => message(index + 1))
    const fixture = setup([snapshot({ orderedMessages })])
    const [candidate] = await candidatesFor(fixture)
    assertCompleteCandidate(candidate)

    expect(candidate.delta.changedMessages).toEqual(orderedMessages.slice(0, 100))
    expect(candidate.includedMessageObjectIds).toEqual(
      orderedMessages.slice(0, 100).map((entry) => entry.messageObjectId)
    )
    expect(candidate.delta.continuation).toMatchObject({
      tenantId: TENANT,
      sourceFamily: 'email_thread',
      admissionPolicyRevision: POLICY.revision,
      admissionPolicyHash: POLICY.hash,
      cursor: {
        observedAt: CURSOR_AT.toISOString(),
        sourceObjectId: orderedMessages[99].messageObjectId,
      },
      limit: 100,
    })
  })

  it('uses one stable independence group for every generation of the same thread', async () => {
    const first = setup([snapshot({ sourceVersion: '1', orderedMessages: [message(1)] })])
    const second = setup([
      snapshot({ sourceVersion: '2', orderedMessages: [message(1), message(2, 2)] }),
    ])
    const [left] = await candidatesFor(first)
    const [right] = await candidatesFor(second)
    assertCompleteCandidate(left)
    assertCompleteCandidate(right)

    expect(left.threadGeneration.independenceGroupId).toBe(
      right.threadGeneration.independenceGroupId
    )
    expect(left.threadGeneration.independenceGroupId).toMatch(/^email-thread:sha256:[a-f0-9]{64}$/)
  })

  it('fails closed for missing message generations, cross-tenant rows, or invalid keyset order', async () => {
    await expect(candidatesFor(setup([snapshot({ orderedMessages: [] })]))).rejects.toThrow(
      'EMAIL_THREAD_DISCOVERY_SOURCE_UNAVAILABLE'
    )
    await expect(
      candidatesFor(setup([snapshot({ tenantId: OTHER_TENANT, workspaceKey: WORKSPACE })]))
    ).rejects.toThrow('EMAIL_THREAD_DISCOVERY_CROSS_TENANT')

    const later = snapshot({ threadObjectId: OTHER_THREAD_ID, cursorAt: CURSOR_AT })
    const earlier = snapshot({ cursorAt: CURSOR_AT })
    await expect(candidatesFor(setup([later, earlier]))).rejects.toThrow(
      'EMAIL_THREAD_DISCOVERY_KEYSET_INVALID'
    )
  })

  it('dispatches the exact current thread through the shared trigger and preserves idempotency', async () => {
    const fixture = setup()
    const [candidate] = await candidatesFor(fixture)
    fixture.trigger.dispatch.mockResolvedValue({
      status: 'queued',
      preparedJobId: uuid(900),
      requirementId: uuid(901),
      policyRevision: POLICY.revision,
      policyHash: POLICY.hash,
      idempotent: true,
    })

    await expect(fixture.adapter.dispatch(candidate)).resolves.toEqual({
      status: 'queued',
      idempotent: true,
    })
    expect(fixture.trigger.dispatch).toHaveBeenCalledWith({
      tenantId: TENANT,
      sourceFamily: 'email_thread',
      sourceObjectId: THREAD_ID,
    })
  })

  it('skips an authoritative deletion observed by the trigger after candidate validation', async () => {
    const fixture = setup()
    const [candidate] = await candidatesFor(fixture)
    fixture.trigger.dispatch.mockResolvedValue({ status: 'skipped', reason: 'source_deleted' })
    await expect(fixture.adapter.dispatch(candidate)).resolves.toEqual({
      status: 'skipped', idempotent: false, reason: 'EMAIL_THREAD_SOURCE_DELETED',
    })
  })

  it('fails without advancing the cursor for missing, drifted, cross-tenant, or stale-policy sources', async () => {
    const cases: Array<[(fixture: ReturnType<typeof setup>) => void, string]> = [
      [
        (fixture) => fixture.repository.readCurrentThread.mockResolvedValue(null),
        'EMAIL_THREAD_SOURCE_MISSING',
      ],
      [
        (fixture) =>
          fixture.repository.readCurrentThread.mockResolvedValue(
            snapshot({ sourceVersion: '2', orderedMessages: [message(1, 2, 'changed')] })
          ),
        'EMAIL_THREAD_SOURCE_CHANGED',
      ],
      [
        (fixture) =>
          fixture.repository.readCurrentThread.mockResolvedValue(
            snapshot({ tenantId: OTHER_TENANT, workspaceKey: WORKSPACE })
          ),
        'EMAIL_THREAD_SOURCE_CHANGED',
      ],
      [
        (fixture) => fixture.repository.readCurrentEnabledIncludePolicy.mockResolvedValue(null),
        'EMAIL_THREAD_ADMISSION_POLICY_CHANGED',
      ],
      [
        (fixture) =>
          fixture.repository.readCurrentEnabledIncludePolicy.mockResolvedValue({
            revision: 'rules.sha256:changed',
            hash: hash('changed-policy'),
            historyStartAt: POLICY.historyStartAt,
            historyEndAt: POLICY.historyEndAt,
            unboundedHistory: POLICY.unboundedHistory,
          }),
        'EMAIL_THREAD_ADMISSION_POLICY_CHANGED',
      ],
    ]

    for (const [mutate, reason] of cases) {
      const fixture = setup()
      const [candidate] = await candidatesFor(fixture)
      mutate(fixture)
      await expect(fixture.adapter.dispatch(candidate)).resolves.toEqual({
        status: 'failed',
        idempotent: false,
        reason,
      })
      expect(fixture.trigger.dispatch).not.toHaveBeenCalled()
    }
  })

  it('treats every trigger skip, failure, exception, or identity mismatch as retryable discovery work', async () => {
    const outcomes = [
      [
        { status: 'skipped' as const, reason: 'policy_denied' as const },
        'EMAIL_THREAD_ADMISSION_POLICY_DENIED',
      ],
      [
        { status: 'failed' as const, reason: 'enqueue_failed' as const, retryable: true },
        'EMAIL_THREAD_ADMISSION_ENQUEUE_FAILED',
      ],
      [
        {
          status: 'queued' as const,
          preparedJobId: uuid(900),
          requirementId: uuid(901),
          policyRevision: POLICY.revision,
          policyHash: hash('wrong-policy'),
          idempotent: false,
        },
        'EMAIL_THREAD_ADMISSION_POLICY_CHANGED',
      ],
    ] as const
    for (const [outcome, reason] of outcomes) {
      const fixture = setup()
      const [candidate] = await candidatesFor(fixture)
      fixture.trigger.dispatch.mockResolvedValue(outcome)
      await expect(fixture.adapter.dispatch(candidate)).resolves.toEqual({
        status: 'failed',
        idempotent: false,
        reason,
      })
    }

    const exception = setup()
    const [candidate] = await candidatesFor(exception)
    exception.trigger.dispatch.mockRejectedValue(new Error('trigger unavailable'))
    await expect(exception.adapter.dispatch(candidate)).resolves.toEqual({
      status: 'failed',
      idempotent: false,
      reason: 'EMAIL_THREAD_DISPATCH_ERROR',
    })
  })

  it('surfaces incomplete thread generations without triggering admission', async () => {
    const fixture = setup([
      snapshot({
        threadObjectRefId: null,
        sourceVersion: null,
        orderedMessages: [],
        generationCompleteness: { state: 'incomplete', reason: 'message_ref_missing' },
      }),
    ])
    const [candidate] = await candidatesFor(fixture)

    expect(candidate).toMatchObject({
      sourceGeneration: null,
      threadGeneration: null,
      delta: null,
      incompleteReason: 'message_ref_missing',
    })
    await expect(fixture.adapter.dispatch(candidate)).resolves.toEqual({
      status: 'failed',
      idempotent: false,
      reason: 'EMAIL_THREAD_GENERATION_MESSAGE_REF_MISSING',
    })
    expect(fixture.trigger.dispatch).not.toHaveBeenCalled()
  })
})
