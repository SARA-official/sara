import { createHash } from 'node:crypto'
import { z } from 'zod'

import {
  MAILBOX_MESSAGE_KINDS,
  MAILBOX_PRIORITIES,
  MAILBOX_RELATED_OBJECT_TYPES,
  type PrepareMailboxSendInput,
  type MailboxSendPayload,
} from './contracts'
import { MailboxFoundationError } from './errors'

const uuid = z.string().uuid()
const boundedReference = z.string().trim().min(1).max(512)

const mailboxMutationContextSchema = z
  .object({
    tenantId: uuid,
    actorEmployeeId: uuid,
    principalType: z.literal('agent'),
    subprocessId: uuid.nullable(),
  })
  .strict()

const relatedObjectRefSchema = z
  .object({
    type: z.enum(MAILBOX_RELATED_OBJECT_TYPES),
    id: uuid,
  })
  .strict()

const mailboxSendPayloadSchema = z
  .object({
    recipientEmployeeId: uuid,
    replyToMessageId: uuid.nullable().default(null),
    relatedObjectRef: relatedObjectRefSchema.nullable().default(null),
    kind: z.enum(MAILBOX_MESSAGE_KINDS),
    subject: z.string().trim().min(1).max(240).nullable().default(null),
    body: z.string().trim().min(1).max(16_000),
    expectsReply: z.boolean().default(false),
    priority: z.enum(MAILBOX_PRIORITIES).default('normal'),
    evidenceRefs: z.array(boundedReference).max(50).default([]),
    artifactRefs: z.array(boundedReference).max(50).default([]),
    idempotencyKey: z.string().trim().min(1).max(200),
  })
  .strict()
  .superRefine((payload, context) => {
    if (payload.kind === 'reply' && payload.replyToMessageId === null) {
      context.addIssue({
        code: 'custom',
        path: ['replyToMessageId'],
        message: 'A reply requires replyToMessageId.',
      })
    }
    if (payload.kind !== 'reply' && payload.replyToMessageId !== null) {
      context.addIssue({
        code: 'custom',
        path: ['kind'],
        message: 'A message with replyToMessageId must use kind reply.',
      })
    }
  })

export function parseMailboxSendPayload(input: unknown): MailboxSendPayload {
  const result = mailboxSendPayloadSchema.safeParse(input)
  if (!result.success) {
    throw new MailboxFoundationError('INVALID_INPUT', z.prettifyError(result.error))
  }
  return result.data
}

export function assertPrepareMailboxSendIdentity(input: PrepareMailboxSendInput): void {
  const result = z
    .object({
      context: mailboxMutationContextSchema,
      messageId: uuid,
      createdAt: z.string().datetime({ offset: true }),
    })
    .strict()
    .safeParse({
      context: input.context,
      messageId: input.messageId,
      createdAt: input.createdAt,
    })
  if (!result.success) {
    throw new MailboxFoundationError('INVALID_INPUT', z.prettifyError(result.error))
  }
}

export function mailboxIdempotencyFingerprint(payload: MailboxSendPayload): string {
  const canonical = JSON.stringify({
    recipientEmployeeId: payload.recipientEmployeeId,
    replyToMessageId: payload.replyToMessageId,
    relatedObjectRef: payload.relatedObjectRef,
    kind: payload.kind,
    subject: payload.subject,
    body: payload.body,
    expectsReply: payload.expectsReply,
    priority: payload.priority,
    evidenceRefs: [...payload.evidenceRefs],
    artifactRefs: [...payload.artifactRefs],
  })
  return createHash('sha256').update(canonical).digest('hex')
}
