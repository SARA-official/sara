import { z } from 'zod'

export const WORK_CAPTURE_MAX_TEXT_BYTES = 10 * 1024 * 1024
export const WORK_CAPTURE_MAX_PAGE_SIZE = 100
const uuidSchema = z.string().uuid()
const isoTimestampSchema = z.string().datetime()

export const WorkCaptureStateSchema = z.enum(['in_box', 'made_todo', 'kept_note', 'handed_over'])
export const WorkCaptureRetainedReasonSchema = z.enum(['linked_asset_reference'])
export const WorkCapturePurgePendingReasonSchema = z.enum(['transient_reference'])
export const WorkCaptureViewSchema = z.enum(['active', 'archive', 'trash'])
export const WorkCaptureActionSchema = z.enum(['make_todo', 'keep_note', 'make_routine'])
export const WorkCaptureSourceKindSchema = z.enum(['text', 'media'])
export const WorkCaptureMediaSlotSchema = z.strictObject({
  slot_id: uuidSchema,
  kind: z.enum(['file', 'image', 'voice']),
})
export const WorkCaptureMediaSlotReadinessSchema = z.strictObject({
  slot_id: uuidSchema,
  kind: z.enum(['file', 'image', 'voice']),
  state: z.enum(['pending', 'complete', 'attention_required']),
  reason: z
    .enum([
      'asset_missing',
      'upload_pending',
      'processing_failed',
      'asset_deleted',
      'version_unavailable',
      'slot_mismatch',
    ])
    .nullable(),
})
export const WorkCaptureMediaUploadSchema = z.strictObject({
  state: z.enum(['not_applicable', 'pending', 'complete', 'attention_required']),
  slots: z.array(WorkCaptureMediaSlotReadinessSchema),
})
export const WorkCaptureTriageKindSchema = z.enum(['one_off', 'project', 'routine'])
/**
 * Why one attachment contributed nothing to the proposal. An unreadable attachment never fails the
 * triage; it is named here instead, so nothing is silently dropped from the evidence.
 */
export const WorkCaptureTriageUnreadReasonSchema = z.enum([
  'image_without_text',
  'text_pending',
  'text_unreadable',
])
export const WorkCaptureTriageUnreadAttachmentSchema = z.strictObject({
  slot_id: uuidSchema,
  /** Empty when the attachment has no stored version to take a name from. */
  filename: z.string().trim(),
  reason: WorkCaptureTriageUnreadReasonSchema,
})
const routineTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u)
export const WorkCaptureRoutineCadenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('hourly') }),
  z.strictObject({ kind: z.literal('daily'), time: routineTimeSchema }),
  z.strictObject({ kind: z.literal('weekly'), time: routineTimeSchema, weekdays: z.array(z.number().int().min(0).max(6)).min(1) }),
  z.strictObject({ kind: z.literal('monthly_day'), time: routineTimeSchema, day: z.number().int().min(1).max(31) }),
  z.strictObject({ kind: z.literal('monthly_first_workday'), time: routineTimeSchema }),
])
export const WorkCaptureRoutineDraftSchema = z.strictObject({
  name: z.string().trim().min(1),
  cadence: WorkCaptureRoutineCadenceSchema.nullable(),
  cadence_note: z.string().trim().min(1).nullable(),
  cadence_suggestion: WorkCaptureRoutineCadenceSchema.nullable(),
  holder_agent_id: uuidSchema,
  holder_name: z.string(),
  signoff_user_id: uuidSchema,
  preparation: z.strictObject({ kind: z.literal('previous_evening'), time: z.literal('18:00') }),
  preparation_sentence: z.string().trim().min(1),
  question: z.strictObject({ text: z.string().trim().min(1), choices: z.array(z.string().trim().min(1)).length(3) }),
})
export const WorkCaptureRoutineDraftFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/u)
const WorkCaptureRoutineDraftProvenanceSchema = z.strictObject({
  run_id: uuidSchema,
  task_id: uuidSchema.optional(),
  routine_id: uuidSchema.optional(),
  thread_id: uuidSchema.optional(),
  message_id: uuidSchema.optional(),
})
export type WorkCaptureRoutineDraftProvenance = z.infer<typeof WorkCaptureRoutineDraftProvenanceSchema>

export const WorkCaptureChatRoutineDraftSchema = z.strictObject({
  source: z.enum(['chat', 'task', 'routine', 'proactive']),
  provenance: WorkCaptureRoutineDraftProvenanceSchema.optional(),
  name: z.string().refine(value => value.trim().length > 0),
  text: z.string().refine(value => value.trim().length > 0),
  cadence: WorkCaptureRoutineCadenceSchema,
  target: z.strictObject({
    id: uuidSchema,
    name: z.string().min(1),
    graph_version: z.number().int().nonnegative(),
    updated_at: isoTimestampSchema,
  }).nullable(),
  routine_class: z.enum(['routine', 'waechter']).optional(),
  routine_daily_limit: z.number().int().min(1).nullable().optional(),
  changes: z.array(z.enum(['name', 'text', 'cadence', 'routine_class', 'routine_daily_limit'])).min(1),
  fingerprint: WorkCaptureRoutineDraftFingerprintSchema,
  approved_at: isoTimestampSchema.optional(),
})
export type WorkCaptureChatRoutineDraft = z.infer<typeof WorkCaptureChatRoutineDraftSchema>

export const WorkCaptureTriageResultSchema = z.strictObject({
  schema_version: z.literal(1),
  kind: WorkCaptureTriageKindSchema,
  summary: z.string().trim().min(1).max(500),
  first_step: z.string().trim().min(1).max(1000),
  carrier_ref: z.null(),
  overlap: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('not_checked'),
      coverage: z.string().min(1).max(500),
    }),
    z.strictObject({
      status: z.literal('checked'),
      coverage: z.string().min(1).max(500),
      matches: z.array(z.strictObject({ routine_id: uuidSchema, name: z.string().min(1) })),
    }),
  ]),
  unread_attachments: z.array(WorkCaptureTriageUnreadAttachmentSchema).default([]),
  routine_draft: z.union([WorkCaptureRoutineDraftSchema, WorkCaptureChatRoutineDraftSchema]).optional(),
}).superRefine((result, context) => {
  if (result.routine_draft && result.kind !== 'routine')
    context.addIssue({ code: 'custom', path: ['routine_draft'], message: 'Only routines have a routine draft.' })
})
export const WorkCaptureTriageStatusSchema = z.enum([
  'not_requested',
  'processing',
  'proposed',
  'deferred',
  'failed',
])
export const WorkCaptureTriageErrorCodeSchema = z.enum([
  'input_unsupported',
  'media_unavailable',
  'content_incomplete',
  'budget_unavailable',
  'provider_unavailable',
  'invalid_result',
  'analysis_failed',
])

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false
    }
  }
  return true
}

export const WorkCaptureCreateRequestSchema = z
  .strictObject({
    client_request_id: uuidSchema,
    source_kind: WorkCaptureSourceKindSchema.default('text'),
    media_manifest: z.array(WorkCaptureMediaSlotSchema).default([]),
    raw_text: z
      .string()
      .refine((value) => !value.includes('\0'), 'Text must not contain a null character.')
      .refine(isWellFormedUnicode, 'Text must contain well-formed Unicode.')
      .refine(
        (value) => new TextEncoder().encode(value).byteLength <= WORK_CAPTURE_MAX_TEXT_BYTES,
        `Text must not exceed ${WORK_CAPTURE_MAX_TEXT_BYTES} UTF-8 bytes.`
      ),
  })
  .superRefine((input, context) => {
    if (input.source_kind === 'text' && !input.raw_text.trim()) {
      context.addIssue({ code: 'custom', path: ['raw_text'], message: 'Text must not be blank.' })
    }
    if (input.source_kind === 'text' && input.media_manifest.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['media_manifest'],
        message: 'Text captures cannot contain media slots.',
      })
    }
    if (input.source_kind === 'media' && input.media_manifest.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['media_manifest'],
        message: 'Media captures require at least one selected file.',
      })
    }
    if (
      new Set(input.media_manifest.map((slot) => slot.slot_id)).size !== input.media_manifest.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['media_manifest'],
        message: 'Media slot identifiers must be unique.',
      })
    }
  })

export const WorkCaptureDispositionRequestSchema = z.strictObject({
  action: WorkCaptureActionSchema,
  expected_triage_request_id: uuidSchema.optional(),
  routine_draft: z.union([
    z.strictObject({
      name: z.string().trim().min(1).optional(),
      cadence: z.unknown().optional(),
      preparation: z.strictObject({ kind: z.literal('previous_evening'), time: z.literal('18:00') }).optional(),
      answer: z.string().optional(),
    }),
    z.strictObject({ fingerprint: WorkCaptureRoutineDraftFingerprintSchema }),
  ]).optional(),
}).superRefine((request, context) => {
  if (request.routine_draft && 'fingerprint' in request.routine_draft &&
      (request.action !== 'make_routine' || !request.expected_triage_request_id)) {
    context.addIssue({ code: 'custom', path: ['routine_draft'],
      message: 'A chat routine approval requires the current triage revision and make_routine.' })
  }
})

/** An explicit current-workspace selection; labels and tenant membership are resolved by Core. */
export const WorkCaptureHandoverRecipientSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('person'), id: uuidSchema }),
  z.strictObject({ kind: z.literal('agent'), id: uuidSchema }),
])

export const WorkCaptureAcceptedAttachmentSchema = z.strictObject({
  asset_id: uuidSchema,
  asset_version_id: uuidSchema,
})
const acceptedAttachmentsSchema = z
  .array(WorkCaptureAcceptedAttachmentSchema)
  .superRefine((pairs, context) => {
    if (new Set(pairs.map((pair) => pair.asset_version_id)).size !== pairs.length)
      context.addIssue({ code: 'custom', message: 'Accepted versions must be unique.' })
  })
export const WorkCaptureShareAttachmentsRequestSchema = z.strictObject({
  action: z.literal('share_attachments'),
  request_id: uuidSchema,
  handover_request_id: uuidSchema,
  recipient_profile_id: uuidSchema,
  accepted_attachments: acceptedAttachmentsSchema.min(1),
})

export const WorkCaptureHandoverRequestSchema = z.strictObject({
  action: z.literal('hand_over'),
  accepted_attachments: acceptedAttachmentsSchema.optional(),
  request_id: uuidSchema,
  first_step: z.string().trim().min(1).max(10000),
  recipient: WorkCaptureHandoverRecipientSchema,
  project_id: uuidSchema.optional(),
  expected_triage_request_id: uuidSchema.optional(),
})

/**
 * "Präsentation erstellen" on a capture's audio recording. Not a disposition: the capture stays
 * where it is. Starts the same background job the chat tool starts; `template` is a presentation
 * template key, the workspace's process setting decides when it is left out.
 */
export const WorkCaptureMakePresentationRequestSchema = z.strictObject({
  action: z.literal('make_presentation'),
  asset_id: uuidSchema,
  outputs: z.array(z.enum(['pptx', 'pdf'])).min(1).optional(),
  template: z.string().trim().min(1).max(120).optional(),
  // Explicit answer to the existing-transcript question; left out, the process setting decides.
  transcript: z.enum(['reuse', 'fresh']).optional(),
})

export const WorkCaptureHandoverUndoRequestSchema = z.strictObject({ request_id: uuidSchema })

export const WorkCaptureTriageRequestSchema = z.strictObject({
  request_id: uuidSchema,
  retry_of_request_id: uuidSchema.optional(),
})

export const WorkCaptureTriageDeferRequestSchema = z.strictObject({
  expected_request_id: uuidSchema,
})

export const WorkCaptureListQuerySchema = z.strictObject({
  view: WorkCaptureViewSchema.default('active'),
  state: WorkCaptureStateSchema.default('in_box'),
  page: z.coerce.number().int().positive().default(1),
  page_size: z.coerce.number().int().min(1).max(WORK_CAPTURE_MAX_PAGE_SIZE).default(50),
})

export const WorkCaptureGetQuerySchema = z.strictObject({
  include_deleted: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
})

export const WorkCaptureDestinationSchema = z.strictObject({
  kind: z.enum(['task', 'note', 'routine']),
  id: uuidSchema,
  label: z.string(),
  href: z.string(),
})

export const WorkCaptureHandoverReceiptSchema = z.strictObject({
  request_id: uuidSchema,
  first_step: z.string(),
  recipient: z.strictObject({
    kind: z.enum(['person', 'agent']),
    id: uuidSchema,
    label: z.string(),
  }),
  task: z.strictObject({ id: uuidSchema, label: z.string(), href: z.string() }),
  project_id: uuidSchema.nullable(),
  accepted_at: isoTimestampSchema,
  undo_until: isoTimestampSchema,
  attachment_count: z.number().int().nonnegative(),
  attachments_not_handed_over: z.number().int().nonnegative(),
  attachments_shared: z.boolean(),
  attachment_recipient: z
    .strictObject({ id: uuidSchema, label: z.string() })
    .nullable()
    .default(null),
  undone_at: isoTimestampSchema.nullable(),
  undo_outcome: z.enum(['task_soft_deleted', 'already_in_work', 'task_already_deleted']).nullable(),
})

export const WorkCaptureSchema = z
  .strictObject({
    id: uuidSchema,
    client_request_id: uuidSchema,
    raw_text: z.string(),
    source_kind: WorkCaptureSourceKindSchema,
    media_manifest: z.array(WorkCaptureMediaSlotSchema),
    media_upload: WorkCaptureMediaUploadSchema,
    triage: z.strictObject({
      status: WorkCaptureTriageStatusSchema,
      request_id: uuidSchema.nullable(),
      requested_at: isoTimestampSchema.nullable(),
      result: WorkCaptureTriageResultSchema.nullable(),
      error_code: WorkCaptureTriageErrorCodeSchema.nullable(),
      decision_at: isoTimestampSchema.nullable(),
    }),
    state: WorkCaptureStateSchema,
    destination: WorkCaptureDestinationSchema.nullable(),
    handover_history: z.array(WorkCaptureHandoverReceiptSchema).default([]),
    disposition_at: isoTimestampSchema.nullable(),
    archived_at: isoTimestampSchema.nullable().default(null),
    created_at: isoTimestampSchema,
    updated_at: isoTimestampSchema,
    deleted_at: isoTimestampSchema.nullable(),
    deleted_by: uuidSchema.nullable(),
    purge_at: isoTimestampSchema.nullable(),
    retained_reason: WorkCaptureRetainedReasonSchema.nullable().default(null),
    purge_pending_reason: WorkCapturePurgePendingReasonSchema.nullable().optional().default(null),
  })
  .superRefine((capture, context) => {
    const tombstoned = capture.deleted_at !== null && capture.purge_at !== null
    if ((capture.deleted_at === null) !== (capture.purge_at === null)) {
      context.addIssue({
        code: 'custom',
        message: 'Deleted timestamp and purge timestamp must be present together.',
        path: ['purge_at'],
      })
    }

    if (capture.deleted_at === null && capture.deleted_by !== null) {
      context.addIssue({
        code: 'custom',
        message: 'Deletion actor must be null while the capture is active.',
        path: ['deleted_by'],
      })
    }

    if (capture.retained_reason !== null && capture.deleted_at === null) {
      context.addIssue({
        code: 'custom',
        message: 'A retained capture must remain in the trash.',
        path: ['retained_reason'],
      })
    }

    if (capture.retained_reason !== null && capture.purge_pending_reason !== null) {
      context.addIssue({
        code: 'custom',
        message: 'A durable retention receipt cannot also have a transient purge-pending reason.',
        path: ['purge_pending_reason'],
      })
    }

    if (tombstoned && capture.state !== 'in_box') {
      context.addIssue({
        code: 'custom',
        message: 'Only in-box captures can be in trash.',
        path: ['state'],
      })
    }

    const disposed = capture.state !== 'in_box'
    if (
      disposed !== (capture.destination !== null) ||
      disposed !== (capture.disposition_at !== null)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Disposition state and receipt fields must agree.',
        path: ['destination'],
      })
    }

    if (capture.destination) {
      const expectedKind = capture.state === 'kept_note' ? 'note' : 'task'
      if (capture.destination.kind !== expectedKind && !(capture.state === 'handed_over' && capture.destination.kind === 'routine')) {
        context.addIssue({
          code: 'custom',
          message: 'Destination kind must match the capture state.',
          path: ['destination', 'kind'],
        })
      }
    }

    const { status, request_id, requested_at, result, error_code, decision_at } = capture.triage
    const initialized = status !== 'not_requested'
    if (initialized !== (request_id !== null) || initialized !== (requested_at !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'Triage request receipt fields must agree.',
        path: ['triage'],
      })
    }
    if ((status === 'proposed' || status === 'deferred') !== (result !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'Triage proposal fields must agree.',
        path: ['triage', 'result'],
      })
    }
    if ((status === 'failed') !== (error_code !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'Triage error fields must agree.',
        path: ['triage', 'error_code'],
      })
    }
    if ((status === 'deferred') !== (decision_at !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'Triage decision fields must agree.',
        path: ['triage', 'decision_at'],
      })
    }
  })

export const WorkCaptureResponseSchema = z.strictObject({
  capture: WorkCaptureSchema,
  routine: z.strictObject({ id: uuidSchema, next_run_at: isoTimestampSchema }).optional(),
  post_commit_warning: z.literal('destination_post_commit_failed').optional(),
})

export const WorkCaptureTrashMetadataSchema = z.strictObject({
  deleted_at: isoTimestampSchema,
  deleted_by: uuidSchema.nullable(),
  purge_at: isoTimestampSchema,
})

export const WorkCaptureInTrashErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.literal('CAPTURE_IN_TRASH'),
    message: z.string(),
    details: WorkCaptureTrashMetadataSchema,
  }),
})

export const WorkCaptureTrashExpiredErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.literal('CAPTURE_TRASH_EXPIRED'),
    message: z.string(),
    details: WorkCaptureTrashMetadataSchema,
  }),
})

export const WorkCaptureRetainedMetadataSchema = z.strictObject({
  retained_reason: WorkCaptureRetainedReasonSchema,
  deleted_at: isoTimestampSchema,
  purge_at: isoTimestampSchema,
})

export const WorkCaptureRetainedErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.literal('CAPTURE_RETAINED'),
    message: z.string(),
    details: WorkCaptureRetainedMetadataSchema,
  }),
})

export const WorkCaptureMediaIncompleteErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.literal('CAPTURE_MEDIA_INCOMPLETE'),
    message: z.string(),
    details: z.strictObject({
      reason: z.enum(['pending', 'attention_required']),
    }),
  }),
})

export const WorkCaptureListResponseSchema = z.strictObject({
  items: z.array(WorkCaptureSchema),
  page_info: z.strictObject({
    page: z.number().int().positive(),
    page_size: z.number().int().min(1).max(WORK_CAPTURE_MAX_PAGE_SIZE),
    total: z.number().int().nonnegative(),
    has_next_page: z.boolean(),
  }),
})

export type WorkCaptureState = z.infer<typeof WorkCaptureStateSchema>
export type WorkCaptureView = z.infer<typeof WorkCaptureViewSchema>
export type WorkCaptureAction = z.infer<typeof WorkCaptureActionSchema>
export type WorkCaptureSourceKind = z.infer<typeof WorkCaptureSourceKindSchema>
export type WorkCaptureMediaSlot = z.infer<typeof WorkCaptureMediaSlotSchema>
export type WorkCaptureMediaSlotReadiness = z.infer<typeof WorkCaptureMediaSlotReadinessSchema>
export type WorkCaptureMediaUpload = z.infer<typeof WorkCaptureMediaUploadSchema>
export type WorkCaptureTriageResult = z.infer<typeof WorkCaptureTriageResultSchema>
export type WorkCaptureTriageUnreadReason = z.infer<typeof WorkCaptureTriageUnreadReasonSchema>
export type WorkCaptureTriageUnreadAttachment = z.infer<
  typeof WorkCaptureTriageUnreadAttachmentSchema
>
export type WorkCaptureTriageStatus = z.infer<typeof WorkCaptureTriageStatusSchema>
export type WorkCaptureTriageErrorCode = z.infer<typeof WorkCaptureTriageErrorCodeSchema>
export type WorkCaptureCreateRequest = z.infer<typeof WorkCaptureCreateRequestSchema>
export type WorkCaptureDispositionRequest = z.infer<typeof WorkCaptureDispositionRequestSchema>
export type WorkCaptureTriageRequest = z.infer<typeof WorkCaptureTriageRequestSchema>
export type WorkCaptureTriageDeferRequest = z.infer<typeof WorkCaptureTriageDeferRequestSchema>
export type WorkCaptureListQuery = z.infer<typeof WorkCaptureListQuerySchema>
export type WorkCaptureGetQuery = z.infer<typeof WorkCaptureGetQuerySchema>
export type WorkCaptureDestination = z.infer<typeof WorkCaptureDestinationSchema>
export type WorkCapture = z.infer<typeof WorkCaptureSchema>
export type WorkCaptureResponse = z.infer<typeof WorkCaptureResponseSchema>
export type WorkCaptureTrashMetadata = z.infer<typeof WorkCaptureTrashMetadataSchema>
export type WorkCaptureInTrashError = z.infer<typeof WorkCaptureInTrashErrorSchema>
export type WorkCaptureTrashExpiredError = z.infer<typeof WorkCaptureTrashExpiredErrorSchema>
export type WorkCaptureRetainedReason = z.infer<typeof WorkCaptureRetainedReasonSchema>
export type WorkCaptureRetainedError = z.infer<typeof WorkCaptureRetainedErrorSchema>
export type WorkCaptureMediaIncompleteError = z.infer<typeof WorkCaptureMediaIncompleteErrorSchema>
export type WorkCaptureListResponse = z.infer<typeof WorkCaptureListResponseSchema>

export type WorkCaptureHandoverRequest = z.infer<typeof WorkCaptureHandoverRequestSchema>
export type WorkCaptureHandoverRecipient = z.infer<typeof WorkCaptureHandoverRecipientSchema>

export type WorkCaptureHandoverReceipt = z.infer<typeof WorkCaptureHandoverReceiptSchema>

export type WorkCaptureShareAttachmentsRequest = z.infer<
  typeof WorkCaptureShareAttachmentsRequestSchema
>

export type WorkCaptureMakePresentationRequest = z.infer<
  typeof WorkCaptureMakePresentationRequestSchema
>
