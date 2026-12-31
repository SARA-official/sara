import { describe, expect, it, vi } from 'vitest'

import {
  mailboxIdempotencyFingerprint,
  toMailboxSendPayload,
  type AuthoritativeTeamMembership,
  type MailboxMessageRecord,
} from '../coordination/mailbox'
import {
  COREENGINE_MAILBOX_SEND_ACTION,
  COREENGINE_MAILBOX_SEND_INTENT,
  CoreEngineMailboxAuthority,
  coreEngineMailboxIdempotencyKey,
  type CoreEngineMailboxOriginSnapshot,
  type CoreEngineMailboxRecipientSession,
  type CoreEngineMailboxSendAction,
  type CoreEngineMailboxSendCommand,
  type CoreEngineMailboxTransaction,
  type CoreEngineMailboxTransactionPort,
  type PersistedCoreEngineMailboxSend,
} from './mailboxAuthority'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const SENDER_ID = '10000000-0000-4000-8000-000000000002'
const RECIPIENT_ID = '10000000-0000-4000-8000-000000000003'
const SESSION_ID = '10000000-0000-4000-8000-000000000004'
const RUN_ID = '10000000-0000-4000-8000-000000000005'
const STEP_ID = '10000000-0000-4000-8000-000000000006'
const HAT_ID = '10000000-0000-4000-8000-000000000007'
const RECIPIENT_SESSION_ID = '10000000-0000-4000-8000-000000000008'
const PARENT_MESSAGE_ID = '10000000-0000-4000-8000-000000000009'

function request(overrides: Partial<CoreEngineMailboxSendCommand['request']> = {}) {
  return {
    recipient_employee_id: RECIPIENT_ID,
    reply_to_message_id: null,
    related_object_ref: null,
    kind: 'question' as const,
    subject: 'Need a source check',
    body: 'Can you verify the attached evidence?',
    expects_reply: false,
    priority: 'normal' as const,
    evidence_refs: [],
    artifact_refs: [],
    ...overrides,
  }
}

function command(
  requestValue: CoreEngineMailboxSendCommand['request'] = request(),
  overrides: Partial<CoreEngineMailboxSendCommand> = {}
): CoreEngineMailboxSendCommand {
  return {
    tenantId: TENANT_ID,
    actorEmployeeId: SENDER_ID,
    activeHatId: HAT_ID,
    sessionId: SESSION_ID,
    expectedSessionVersion: 7,
    runId: RUN_ID,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    stepId: STEP_ID,
    toolCallId: 'tool-call-1',
    subprocessId: null,
    request: requestValue,
    ...overrides,
  }
}

function membership(employeeId: string): AuthoritativeTeamMembership {
  return {
    tenantId: TENANT_ID,
    employeeId,
    agentStatus: 'active',
    membershipEnabled: true,
    teamConfigId: '10000000-0000-4000-8000-000000000010',
    teamConfigVersion: 5,
    teamConfigHash: 'team-v5',
    source: 'authoritative_store',
  }
}

function origin(
  commandValue: CoreEngineMailboxSendCommand,
  overrides: Partial<CoreEngineMailboxOriginSnapshot> = {}
): CoreEngineMailboxOriginSnapshot {
  return {
    tenantId: commandValue.tenantId,
    actorEmployeeId: commandValue.actorEmployeeId,
    activeHatId: commandValue.activeHatId,
    sessionId: commandValue.sessionId,
    sessionVersion: commandValue.expectedSessionVersion,
    runId: commandValue.runId,
    runLeaseOwner: commandValue.runLeaseOwner,
    runLeaseGeneration: commandValue.runLeaseGeneration,
    runLeaseExpiresAt: '2099-08-15T12:00:00.000Z',
    runFinishedAt: null,
    stepId: commandValue.stepId,
    toolCallId: commandValue.toolCallId,
    subprocessId: commandValue.subprocessId,
    agentLoopVersion: 'canonical',
    ...overrides,
  }
}

function idFactory() {
  let value = 100
  return () => `10000000-0000-4000-8000-${String(value++).padStart(12, '0')}`
}

function messageFor(
  commandValue: CoreEngineMailboxSendCommand,
  idempotencyKey: string,
  overrides: Partial<MailboxMessageRecord> = {}
): MailboxMessageRecord {
  const payload = toMailboxSendPayload(commandValue.request, idempotencyKey)
  return {
    id: '10000000-0000-4000-8000-000000000099',
    tenantId: commandValue.tenantId,
    senderEmployeeId: commandValue.actorEmployeeId,
    recipientEmployeeId: commandValue.request.recipient_employee_id,
    conversationId: '10000000-0000-4000-8000-000000000099',
    replyToMessageId: commandValue.request.reply_to_message_id,
    relatedObjectRef: commandValue.request.related_object_ref,
    kind: commandValue.request.kind,
    subject: commandValue.request.subject,
    body: commandValue.request.body,
    expectsReply: commandValue.request.expects_reply,
    priority: commandValue.request.priority,
    evidenceRefs: commandValue.request.evidence_refs,
    artifactRefs: commandValue.request.artifact_refs,
    idempotencyKey,
    idempotencyFingerprint: mailboxIdempotencyFingerprint(payload),
    senderTeamConfigId: '10000000-0000-4000-8000-000000000010',
    senderTeamConfigVersion: 5,
    senderTeamConfigHash: 'team-v5',
    recipientTeamConfigId: '10000000-0000-4000-8000-000000000010',
    recipientTeamConfigVersion: 5,
    recipientTeamConfigHash: 'team-v5',
    deliveryState: 'pending',
    interactionState: 'open',
    createdAt: '2026-08-14T12:00:00.000Z',
    ...overrides,
  }
}

function harness(
  input: {
    command?: CoreEngineMailboxSendCommand
    parent?: MailboxMessageRecord | null
    origin?: CoreEngineMailboxOriginSnapshot | null
    recipientSessionTenantId?: string
    persisted?: PersistedCoreEngineMailboxSend | null
    serialize?: boolean
  } = {}
) {
  const commandValue = input.command ?? command()
  let persisted = input.persisted ?? null
  let transactionTail = Promise.resolve()
  const order: string[] = []
  const persistSend = vi.fn(async ({ action }: { action: CoreEngineMailboxSendAction }) => {
    order.push('persist')
    persisted = {
      actionLogId: action.actionLogId,
      message: action.message,
      recipientSessionId: action.recipientSession.sessionId,
      replyWaitRequestId: action.replyWait?.requestId ?? null,
    }
  })
  const trx: CoreEngineMailboxTransaction = {
    eligibility: {
      loadActiveMembership: vi.fn(async ({ employeeId }) => membership(employeeId)),
    },
    relatedObjects: { isVisible: vi.fn(async () => true) },
    messages: {
      findById: vi.fn(async ({ messageId }) =>
        input.parent && input.parent.id === messageId ? input.parent : null
      ),
      findBySenderIdempotencyKey: vi.fn(async ({ idempotencyKey }) =>
        persisted?.message.idempotencyKey === idempotencyKey ? persisted.message : null
      ),
      insert: vi.fn(async () => undefined),
    },
    replyWaits: {
      insertRequestedWait: vi.fn(async () => undefined),
      resolveByReply: vi.fn(async () => 'resolved'),
    },
    loadPersistedSend: vi.fn(async ({ messageId }) =>
      persisted?.message.id === messageId ? persisted : null
    ),
    loadOriginSnapshot: vi.fn(async () =>
      input.origin === undefined ? origin(commandValue) : input.origin
    ),
    resolveRecipientSession: vi.fn(
      async ({ recipientEmployeeId }): Promise<CoreEngineMailboxRecipientSession> => ({
        tenantId: input.recipientSessionTenantId ?? TENANT_ID,
        employeeId: recipientEmployeeId,
        sessionId: RECIPIENT_SESSION_ID,
        resolution: 'employee_coordination',
      })
    ),
    persistSend,
  }
  const transactionImplementation: CoreEngineMailboxTransactionPort['transaction'] = async <T>(
    work: (value: CoreEngineMailboxTransaction) => Promise<T>
  ) => {
    const execute = async () => {
      order.push('transaction:start')
      const result = await work(trx)
      order.push('transaction:commit')
      return result
    }
    if (!input.serialize) return execute()
    const result = transactionTail.then(execute)
    transactionTail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  const transaction = vi.fn()
  const port: CoreEngineMailboxTransactionPort = {
    transaction: async <T>(work: (value: CoreEngineMailboxTransaction) => Promise<T>) => {
      transaction(work)
      return transactionImplementation(work)
    },
  }
  return {
    command: commandValue,
    order,
    persistSend,
    transaction,
    trx,
    port,
    persisted: () => persisted,
  }
}

function authority(
  testHarness: ReturnType<typeof harness>,
  overrides: Partial<ConstructorParameters<typeof CoreEngineMailboxAuthority>[0]> = {}
) {
  return new CoreEngineMailboxAuthority({
    creationReady: true,
    transactionPort: testHarness.port,
    now: () => new Date('2026-08-14T12:00:00.000Z'),
    idFactory: idFactory(),
    ...overrides,
  })
}

describe('CoreEngine employee mailbox authority', () => {
  it.each([
    [
      'cyclic input',
      () => {
        const value = { ...request() } as Record<string, unknown>
        value.untrusted_cycle = value
        return value
      },
    ],
    ['BigInt input', () => ({ ...request(), body: 1n })],
    ['an unknown field', () => ({ ...request(), tenant_id: TENANT_ID })],
  ])(
    'returns a bounded contract rejection for %s without hashing unparsed input',
    async (_label, candidate) => {
      const testHarness = harness()
      const authority = new CoreEngineMailboxAuthority({
        creationReady: false,
        transactionPort: testHarness.port,
      })

      await expect(
        authority.execute({
          type: COREENGINE_MAILBOX_SEND_INTENT,
          command: command(candidate() as CoreEngineMailboxSendCommand['request']),
        })
      ).resolves.toMatchObject({
        status: 'rejected',
        code: 'MAILBOX_CONTRACT_INVALID',
        idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/),
        correlationId: 'invalid-mailbox-command',
      })
      expect(testHarness.transaction).not.toHaveBeenCalled()
    }
  )

  it('keeps the production seam feature-off before touching a transaction port', async () => {
    const transaction = vi.fn()
    const result = await new CoreEngineMailboxAuthority({
      creationReady: false,
      transactionPort: { transaction },
    }).execute({ type: COREENGINE_MAILBOX_SEND_INTENT, command: command() })

    expect(result).toMatchObject({ status: 'rejected', code: 'MAILBOX_FEATURE_DISABLED' })
    expect(transaction).not.toHaveBeenCalled()
  })

  it('server-denies a subprocess principal before feature or repository checks', async () => {
    const transaction = vi.fn()
    const result = await new CoreEngineMailboxAuthority({
      creationReady: false,
      transactionPort: { transaction },
    }).execute({
      type: COREENGINE_MAILBOX_SEND_INTENT,
      command: command(request(), {
        subprocessId: '10000000-0000-4000-8000-000000000099',
      }),
    })

    expect(result).toMatchObject({ status: 'rejected', code: 'MAILBOX_PRINCIPAL_FORBIDDEN' })
    expect(transaction).not.toHaveBeenCalled()
  })

  it('persists message, action log contract, and ref-only event before post-commit scheduling', async () => {
    const testHarness = harness()
    const scheduleCommittedDelivery = vi.fn(async () => {
      testHarness.order.push('postcommit:schedule')
    })
    const result = await authority(testHarness, {
      postCommitPort: { scheduleCommittedDelivery },
    }).execute({ type: COREENGINE_MAILBOX_SEND_INTENT, command: testHarness.command })

    expect(result).toMatchObject({
      status: 'accepted',
      replyWaitOpened: false,
      deliveryNotification: 'scheduled',
    })
    expect(testHarness.order).toEqual([
      'transaction:start',
      'persist',
      'transaction:commit',
      'postcommit:schedule',
    ])
    const action = testHarness.persistSend.mock.calls[0]?.[0].action
    expect(action).toMatchObject({
      type: COREENGINE_MAILBOX_SEND_ACTION,
      mode: 'send',
      replyWait: null,
      senderPark: null,
      replyResolution: null,
      policyEvidence: { authority: 'coreengine' },
    })
    expect(action.authoritativeEvents).toHaveLength(1)
    expect(action.authoritativeEvents[0]).toMatchObject({
      eventType: 'team.message.sent',
      contentRef: { ref_kind: 'coordination_message', ref_id: action.message.id },
    })
    expect(JSON.stringify(action.authoritativeEvents)).not.toContain(action.message.body)
    expect(JSON.stringify(action)).not.toMatch(/assigned_agent|response_owner|completion_status/)
  })

  it('opens and parks only an explicit expects_reply send without inventing a deadline or timer', async () => {
    const commandValue = command(request({ expects_reply: true }))
    const testHarness = harness({ command: commandValue })
    const result = await authority(testHarness).execute({
      type: COREENGINE_MAILBOX_SEND_INTENT,
      command: commandValue,
    })

    expect(result).toMatchObject({ status: 'accepted', replyWaitOpened: true })
    const action = testHarness.persistSend.mock.calls[0]?.[0].action
    expect(action.replyWait).toMatchObject({
      kind: 'message_reply',
      payload: { conversationId: action.message.id, messageId: action.message.id },
      responseOwnerEmployeeId: SENDER_ID,
      deadline: null,
      escalation: 'notify',
      implicitTimer: false,
    })
    expect(action.senderPark).toEqual({
      sessionId: SESSION_ID,
      expectedSessionVersion: 7,
      reason: 'message_reply',
    })
  })

  it('binds a reply to the exact request, conversation, and server-derived response owner', async () => {
    const parentCommand = command(request({ expects_reply: true }))
    const parentKey = coreEngineMailboxIdempotencyKey(parentCommand)
    const parent = messageFor(parentCommand, parentKey, {
      id: PARENT_MESSAGE_ID,
      conversationId: PARENT_MESSAGE_ID,
      expectsReply: true,
    })
    const replyCommand = command(
      request({
        recipient_employee_id: SENDER_ID,
        reply_to_message_id: PARENT_MESSAGE_ID,
        kind: 'reply',
      }),
      { actorEmployeeId: RECIPIENT_ID }
    )
    const testHarness = harness({ command: replyCommand, parent })

    await authority(testHarness).execute({
      type: COREENGINE_MAILBOX_SEND_INTENT,
      command: replyCommand,
    })

    const action = testHarness.persistSend.mock.calls[0]?.[0].action
    expect(action).toMatchObject({
      mode: 'reply',
      message: { conversationId: PARENT_MESSAGE_ID, replyToMessageId: PARENT_MESSAGE_ID },
      replyResolution: {
        conversationId: PARENT_MESSAGE_ID,
        requestMessageId: PARENT_MESSAGE_ID,
        responseOwnerEmployeeId: SENDER_ID,
        respondingEmployeeId: RECIPIENT_ID,
        requestExpectsReply: true,
        replyMessageId: action.message.id,
      },
    })
    expect(action.authoritativeEvents.map(({ eventType }) => eventType)).toEqual([
      'team.message.sent',
      'team.message.replied',
    ])
  })

  it('creates a normal correlated reply event but no resolution mutation when no reply was requested', async () => {
    const parentCommand = command()
    const parent = messageFor(parentCommand, coreEngineMailboxIdempotencyKey(parentCommand), {
      id: PARENT_MESSAGE_ID,
      conversationId: PARENT_MESSAGE_ID,
      expectsReply: false,
    })
    const replyCommand = command(
      request({
        recipient_employee_id: SENDER_ID,
        reply_to_message_id: PARENT_MESSAGE_ID,
        kind: 'reply',
      }),
      { actorEmployeeId: RECIPIENT_ID }
    )
    const testHarness = harness({ command: replyCommand, parent })

    await authority(testHarness).execute({
      type: COREENGINE_MAILBOX_SEND_INTENT,
      command: replyCommand,
    })

    const action = testHarness.persistSend.mock.calls[0]?.[0].action
    expect(action.replyResolution).toBeNull()
    expect(action.authoritativeEvents.map(({ eventType }) => eventType)).toEqual([
      'team.message.sent',
      'team.message.replied',
    ])
  })

  it('fails reply correlation closed before any durable action', async () => {
    const replyCommand = command(
      request({
        recipient_employee_id: SENDER_ID,
        reply_to_message_id: PARENT_MESSAGE_ID,
        kind: 'reply',
      }),
      { actorEmployeeId: RECIPIENT_ID }
    )
    const wrongParent = messageFor(command(), coreEngineMailboxIdempotencyKey(command()), {
      id: PARENT_MESSAGE_ID,
      senderEmployeeId: '10000000-0000-4000-8000-000000000088',
    })
    const testHarness = harness({ command: replyCommand, parent: wrongParent })

    const result = await authority(testHarness).execute({
      type: COREENGINE_MAILBOX_SEND_INTENT,
      command: replyCommand,
    })

    expect(result).toMatchObject({
      status: 'rejected',
      code: 'MAILBOX_REPLY_CORRELATION_INVALID',
    })
    expect(testHarness.persistSend).not.toHaveBeenCalled()
  })

  it('rejects a stale generation fence and a cross-tenant target session before persistence', async () => {
    const staleHarness = harness({
      origin: origin(command(), { runLeaseGeneration: 4 }),
    })
    await expect(
      authority(staleHarness).execute({
        type: COREENGINE_MAILBOX_SEND_INTENT,
        command: staleHarness.command,
      })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'MAILBOX_RUNTIME_FENCE_MISMATCH',
    })
    expect(staleHarness.persistSend).not.toHaveBeenCalled()

    const crossTenantHarness = harness({
      recipientSessionTenantId: '20000000-0000-4000-8000-000000000001',
    })
    await expect(
      authority(crossTenantHarness).execute({
        type: COREENGINE_MAILBOX_SEND_INTENT,
        command: crossTenantHarness.command,
      })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'MAILBOX_TARGET_SESSION_UNAVAILABLE',
    })
    expect(crossTenantHarness.persistSend).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent identical calls to one message and one action log', async () => {
    const testHarness = harness({ serialize: true })
    const mailboxAuthority = authority(testHarness)
    const intent = { type: COREENGINE_MAILBOX_SEND_INTENT, command: testHarness.command } as const

    const results = await Promise.all([
      mailboxAuthority.execute(intent),
      mailboxAuthority.execute(intent),
    ])

    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'duplicate'])
    expect(testHarness.persistSend).toHaveBeenCalledTimes(1)
    const successfulResults = results.map((result) => {
      if (result.status === 'rejected') throw new Error(`unexpected rejection: ${result.code}`)
      return result
    })
    expect(new Set(successfulResults.map((result) => result.actionLogId)).size).toBe(1)
    expect(new Set(successfulResults.map((result) => result.messageId)).size).toBe(1)
  })

  it('uses canonical key ordering and rejects a changed payload under an occupied key', async () => {
    const first = command()
    const reordered = command({
      artifact_refs: [],
      evidence_refs: [],
      priority: 'normal',
      expects_reply: false,
      body: first.request.body,
      subject: first.request.subject,
      kind: 'question',
      related_object_ref: null,
      reply_to_message_id: null,
      recipient_employee_id: RECIPIENT_ID,
    })
    expect(coreEngineMailboxIdempotencyKey(first)).toBe(coreEngineMailboxIdempotencyKey(reordered))

    const occupiedKey = coreEngineMailboxIdempotencyKey(first)
    const occupied = messageFor(first, occupiedKey, {
      idempotencyFingerprint: 'different-request-fingerprint',
    })
    const testHarness = harness({
      command: first,
      persisted: {
        actionLogId: '10000000-0000-4000-8000-000000000090',
        message: occupied,
        recipientSessionId: RECIPIENT_SESSION_ID,
        replyWaitRequestId: null,
      },
    })
    await expect(
      authority(testHarness).execute({ type: COREENGINE_MAILBOX_SEND_INTENT, command: first })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'MAILBOX_IDEMPOTENCY_MISMATCH',
    })
    expect(testHarness.persistSend).not.toHaveBeenCalled()
  })

  it('fails a duplicate closed when the persisted wait presence disagrees with expects_reply', async () => {
    const original = command(request({ expects_reply: true }))
    const idempotencyKey = coreEngineMailboxIdempotencyKey(original)
    const persistedMessage = messageFor(original, idempotencyKey, { expectsReply: true })
    const testHarness = harness({
      command: original,
      persisted: {
        actionLogId: '10000000-0000-4000-8000-000000000090',
        message: persistedMessage,
        recipientSessionId: RECIPIENT_SESSION_ID,
        replyWaitRequestId: null,
      },
    })

    await expect(
      authority(testHarness).execute({
        type: COREENGINE_MAILBOX_SEND_INTENT,
        command: original,
      })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'MAILBOX_IDEMPOTENCY_MISMATCH',
    })
    expect(testHarness.persistSend).not.toHaveBeenCalled()
  })

  it('does not roll back or report failure when post-commit notification fails', async () => {
    const testHarness = harness()
    const result = await authority(testHarness, {
      postCommitPort: {
        scheduleCommittedDelivery: vi.fn(async () => {
          throw new Error('queue unavailable')
        }),
      },
    }).execute({ type: COREENGINE_MAILBOX_SEND_INTENT, command: testHarness.command })

    expect(result).toMatchObject({ status: 'accepted', deliveryNotification: 'deferred' })
    expect(testHarness.persisted()).not.toBeNull()
  })
})
