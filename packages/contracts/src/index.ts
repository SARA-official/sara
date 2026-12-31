import { z } from 'zod'
import { START_CONTINUE_REASON_KEYS, START_CONTINUE_TITLE_KEYS } from './start-contract'

export * from './application-route-registry'
export * from './inbound-email'
export * from './mail-setup'
export * from './provider-connection'
export * from './inbound-email-expert-settings'
export * from './semantic-memory-settings'
export * from './api-error'
export * from './locale'
export * from './status-keys'
export * from './appearance-preferences'
export * from './sara-personality-default'
export * from './layout-types'
export * from './chat-contract'
export * from './prepared-approval'
export * from './chat-source-title'
export * from './model-label'
export * from './tasks-contract'
export * from './work-contract'
export * from './guest-access'
export * from './today-preparation'
export * from './work-captures-contract'
export * from './start-contract'
export * from './today'
export * from './display-keys'
export * from './legacy-tool-names'
// Product Help, Demo 2026-09-02
export * from './product-help-actions'
export * from './product-help'
export * from './generated/product-help-catalog'
export * from './object-wiki'
export * from './activity-intelligence'
export * from './plugins'
export * from './contacts/common'
export * from './contacts/list'
export * from './contacts/identity'
export * from './contacts/labels'
export * from './contacts/organization'
export * from './contacts/candidates'
export * from './contacts/lifecycle'
export * from './contacts/overview'
export * from './contacts/communication'
export * from './contacts/mutations'
export * from './contacts/activity'
export * from './contacts/channels'
export * from './contacts/review'
export * from './contacts/groups'
export * from './outbound/drafts'
export * from './outbound/delivery'
// Boards, BRD3 entity and typed-field runtime
export * from './boards/entity-schema'
export * from './boards/field-number-input'
export * from './boards/entity-read'
export * from './boards/query-ast'
export * from './boards/view'
// Boards, CB-TEMPLATE / BRD-M11 portable template manifest
export * from './boards/manifest-v1'
export * from './boards/manifest-v1-normalize'
export * from './boards/manifest-dry-run'
export * from './boards/manifest-apply'
export * from './notification-toast'

/** Immutable product-safety ceilings. Runtime policy may only reduce these values. */
export const CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE = 50
export const CHAT_UPLOAD_HARD_MAX_AGGREGATE_BYTES = 250 * 1024 * 1024
export const CHAT_UPLOAD_HARD_MAX_FILE_BYTES = 30 * 1024 * 1024
/**
 * Audio files (meeting recordings) have their own upload limit. It is a workspace setting
 * (`audio_presentation.max_audio_upload_mb`, read from `GET /api/settings/audio-presentation`);
 * this is only the value used while nothing was set. Every other file type keeps
 * `CHAT_UPLOAD_HARD_MAX_FILE_BYTES`.
 */
export const AUDIO_UPLOAD_DEFAULT_MAX_MB = 300
/**
 * The one technical ceiling: the largest object a single, non-resumable storage upload request
 * accepts. Both upload paths send one request per file. It is returned by the settings read so
 * the UI can show it; a value above it is refused with a message, never silently reduced.
 */
export const AUDIO_UPLOAD_TECHNICAL_MAX_MB = 5 * 1024
/** The audio types SARA can transcribe; the same set the voice input service accepts. */
export const AUDIO_UPLOAD_MIME_TYPES: readonly string[] = [
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/wav',
  'audio/x-wav',
  'audio/flac',
  'audio/aiff',
]
/** True for an audio type that gets the audio ceiling. Codec parameters are ignored. */
export function isAudioUploadMime(mime: string | null | undefined): boolean {
  const base = (mime ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return AUDIO_UPLOAD_MIME_TYPES.includes(base)
}

/**
 * Compatibility aliases for callers that have not yet moved to effective policy resolution.
 * They intentionally remain equal to the immutable ceilings during the SET-M13 rollout.
 */
export const CHAT_UPLOAD_MAX_FILES_PER_MESSAGE = CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE
export const CHAT_UPLOAD_MAX_AGGREGATE_BYTES = CHAT_UPLOAD_HARD_MAX_AGGREGATE_BYTES
export const CHAT_UPLOAD_MAX_FILE_BYTES = CHAT_UPLOAD_HARD_MAX_FILE_BYTES
export const CHAT_UPLOAD_CONCURRENCY = 4
export const CHAT_UPLOAD_PREPARATION_CHUNK_SIZE = 20

export const ChatUploadLimitValuesSchema = z
  .object({
    maxFilesPerMessage: z.number().int().positive(),
    maxAggregateBytes: z.number().int().positive(),
    maxFileBytes: z.number().int().positive(),
  })
  .strict()

export type ChatUploadLimitValues = z.infer<typeof ChatUploadLimitValuesSchema>

export const NullableChatUploadLimitValuesSchema = z
  .object({
    maxFilesPerMessage: z.number().int().positive().nullable().optional(),
    maxAggregateBytes: z.number().int().positive().nullable().optional(),
    maxFileBytes: z.number().int().positive().nullable().optional(),
  })
  .strict()

export type NullableChatUploadLimitValues = z.infer<typeof NullableChatUploadLimitValuesSchema>

export const ChatUploadPlatformPolicySchema = z
  .object({
    defaults: ChatUploadLimitValuesSchema,
    maximums: ChatUploadLimitValuesSchema,
  })
  .strict()

export type ChatUploadPlatformPolicy = z.infer<typeof ChatUploadPlatformPolicySchema>

export const ChatUploadLimitMutationSchema = z
  .object({
    values: NullableChatUploadLimitValuesSchema,
    expected_revision: z.number().int().nonnegative(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict()

export const EffectiveChatUploadLimitsSchema = z
  .object({
    schemaVersion: z.literal(1),
    effective: ChatUploadLimitValuesSchema,
    fields: z.record(
      z.enum(['maxFilesPerMessage', 'maxAggregateBytes', 'maxFileBytes']),
      z.object({
        value: z.number().int().positive(),
        source: z.enum(['tenant_override', 'platform_default', 'product_default']),
        tenantOverride: z.number().int().positive().nullable(),
        platformDefault: z.number().int().positive(),
        platformMaximum: z.number().int().positive(),
        hardCeiling: z.number().int().positive(),
      })
    ),
    tenantOverrides: NullableChatUploadLimitValuesSchema,
    tenantRevision: z.number().int().nonnegative().nullable(),
    platformDefaults: ChatUploadLimitValuesSchema,
    platformMaximums: ChatUploadLimitValuesSchema,
    platformRevision: z.number().int().nonnegative().nullable(),
    hardCeilings: ChatUploadLimitValuesSchema,
    editable: z.boolean(),
  })
  .strict()

export type EffectiveChatUploadLimits = z.infer<typeof EffectiveChatUploadLimitsSchema>

export const EntityTypeSchema = z.enum([
  'chat_thread',
  'chat_message',
  'task',
  'note',
  'contact',
  'company',
  'asset',
  'tenant',
])

export const ApiErrorSchema = z
  .object({
    message: z.string(),
    code: z.string().optional(),
    details: z.unknown().optional(),
  })
  .passthrough()

export const ApiErrorEnvelopeSchema = z
  .object({
    error: ApiErrorSchema,
  })
  .passthrough()

export const PaginationSchema = z
  .object({
    cursor: z.string().nullable().optional(),
    next_cursor: z.string().nullable().optional(),
    limit: z.number().int().positive().nullable().optional(),
    page: z.number().int().positive().nullable().optional(),
    pageSize: z.number().int().positive().nullable().optional(),
    total: z.number().int().nonnegative().nullable().optional(),
  })
  .passthrough()

export interface CollectionPage<T> {
  items: T[]
  total: number | null
  page: number | null
  pageSize: number | null
  cursor: string | null
  raw: unknown
}

export function toCollectionPage<T>(value: unknown): CollectionPage<T> {
  if (Array.isArray(value)) {
    return {
      items: value as T[],
      total: value.length,
      page: null,
      pageSize: value.length,
      cursor: null,
      raw: value,
    }
  }

  if (!value || typeof value !== 'object') {
    return {
      items: [],
      total: 0,
      page: null,
      pageSize: null,
      cursor: null,
      raw: value,
    }
  }

  const row = value as Record<string, unknown>
  const items =
    (Array.isArray(row.items) && row.items) ||
    (Array.isArray(row.data) && row.data) ||
    (Array.isArray(row.threads) && row.threads) ||
    (Array.isArray(row.messages) && row.messages) ||
    (Array.isArray(row.results) && row.results) ||
    (Array.isArray(row.people) && row.people) ||
    (Array.isArray(row.contacts) && row.contacts) ||
    (Array.isArray(row.companies) && row.companies) ||
    (Array.isArray(row.assets) && row.assets) ||
    []

  const total =
    typeof row.total === 'number'
      ? row.total
      : typeof row.count === 'number'
        ? row.count
        : items.length

  const page =
    typeof row.page === 'number'
      ? row.page
      : typeof row.current_page === 'number'
        ? row.current_page
        : null

  const pageSize =
    typeof row.pageSize === 'number'
      ? row.pageSize
      : typeof row.limit === 'number'
        ? row.limit
        : null

  const cursor =
    typeof row.cursor === 'string'
      ? row.cursor
      : typeof row.next_cursor === 'string'
        ? row.next_cursor
        : null

  return {
    items: items as T[],
    total,
    page,
    pageSize,
    cursor,
    raw: value,
  }
}

export const AppUserSchema = z
  .object({
    id: z.string().uuid(),
    email: z.string().email().nullable().optional(),
    tenant_id: z.string().uuid().nullable().optional(),
    display_name: z.string().nullable().optional(),
    full_name: z.string().nullable().optional(),
    avatar_url: z.string().url().nullable().optional(),
  })
  .passthrough()

export const AuthLoginResponseSchema = z
  .object({
    status: z.string().optional(),
    message: z.string().optional(),
    access_token: z.string(),
    refresh_token: z.string(),
    expires_at: z.number().nullable().optional(),
    user: AppUserSchema,
  })
  .passthrough()

export const AuthMeResponseSchema = z
  .object({
    status: z.string().optional(),
    user: z
      .object({
        id: z.string().uuid(),
        email: z.string().email().nullable().optional(),
        email_confirmed: z.boolean().optional(),
        created_at: z.string().optional(),
        updated_at: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
      })
      .passthrough(),
  })
  .passthrough()

export const UserProfileSchema = z
  .object({
    id: z.string().uuid(),
    user_id: z.string().uuid(),
    tenant_id: z.string().uuid().nullable().optional(),
    email: z.string().email().nullable().optional(),
    full_name: z.string().nullable().optional(),
    display_name: z.string().nullable().optional(),
    avatar_url: z.string().url().nullable().optional(),
    timezone: z.string().nullable().optional(),
    language: z.string().nullable().optional(),
  })
  .passthrough()

export const TenantSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    settings: z.record(z.string(), z.unknown()).default({}),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
  })
  .passthrough()

export const ChatAnswerVariantPageSchema = z.object({
  root: z.object({ thread_id: z.string().uuid(), message_id: z.string().uuid() }).nullable(),
  items: z.array(z.object({
    root_thread_id: z.string().uuid(),
    root_message_id: z.string().uuid(),
    thread_id: z.string().uuid(),
    message_id: z.string().uuid(),
  })),
  next_cursor: z.string().nullable(),
})

export const ChatSourceOmissionsSchema = z.object({
  count: z.number().int().nonnegative().nullable(),
  /** Half-open UTF-16 offsets into the returned message content. */
  notice: z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() }).nullable(),
  /** The sources without a link, by name. Absent for answers that carry them as a line of their text. */
  names: z.array(z.string()).optional(),
})

export const ChatThreadSchema = z
  .object({
    id: z.string().uuid(),
    tenant_id: z.string().uuid().nullable().optional(),
    context_type: z.string().nullable().optional(),
    context_id: z.string().uuid().nullable().optional(),
    detected_entities: z.array(z.unknown()).nullable().optional(),
    hat_id: z.string().uuid().nullable().optional(),
    current_mode: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    is_archived: z.boolean().optional(),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
    message_count: z.number().optional(),
    answer_variants: ChatAnswerVariantPageSchema.optional(),
    last_message: z
      .object({
        id: z.string().uuid(),
        role: z.string(),
        content: z.string().nullable().optional(),
        created_at: z.string().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough()

export const ChatThreadSharingRequestSchema = z.object({
  visibility: z.enum(['private', 'tenant']),
}).strict()
export type ChatThreadSharingRequest = z.infer<typeof ChatThreadSharingRequestSchema>

export const CHAT_OWNER_FEEDBACK_MESSAGE_KEY = 'chat.owner_feedback'
export const ChatOwnerFeedbackVerdicts = ['up', 'down', 'none'] as const
export const ChatOwnerFeedbackRequestSchema = z.object({
  verdict: z.enum(ChatOwnerFeedbackVerdicts),
  request_key: z.string().min(1),
}).strict()
export const ChatOwnerFeedbackMessageParamsSchema = z.object({
  verdict: z.enum(ChatOwnerFeedbackVerdicts),
  target_message_id: z.string().uuid(),
  target_created_at: z.string(),
  previous: z.enum(ChatOwnerFeedbackVerdicts),
})
export const ChatOwnerFeedbackStateSchema = z.object({
  verdict: z.enum(ChatOwnerFeedbackVerdicts),
  changed_at: z.string().nullable(),
})
export const ChatOwnerFeedbackRetractionSchema = z.object({
  retracted: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  failures: z.array(z.object({ unit_id: z.string().uuid(), code: z.string(), reason: z.string() })),
})
export type ChatOwnerFeedbackRetraction = z.infer<typeof ChatOwnerFeedbackRetractionSchema>
export const ChatOwnerFeedbackResponseSchema = z.object({
  thread_id: z.string().uuid(),
  message_id: z.string().uuid().nullable(),
  chat_turn_id: z.string().uuid().nullable(),
  owner_feedback: ChatOwnerFeedbackStateSchema,
  retraction: ChatOwnerFeedbackRetractionSchema.optional(),
})
export type ChatOwnerFeedbackVerdict = (typeof ChatOwnerFeedbackVerdicts)[number]
export type ChatOwnerFeedbackRequest = z.infer<typeof ChatOwnerFeedbackRequestSchema>
export type ChatOwnerFeedbackState = z.infer<typeof ChatOwnerFeedbackStateSchema>
export type ChatOwnerFeedbackResponse = z.infer<typeof ChatOwnerFeedbackResponseSchema>

export const ChatMessageSchema = z
  .object({
    id: z.string().uuid(),
    thread_id: z.string().uuid(),
    role: z.enum(['user', 'assistant', 'system']),
    content: z.string().nullable().optional(),
    reasoning_content: z.string().nullable().optional(),
    source_omissions: ChatSourceOmissionsSchema.nullable().optional(),
    owner_feedback: ChatOwnerFeedbackStateSchema.optional(),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
  })
  .passthrough()

export const ChatCommandRequestSchema = z
  .object({
    tenant_id: z.string().uuid().optional(),
    source: z.enum(['chat', 'ui', 'automation', 'agent']).optional(),
    principal_type: z.enum(['human', 'agent', 'system']).optional(),
    principal_id: z.string().uuid().optional(),
    thread_id: z.string().uuid().optional(),
    active_hat_id: z.string().uuid().nullable().optional(),
    message_text: z.string().nullable().optional(),
    raw_intent: z.unknown().optional(),
    command: z.unknown().optional(),
    tool_schema_hash: z.string().min(1).optional(),
    idempotency_key: z.string().min(1).optional(),
  })
  .passthrough()

export const ChatStreamRequestSchema = z
  .object({
    thread_id: z.string().uuid(),
    message_id: z.string().uuid().optional().nullable(),
    messages: z.array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string(),
      })
    ),
    context_type: z
      .enum(['none', 'inbox', 'task', 'contact', 'project', 'company'])
      .nullable()
      .optional(),
    context_id: z.string().uuid().nullable().optional(),
    context_data: z.unknown().optional(),
    mode: z
      .enum(['standard', 'general', 'brainstorm', 'research', 'structure', 'fact_check'])
      .optional(),
    model: z.string().optional(),
  })
  .passthrough()

export const CoreEngineActionSchema = z
  .object({
    action: z.string(),
    entity_type: z.string().optional(),
    entity_id: z.string().optional(),
    label: z.string().optional(),
    href: z.string().optional(),
    status: z.string().optional(),
  })
  .passthrough()

export const CoreEngineResultSchema = z
  .object({
    assistant_text: z.string().nullable().optional(),
    gate: z.unknown().optional(),
    execution: z
      .object({
        status: z.string().optional(),
        trace_id: z.string().optional(),
      })
      .passthrough()
      .optional(),
    system_actions: z.array(CoreEngineActionSchema).default([]),
    links: z.array(z.unknown()).default([]),
    errors: z.array(ApiErrorSchema).default([]),
  })
  .passthrough()

export const TaskSchema = z
  .object({
    id: z.string().uuid(),
    parent_task_id: z.string().uuid().nullable().optional(),
    title: z.string(),
    status: z.string(),
    priority: z.string().nullable().optional(),
    due_date: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    contact_id: z.string().uuid().nullable().optional(),
    company_id: z.string().uuid().nullable().optional(),
    board_id: z.string().uuid().nullable().optional(),
    goal_id: z.string().uuid().nullable().optional(),
    project_id: z.string().uuid().nullable().optional(),
    initiative_id: z.string().uuid().nullable().optional(),
    child_task_count: z.number().optional(),
    updated_at: z.string().optional(),
    created_at: z.string().optional(),
  })
  .passthrough()

export const NoteLinkSchema = z
  .object({
    id: z.string(),
    tenant_id: z.string().uuid().nullable().optional(),
    note_id: z.string().uuid().nullable().optional(),
    entity_type: z.string(),
    entity_id: z.string().uuid(),
    link_type: z.enum(['mention', 'related', 'source', 'attachment']).optional(),
    created_by: z.enum(['user', 'ai_employee', 'system']).nullable().optional(),
    confidence_score: z.number().nullable().optional(),
    created_at: z.coerce.string().optional(),
    entity_label: z.string().optional(),
    entity_secondary: z.string().nullable().optional(),
  })
  .passthrough()

export const NoteVersionSchema = z
  .object({
    id: z.string().uuid(),
    note_id: z.string().uuid(),
    asset_version_id: z.string().uuid(),
    version_number: z.number().int().positive(),
    is_checkpoint: z.boolean().optional(),
    checkpoint_label: z.string().nullable().optional(),
    checkpoint_note: z.string().nullable().optional(),
    created_by: z.string().nullable().optional(),
    created_at: z.coerce.string().optional(),
    mime: z.string().optional(),
    size_bytes: z.number().nullable().optional(),
    filename: z.string().optional(),
    storage_bucket: z.string().optional(),
    storage_path: z.string().optional(),
    status: z.string().optional(),
  })
  .passthrough()

export const NoteFolderSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    parent_id: z.string().uuid().nullable().optional(),
  })
  .passthrough()

export const NoteSchema = z
  .object({
    id: z.string().uuid(),
    tenant_id: z.string().uuid().nullable().optional(),
    owner_id: z.string().uuid().nullable().optional(),
    title: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    pinned: z.boolean().optional(),
    note_folder_id: z.string().uuid().nullable().optional(),
    current_asset_id: z.string().uuid().nullable().optional(),
    current_asset_version_id: z.string().uuid().nullable().optional(),
    current_version_number: z.number().int().positive().nullable().optional(),
    preview_text: z.string().nullable().optional(),
    word_count: z.number().nullable().optional(),
    deleted_at: z.coerce.string().nullable().optional(),
    link_count: z.number().optional(),
    version_count: z.number().optional(),
    updated_at: z.coerce.string().optional(),
    created_at: z.coerce.string().optional(),
  })
  .passthrough()

export const NoteDetailSchema = NoteSchema.extend({
  folder: NoteFolderSchema.nullable().optional(),
  links: z.array(NoteLinkSchema).default([]),
  versions: z.array(NoteVersionSchema).default([]),
}).passthrough()

export const NoteContentSchema = z
  .object({
    note_id: z.string().uuid(),
    markdown: z.string(),
    asset_id: z.string().uuid(),
    asset_version_id: z.string().uuid(),
    version_number: z.number().int().positive(),
    updated_at: z.coerce.string().optional(),
  })
  .passthrough()

export const ContactSchema = z
  .object({
    id: z.string().uuid(),
    tenant_id: z.string().uuid().nullable().optional(),
    first_name: z.string().nullable().optional(),
    last_name: z.string().nullable().optional(),
    display_name: z.string().nullable().optional(),
    email: z.string().email().nullable().optional(),
    company_id: z.string().uuid().nullable().optional(),
    avatar_url: z.string().url().nullable().optional(),
    updated_at: z.string().optional(),
  })
  .passthrough()

export const CompanySchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    website: z.string().nullable().optional(),
    industry: z.string().nullable().optional(),
    updated_at: z.string().optional(),
  })
  .passthrough()

export const AssetSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    filename: z.string().nullable().optional(),
    mime: z.string().nullable().optional(),
    type: z.string().nullable().optional(),
    url: z.string().url().nullable().optional(),
    thumbnail_url: z.string().url().nullable().optional(),
    updated_at: z.string().optional(),
  })
  .passthrough()

export const START_PRESET_KEYS = ['founder-v1', 'operator-v1', 'sales-v1'] as const
export const StartPresetKeySchema = z.enum(START_PRESET_KEYS)

export const START_BLOCK_KEYS = [
  'attention_queue',
  'now',
  'workforce_updates',
  'recent_emails',
  'upcoming_calendar',
  'recent_learnings',
  'recent_context',
] as const

export const StartBlockKeySchema = z.enum(START_BLOCK_KEYS)
export const StartLayoutScopeSchema = z.enum(['system', 'tenant', 'personal'])
export const StartLayoutBlockWidthSchema = z.enum(['compact', 'standard', 'wide'])
export const StartSourceStatusSchema = z.enum(['pending', 'ready', 'empty', 'unavailable'])

export const StartLayoutBlockSchema = z
  .object({
    key: StartBlockKeySchema,
    enabled: z.boolean(),
    order: z.number().int().nonnegative(),
    width: StartLayoutBlockWidthSchema,
    collapsed: z.boolean(),
  })
  .passthrough()

export const StartLayoutDefinitionSchema = z
  .object({
    version: z.literal('v1'),
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    scope: StartLayoutScopeSchema,
    preset_key: StartPresetKeySchema.nullable(),
    blocks: z.array(StartLayoutBlockSchema),
    created_at: z.string().nullable(),
    updated_at: z.string().nullable(),
  })
  .passthrough()

export const StartLayoutCatalogItemSchema = StartLayoutDefinitionSchema.extend({
  is_builtin: z.boolean(),
  is_active: z.boolean(),
  is_default: z.boolean(),
}).passthrough()

export const StartResumeInputSchema = z
  .object({
    route: z.string().min(1).nullable().optional(),
    entity_type: z.string().min(1).nullable().optional(),
    entity_id: z.string().min(1).nullable().optional(),
    action_state: z.string().min(1).nullable().optional(),
    timestamp: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .passthrough()

export const StartResumeStateSchema = z
  .object({
    route: z.string().nullable(),
    entity_type: z.string().nullable(),
    entity_id: z.string().nullable(),
    action_state: z.string().nullable(),
    timestamp: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()

export const StartLayoutsResponseSchema = z
  .object({
    version: z.literal('v1'),
    system_presets: z.array(StartLayoutCatalogItemSchema),
    tenant_templates: z.array(StartLayoutCatalogItemSchema),
    personal_layouts: z.array(StartLayoutCatalogItemSchema),
    active_layout_id: z.string().nullable(),
    tenant_default_layout_id: z.string().nullable(),
    resume_state: StartResumeStateSchema.nullable(),
  })
  .passthrough()

export const StartQuickCommandShortcutSchema = z
  .object({
    label: z.string(),
    href: z.string(),
    description: z.string(),
  })
  .passthrough()

export const StartContinueItemSchema = z
  .object({
    id: z.string(),
    kind: z.enum(['resume', 'run', 'task', 'approval', 'note', 'email', 'calendar']),
    title: z.string(),
    subtitle: z.string().nullable(),
    href: z.string(),
    reason: z.string(),
    updated_at: z.string(),
    metadata: z.record(z.string(), z.unknown()).default({}),
    // Additive: locale-independent explanation of why this item is resumable. The prose
    // `reason` above is unchanged for callers that have not migrated.
    reason_key: z.enum(START_CONTINUE_REASON_KEYS).optional(),
    reason_params: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
      .optional(),
    // Additive: present only when `title` is Start's own fallback copy instead of user content.
    // Absent means the title is the reader's own words and is rendered verbatim.
    title_key: z.enum(START_CONTINUE_TITLE_KEYS).optional(),
  })
  .passthrough()

export const StartAttentionItemSchema = z
  .object({
    id: z.string(),
    kind: z.enum(['approval', 'run', 'task']),
    title: z.string(),
    subtitle: z.string().nullable(),
    href: z.string(),
    reason: z.string(),
    priority: z.number(),
    due_at: z.string().nullable(),
    status: z.string(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()

export const StartNowTileSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    value: z.string(),
    description: z.string().nullable(),
    href: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()

export const StartWorkforceUpdateSchema = z
  .object({
    id: z.string(),
    status: z.enum(['running', 'paused', 'needs_input', 'completed', 'failed']),
    title: z.string(),
    summary: z.string(),
    href: z.string().nullable(),
    updated_at: z.string(),
    metadata: z.record(z.string(), z.unknown()).default({}),
    // Additive: the backend-owned away split, so the UI never has to redo the date math.
    is_since_last_visit: z.boolean().optional(),
    // Additive: null whenever the run has produced no measurable first step yet.
    run_started_at: z.string().nullable().optional(),
  })
  .passthrough()

export const StartWorkforceUpdateGroupSchema = z
  .object({
    agent_id: z.string().nullable(),
    agent_label: z.string(),
    avatar_url: z.string().nullable(),
    updates: z.array(StartWorkforceUpdateSchema),
  })
  .passthrough()

export const StartEmailItemSchema = z
  .object({
    id: z.string(),
    thread_id: z.string().nullable(),
    subject: z.string(),
    from_label: z.string(),
    preview: z.string().nullable(),
    href: z.string(),
    direction: z.string().nullable(),
    received_at: z.string(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()

export const StartCalendarItemSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    subtitle: z.string().nullable(),
    start_at: z.string(),
    end_at: z.string().nullable(),
    is_all_day: z.boolean(),
    status: z.string(),
    href: z.string(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()

export const StartLearningItemSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    summary: z.string(),
    href: z.string(),
    created_at: z.string(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()

export const StartContextItemSchema = z
  .object({
    id: z.string(),
    kind: z.enum(['task', 'note', 'person', 'company', 'initiative']),
    title: z.string(),
    subtitle: z.string().nullable(),
    href: z.string(),
    updated_at: z.string(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()

export const StartSourceStatusDetailSchema = z
  .object({
    status: StartSourceStatusSchema,
    reason: z.string().nullable(),
  })
  .passthrough()

export const StartOverviewResponseSchema = z
  .object({
    version: z.literal('v1'),
    generated_at: z.string(),
    last_visit_at: z.string().nullable(),
    resolved_layout: StartLayoutCatalogItemSchema,
    quick_command: z
      .object({
        placeholder: z.string(),
        shortcuts: z.array(StartQuickCommandShortcutSchema).default([]),
      })
      .passthrough(),
    continue: z
      .object({
        dominant: StartContinueItemSchema.nullable(),
        secondary: z.array(StartContinueItemSchema).default([]),
        resume_state: StartResumeStateSchema.nullable(),
      })
      .passthrough(),
    blocks: z
      .object({
        attention_queue: z
          .object({
            items: z.array(StartAttentionItemSchema).default([]),
          })
          .passthrough(),
        now: z
          .object({
            items: z.array(StartNowTileSchema).default([]),
          })
          .passthrough(),
        workforce_updates: z
          .object({
            groups: z.array(StartWorkforceUpdateGroupSchema).default([]),
          })
          .passthrough(),
        recent_emails: z
          .object({
            items: z.array(StartEmailItemSchema).default([]),
          })
          .passthrough(),
        upcoming_calendar: z
          .object({
            items: z.array(StartCalendarItemSchema).default([]),
          })
          .passthrough(),
        recent_learnings: z
          .object({
            items: z.array(StartLearningItemSchema).default([]),
          })
          .passthrough(),
        recent_context: z
          .object({
            items: z.array(StartContextItemSchema).default([]),
          })
          .passthrough(),
      })
      .passthrough(),
    source_status: z.record(z.string(), StartSourceStatusDetailSchema).default({}),
  })
  .passthrough()

export type ApiError = z.infer<typeof ApiErrorSchema>
export type AppUser = z.infer<typeof AppUserSchema>
export type AuthLoginResponse = z.infer<typeof AuthLoginResponseSchema>
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>
export type UserProfile = z.infer<typeof UserProfileSchema>
export type Tenant = z.infer<typeof TenantSchema>
export type ChatAnswerVariantPage = z.infer<typeof ChatAnswerVariantPageSchema>
export type ChatSourceOmissions = z.infer<typeof ChatSourceOmissionsSchema>
export type ChatThread = z.infer<typeof ChatThreadSchema>
export type ChatMessage = z.infer<typeof ChatMessageSchema>
export type ChatCommandRequest = z.infer<typeof ChatCommandRequestSchema>
export type ChatStreamRequest = z.infer<typeof ChatStreamRequestSchema>
export type CoreEngineResult = z.infer<typeof CoreEngineResultSchema>
export type Task = z.infer<typeof TaskSchema>
export type NoteLink = z.infer<typeof NoteLinkSchema>
export type NoteVersion = z.infer<typeof NoteVersionSchema>
export type NoteFolder = z.infer<typeof NoteFolderSchema>
export type Note = z.infer<typeof NoteSchema>
export type NoteDetail = z.infer<typeof NoteDetailSchema>
export type NoteContent = z.infer<typeof NoteContentSchema>
export type Contact = z.infer<typeof ContactSchema>
export type Company = z.infer<typeof CompanySchema>
export type Asset = z.infer<typeof AssetSchema>
export type StartPresetKey = z.infer<typeof StartPresetKeySchema>
export type StartBlockKey = z.infer<typeof StartBlockKeySchema>
export type StartLayoutScope = z.infer<typeof StartLayoutScopeSchema>
export type StartLayoutBlockWidth = z.infer<typeof StartLayoutBlockWidthSchema>
export type StartSourceStatus = z.infer<typeof StartSourceStatusSchema>
export type StartLayoutBlock = z.infer<typeof StartLayoutBlockSchema>
export type StartLayoutDefinition = z.infer<typeof StartLayoutDefinitionSchema>
export type StartLayoutCatalogItem = z.infer<typeof StartLayoutCatalogItemSchema>
export type StartResumeInput = z.infer<typeof StartResumeInputSchema>
export type StartResumeState = z.infer<typeof StartResumeStateSchema>
export type StartLayoutsResponse = z.infer<typeof StartLayoutsResponseSchema>
export type StartQuickCommandShortcut = z.infer<typeof StartQuickCommandShortcutSchema>
export type StartContinueItem = z.infer<typeof StartContinueItemSchema>
export type StartAttentionItem = z.infer<typeof StartAttentionItemSchema>
export type StartNowTile = z.infer<typeof StartNowTileSchema>
export type StartWorkforceUpdate = z.infer<typeof StartWorkforceUpdateSchema>
export type StartWorkforceUpdateGroup = z.infer<typeof StartWorkforceUpdateGroupSchema>
export type StartEmailItem = z.infer<typeof StartEmailItemSchema>
export type StartCalendarItem = z.infer<typeof StartCalendarItemSchema>
export type StartLearningItem = z.infer<typeof StartLearningItemSchema>
export type StartContextItem = z.infer<typeof StartContextItemSchema>
export type StartSourceStatusDetail = z.infer<typeof StartSourceStatusDetailSchema>
export type StartOverviewResponse = z.infer<typeof StartOverviewResponseSchema>

export const SARA_API_PATHS = {
  auth: {
    login: '/api/auth/login',
    refresh: '/api/auth/refresh',
    me: '/api/auth/me',
  },
  user: {
    profile: '/api/user/profile',
  },
  tenants: {
    list: '/api/tenants',
    detail: (tenantId: string) => `/api/tenants/${tenantId}`,
  },
  chat: {
    threads: '/api/chat/threads',
    thread: (threadId: string) => `/api/chat/threads/${threadId}`,
    messages: (threadId: string) => `/api/chat/threads/${threadId}/messages`,
    messageFeedback: (messageId: string) => `/api/chat/messages/${messageId}/feedback`,
    stream: '/api/chat/stream',
    command: '/api/chat/command',
  },
  tasks: {
    list: '/api/tasks',
    detail: (taskId: string) => `/api/tasks/${taskId}`,
  },
  notes: {
    list: '/api/notes',
    detail: (noteId: string) => `/api/notes/${noteId}`,
  },
  contacts: {
    list: '/api/contacts',
    detail: (contactId: string) => `/api/contacts/${contactId}`,
  },
  companies: {
    list: '/api/companies',
    detail: (companyId: string) => `/api/companies/${companyId}`,
  },
  assets: {
    list: '/api/assets',
    detail: (assetId: string) => `/api/assets/${assetId}`,
    initUpload: '/api/assets/init-upload',
    finalizeUpload: '/api/assets/finalize-upload',
  },
  start: {
    overview: '/api/start',
    resume: '/api/start/resume',
  },
} as const

export * from './sara-info-text'
