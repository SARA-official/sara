import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  AtomicHashSchema,
  AtomicInstantSchema,
  AtomicUnitCandidateV1Schema,
  ObjectRefSchema,
} from '../../atomic-units/AtomicUnitTypes'
import {
  EmailAuthorshipSchema,
  EmailEvidenceSchema,
  EmailSourceParticipantRefSchema,
  EmailSubjectResolutionSchema,
  type EmailEvidence,
  type EmailSourceParticipantRef,
} from './EmailSemanticSourcePersistenceContracts'

export * from './EmailSemanticSourcePersistenceContracts'

export const EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA =
  'sara.email-semantic-source-generation.v1' as const
export const EMAIL_THREAD_GENERATION_SCHEMA = 'sara.email-thread-generation.v1' as const
export const EMAIL_THREAD_DELTA_SCHEMA = 'sara.email-thread-delta.v1' as const
export const EMAIL_SOURCE_CONTINUATION_SCHEMA = 'sara.email-source-continuation.v1' as const
export const EMAIL_EXTRACTION_CANDIDATE_SCHEMA = 'sara.email-extraction-candidate.v1' as const

const MAX_THREAD_DELTA_MESSAGES = 100
const MAX_SOURCE_BATCH = 100
const POSITIVE_VERSION_PATTERN = /^[1-9][0-9]*$/
const REVISION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,255}$/
const THREAD_INDEPENDENCE_GROUP_PATTERN = /^email-thread:sha256:[a-f0-9]{64}$/

export const EmailSemanticSourceFamilySchema = z.enum([
  'email_message',
  'email_thread',
  'email_attachment',
])
export type EmailSemanticSourceFamily = z.infer<typeof EmailSemanticSourceFamilySchema>

export const EmailProcessingOutcomeSchema = z.enum([
  'eligible_unprocessed',
  'queued',
  'processing',
  'processed_zero_units',
  'processed_with_units',
  'partial',
  'failed_retryable',
  'failed_terminal',
  'blocked_policy',
  'stale_reprocess_required',
])
export type EmailProcessingOutcome = z.infer<typeof EmailProcessingOutcomeSchema>

export const EmailThreadIndependenceGroupIdSchema = z
  .string()
  .regex(THREAD_INDEPENDENCE_GROUP_PATTERN)
export type EmailThreadIndependenceGroupId = z.infer<typeof EmailThreadIndependenceGroupIdSchema>

const UuidSchema = z.string().uuid()
const SourceVersionSchema = z.string().regex(POSITIVE_VERSION_PATTERN)
const RevisionSchema = z.string().regex(REVISION_PATTERN)
const NullableInstantSchema = AtomicInstantSchema.nullable()

const EmailAddressIdentitySchema = z
  .object({
    sourceParticipantRef: EmailSourceParticipantRefSchema,
    addressNorm: z
      .string()
      // Provider addresses include RFC-valid forwarding local parts such as "a+b=c".
      // Zod's default practical pattern rejects them after discovery already admitted them.
      .email({ pattern: z.regexes.rfc5322Email })
      .max(320)
      .refine((address) => address === address.trim().toLocaleLowerCase('en-US'), {
        message: 'Normalized email addresses must be trimmed and lower-case',
      }),
  })
  .strict()

const SourceGenerationBaseShape = {
  schema: z.literal(EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA),
  tenantId: UuidSchema,
  workspaceKey: UuidSchema,
  scopeKind: z.enum(['tenant', 'workspace', 'user', 'user_workspace']),
  ownerUserId: UuidSchema.nullable(),
  objectRefId: UuidSchema,
  sourceHash: AtomicHashSchema,
  sourceVersion: SourceVersionSchema,
  processingRevision: AtomicHashSchema,
  observedAt: NullableInstantSchema,
  recordedAt: AtomicInstantSchema,
  deleted: z.boolean(),
  noAiUsage: z.boolean(),
  admissionPolicyHash: AtomicHashSchema,
  admissionPolicyRevision: RevisionSchema,
  processingOutcome: EmailProcessingOutcomeSchema,
} as const

const EmailMessageSourceGenerationSchema = z
  .object({
    ...SourceGenerationBaseShape,
    sourceFamily: z.literal('email_message'),
    sourceObjectType: z.literal('email_message'),
    sourceObjectId: UuidSchema,
    sourceAccountId: UuidSchema,
    providerMessageId: z.string().trim().min(1).max(998),
    threadObjectId: UuidSchema,
    direction: z.enum(['inbound', 'outbound']),
    sender: EmailAddressIdentitySchema,
    recipients: z.array(EmailAddressIdentitySchema).min(1),
  })
  .strict()

const EmailThreadSourceGenerationSchema = z
  .object({
    ...SourceGenerationBaseShape,
    sourceFamily: z.literal('email_thread'),
    sourceObjectType: z.literal('email_thread'),
    sourceObjectId: UuidSchema,
    sourceAccountId: UuidSchema,
    providerThreadId: z.string().trim().min(1).max(998),
  })
  .strict()

const EmailAttachmentSourceGenerationSchema = z
  .object({
    ...SourceGenerationBaseShape,
    sourceFamily: z.literal('email_attachment'),
    sourceObjectType: z.literal('email_attachment'),
    sourceObjectId: UuidSchema,
    parentMessageObjectId: UuidSchema,
    providerAttachmentId: z.string().trim().min(1).max(998),
    attachmentChecksum: AtomicHashSchema.nullable(),
    assetVersionObjectId: UuidSchema,
    assetVersionTextHash: AtomicHashSchema,
  })
  .strict()

export const EmailSemanticSourceGenerationSchema = z
  .discriminatedUnion('sourceFamily', [
    EmailMessageSourceGenerationSchema,
    EmailThreadSourceGenerationSchema,
    EmailAttachmentSourceGenerationSchema,
  ])
  .superRefine((generation, context) => {
    const tenantScoped = generation.scopeKind === 'tenant'
    if (tenantScoped !== (generation.ownerUserId === null)) {
      context.addIssue({
        code: 'custom',
        path: ['ownerUserId'],
        message: 'Tenant scope requires no owner; narrower scopes require an owner',
      })
    }
  })
export type EmailSemanticSourceGeneration = z.infer<typeof EmailSemanticSourceGenerationSchema>

const EmailMessageGenerationMemberSchema = z
  .object({
    messageObjectRefId: UuidSchema,
    messageObjectId: UuidSchema,
    sourceVersion: SourceVersionSchema,
    sourceHash: AtomicHashSchema,
  })
  .strict()
export type EmailMessageGenerationMember = z.infer<typeof EmailMessageGenerationMemberSchema>

export const EmailThreadGenerationSchema = z
  .object({
    schema: z.literal(EMAIL_THREAD_GENERATION_SCHEMA),
    tenantId: UuidSchema,
    threadObjectRefId: UuidSchema,
    threadObjectId: UuidSchema,
    generationHash: AtomicHashSchema,
    orderedMessages: z.array(EmailMessageGenerationMemberSchema).min(1),
    independenceGroupId: EmailThreadIndependenceGroupIdSchema,
  })
  .strict()
  .superRefine((generation, context) => {
    const seen = new Set<string>()
    for (const [index, message] of generation.orderedMessages.entries()) {
      if (seen.has(message.messageObjectRefId)) {
        context.addIssue({
          code: 'custom',
          path: ['orderedMessages', index, 'messageObjectRefId'],
          message: 'Thread generation messages must be unique',
        })
      }
      seen.add(message.messageObjectRefId)
    }
    if (generation.generationHash !== hashThreadMessages(generation.orderedMessages)) {
      context.addIssue({
        code: 'custom',
        path: ['generationHash'],
        message: 'Thread generation hash does not match the ordered message generations',
      })
    }
    if (
      generation.independenceGroupId !==
      deriveEmailThreadIndependenceGroupId({
        tenantId: generation.tenantId,
        threadObjectRefId: generation.threadObjectRefId,
      })
    ) {
      context.addIssue({
        code: 'custom',
        path: ['independenceGroupId'],
        message: 'A thread must resolve to its single canonical independence group',
      })
    }
  })
export type EmailThreadGeneration = z.infer<typeof EmailThreadGenerationSchema>

const EmailSourceCursorSchema = z
  .object({
    observedAt: AtomicInstantSchema,
    sourceObjectId: UuidSchema,
  })
  .strict()

const EmailExtractionRangeSchema = z
  .object({
    start: z.number().int().nonnegative().safe(),
    end: z.number().int().positive().safe(),
  })
  .strict()
  .refine((range) => range.end > range.start)

export const EmailExtractionLimitationBatchSchema = z.object({
  count: z.number().int().positive().safe(),
  ciphertext: z.string().min(1),
  nonce: z.string().min(1),
  tag: z.string().min(1),
  keyVersion: z.string().min(1),
}).strict()
export type EmailExtractionLimitationBatch = z.infer<typeof EmailExtractionLimitationBatchSchema>

export const EmailExtractionContinuationSchema = z
  .object({
    sourceObjectRefId: UuidSchema,
    sourceVersion: z.string().regex(POSITIVE_VERSION_PATTERN),
    sourceHash: AtomicHashSchema,
    inputHash: AtomicHashSchema,
    // Depth-first bisection needs at most one pending sibling per safe-integer bit.
    pending: z.array(EmailExtractionRangeSchema).min(1).max(64),
    completedSourceSpanCount: z.number().int().nonnegative().safe(),
    processedUnitCount: z.number().int().nonnegative().safe(),
    // Retain earlier partition limitations until the final job settlement. Never used as facts.
    unsupportedStatementBatches: z.array(EmailExtractionLimitationBatchSchema).optional(),
    boundedContext: z.boolean(),
    focusOnlyContext: z.boolean().optional(),
  })
  .strict()
export type EmailExtractionContinuation = z.infer<typeof EmailExtractionContinuationSchema>

export const EmailSourceContinuationSchema = z
  .object({
    schema: z.literal(EMAIL_SOURCE_CONTINUATION_SCHEMA),
    tenantId: UuidSchema,
    sourceFamily: EmailSemanticSourceFamilySchema,
    admissionPolicyRevision: RevisionSchema,
    admissionPolicyHash: AtomicHashSchema,
    processingRevision: AtomicHashSchema,
    cursor: EmailSourceCursorSchema,
    extraction: EmailExtractionContinuationSchema.optional(),
    limit: z.number().int().min(1).max(MAX_SOURCE_BATCH),
  })
  .strict()
export type EmailSourceContinuation = z.infer<typeof EmailSourceContinuationSchema>

export const EmailThreadDeltaSchema = z
  .object({
    schema: z.literal(EMAIL_THREAD_DELTA_SCHEMA),
    previousGenerationHash: AtomicHashSchema.nullable(),
    currentGeneration: EmailThreadGenerationSchema,
    changedMessages: z
      .array(EmailMessageGenerationMemberSchema)
      .min(1)
      .max(MAX_THREAD_DELTA_MESSAGES),
    continuation: EmailSourceContinuationSchema.nullable(),
  })
  .strict()
  .superRefine((delta, context) => {
    const current = new Set(
      delta.currentGeneration.orderedMessages.map((message) => message.messageObjectRefId)
    )
    const changed = new Set<string>()
    for (const [index, message] of delta.changedMessages.entries()) {
      if (changed.has(message.messageObjectRefId)) {
        context.addIssue({
          code: 'custom',
          path: ['changedMessages', index, 'messageObjectRefId'],
          message: 'Thread delta messages must be unique',
        })
      }
      changed.add(message.messageObjectRefId)
      if (!current.has(message.messageObjectRefId)) {
        context.addIssue({
          code: 'custom',
          path: ['changedMessages', index, 'messageObjectRefId'],
          message: 'Thread delta messages must belong to the current generation',
        })
      }
    }
    if (
      delta.continuation &&
      (delta.continuation.tenantId !== delta.currentGeneration.tenantId ||
        delta.continuation.sourceFamily !== 'email_thread')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['continuation'],
        message: 'Thread continuation must remain tenant-bound and thread-scoped',
      })
    }
  })
export type EmailThreadDelta = z.infer<typeof EmailThreadDeltaSchema>

/** Model-side relations carry only a short candidate ref; no model-issued unit IDs. */
export const EmailReplacementRelationSchema = z.enum(['new', 'same_as', 'updates', 'contradicts'])
const EmailReplacementProposalSchema = z.object({
  relation: EmailReplacementRelationSchema.catch('new').optional(),
  candidate_ref: z.string().catch('').optional(),
})
export type EmailReplacementProposal = z.infer<typeof EmailReplacementProposalSchema>

/** Separate the optional relation extension from the existing strict statement grammar.
 * Only these two fields are removed; unknown statement fields still fail the original parser.
 * The parallel array keeps the exact proposal indexes (including invalid proposals).
 */
export function readEmailReplacementProposals(value: unknown): {
  envelope: unknown; relations: EmailReplacementProposal[]
} {
  if (!value || typeof value !== 'object' || !('proposals' in value) || !Array.isArray(value.proposals))
    return { envelope: value, relations: [] }
  const relations: EmailReplacementProposal[] = []
  const proposals = value.proposals.map(proposal => {
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
      relations.push({ relation: 'new' })
      return proposal
    }
    const { relation, candidate_ref, ...statement } = proposal
    relations.push(EmailReplacementProposalSchema.parse({ relation, candidate_ref }))
    return statement
  })
  return { envelope: { ...value, proposals }, relations }
}

export const EmailExtractionCandidateSchema = z
  .object({
    schema: z.literal(EMAIL_EXTRACTION_CANDIDATE_SCHEMA),
    candidate: AtomicUnitCandidateV1Schema,
    relation: EmailReplacementRelationSchema.optional(),
    replacement_diagnostic: z.object({
      relation: EmailReplacementRelationSchema.exclude(['new']),
      code: z.enum(['no_target', 'target_not_offered']),
    }).strict().optional(),
    target_unit_id: UuidSchema.optional(),
    offered_unit_ids: z.array(UuidSchema).max(20).optional(),
    candidates_offered: z.number().int().min(0).max(20).optional(),
    candidates_total: z.number().int().nonnegative().optional(),
    sourceGeneration: EmailSemanticSourceGenerationSchema,
    evidence: z.array(EmailEvidenceSchema).min(1).max(64),
    authorship: EmailAuthorshipSchema,
    subjectResolution: EmailSubjectResolutionSchema.nullable(),
    // A source literal is a hint only; the server resolves it again inside materialization.
    companySubjectResolution: z
      .object({
        sourceName: z.string().trim().min(1).max(200),
        companyId: UuidSchema.nullable(),
      })
      .strict()
      .optional(),
    independenceGroupId: EmailThreadIndependenceGroupIdSchema,
    admissionPolicyRevision: RevisionSchema,
    admissionPolicyHash: AtomicHashSchema,
  })
  .strict()
  .superRefine((envelope, context) => {
    if (envelope.relation && envelope.relation !== 'new' &&
        (!envelope.target_unit_id || !envelope.offered_unit_ids?.includes(envelope.target_unit_id))) {
      context.addIssue({ code: 'custom', path: ['target_unit_id'], message: 'Replacement target was not offered' })
    }
    if (envelope.relation === 'new' && envelope.target_unit_id) {
      context.addIssue({ code: 'custom', path: ['target_unit_id'], message: 'New statements have no replacement target' })
    }
    if (envelope.candidates_offered !== undefined &&
        (envelope.candidates_offered !== envelope.offered_unit_ids?.length ||
         envelope.candidates_total === undefined || envelope.candidates_total < envelope.candidates_offered)) {
      context.addIssue({ code: 'custom', path: ['candidates_offered'], message: 'Replacement population counts do not match' })
    }
    if (envelope.candidate.tenant_id !== envelope.sourceGeneration.tenantId) {
      context.addIssue({
        code: 'custom',
        path: ['candidate'],
        message: 'Candidate tenant mismatch',
      })
    }
    if (
      envelope.admissionPolicyRevision !== envelope.sourceGeneration.admissionPolicyRevision ||
      envelope.admissionPolicyHash !== envelope.sourceGeneration.admissionPolicyHash
    ) {
      context.addIssue({
        code: 'custom',
        path: ['admissionPolicyRevision'],
        message: 'Candidate policy identity must exactly match the source generation',
      })
    }
    validateCandidateTenantRefs(envelope.candidate, envelope.sourceGeneration.tenantId, context)
    for (const [index, evidence] of envelope.evidence.entries()) {
      for (const ref of emailEvidenceObjectRefs(evidence)) {
        if (ref.tenant_id !== envelope.sourceGeneration.tenantId) {
          context.addIssue({
            code: 'custom',
            path: ['evidence', index],
            message: 'Email evidence references must remain inside the source tenant',
          })
        }
      }
    }
    const resolution = envelope.subjectResolution
    const subject = envelope.candidate.meaning.subject
    const company = envelope.companySubjectResolution
    if (
      company?.companyId &&
      (subject.object_type !== 'company' || subject.object_id !== company.companyId)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['companySubjectResolution'],
        message: 'Resolved company identity must exactly match the candidate subject',
      })
    }
    if (subject.object_type === 'company' && (!company?.companyId || resolution !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['companySubjectResolution'],
        message:
          'A company fact requires server-resolved company identity without Contact attribution',
      })
    }
    if (!resolution) {
      if (subject.object_type === 'contact') {
        context.addIssue({
          code: 'custom',
          path: ['subjectResolution'],
          message: 'A current Contact fact requires deterministic or confirmed identity',
        })
      }
      return
    }
    if (resolution.kind === 'deterministic' || resolution.kind === 'confirmed') {
      if (subject.object_type !== 'contact' || subject.object_id !== resolution.contactId) {
        context.addIssue({
          code: 'custom',
          path: ['subjectResolution'],
          message: 'Resolved Contact identity must exactly match the candidate subject',
        })
      }
    } else if (subject.object_type === 'contact') {
      context.addIssue({
        code: 'custom',
        path: ['candidate', 'meaning', 'subject'],
        message: 'Plausible, ambiguous or unresolved identity cannot be a current Contact fact',
      })
    }
  })
export type EmailExtractionCandidate = z.infer<typeof EmailExtractionCandidateSchema>

export function deriveEmailSourceParticipantRef(input: {
  tenantId: string
  sourceProvider: string
  externalParticipantKey: string
}): EmailSourceParticipantRef {
  const tenantId = UuidSchema.parse(input.tenantId)
  const provider = input.sourceProvider.trim().toLocaleLowerCase('en-US')
  const participant = input.externalParticipantKey.trim().toLocaleLowerCase('en-US')
  if (!provider || !participant) throw new Error('EMAIL_SOURCE_PARTICIPANT_IDENTITY_REQUIRED')
  const hash = createHash('sha256')
    .update(JSON.stringify({ tenant_id: tenantId, provider, participant }))
    .digest('hex')
  return EmailSourceParticipantRefSchema.parse(`email-participant:sha256:${hash}`)
}

export function deriveEmailThreadIndependenceGroupId(input: {
  tenantId: string
  threadObjectRefId: string
}): EmailThreadIndependenceGroupId {
  const tenantId = UuidSchema.parse(input.tenantId)
  const threadObjectRefId = UuidSchema.parse(input.threadObjectRefId)
  const hash = createHash('sha256')
    .update(JSON.stringify({ tenant_id: tenantId, thread_object_ref_id: threadObjectRefId }))
    .digest('hex')
  return EmailThreadIndependenceGroupIdSchema.parse(`email-thread:sha256:${hash}`)
}

export function deriveEmailThreadGeneration(input: {
  tenantId: string
  threadObjectRefId: string
  threadObjectId: string
  orderedMessages: readonly EmailMessageGenerationMember[]
}): EmailThreadGeneration {
  const orderedMessages = z
    .array(EmailMessageGenerationMemberSchema)
    .min(1)
    .parse(input.orderedMessages)
  return EmailThreadGenerationSchema.parse({
    schema: EMAIL_THREAD_GENERATION_SCHEMA,
    tenantId: input.tenantId,
    threadObjectRefId: input.threadObjectRefId,
    threadObjectId: input.threadObjectId,
    generationHash: hashThreadMessages(orderedMessages),
    orderedMessages,
    independenceGroupId: deriveEmailThreadIndependenceGroupId(input),
  })
}

function hashThreadMessages(messages: readonly EmailMessageGenerationMember[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        messages.map((message) => ({
          object_ref_id: message.messageObjectRefId,
          object_id: message.messageObjectId,
          source_version: message.sourceVersion,
          source_hash: message.sourceHash,
        }))
      )
    )
    .digest('hex')
}

function emailEvidenceObjectRefs(evidence: EmailEvidence): Array<z.infer<typeof ObjectRefSchema>> {
  switch (evidence.kind) {
    case 'message':
    case 'message_field':
      return [evidence.messageRef]
    case 'text_span':
      return [evidence.messageRef, evidence.segmentRef]
    case 'page':
      return [evidence.attachmentRef, evidence.assetVersionRef, evidence.pageRef]
    case 'table':
      return [evidence.attachmentRef, evidence.assetVersionRef, evidence.tableRef]
  }
}

function validateCandidateTenantRefs(
  candidate: z.infer<typeof AtomicUnitCandidateV1Schema>,
  tenantId: string,
  context: z.RefinementCtx
): void {
  const refs = [
    candidate.meaning.subject,
    candidate.scopes.primary.ref,
    ...candidate.scopes.additional.map((binding) => binding.scope.ref),
    ...candidate.source_refs.flatMap(candidateEvidenceObjectRefs),
    ...candidate.evidence_refs.flatMap(candidateEvidenceObjectRefs),
    ...candidate.contradiction_refs.flatMap(candidateEvidenceObjectRefs),
    candidate.origin_run,
    candidate.origin_turn,
    candidate.terminal_artifact,
  ].filter((ref): ref is z.infer<typeof ObjectRefSchema> => ref !== undefined)
  if (refs.some((ref) => ref.tenant_id !== tenantId)) {
    context.addIssue({
      code: 'custom',
      path: ['candidate'],
      message:
        'Candidate source, evidence and scope references must remain inside the source tenant',
    })
  }
}

function candidateEvidenceObjectRefs(
  evidence: z.infer<typeof AtomicUnitCandidateV1Schema>['source_refs'][number]
): Array<z.infer<typeof ObjectRefSchema>> {
  const refs = [evidence.object]
  switch (evidence.locator.type) {
    case 'text_span':
      refs.push(evidence.locator.segment_ref)
      break
    case 'document_page':
      refs.push(evidence.locator.page_ref)
      break
    case 'table_cell':
      refs.push(evidence.locator.table_ref)
      break
    case 'event_record':
      refs.push(evidence.locator.event_ref)
      break
    case 'tool_artifact':
      refs.push(evidence.locator.artifact_ref)
      break
  }
  return refs
}
