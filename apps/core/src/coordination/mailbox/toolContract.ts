import { z } from 'zod'

import {
  MAILBOX_MESSAGE_KINDS,
  MAILBOX_PRIORITIES,
  MAILBOX_RELATED_OBJECT_TYPES,
  type MailboxSendPayload,
} from './contracts'

const uuid = z.string().uuid()
const boundedReference = z.string().trim().min(1).max(512)

const mailboxRelatedObjectRefSchema = z
  .object({
    type: z.enum(MAILBOX_RELATED_OBJECT_TYPES),
    id: uuid,
  })
  .strict()

/**
 * The only model-controlled portion of an employee mailbox send. Tenant, actor, runtime fence,
 * correlation, durable ids, and idempotency are injected by the canonical runtime and CoreEngine.
 */
export const teamMessageSendRequestSchema = z
  .object({
    recipient_employee_id: uuid,
    reply_to_message_id: uuid.nullable().default(null),
    related_object_ref: mailboxRelatedObjectRefSchema.nullable().default(null),
    kind: z.enum(MAILBOX_MESSAGE_KINDS),
    subject: z.string().trim().min(1).max(240).nullable().default(null),
    body: z.string().trim().min(1).max(16_000),
    expects_reply: z.boolean().default(false),
    priority: z.enum(MAILBOX_PRIORITIES).default('normal'),
    evidence_refs: z.array(boundedReference).max(50).default([]),
    artifact_refs: z.array(boundedReference).max(50).default([]),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.kind === 'reply' && request.reply_to_message_id === null) {
      context.addIssue({
        code: 'custom',
        path: ['reply_to_message_id'],
        message: 'A reply requires reply_to_message_id.',
      })
    }
    if (request.kind !== 'reply' && request.reply_to_message_id !== null) {
      context.addIssue({
        code: 'custom',
        path: ['kind'],
        message: 'A message with reply_to_message_id must use kind reply.',
      })
    }
  })

export type TeamMessageSendRequest = z.infer<typeof teamMessageSendRequestSchema>

export function toMailboxSendPayload(
  request: TeamMessageSendRequest,
  idempotencyKey: string
): MailboxSendPayload {
  return {
    recipientEmployeeId: request.recipient_employee_id,
    replyToMessageId: request.reply_to_message_id,
    relatedObjectRef: request.related_object_ref,
    kind: request.kind,
    subject: request.subject,
    body: request.body,
    expectsReply: request.expects_reply,
    priority: request.priority,
    evidenceRefs: request.evidence_refs,
    artifactRefs: request.artifact_refs,
    idempotencyKey,
  }
}
