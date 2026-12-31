import { describe, expect, it, vi } from 'vitest'

import type {
  AuthoritativeTeamMembership,
  MailboxMessageRecord,
  MailboxSendPayload,
  PrepareMailboxSendInput,
} from './contracts'
import { MailboxFoundationError } from './errors'
import { prepareMailboxSend } from './foundation'
import type { MailboxTransactionPorts } from './ports'
import { assertDeliveryTransition, assertInteractionTransition } from './stateMachine'
import { mailboxIdempotencyFingerprint, parseMailboxSendPayload } from './validation'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const SENDER_ID = '10000000-0000-4000-8000-000000000002'
const RECIPIENT_ID = '10000000-0000-4000-8000-000000000003'
const MESSAGE_ID = '10000000-0000-4000-8000-000000000004'
const PARENT_ID = '10000000-0000-4000-8000-000000000005'
const RELATED_ID = '10000000-0000-4000-8000-000000000006'

function payload(overrides: Partial<MailboxSendPayload> = {}): MailboxSendPayload {
  return {
    recipientEmployeeId: RECIPIENT_ID,
    replyToMessageId: null,
    relatedObjectRef: null,
    kind: 'question',
    subject: 'Need a source check',
    body: 'Can you verify the attached evidence?',
    expectsReply: false,
    priority: 'normal',
    evidenceRefs: [],
    artifactRefs: [],
    idempotencyKey: 'mailbox-send-1',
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
    teamConfigVersion: 7,
    teamConfigHash: 'team-v7-hash',
    source: 'authoritative_store',
  }
}

function input(payloadValue = payload()): PrepareMailboxSendInput {
  return {
    context: {
      tenantId: TENANT_ID,
      actorEmployeeId: SENDER_ID,
      principalType: 'agent',
      subprocessId: null,
    },
    payload: payloadValue,
    messageId: MESSAGE_ID,
    createdAt: '2026-08-14T10:00:00.000Z',
  }
}

function ports(overrides: Partial<MailboxTransactionPorts> = {}): MailboxTransactionPorts {
  const defaults: MailboxTransactionPorts = {
    eligibility: {
      loadActiveMembership: vi.fn(async ({ employeeId }) => membership(employeeId)),
    },
    relatedObjects: {
      isVisible: vi.fn(async () => true),
    },
    messages: {
      findById: vi.fn(async () => null),
      findBySenderIdempotencyKey: vi.fn(async () => null),
      insert: vi.fn(async () => undefined),
    },
    replyWaits: {
      insertRequestedWait: vi.fn(async () => undefined),
      resolveByReply: vi.fn(async () => 'resolved'),
    },
  }
  return { ...defaults, ...overrides }
}

function existingMessage(overrides: Partial<MailboxMessageRecord> = {}): MailboxMessageRecord {
  const originalPayload = payload()
  return {
    id: MESSAGE_ID,
    tenantId: TENANT_ID,
    senderEmployeeId: SENDER_ID,
    recipientEmployeeId: RECIPIENT_ID,
    conversationId: MESSAGE_ID,
    replyToMessageId: null,
    relatedObjectRef: null,
    kind: 'question',
    subject: originalPayload.subject,
    body: originalPayload.body,
    expectsReply: false,
    priority: 'normal',
    evidenceRefs: [],
    artifactRefs: [],
    idempotencyKey: originalPayload.idempotencyKey,
    idempotencyFingerprint: mailboxIdempotencyFingerprint(originalPayload),
    senderTeamConfigId: '10000000-0000-4000-8000-000000000010',
    senderTeamConfigVersion: 7,
    senderTeamConfigHash: 'team-v7-hash',
    recipientTeamConfigId: '10000000-0000-4000-8000-000000000010',
    recipientTeamConfigVersion: 7,
    recipientTeamConfigHash: 'team-v7-hash',
    deliveryState: 'pending',
    interactionState: 'open',
    createdAt: '2026-08-14T10:00:00.000Z',
    ...overrides,
  }
}

describe('employee mailbox foundation', () => {
  it('creates a root message with durable identity and no wait when expectsReply is false', async () => {
    const result = await prepareMailboxSend(ports(), input())

    expect(result.outcome).toBe('create')
    expect(result.message).toMatchObject({
      id: MESSAGE_ID,
      tenantId: TENANT_ID,
      senderEmployeeId: SENDER_ID,
      recipientEmployeeId: RECIPIENT_ID,
      conversationId: MESSAGE_ID,
      senderTeamConfigVersion: 7,
      recipientTeamConfigVersion: 7,
      deliveryState: 'pending',
      interactionState: 'open',
    })
    expect(result.replyWait).toBeNull()
  })

  it('maps expectsReply=true to a deadline-free notify wait and never an implicit timer', async () => {
    const result = await prepareMailboxSend(ports(), input(payload({ expectsReply: true })))

    expect(result.replyWait).toEqual({
      kind: 'message_reply',
      payload: { conversationId: MESSAGE_ID, messageId: MESSAGE_ID },
      deadline: null,
      escalation: 'notify',
      implicitTimer: false,
    })
  })

  it('deduplicates an identical retry before re-running mutable eligibility checks', async () => {
    const existing = existingMessage()
    const loadActiveMembership = vi.fn(async () => membership(SENDER_ID))
    const result = await prepareMailboxSend(
      ports({
        eligibility: { loadActiveMembership },
        messages: {
          findById: vi.fn(async () => null),
          findBySenderIdempotencyKey: vi.fn(async () => existing),
          insert: vi.fn(async () => undefined),
        },
      }),
      input()
    )

    expect(result).toEqual({
      outcome: 'deduplicated',
      message: existing,
      replyWait: null,
      replyTarget: null,
    })
    expect(loadActiveMembership).not.toHaveBeenCalled()
  })

  it('rejects reuse of an idempotency key with different content', async () => {
    await expect(
      prepareMailboxSend(
        ports({
          messages: {
            findById: vi.fn(async () => null),
            findBySenderIdempotencyKey: vi.fn(async () => existingMessage()),
            insert: vi.fn(async () => undefined),
          },
        }),
        input(payload({ body: 'Different content' }))
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
  })

  it.each([
    { field: 'sender', employeeId: SENDER_ID },
    { field: 'recipient', employeeId: RECIPIENT_ID },
  ])(
    'requires authoritative active versioned membership for the $field',
    async ({ employeeId }) => {
      const loadActiveMembership = vi.fn(async ({ employeeId: requestedId }) => {
        const value = membership(requestedId)
        return requestedId === employeeId ? { ...value, teamConfigVersion: 0 } : value
      })

      await expect(
        prepareMailboxSend(ports({ eligibility: { loadActiveMembership } }), input())
      ).rejects.toMatchObject({ code: 'EMPLOYEE_INELIGIBLE' })
    }
  )

  it('authorizes a related object for both employees and rejects either visibility failure', async () => {
    const isVisible = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    await expect(
      prepareMailboxSend(
        ports({ relatedObjects: { isVisible } }),
        input(payload({ relatedObjectRef: { type: 'task', id: RELATED_ID } }))
      )
    ).rejects.toMatchObject({ code: 'RELATED_OBJECT_FORBIDDEN' })

    expect(isVisible).toHaveBeenNthCalledWith(1, {
      tenantId: TENANT_ID,
      employeeId: SENDER_ID,
      ref: { type: 'task', id: RELATED_ID },
    })
    expect(isVisible).toHaveBeenNthCalledWith(2, {
      tenantId: TENANT_ID,
      employeeId: RECIPIENT_ID,
      ref: { type: 'task', id: RELATED_ID },
    })
  })

  it('inherits conversation identity only from a same-tenant opposite-participant parent', async () => {
    const parent = existingMessage({ id: PARENT_ID, conversationId: MESSAGE_ID })
    const replyInput = input(
      payload({
        recipientEmployeeId: SENDER_ID,
        replyToMessageId: PARENT_ID,
        kind: 'reply',
        idempotencyKey: 'reply-1',
      })
    )
    replyInput.context.actorEmployeeId = RECIPIENT_ID

    const result = await prepareMailboxSend(
      ports({
        messages: {
          findById: vi.fn(async () => parent),
          findBySenderIdempotencyKey: vi.fn(async () => null),
          insert: vi.fn(async () => undefined),
        },
      }),
      replyInput
    )

    expect(result.message.conversationId).toBe(MESSAGE_ID)
    expect(result.message.replyToMessageId).toBe(PARENT_ID)
    expect(result.replyTarget).toEqual({
      conversationId: MESSAGE_ID,
      requestMessageId: PARENT_ID,
      responseOwnerEmployeeId: SENDER_ID,
      respondingEmployeeId: RECIPIENT_ID,
      requestExpectsReply: false,
    })
  })

  it('rejects a self-addressed message before eligibility or repository access', async () => {
    const transactionPorts = ports()

    await expect(
      prepareMailboxSend(transactionPorts, input(payload({ recipientEmployeeId: SENDER_ID })))
    ).rejects.toMatchObject({ code: 'EMPLOYEE_INELIGIBLE' })
    expect(transactionPorts.messages.findBySenderIdempotencyKey).not.toHaveBeenCalled()
    expect(transactionPorts.eligibility.loadActiveMembership).not.toHaveBeenCalled()
  })

  it('rejects subprocess send before repository or eligibility access', async () => {
    const transactionPorts = ports()
    const sendInput = input()
    sendInput.context.subprocessId = '10000000-0000-4000-8000-000000000099'

    await expect(prepareMailboxSend(transactionPorts, sendInput)).rejects.toMatchObject({
      code: 'SUBPROCESS_PROHIBITED',
    })
    expect(transactionPorts.messages.findBySenderIdempotencyKey).not.toHaveBeenCalled()
    expect(transactionPorts.eligibility.loadActiveMembership).not.toHaveBeenCalled()
  })

  it('rejects malformed server-owned durable identity before repository access', async () => {
    const transactionPorts = ports()
    const sendInput = input()
    sendInput.messageId = 'not-a-uuid'

    await expect(prepareMailboxSend(transactionPorts, sendInput)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    expect(transactionPorts.messages.findBySenderIdempotencyKey).not.toHaveBeenCalled()
  })

  it('parses strict communication-only payloads and rejects authority-shaped fields', () => {
    const valid = {
      ...payload(),
      tenantId: TENANT_ID,
    }
    expect(() => parseMailboxSendPayload(valid)).toThrow(MailboxFoundationError)
    expect(() =>
      parseMailboxSendPayload({
        ...payload(),
        relatedObjectRef: { type: 'unknown', id: RELATED_ID },
      })
    ).toThrow(MailboxFoundationError)
  })

  it('keeps fingerprints stable and content-sensitive across a bounded property sample', () => {
    for (let index = 0; index < 100; index += 1) {
      const first = payload({ body: `message-${index}` })
      const equalCopy = { ...first, evidenceRefs: [...first.evidenceRefs] }
      const changed = { ...first, body: `${first.body}-changed` }
      expect(mailboxIdempotencyFingerprint(first)).toBe(mailboxIdempotencyFingerprint(equalCopy))
      expect(mailboxIdempotencyFingerprint(first)).not.toBe(mailboxIdempotencyFingerprint(changed))
    }
  })
})

describe('mailbox state machines', () => {
  it.each([
    ['pending', 'delivering'],
    ['delivering', 'delivered'],
    ['delivering', 'delivery_blocked'],
    ['delivery_blocked', 'delivering'],
  ] as const)('accepts delivery transition %s -> %s', (from, to) => {
    expect(() => assertDeliveryTransition({ from, to })).not.toThrow()
  })

  it('does not permit redelivery of an already delivered message', () => {
    expect(() => assertDeliveryTransition({ from: 'delivered', to: 'delivering' })).toThrow(
      MailboxFoundationError
    )
  })

  it.each([
    ['open', 'acknowledged'],
    ['open', 'replied'],
    ['open', 'closed'],
    ['acknowledged', 'replied'],
    ['acknowledged', 'closed'],
    ['replied', 'closed'],
  ] as const)('accepts interaction transition %s -> %s', (from, to) => {
    expect(() => assertInteractionTransition({ from, to })).not.toThrow()
  })

  it('keeps closed interaction state terminal', () => {
    expect(() => assertInteractionTransition({ from: 'closed', to: 'open' })).toThrow(
      MailboxFoundationError
    )
  })
})
