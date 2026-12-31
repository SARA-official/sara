import { z } from 'zod'

import {
  AtomicHashSchema,
  ObjectRefSchema,
  PageRegionSchema,
} from '../../atomic-units/AtomicUnitTypes'

const SOURCE_PARTICIPANT_REF_PATTERN = /^email-participant:sha256:[a-f0-9]{64}$/
const UuidSchema = z.string().uuid()

export const EmailSourceParticipantRefSchema = z.string().regex(SOURCE_PARTICIPANT_REF_PATTERN)
export type EmailSourceParticipantRef = z.infer<typeof EmailSourceParticipantRefSchema>

const EmailMessageRefSchema = ObjectRefSchema.refine(
  (ref) => ref.object_type === 'email_message',
  'Expected an email_message reference'
)
const EmailAttachmentRefSchema = ObjectRefSchema.refine(
  (ref) => ref.object_type === 'email_attachment',
  'Expected an email_attachment reference'
)
const AssetVersionRefSchema = ObjectRefSchema.refine(
  (ref) => ref.object_type === 'asset_version',
  'Expected an asset_version reference'
)
const SegmentRefSchema = ObjectRefSchema.refine(
  (ref) => ref.object_type === 'source_text_segment' || ref.object_type === 'email_message_segment',
  'Expected a source_text_segment or email_message_segment reference'
)
const PageRefSchema = ObjectRefSchema.refine(
  (ref) => ref.object_type === 'prepared_document_page',
  'Expected a prepared_document_page reference'
)
const TableRefSchema = ObjectRefSchema.refine(
  (ref) => ref.object_type === 'prepared_document_table',
  'Expected a prepared_document_table reference'
)

export const EmailEvidenceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('message'),
      messageRef: EmailMessageRefSchema,
      sourceHash: AtomicHashSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('message_field'),
      messageRef: EmailMessageRefSchema,
      fieldName: z.literal('subject'),
      fieldHash: AtomicHashSchema,
      sourceHash: AtomicHashSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('text_span'),
      messageRef: EmailMessageRefSchema,
      segmentRef: SegmentRefSchema,
      startOffset: z.number().int().min(0),
      endOffset: z.number().int().positive(),
      sourceHash: AtomicHashSchema,
    })
    .strict()
    .refine((evidence) => evidence.startOffset < evidence.endOffset, {
      message: 'Text evidence start must precede end',
      path: ['endOffset'],
    }),
  z
    .object({
      kind: z.literal('page'),
      attachmentRef: EmailAttachmentRefSchema,
      assetVersionRef: AssetVersionRefSchema,
      pageRef: PageRefSchema,
      pageNumber: z.number().int().positive(),
      region: PageRegionSchema.optional(),
      textHash: AtomicHashSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('table'),
      attachmentRef: EmailAttachmentRefSchema,
      assetVersionRef: AssetVersionRefSchema,
      tableRef: TableRefSchema,
      rowKey: z.string().min(1).max(256),
      columnKey: z.string().min(1).max(256),
      textHash: AtomicHashSchema,
    })
    .strict(),
])
export type EmailEvidence = z.infer<typeof EmailEvidenceSchema>

export const EmailAuthorshipSchema = z
  .object({
    kind: z.enum(['authored', 'quoted', 'forwarded', 'attributed']),
    sourceActorRef: EmailSourceParticipantRefSchema,
    attributedParticipantRef: EmailSourceParticipantRefSchema.nullable(),
  })
  .strict()
  .superRefine((authorship, context) => {
    if (
      authorship.kind === 'authored' &&
      authorship.attributedParticipantRef !== null &&
      authorship.attributedParticipantRef !== authorship.sourceActorRef
    ) {
      context.addIssue({
        code: 'custom',
        path: ['attributedParticipantRef'],
        message: 'Authored content cannot be attributed to another participant',
      })
    }
    if (authorship.kind !== 'authored' && authorship.attributedParticipantRef === null) {
      context.addIssue({
        code: 'custom',
        path: ['attributedParticipantRef'],
        message: 'Quoted, forwarded and attributed content requires an explicit participant',
      })
    }
  })
export type EmailAuthorship = z.infer<typeof EmailAuthorshipSchema>

export const EmailSubjectResolutionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('deterministic'), contactId: UuidSchema }).strict(),
  z.object({ kind: z.literal('confirmed'), contactId: UuidSchema }).strict(),
  z
    .object({
      kind: z.literal('plausible'),
      candidateContactIds: z.array(UuidSchema).min(1).max(20),
    })
    .strict(),
  z
    .object({
      kind: z.literal('ambiguous'),
      candidateContactIds: z.array(UuidSchema).min(2).max(20),
    })
    .strict(),
  z
    .object({
      kind: z.literal('unresolved'),
      sourceParticipantRef: EmailSourceParticipantRefSchema,
    })
    .strict(),
])
export type EmailSubjectResolution = z.infer<typeof EmailSubjectResolutionSchema>
