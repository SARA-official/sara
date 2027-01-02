import { companyProfileSchema } from '../../records/company/fields'
import { chatFocusSchema } from '../../services/chat/ChatTurnFocus'
import { z } from 'zod'
import { companySetupFindingsSubmissionSchema } from '../companySetupFindingSchema'
import {
  BOARD_ENTITY_FIELD_TYPES_V1,
  BOARD_FIELD_SCOPES_V1,
  BoardFieldValueInputSchema,
  BoardTaskStatusWriteSchema,
  BoardTaxonomyWriteSchema,
  TaskTaxonomyPatchSchema,
  BoardQueryFilterSchema,
  BoardStableKeySchema,
  BoardManifestApplyConfirmedRequestSchema,
  CHAT_UPLOAD_MAX_FILES_PER_MESSAGE,
  OutboundDraftCreateSchema,
  ChatResponseChoicesSchema,
  TaskOriginSchema,
  TaskReviewActionSchema,
  BoardInactivityDaysSchema,
} from '@sara/contracts'

const idSchema = z.string().uuid()
const emailDraftCreateIntent = z.object({
  intent: z.literal('email.draft.create'),
  payload: OutboundDraftCreateSchema,
})
const prefixedIdSchema = (prefix: 'user:' | 'agent:') =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value
    return value.startsWith(prefix) ? value.slice(prefix.length) : value
  }, idSchema)
const dateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date format YYYY-MM-DD')

const taskStatusSchema = z.enum([
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
  'blocked',
])

const taskWritableStatusSchema = z.enum([
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
])

const chatMessageRoleSchema = z.enum(['user', 'assistant', 'system'])

const chatMessageCreateIntent = z.object({
  intent: z.literal('chat.message.create'),
  payload: z.object({
    thread_id: idSchema,
    role: chatMessageRoleSchema,
    content: z.string().nullable(),
    reasoning_content: z.string().nullable().optional(),
    used_snippets: z.array(z.any()).nullable().optional(),
    sources: z.array(z.any()).nullable().optional(),
    /** Character spans of `content` the sender pasted; they keep their author in the stored text. */
    pasted_blocks: z
      .array(
        z.object({
          start: z.number().int().min(0),
          end: z.number().int().min(0),
          author_label: z.string().optional(),
        })
      )
      .optional(),
    focus: chatFocusSchema.optional(),
    response_choices: ChatResponseChoicesSchema.optional(),
    // Details are plain-text response content; preserve the text unchanged.
    details: z.string().optional(),
    upload_draft_ids: z.array(idSchema).max(CHAT_UPLOAD_MAX_FILES_PER_MESSAGE).optional(),
    /** Existing DAM assets a message references; nothing is uploaded for these. */
    asset_ids: z.array(idSchema).max(CHAT_UPLOAD_MAX_FILES_PER_MESSAGE).optional(),
    reply_to_user_message_ids: z.array(idSchema).nullable().optional(),
    agent_session_id: idSchema.nullable().optional(),
    agent_session_run_id: idSchema.nullable().optional(),
    chat_turn_id: idSchema.nullable().optional(),
    // Legacy shadow metadata is not accepted by the live chat intent surface.
    /* atomic_unit_shadow: z.unknown().nullable().optional(), */
  }),
})

const chatMessageAttachRunIntent = z.object({
  intent: z.literal('chat.message.attach_run'),
  payload: z.object({
    message_id: idSchema,
    run_id: idSchema,
  }),
})

const tasksSearchIntent = z.object({
  intent: z.literal('tasks.search'),
  payload: z.object({
    query: z.string().trim().min(1).optional(),
    status: taskStatusSchema.optional(),
    board_id: idSchema.optional(),
    without_board: z.boolean().optional(),
    project_id: idSchema.optional(),
    initiative_id: idSchema.optional(),
    hat_id: idSchema.optional().nullable(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
})

const tasksReadCurrentIntent = z.object({
  intent: z.literal('tasks.read_current'),
  payload: z.object({
    task_id: idSchema,
  }),
})

const tasksProtocolReadCurrentIntent = z.object({
  intent: z.literal('tasks.protocol.read_current'),
  payload: z.object({
    task_id: idSchema,
  }),
})

const tasksContextBundleReadIntent = z.object({
  intent: z.literal('tasks.context_bundle.read'),
  payload: z.object({
    task_id: idSchema,
  }),
})

const tasksContextGapsReadIntent = z.object({
  intent: z.literal('tasks.context_gaps.read'),
  payload: z.object({
    task_id: idSchema,
  }),
})

const tasksCloseReadinessReadIntent = z.object({
  intent: z.literal('tasks.close_readiness.read'),
  payload: z.object({
    task_id: idSchema,
  }),
})

const tasksMoveStatusIntent = z.object({
  intent: z.literal('tasks.move_status'),
  payload: z.object({
    task_ids: z.array(idSchema).min(1).max(200),
    status_id: idSchema.optional(),
    waiting_reason: z.string().nullable().optional(),
    status: taskStatusSchema.optional(),
    expected_updated_at: z.string().datetime().optional().nullable(),
  }).refine((value) => value.status !== undefined || value.status_id !== undefined, {
    message: 'A task status or status_id is required',
  }),
})

const tasksReviewIntent = z.object({
  intent: z.literal('tasks.review'),
  payload: z.object({
    task_id: idSchema,
    change: TaskReviewActionSchema,
  }),
})

const tasksCreateIntent = z.object({
  intent: z.literal('tasks.create'),
  payload: z.object({
    origin: TaskOriginSchema.optional(),
    title: z.string().trim().min(1),
    parent_task_id: idSchema.optional().nullable(),
    description: z.string().trim().optional().nullable(),
    status_id: idSchema.optional(),
    waiting_reason: z.string().nullable().optional(),
    blocked_reason: z.string().nullable().optional(),
    status: taskWritableStatusSchema.optional(),
    priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
    contact_id: idSchema.optional().nullable(),
    company_id: idSchema.optional().nullable(),
    board_id: idSchema.optional().nullable(),
    goal_id: idSchema.optional().nullable(),
    hat_id: idSchema.optional().nullable(),
    project_id: idSchema.optional().nullable(),
    initiative_id: idSchema.optional().nullable(),
    assignee_id: idSchema.optional().nullable(),
    assignee_user_profile_id: prefixedIdSchema('user:').optional().nullable(),
    assigned_agent_id: prefixedIdSchema('agent:').optional().nullable(),
    ai_assignment_mode: z.enum(['explicit', 'team_queue']).optional(),
    ai_routing_keys: z
      .array(
        z
          .string()
          .min(1)
          .max(128)
          .refine((value) => value === value.trim())
      )
      .max(32)
      .refine((keys) => new Set(keys).size === keys.length)
      .optional(),
    agent_loop_version: z.string().trim().min(1).optional().nullable(),
    start_date: z.string().datetime().nullable().optional(),
    effort_minutes: z.number().int().nullable().optional(),
    milestone_id: idSchema.nullable().optional(),
    due_date: z.string().datetime().optional().nullable(),
  }),
})

const notesCreateIntent = z.object({
  intent: z.literal('notes.create'),
  payload: z.object({
    owner_id: idSchema,
    title: z.string().trim().min(1).max(300).optional(),
    initial_markdown: z.string().max(1_000_000).default(''),
    note_folder_id: idSchema.optional().nullable(),
  }),
})

const notesAppendContentIntent = z.object({
  intent: z.literal('notes.append_content'),
  payload: z.object({
    requested_by_user_id: idSchema,
    note_id: idSchema,
    markdown: z.string().trim().min(1).max(1_000_000).optional(),
    title: z.string().trim().min(1).max(300).optional(),
  }).refine(change => change.markdown !== undefined || change.title !== undefined, { message: 'Supply markdown, title or both.' }),
})

const calendarAttendeeIntentSchema = z
  .object({
    email: z.string().trim().email().max(320),
    name: z.string().trim().min(1).max(300).optional(),
    required: z.boolean().optional(),
  })
  .strict()

const calendarEventCreateIntent = z.object({
  intent: z.literal('calendar.event.create'),
  payload: z
    .object({
      calendar_id: idSchema.optional(),
      title: z.string().trim().min(1).max(500),
      description: z.string().max(20_000).optional().nullable(),
      location: z.string().max(2_000).optional().nullable(),
      start_time: z.string().datetime(),
      end_time: z.string().datetime(),
      recurrence_rule: z.string().regex(/^RRULE:[^\r\n]+$/).optional(),
      time_zone: z.string().trim().min(1).optional(),
      all_day: z.boolean().optional(),
      attendees: z.array(calendarAttendeeIntentSchema).max(100).optional(),
    })
    .strict(),
})

const calendarEventUpdateIntent = z.object({
  intent: z.literal('calendar.event.update'),
  payload: z
    .object({
      event_id: idSchema,
      prepared_effect: z.strictObject({
        action: z.enum(['remove_copy', 'decline', 'cancel', 'move', 'edit', 'end', 'silence', 'hide', 'stop_reminders']),
        scope: z.enum(['occurrence', 'series', 'from']), revision: z.string().regex(/^[a-f0-9]{64}$/),
      }).optional(),
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().max(20_000).nullable().optional(),
      location: z.string().max(2_000).nullable().optional(),
      start_time: z.string().datetime().optional(),
      end_time: z.string().datetime().optional(),
      all_day: z.boolean().optional(),
      attendees: z.array(calendarAttendeeIntentSchema).max(100).optional(),
    })
    .strict()
    .refine(
      ({ event_id: _eventId, ...changes }) => Object.keys(changes).length > 0,
      'At least one calendar event field must be changed.'
    ),
})

const calendarEventCancelIntent = z.object({
  intent: z.literal('calendar.event.cancel'),
  payload: z.object({
    event_id: idSchema,
    // A series reference alone never grants authority. The matching approval is server-only.
    whole_series: z.object({ master_id: z.string().min(1), revision: z.string().min(1) }).strict().optional(),
  }).strict(),
})

const tasksUpdateIntent = z.object({
  intent: z.literal('tasks.update'),
  payload: z.object({
    task_id: idSchema,
    expected_updated_at: z.string().datetime().optional().nullable(),
    runs_per_day_limit: z.number().int().positive().optional(),
    title: z.string().trim().min(1).optional(),
    description: z.string().trim().optional().nullable(),
    status_id: idSchema.optional(),
    waiting_reason: z.string().nullable().optional(),
    blocked_reason: z.string().nullable().optional(),
    status: taskStatusSchema.optional(),
    start_date: z.string().datetime().nullable().optional(),
    effort_minutes: z.number().int().nullable().optional(),
    milestone_id: idSchema.nullable().optional(),
    ...TaskTaxonomyPatchSchema.shape,
    due_date: z.string().datetime().optional().nullable(),
    priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
    completed_at: z.string().datetime().optional().nullable(),
    contact_id: idSchema.optional().nullable(),
    company_id: idSchema.optional().nullable(),
    assignee_user_profile_id: prefixedIdSchema('user:').optional().nullable(),
    assigned_agent_id: prefixedIdSchema('agent:').optional().nullable(),
    ai_assignment_mode: z.enum(['explicit', 'team_queue']).optional(),
    ai_routing_keys: z
      .array(
        z
          .string()
          .min(1)
          .max(128)
          .refine((value) => value === value.trim())
      )
      .max(32)
      .refine((keys) => new Set(keys).size === keys.length)
      .optional(),
    // Explicit mandate authority, independent of task assignment. Zero means first binding.
    responsibility: z
      .object({
        responsible_employee_id: prefixedIdSchema('agent:'),
        expected_mandate_version: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER - 1),
      })
      .strict()
      .optional(),
    board_id: idSchema.optional().nullable(),
    project_id: idSchema.optional().nullable(),
    initiative_id: idSchema.optional().nullable(),
    hat_id: idSchema.optional(),
    agent_loop_version: z.string().trim().min(1).optional().nullable(),
  }),
})

const boardObjectScopeInputSchema = z
  .object({
    scope_type: z.enum(['initiative', 'goal']),
    mode: z.enum(['include', 'exclude']).default('include'),
    scope_object_id: idSchema,
    include_descendants: z.boolean().default(false),
    is_default_creation_context: z.boolean().default(false),
    sort_order: z.number().int().min(0).optional(),
  })
  .strict()

const boardScopeInputSchema = z.union([
  boardObjectScopeInputSchema,
  z
    .object({
      scope_type: z.literal('filter'),
      mode: z.enum(['include', 'exclude']).default('include'),
      filter: BoardQueryFilterSchema,
      sort_order: z.number().int().min(0).optional(),
    })
    .strict(),
])

const boardDefaultScopeInputSchema = boardObjectScopeInputSchema.extend({
  is_default_creation_context: z.literal(true).default(true),
  sort_order: z.number().int().min(0).default(0),
})

const boardsCreateIntent = z.object({
  intent: z.literal('boards.create'),
  payload: z
    .object({
      name: z.string().trim().min(1),
      description: z.string().trim().optional().nullable(),
      primary_entity_type_id: idSchema.optional(),
      type_rule: z.enum(['auto', 'on', 'off']).optional(),
      scopes: z.array(boardScopeInputSchema).max(100).optional(),
    })
    .strict(),
})

const boardsImportManifestIntent = z.object({
  intent: z.literal('boards.import_manifest'),
  payload: BoardManifestApplyConfirmedRequestSchema,
})

export type BoardManifestApplyIntent = z.infer<typeof boardsImportManifestIntent>

/**
 * Structured-only validation of an already structured `boards.import_manifest` intent.
 *
 * This applies exactly the `coreIntentSchema` member for that intent, so it accepts and rejects
 * the same inputs and yields the same typed object, without any message-text inference. A string
 * is read as JSON, matching how a raw structured intent may arrive. Returns null for anything
 * that is not a valid manifest Apply intent.
 */
export function validateBoardManifestApplyIntent(
  rawIntent: unknown
): BoardManifestApplyIntent | null {
  let candidate = rawIntent
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate)
    } catch {
      return null
    }
  }
  if (candidate === undefined || candidate === null) return null
  const parsed = boardsImportManifestIntent.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

const boardsUpdateIntent = z.object({
  intent: z.literal('boards.update'),
  payload: z
    .object({
      board_id: idSchema,
      inactivity_days: BoardInactivityDaysSchema.optional(),
      owner_company_id: idSchema.nullable().optional(),
      owner_person_id: idSchema.nullable().optional(),
      summary_text: z.string().optional(),
      name: z.string().trim().min(1).optional(),
      description: z.string().trim().optional().nullable(),
      default_scope: boardDefaultScopeInputSchema.nullable().optional(),
    })
    .strict(),
})

const boardsArchiveIntent = z.object({
  intent: z.literal('boards.archive'),
  payload: z.object({ board_id: idSchema }).strict(),
})

const boardsReplaceScopesIntent = z.object({
  intent: z.literal('boards.scopes.replace'),
  payload: z
    .object({
      board_id: idSchema,
      scopes: z.array(boardScopeInputSchema).max(100),
      type_rule: z.enum(['auto', 'on', 'off']).optional(),
    })
    .strict(),
})

const boardsMembershipExplicitSetIntent = z.object({
  intent: z.literal('boards.memberships.explicit.set'),
  payload: z.union([
    z
      .object({ task_id: idSchema, board_id: idSchema, effect: z.enum(['include', 'exclude']) })
      .strict(),
    z
      .object({
        object_ref_id: idSchema,
        record_id: idSchema,
        board_id: idSchema,
        effect: z.enum(['include', 'exclude']),
      })
      .strict(),
  ]),
})

const boardsMembershipExplicitClearIntent = z.object({
  intent: z.literal('boards.memberships.explicit.clear'),
  payload: z.union([
    z.object({ task_id: idSchema, board_id: idSchema }).strict(),
    z.object({ object_ref_id: idSchema, record_id: idSchema, board_id: idSchema }).strict(),
  ]),
})

const boardsViewPositionsReplaceIntent = z.object({
  intent: z.literal('boards.views.positions.replace'),
  payload: z
    .object({
      board_id: idSchema,
      view_id: idSchema,
      group_key: z.string().regex(/^status:[^:]+$/),
      membership_ids: z.array(idSchema).max(5000),
      expected_order_version: z.string().regex(/^\d+$/),
    })
    .strict(),
})

const boardsStatusesWriteIntent = z.object({
  intent: z.literal('boards.statuses.write'),
  payload: BoardTaskStatusWriteSchema,
})

const boardsTaxonomyWriteIntent = z.object({
  intent: z.literal('boards.taxonomy.write'),
  payload: BoardTaxonomyWriteSchema,
})

/**
 * BRD-M07 anchor-based Board item move. `target_group_key` is `<field_key>:<value>` and names a
 * group of the addressed view, never a column; the executor resolves the grouped field from the
 * stored view and refuses any other. `before_membership_id` is the card the moved card lands
 * directly before, `after_membership_id` the card it lands directly after.
 * `expected_source_group_key` is the group the client saw the card in; a card that has since left
 * it is a 409, never a silent overwrite.
 *
 * CoreEngine stores failed results under the idempotency key too: a client must mint a new
 * `idempotency_key` after any 5xx or retryable error (`BOARD_MOVE_RETRY`), and reuse a key only to
 * re-send the identical request after a transport failure it never saw the outcome of.
 */
const boardsItemsMoveIntent = z.object({
  intent: z.literal('boards.items.move'),
  payload: z
    .object({
      board_id: idSchema,
      view_id: idSchema,
      membership_id: idSchema,
      expected_source_group_key: z.string().min(3).max(400),
      target_group_key: z.string().min(3).max(400),
      before_membership_id: idSchema.nullable(),
      after_membership_id: idSchema.nullable(),
      expected_object_version: z.string().regex(/^\d+$/),
      expected_order_version: z.string().regex(/^\d+$/),
      expected_cell_token: z
        .object({ value_id: idSchema, value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/) })
        .strict()
        .nullable()
        .optional(),
      target_status_id: idSchema.optional(),
      waiting_reason: z.string().nullable().optional(),
      idempotency_key: z.string().trim().min(8).max(200),
    })
    .strict(),
})

/**
 * BRD3 schema intents.
 *
 * The seven below are the schema half of the thirteen intents frozen in
 * `docs/plans/boards/BRD3-entity-and-field-contract.md`. Each one is registered in all four sites
 * the seven landed BRD2 Board intents use — this file including `coreIntentSchema`,
 * `policy/policyMatrix.ts`, `planner/buildPlan.ts` with `planner/actionSchemas.ts`, and
 * `executor/executePlan.ts` — because an intent registered in three of them is silently
 * unroutable rather than loudly broken.
 *
 * Stable keys reuse `BoardStableKeySchema` and field types reuse `BOARD_ENTITY_FIELD_TYPES_V1`
 * from `@sara/contracts`. Restating either here would be a second source of truth for a closed
 * enum whose whole purpose is to have one.
 */
const boardEntityFieldTypeSchema = z.enum(BOARD_ENTITY_FIELD_TYPES_V1)
const boardFieldScopeSchema = z.enum(BOARD_FIELD_SCOPES_V1)
const boardJsonObjectSchema = z.record(z.string(), z.unknown())

const boardFieldOptionInputSchema = z
  .object({
    key: BoardStableKeySchema,
    label: z.string().trim().min(1),
    color: z.string().trim().nullable().optional(),
    sort_order: z.number().int().min(0).optional(),
    is_default: z.boolean().optional(),
  })
  .strict()

export const boardsEntityTypeCreateIntent = z.object({
  intent: z.literal('boards.entity_types.create'),
  payload: z
    .object({
      key: BoardStableKeySchema,
      name_singular: z.string().trim().min(1),
      name_plural: z.string().trim().min(1),
      description: z.string().trim().nullable().optional(),
      icon: z.string().trim().nullable().optional(),
      color: z.string().trim().nullable().optional(),
      expected_schema_version: z.number().int().nonnegative().optional(),
      // The governed create path inserts the type, inserts this title field, then sets
      // `title_field_id`, all in one transaction.
      title_field: z
        .object({ key: BoardStableKeySchema.optional(), name: z.string().trim().min(1).optional() })
        .strict()
        .optional(),
      confirmed: z.literal(true),
    })
    .strict(),
})

export const boardsEntityTypeUpdateIntent = z.object({
  intent: z.literal('boards.entity_types.update'),
  payload: z
    .object({
      entity_type_id: idSchema,
      name_singular: z.string().trim().min(1).optional(),
      name_plural: z.string().trim().min(1).optional(),
      description: z.string().trim().nullable().optional(),
      icon: z.string().trim().nullable().optional(),
      color: z.string().trim().nullable().optional(),
      title_field_id: idSchema.nullable().optional(),
      confirmed: z.literal(true),
      expected_schema_version: z.number().int().nonnegative().optional(),
    })
    .strict(),
})

export const boardsEntityTypeArchiveIntent = z.object({
  intent: z.literal('boards.entity_types.archive'),
  payload: z
    .object({
      entity_type_id: idSchema,
      confirmed: z.literal(true),
      expected_schema_version: z.number().int().nonnegative().optional(),
    })
    .strict(),
})

const boardsFieldCreateIntent = z.object({
  intent: z.literal('boards.fields.create'),
  payload: z
    .object({
      entity_type_id: idSchema,
      seed_from_task_status: z.literal(true).optional(),
      expected_schema_version: z.number().int().nonnegative().optional(),
      // Null for `object` scope, required for `board_membership` scope. The service evaluates that
      // pairing through `evaluateBoardFieldDefinitionRules` rather than restating it here.
      board_id: idSchema.nullable().optional(),
      key: BoardStableKeySchema,
      name: z.string().trim().min(1),
      description: z.string().trim().nullable().optional(),
      field_type: boardEntityFieldTypeSchema,
      scope: boardFieldScopeSchema,
      is_required: z.boolean().optional(),
      is_unique: z.boolean().optional(),
      default_value: z.unknown().optional(),
      validation_json: boardJsonObjectSchema.optional(),
      config_json: boardJsonObjectSchema.optional(),
      sort_order: z.number().int().min(0).optional(),
      options: z.array(boardFieldOptionInputSchema).max(500).optional(),
      confirmed: z.literal(true),
    })
    .strict(),
})

const boardsFieldUpdateIntent = z.object({
  intent: z.literal('boards.fields.update'),
  payload: z
    .object({
      field_id: idSchema,
      expected_schema_version: z.number().int().nonnegative().optional(),
      name: z.string().trim().min(1).optional(),
      description: z.string().trim().nullable().optional(),
      is_required: z.boolean().optional(),
      is_unique: z.boolean().optional(),
      default_value: z.unknown().optional(),
      validation_json: boardJsonObjectSchema.optional(),
      config_json: boardJsonObjectSchema.optional(),
      sort_order: z.number().int().min(0).optional(),
      confirmed: z.literal(true),
    })
    .strict(),
})

const boardsFieldArchiveIntent = z.object({
  intent: z.literal('boards.fields.archive'),
  payload: z
    .object({
      field_id: idSchema,
      confirmed: z.literal(true),
      expected_schema_version: z.number().int().nonnegative().optional(),
    })
    .strict(),
})

const boardsFieldOptionsReplaceIntent = z.object({
  intent: z.literal('boards.field_options.replace'),
  payload: z
    .object({
      field_id: idSchema,
      expected_schema_version: z.number().int().nonnegative().optional(),
      confirmed: z.literal(true),
      options: z.array(boardFieldOptionInputSchema).max(500),
    })
    .strict(),
})

/**
 * BRD3 record, value and relation intents.
 *
 * The six below are the value half of the thirteen intents frozen in
 * `docs/plans/boards/BRD3-entity-and-field-contract.md`, registered in the same four sites as the
 * seven schema intents. Unlike those, these carry the `instant` policy tier the seven landed BRD2
 * Board intents use, which the contract states directly: *"Value and record intents follow the
 * existing `instant` tier the seven Board intents already use."* `executePlan` no-ops any gate
 * that is not `instant`, so these are the first BRD3 intents that actually execute.
 *
 * The value envelope is `BoardFieldValueInputSchema` from `@sara/contracts`, and which of its
 * members a given `field_type` may carry is decided by `evaluateBoardFieldValueRules` against the
 * frozen storage table rather than by a per-type union here. A union would be a second statement
 * of that table, and the two would drift the first time a storage shape changed.
 */
const boardsRecordCreateIntent = z.object({
  intent: z.literal('boards.records.create'),
  payload: z
    .object({
      entity_type_id: idSchema,
      title: z.string().trim().min(1),
      // A stable import/manifest key, never a runtime id.
      canonical_key: BoardStableKeySchema.nullable().optional(),
      board_id: idSchema.optional(),
      expected_schema_version: z.number().int().positive().optional(),
      initial_values: z
        .array(
          z
            .object({
              field: z
                .object({ scope: z.enum(BOARD_FIELD_SCOPES_V1), field_id: idSchema })
                .strict(),
              value: BoardFieldValueInputSchema,
            })
            .strict()
        )
        .max(500)
        .optional(),
      initial_relations: z
        .array(
          z
            .object({
              field: z.object({ scope: z.literal('object'), field_id: idSchema }).strict(),
              target_object_ref_ids: z.array(idSchema).max(500),
            })
            .strict()
        )
        .max(500)
        .optional(),
    })
    .strict(),
})

const boardsRecordUpdateIntent = z.object({
  intent: z.literal('boards.records.update'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      expected_record_version: z.string().regex(/^[1-9][0-9]{0,17}$/),
      title: z.string().trim().min(1).optional(),
      canonical_key: BoardStableKeySchema.nullable().optional(),
    })
    .strict(),
})

const boardsRecordArchiveIntent = z.object({
  intent: z.literal('boards.records.archive'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      expected_record_version: z.string().regex(/^[1-9][0-9]{0,17}$/),
    })
    .strict(),
})

const boardsRecordRestoreIntent = z.object({
  intent: z.literal('boards.records.restore'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      expected_record_version: z.string().regex(/^[1-9][0-9]{0,17}$/),
    })
    .strict(),
})

const boardsRecordAssetSetIntent = z.object({
  intent: z.literal('boards.records.assets.set'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      asset_id: idSchema,
      operation: z.enum(['link', 'unlink']),
    })
    .strict(),
})

const boardsRecordCommentCreateIntent = z.object({
  intent: z.literal('boards.records.comments.create'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      body: z.string().trim().min(1),
      parent_comment_id: idSchema.nullable().optional(),
      mentions: z
        .array(
          z
            .object({
              user_profile_id: idSchema.nullable().optional(),
              agent_id: idSchema.nullable().optional(),
            })
            .strict()
            .refine(
              (mention) => Boolean(mention.user_profile_id) !== Boolean(mention.agent_id),
              'A comment mention must target exactly one user or AI employee'
            )
        )
        .max(100)
        .optional(),
    })
    .strict(),
})

const boardsValueSetIntent = z.object({
  intent: z.literal('boards.values.set'),
  payload: z
    .object({
      object_ref_id: idSchema,
      field_id: idSchema,
      expected: z
        .object({ value_id: idSchema, value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/) })
        .strict()
        .nullable()
        .optional(),
      expected_schema_version: z.number().int().positive().optional(),
      // `null` clears the value; the service refuses the clear when the field is required.
      value: BoardFieldValueInputSchema.nullable(),
    })
    .strict(),
})

const boardsMembershipValueSetIntent = z.object({
  intent: z.literal('boards.membership_values.set'),
  payload: z
    .object({
      board_id: idSchema,
      board_membership_id: idSchema,
      field_id: idSchema,
      value: BoardFieldValueInputSchema.nullable(),
    })
    .strict(),
})

const boardsRelationSetIntent = z.object({
  intent: z.literal('boards.relations.set'),
  payload: z
    .object({
      source_object_ref_id: idSchema,
      field_id: idSchema,
      // The complete target set for this field: an empty array clears every edge, which is why
      // this is not optional. A partial add would make the intent's name a lie.
      target_object_ref_ids: z.array(idSchema).max(1000),
      // Optional for compatibility with existing internal callers. Authenticated HTTP writes
      // always send the complete set observed by the client so EntityValueService can compare it
      // atomically while holding the source object_ref row lock.
      expected_target_object_ref_ids: z.array(idSchema).max(1000).optional(),
      allowed_target_object_types: z
        .array(z.enum(['task', 'contact', 'company']))
        .max(3)
        .optional(),
    })
    .strict(),
})

/**
 * BRD6 inline cell edit: one value, one cell, strict optimistic concurrency.
 *
 * The row is addressed by Board membership for both scopes and the field by its runtime reference
 * `{ scope, field_id }`. `expected` is required and nullable, never optional: a token is "I saw
 * this row at this revision", `null` is "I saw no value", and a missing member would be a
 * last-write-wins write, which this intent exists to rule out. `value_revision` is the `BIGINT`
 * as a decimal string, the convention `expected_order_version` already uses.
 *
 * Human-only: the executor refuses agent and chat sources, exactly as it does for the schema
 * intents and Board positions. `boards.values.set` remains the governed agent value path.
 */
const boardCellValueTokenSchema = z
  .object({
    value_id: idSchema,
    value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/),
  })
  .strict()

const boardCellChangeIntentSchema = z
  .object({
    field: z.object({ scope: boardFieldScopeSchema, field_id: idSchema }).strict(),
    expected: boardCellValueTokenSchema.nullable(),
    value: BoardFieldValueInputSchema.nullable(),
  })
  .strict()

const boardsCellWriteIntent = z.object({
  intent: z.literal('boards.cells.write'),
  payload: z.union([
    z
      .object({
        board_id: idSchema,
        board_membership_id: idSchema,
        field: z.object({ scope: boardFieldScopeSchema, field_id: idSchema }).strict(),
        expected: boardCellValueTokenSchema.nullable(),
        value: BoardFieldValueInputSchema.nullable(),
      })
      .strict(),
    z
      .object({
        board_id: idSchema,
        board_membership_id: idSchema,
        changes: z.tuple([boardCellChangeIntentSchema, boardCellChangeIntentSchema]),
      })
      .strict(),
  ]),
})

const initiativeStatusSchema = z.enum(['active', 'paused', 'completed', 'archived'])
const initiativeTypeSchema = z.enum([
  'standard',
  'ongoing',
  'campaign',
  'transformation',
  'experiment',
])

const initiativesCreateIntent = z.object({
  intent: z.literal('initiative.create'),
  payload: z.object({
    hat_id: idSchema,
    name: z.string().trim().min(1),
    code: z.string().trim().min(1).max(120).optional().nullable(),
    definition: z.string().trim().optional().nullable(),
    type: initiativeTypeSchema.optional(),
    owner_person_id: idSchema.optional().nullable(),
    lead_agent_id: idSchema.optional().nullable(),
    strategic_theme_id: idSchema.optional().nullable(),
    start_date: dateOnlySchema.optional().nullable(),
    target_date: dateOnlySchema.optional().nullable(),
    estimated_weeks: z.number().int().min(0).optional().nullable(),
    notes: z.string().trim().optional().nullable(),
    budget_planned: z.number().optional().nullable(),
    resource_alloc_pct: z.number().min(0).max(100).optional().nullable(),
    kpi_snapshot_json: z.record(z.string(), z.any()).optional().nullable(),
    end_date: dateOnlySchema.optional().nullable(),
    budget_external: z.number().optional().nullable(),
    budget_internal: z.number().optional().nullable(),
    budget_tokens: z.number().optional().nullable(),
    kpi_json: z.array(z.record(z.string(), z.any())).optional().nullable(),
    risk_level: z.string().trim().optional().nullable(),
    priority: z.number().int().optional().nullable(),
  }),
})

const initiativeBundleReadIntent = z.object({
  intent: z.literal('initiative.bundle.read'),
  payload: z.object({
    initiative_id: idSchema,
  }),
})

const initiativesUpdateIntent = z.object({
  intent: z.literal('initiative.update'),
  payload: z.object({
    initiative_id: idSchema,
    hat_id: idSchema.optional(),
    name: z.string().trim().min(1).optional(),
    code: z.string().trim().min(1).max(120).optional().nullable(),
    definition: z.string().trim().optional().nullable(),
    status: initiativeStatusSchema.optional(),
    type: initiativeTypeSchema.optional(),
    owner_person_id: idSchema.optional().nullable(),
    lead_agent_id: idSchema.optional().nullable(),
    strategic_theme_id: idSchema.optional().nullable(),
    start_date: dateOnlySchema.optional().nullable(),
    target_date: dateOnlySchema.optional().nullable(),
    estimated_weeks: z.number().int().min(0).optional().nullable(),
    notes: z.string().trim().optional().nullable(),
    budget_planned: z.number().optional().nullable(),
    resource_alloc_pct: z.number().min(0).max(100).optional().nullable(),
    kpi_snapshot_json: z.record(z.string(), z.any()).optional().nullable(),
    end_date: dateOnlySchema.optional().nullable(),
    budget_external: z.number().optional().nullable(),
    budget_internal: z.number().optional().nullable(),
    budget_tokens: z.number().optional().nullable(),
    kpi_json: z.array(z.record(z.string(), z.any())).optional().nullable(),
    risk_level: z.string().trim().optional().nullable(),
    priority: z.number().int().optional().nullable(),
  }),
})

const initiativesArchiveIntent = z.object({
  intent: z.literal('initiative.archive'),
  payload: z.object({
    initiative_id: idSchema,
    confirmed: z.literal(true),
    expected_updated_at: z.string().datetime({ offset: true }),
  }),
})

const initiativesRestoreIntent = z.object({
  intent: z.literal('initiative.restore'),
  payload: z.object({
    initiative_id: idSchema,
  }),
})

const initiativesCompleteIntent = z.object({
  intent: z.literal('initiative.complete'),
  payload: z.object({
    initiative_id: idSchema,
    force: z.boolean().optional(),
  }),
})

const initiativeAssignOwnerIntent = z.object({
  intent: z.literal('initiative.assign_owner'),
  payload: z.object({
    initiative_id: idSchema,
    owner_person_id: idSchema.nullable(),
  }),
})

const initiativeAssignLeadAgentIntent = z.object({
  intent: z.literal('initiative.assign_lead_agent'),
  payload: z.object({
    initiative_id: idSchema,
    lead_agent_id: idSchema.nullable(),
  }),
})

const initiativeTagsSetIntent = z.object({
  intent: z.literal('initiative.tags.set'),
  payload: z.object({
    initiative_id: idSchema,
    tag_ids: z.array(idSchema).max(200),
  }),
})

const initiativeDependenciesSetIntent = z.object({
  intent: z.literal('initiative.dependencies.set'),
  payload: z.object({
    initiative_id: idSchema,
    items: z
      .array(
        z.object({
          depends_on_initiative_id: idSchema,
          dependency_type: z.enum(['blocks', 'related', 'requires']).optional(),
          note: z.string().trim().optional().nullable(),
        })
      )
      .max(500),
  }),
})

const initiativeStakeholdersSetIntent = z.object({
  intent: z.literal('initiative.stakeholders.set'),
  payload: z.object({
    initiative_id: idSchema,
    items: z
      .array(
        z.object({
          person_id: idSchema.optional().nullable(),
          agent_id: idSchema.optional().nullable(),
          role: z.string().trim().optional().nullable(),
          influence: z.number().int().min(1).max(5).optional().nullable(),
          note: z.string().trim().optional().nullable(),
        })
      )
      .max(500),
  }),
})

/**
 * One person's participation in one initiative (F-3, C060).
 *
 * `initiative.stakeholders.set` replaces the whole list, so editing one participant through it is
 * a read-modify-write on a table that carries neither a row version nor a lock a caller could
 * take — two editors acting at the same time would drop each other's stakeholders. These two
 * intents touch exactly the one (initiative, person) row instead, so nobody else's participation
 * can be lost, and the initiative stays the owner of its own writes.
 */
const initiativeStakeholderUpsertIntent = z.object({
  intent: z.literal('initiative.stakeholder.upsert'),
  payload: z.object({
    initiative_id: idSchema,
    person_id: idSchema,
    role: z.string().trim().max(200).optional().nullable(),
    influence: z.number().int().min(1).max(5).optional().nullable(),
    note: z.string().trim().max(4000).optional().nullable(),
  }),
})

const initiativeStakeholderRemoveIntent = z.object({
  intent: z.literal('initiative.stakeholder.remove'),
  payload: z.object({
    initiative_id: idSchema,
    person_id: idSchema,
  }),
})

const initiativeGoalCreateIntent = z.object({
  intent: z.literal('initiative.goal.create'),
  payload: z.object({
    initiative_id: idSchema,
    title: z.string().trim().min(1),
    status: initiativeStatusSchema.optional(),
    priority: z.number().int().min(1).max(5).optional().nullable(),
    start_date: dateOnlySchema.optional().nullable(),
    end_date: dateOnlySchema.optional().nullable(),
    metric_id: idSchema,
    target_value: z.number().min(0),
    notes: z.string().trim().optional().nullable(),
  }),
})

const initiativeGoalUpdateIntent = z.object({
  intent: z.literal('initiative.goal.update'),
  payload: z.object({
    initiative_id: idSchema,
    goal_id: idSchema,
    title: z.string().trim().min(1).optional(),
    status: initiativeStatusSchema.optional(),
    priority: z.number().int().min(1).max(5).optional().nullable(),
    start_date: dateOnlySchema.optional().nullable(),
    end_date: dateOnlySchema.optional().nullable(),
    metric_id: idSchema.optional(),
    target_value: z.number().min(0).optional(),
    notes: z.string().trim().optional().nullable(),
  }),
})

const initiativeGoalArchiveIntent = z.object({
  intent: z.literal('initiative.goal.archive'),
  payload: z.object({
    initiative_id: idSchema,
    goal_id: idSchema,
  }),
})

const initiativeGoalSetCurrentValueIntent = z.object({
  intent: z.literal('initiative.goal.set_current_value'),
  payload: z.object({
    goal_id: idSchema,
    current_value: z.number().min(0),
  }),
})

const initiativeDeliverableCreateIntent = z.object({
  intent: z.literal('initiative.deliverable.create'),
  payload: z.object({
    initiative_id: idSchema,
    title: z.string().trim().min(1),
    description: z.string().trim().optional().nullable(),
    status: z.enum(['planned', 'in_progress', 'done', 'blocked']).optional(),
    due_date: dateOnlySchema.optional().nullable(),
    owner_person_id: idSchema.optional().nullable(),
    owner_agent_id: idSchema.optional().nullable(),
    sort_order: z.number().int().min(0).optional(),
  }),
})

const initiativeDeliverableUpdateIntent = z.object({
  intent: z.literal('initiative.deliverable.update'),
  payload: z.object({
    initiative_id: idSchema,
    deliverable_id: idSchema,
    title: z.string().trim().min(1).optional(),
    description: z.string().trim().optional().nullable(),
    status: z.enum(['planned', 'in_progress', 'done', 'blocked']).optional(),
    due_date: dateOnlySchema.optional().nullable(),
    owner_person_id: idSchema.optional().nullable(),
    owner_agent_id: idSchema.optional().nullable(),
    sort_order: z.number().int().min(0).optional(),
  }),
})

const initiativeDeliverableDeleteIntent = z.object({
  intent: z.literal('initiative.deliverable.delete'),
  payload: z.object({
    initiative_id: idSchema,
    deliverable_id: idSchema,
  }),
})

const initiativeDeliverableReorderIntent = z.object({
  intent: z.literal('initiative.deliverable.reorder'),
  payload: z.object({
    initiative_id: idSchema,
    ordered_ids: z.array(idSchema).max(500),
  }),
})

const projectReadCurrentIntent = z.object({
  intent: z.literal('project.read_current'),
  payload: z.object({
    project_id: idSchema,
  }),
})

const companyReadCurrentIntent = z.object({
  intent: z.literal('company.read_current'),
  payload: z.object({
    company_id: idSchema,
  }),
})

const companyCreateIntent = z.object({
  intent: z.literal('company.create'),
  payload: z
    .object({
      name: z.string().trim().min(1),
      website: z.string().trim().nullable().optional(),
      domain: z.string().trim().nullable().optional(),
      industry: z.string().trim().nullable().optional(),
      size: z.string().trim().nullable().optional(),
      vat_id: z.string().trim().min(1).max(40).nullable().optional(),
      services: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
      source_refs: z.array(z.object({ref: z.string().url().max(2048), run_id: z.string().uuid(), step_id: z.string().uuid()}).strict()).max(20).optional(),
      profile: companyProfileSchema.optional(),
    })
    .strict(),
})

const companyUpdateIntent = z.object({
  intent: z.literal('company.update'),
  payload: z
    .object({
      company_id: idSchema,
      name: z.string().trim().min(1).optional(),
      website: z.string().trim().nullable().optional(),
      domain: z.string().trim().nullable().optional(),
      industry: z.string().trim().nullable().optional(),
      size: z.string().trim().nullable().optional(),
      vat_id: z.string().trim().min(1).max(40).nullable().optional(),
      services: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
      source_refs: z.array(z.object({ref: z.string().url().max(2048), run_id: z.string().uuid(), step_id: z.string().uuid()}).strict()).max(20).optional(),
      profile: companyProfileSchema.optional(),
    })
    .strict()
    .refine(
      ({ company_id: _companyId, ...changes }) => Object.keys(changes).length > 0,
      'At least one company field must be changed.'
    ),
})

const companyRestoreIntent = z.object({
  intent: z.literal('company.restore'),
  payload: z
    .object({
      company_id: idSchema,
    })
    .strict(),
})

const companySetupApplyFindingsIntent = z.object({
  intent: z.literal('company.setup.apply_findings'),
  payload: companySetupFindingsSubmissionSchema,
})

const contactReadCurrentIntent = z.object({
  intent: z.literal('contact.read_current'),
  payload: z.object({
    contact_id: idSchema,
  }),
})

const tagCreateIntent = z.object({
  intent: z.literal('tag.create'),
  payload: z.object({
    name: z.string().trim().min(1).max(120),
    color: z.string().trim().max(40).optional().nullable(),
  }),
})

const tagRenameIntent = z.object({
  intent: z.literal('tag.rename'),
  payload: z.object({
    tag_id: idSchema,
    name: z.string().trim().min(1).max(120),
    color: z.string().trim().max(40).optional().nullable(),
  }),
})

const tagDeleteIntent = z.object({
  intent: z.literal('tag.delete'),
  payload: z.object({
    tag_id: idSchema,
  }),
})

const strategyThemeCreateIntent = z.object({
  intent: z.literal('strategy_theme.create'),
  payload: z.object({
    name: z.string().trim().min(1).max(160),
    sort_order: z.number().int().optional(),
  }),
})

const strategyThemeUpdateIntent = z.object({
  intent: z.literal('strategy_theme.update'),
  payload: z.object({
    strategy_theme_id: idSchema,
    name: z.string().trim().min(1).max(160).optional(),
    sort_order: z.number().int().optional(),
  }),
})

const strategyThemeDeleteIntent = z.object({
  intent: z.literal('strategy_theme.delete'),
  payload: z.object({
    strategy_theme_id: idSchema,
  }),
})

const metricRegistryCreateIntent = z.object({
  intent: z.literal('metric_registry.create'),
  payload: z.object({
    key: z.string().trim().min(1).max(160),
    label: z.string().trim().min(1).max(200),
    unit: z.string().trim().max(60).optional().nullable(),
    value_type: z.string().trim().min(1).max(60),
    source: z.string().trim().max(120).optional().nullable(),
  }),
})

const metricRegistryUpdateIntent = z.object({
  intent: z.literal('metric_registry.update'),
  payload: z.object({
    metric_id: idSchema,
    key: z.string().trim().min(1).max(160).optional(),
    label: z.string().trim().min(1).max(200).optional(),
    unit: z.string().trim().max(60).optional().nullable(),
    value_type: z.string().trim().min(1).max(60).optional(),
    source: z.string().trim().max(120).optional().nullable(),
  }),
})

const metricRegistryDeleteIntent = z.object({
  intent: z.literal('metric_registry.delete'),
  payload: z.object({
    metric_id: idSchema,
  }),
})

const tasksDeleteIntent = z.object({
  intent: z.literal('tasks.delete'),
  payload: z.object({
    task_id: idSchema,
  }),
})

const tasksAssignIntent = z.object({
  intent: z.literal('tasks.assign'),
  payload: z.object({
    task_id: idSchema,
    assignee_id: idSchema.nullable(),
    assignee_user_profile_id: prefixedIdSchema('user:').optional().nullable(),
    assigned_agent_id: prefixedIdSchema('agent:').optional().nullable(),
  }),
})

const tasksSubtaskCreateIntent = z.object({
  intent: z.literal('tasks.subtask.create'),
  payload: z.object({
    task_id: idSchema,
    title: z.string().trim().min(1),
    assignee_user_profile_id: prefixedIdSchema('user:').optional().nullable(),
    due_date: z.string().datetime().optional().nullable(),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const taskSubtaskLifecycleStatusSchema = z.enum([
  'pending',
  'in_progress',
  'waiting_for_human',
  'waiting_for_ai',
  'blocked',
  'completed',
])

const tasksSubtaskAssignIntent = z.object({
  intent: z.literal('tasks.subtask.assign'),
  payload: z.object({
    subtask_id: idSchema,
    assignee_user_profile_id: prefixedIdSchema('user:').optional().nullable(),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
    expected_subtask_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksSubtaskSetDueDateIntent = z.object({
  intent: z.literal('tasks.subtask.set_due_date'),
  payload: z.object({
    subtask_id: idSchema,
    due_date: z.string().datetime().optional().nullable(),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
    expected_subtask_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksSubtaskStartIntent = z.object({
  intent: z.literal('tasks.subtask.start'),
  payload: z.object({
    subtask_id: idSchema,
    expected_task_updated_at: z.string().datetime().optional().nullable(),
    expected_subtask_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksSubtaskCompleteIntent = z.object({
  intent: z.literal('tasks.subtask.complete'),
  payload: z.object({
    subtask_id: idSchema,
    expected_task_updated_at: z.string().datetime().optional().nullable(),
    expected_subtask_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksSubtaskReopenIntent = z.object({
  intent: z.literal('tasks.subtask.reopen'),
  payload: z.object({
    subtask_id: idSchema,
    status: taskSubtaskLifecycleStatusSchema
      .extract(['pending', 'in_progress', 'waiting_for_human', 'waiting_for_ai'])
      .optional(),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
    expected_subtask_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksSubtaskBlockIntent = z.object({
  intent: z.literal('tasks.subtask.block'),
  payload: z.object({
    subtask_id: idSchema,
    blocked_reason: z.string().trim().min(1),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
    expected_subtask_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const taskResultStatusSchema = z.enum(['draft', 'final', 'superseded'])
const taskResultTypeSchema = z.enum(['text', 'markdown', 'json', 'link', 'file', 'proposal'])

const tasksResultCreateIntent = z.object({
  intent: z.literal('tasks.result.create'),
  payload: z.object({
    task_id: idSchema,
    subtask_id: idSchema.optional().nullable(),
    result_type: taskResultTypeSchema,
    title: z.string().trim().min(1),
    content: z.string().optional().nullable(),
    content_json: z.record(z.string(), z.any()).optional().nullable(),
    metadata_json: z.record(z.string(), z.any()).optional().nullable(),
    status: taskResultStatusSchema.optional(),
    agent_session_id: idSchema.optional().nullable(),
    agent_session_run_id: idSchema.optional().nullable(),
    agent_session_step_id: idSchema.optional().nullable(),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksResultUpdateIntent = z.object({
  intent: z.literal('tasks.result.update'),
  payload: z.object({
    result_id: idSchema,
    title: z.string().trim().min(1).optional(),
    content: z.string().optional().nullable(),
    content_json: z.record(z.string(), z.any()).optional().nullable(),
    metadata_json: z.record(z.string(), z.any()).optional().nullable(),
    status: taskResultStatusSchema.optional(),
    expected_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksResultFinalizeIntent = z.object({
  intent: z.literal('tasks.result.finalize'),
  payload: z.object({
    result_id: idSchema,
    expected_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksResultValidateIntent = z.object({
  intent: z.literal('tasks.result.validate'),
  payload: z.object({
    task_id: idSchema,
    result_id: idSchema.optional().nullable(),
  }),
})

const tasksCommentCreateIntent = z.object({
  intent: z.literal('tasks.comment.create'),
  payload: z.object({
    task_id: idSchema,
    body: z.string().trim().min(1),
    parent_comment_id: idSchema.optional().nullable(),
    mentions: z
      .array(
        z.object({
          user_profile_id: idSchema.optional().nullable(),
          agent_id: idSchema.optional().nullable(),
        })
      )
      .optional(),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksInteractionAskHumanIntent = z.object({
  intent: z.literal('tasks.interaction.ask_human'),
  payload: z.object({
    task_id: idSchema,
    question: z.string().trim().min(1),
    reasons: z.array(z.string().trim().min(1)).optional(),
    recommended_next_step: z.string().trim().optional().nullable(),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const tasksInteractionWaitForDependencyIntent = z.object({
  intent: z.literal('tasks.interaction.wait_for_dependency'),
  payload: z.object({
    task_id: idSchema,
    dependency_task_id: idSchema.optional().nullable(),
    dependency_subtask_id: idSchema.optional().nullable(),
    reason: z.string().trim().optional().nullable(),
    expected_task_updated_at: z.string().datetime().optional().nullable(),
  }),
})

const proposalsCreateIntent = z.object({
  intent: z.literal('proposals.create'),
  payload: z
    .object({
      interaction_id: idSchema.nullable().optional(),
      agent_id: idSchema,
      contact_id: idSchema.nullable().optional(),
      project_id: idSchema.nullable().optional(),
      company_id: idSchema.nullable().optional(),
      hat_id: idSchema.nullable().optional(),
      type: z.string().trim().min(1),
      title: z.string().trim().optional().nullable(),
      summary: z.string().trim().optional().nullable(),
      original_text: z.string().trim().min(1),
      actions: z.array(z.record(z.string(), z.any())).optional(),
      plan: z.record(z.string(), z.any()).optional(),
      source_feature: z.string().trim().min(1).max(100).optional().nullable(),
      source_route: z.string().trim().min(1).max(200).optional().nullable(),
      source_entity_type: z.string().trim().min(1).max(100).optional().nullable(),
      source_entity_id: z.string().trim().min(1).max(255).optional().nullable(),
    })
    .refine((data) => Boolean(data.interaction_id || data.company_id), {
      message: 'An interaction or company is required',
      path: ['interaction_id'],
    }),
})

const proposalsAcceptIntent = z.object({
  intent: z.literal('proposals.accept'),
  payload: z.object({
    proposal_id: idSchema,
  }),
})

const proposalsRejectIntent = z.object({
  intent: z.literal('proposals.reject'),
  payload: z.object({
    proposal_id: idSchema,
    reason: z.string().trim().optional().nullable(),
  }),
})

const proposalsExecuteIntent = z.object({
  intent: z.literal('proposals.execute'),
  payload: z.union([
    z
      .object({
        proposal_id: idSchema,
      })
      .strict(),
    z
      .object({
        proposal_id: idSchema,
        execution_kind: z.literal('tool_broker_controlled_write'),
        expected_proposal_hash: z.string().regex(/^[a-f0-9]{64}$/),
        expected_command_id: idSchema,
      })
      .strict(),
  ]),
})

const proposalsUpdateIntent = z.object({
  intent: z.literal('proposals.update'),
  payload: z.object({
    proposal_id: idSchema,
    title: z.string().trim().optional(),
    summary: z.string().trim().optional().nullable(),
    final_text: z.string().optional(),
    was_edited: z.boolean().optional(),
    feedback_notes: z.string().trim().optional().nullable(),
    status: z
      .enum(['draft', 'proposed', 'accepted', 'rejected', 'executed', 'cancelled'])
      .optional(),
    hat_id: idSchema.optional(),
    actions: z.array(z.any()).optional(),
    plan: z.record(z.string(), z.any()).optional(),
    auto_execute: z.boolean().optional(),
  }),
})

const proposalsCancelIntent = z.object({
  intent: z.literal('proposals.cancel'),
  payload: z.object({
    proposal_id: idSchema,
    reason: z.string().trim().optional(),
  }),
})

const proposalsFeedbackIntent = z.object({
  intent: z.literal('proposals.feedback'),
  payload: z.object({
    proposal_id: idSchema,
    feedback: z.string().trim().min(1),
  }),
})

const proposalsDeleteIntent = z.object({
  intent: z.literal('proposals.delete'),
  payload: z.object({
    proposal_id: idSchema,
  }),
})

const timelineQueryIntent = z.object({
  intent: z.literal('timeline.query'),
  payload: z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    contact_id: idSchema.optional(),
    project_id: idSchema.optional(),
    company_id: idSchema.optional(),
    task_id: idSchema.optional(),
  }),
})

const calendarEntriesRecentIntent = z.object({
  intent: z.literal('calendar.entries_recent'),
  payload: z.object({
    limit: z.number().int().min(1).max(50).optional(),
  }),
})

const workspaceLatestTasksAndMailsIntent = z.object({
  intent: z.literal('workspace.latest_tasks_and_mails'),
  payload: z.object({
    limit: z.number().int().min(1).max(20).optional(),
    focus: z.enum(['all', 'mails', 'tasks']).optional(),
  }),
})

const workspaceLatestEmailsAndSchedulesIntent = z.object({
  intent: z.literal('workspace.latest_emails_and_schedules'),
  payload: z.object({
    limit: z.number().int().min(1).max(20).optional(),
  }),
})

const workspaceLatestBriefIntent = z.object({
  intent: z.literal('workspace.latest_brief'),
  payload: z.object({
    limit: z.number().int().min(1).max(20).optional(),
    domains: z
      .array(z.enum(['tasks', 'mails', 'schedules']))
      .min(1)
      .max(3)
      .optional(),
  }),
})

const emailThreadQuickInfoIntent = z.object({
  intent: z.literal('email.thread_quick_info'),
  payload: z.object({
    subject_query: z.string().trim().min(2),
  }),
})

const emailThreadBodyExcerptIntent = z.object({
  intent: z.literal('email.thread_body_excerpt'),
  payload: z.object({
    thread_id: idSchema.optional(),
    subject_query: z.string().trim().min(2).optional(),
    latest: z.boolean().optional(),
  }),
})

const emailThreadReadFullIntent = z.object({
  intent: z.literal('email.thread_read_full'),
  payload: z.object({
    thread_id: idSchema,
  }),
})

const hatGetContextPackIntent = z.object({
  intent: z.literal('hat.get_context_pack'),
  payload: z.object({
    hat_id: idSchema,
    mode: z.enum(['runtime', 'debug']).optional(),
    limit_timeline: z.number().int().min(1).max(100).optional(),
    limit_tasks: z.number().int().min(1).max(100).optional(),
    limit_opportunities: z.number().int().min(1).max(100).optional(),
  }),
})

const hatContextBundleReadIntent = z.object({
  intent: z.literal('hat.context_bundle.read'),
  payload: z.object({
    hat_id: idSchema,
    mode: z.enum(['runtime', 'debug']).optional(),
    limit_tasks: z.number().int().min(1).max(100).optional(),
  }),
})

const hatEnrichProposeIntent = z.object({
  intent: z.literal('hat.enrich_propose'),
  payload: z.object({
    hat_id: idSchema,
    fields: z.array(z.string()).optional(),
  }),
})

const hatEnrichApplyIntent = z.object({
  intent: z.literal('hat.enrich_apply'),
  payload: z.object({
    hat_id: idSchema,
    proposal_id: idSchema,
  }),
})

const hatGetInjectionBlockIntent = z.object({
  intent: z.literal('hat.get_injection_block'),
  payload: z.object({
    hat_id: idSchema,
  }),
})

const hatGetUnassignedInjectionBlockIntent = z.object({
  intent: z.literal('hat.get_unassigned_injection_block'),
  payload: z.object({}),
})

const webSearchIntent = z.object({
  intent: z.literal('web.search'),
  payload: z.object({
    query: z.string().trim().min(1),
    provider: z.enum(['brave', 'serper', 'auto']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    country: z.string().trim().min(2).max(2).optional(),
    language: z.string().trim().min(2).max(10).optional(),
    freshness: z.enum(['p', 'pw', 'pm', 'py', 'd', 'w', 'm', 'y']).optional(),
  }),
})

const webPageExtractIntent = z.object({
  intent: z.literal('web.page_extract'),
  payload: z.object({
    urls: z.array(z.string().url()).min(1).max(30),
    max_chars: z.number().int().min(500).max(20000).optional(),
  }),
})

const linkedInProfileExtractPublicIntent = z.object({
  intent: z.literal('linkedin.profile_extract_public'),
  payload: z.object({
    urls: z.array(z.string().url()).min(1).max(15),
    max_chars: z.number().int().min(500).max(20000).optional(),
  }),
})

const researchSeedQueriesGenerateIntent = z.object({
  intent: z.literal('research.seed_queries_generate'),
  payload: z.object({
    hat_id: idSchema,
  }),
})

const researchEvidenceNormalizeIntent = z.object({
  intent: z.literal('research.evidence_normalize'),
  payload: z.object({
    evidence_items: z.array(z.record(z.string(), z.any())).min(1).max(500),
  }),
})

const researchSummarizeIntent = z.object({
  intent: z.literal('research.summarize'),
  payload: z.object({
    hat_id: idSchema,
    normalized_evidence: z.array(z.record(z.string(), z.any())).min(1).max(500),
  }),
})

const researchAgenticExpandIntent = z.object({
  intent: z.literal('research.agentic_expand'),
  payload: z.object({
    hat_id: idSchema,
    seed_queries: z.array(z.string().trim().min(1)).min(1).max(100),
    max_queries: z.number().int().min(1).max(30).optional(),
  }),
})

const researchMergeIntent = z.object({
  intent: z.literal('research.merge'),
  payload: z.object({
    deterministic_result: z.record(z.string(), z.any()).default({}),
    agentic_result: z.record(z.string(), z.any()).default({}),
  }),
})

const researchReportPersistIntent = z.object({
  intent: z.literal('research.report_persist'),
  payload: z.object({
    hat_id: idSchema,
    report: z.record(z.string(), z.any()),
    evidence_items: z.array(z.record(z.string(), z.any())).max(1000).optional().default([]),
  }),
})

const hatOnboardingResearchRunIntent = z.object({
  intent: z.literal('hat.onboarding_research_run'),
  payload: z.object({
    hat_id: idSchema,
    max_web_results: z.number().int().min(1).max(20).optional(),
    max_pages: z.number().int().min(1).max(20).optional(),
    max_chars: z.number().int().min(500).max(20000).optional(),
  }),
})

const hatOnboardingResearchStageIntent = z.object({
  intent: z.literal('hat.onboarding_research_stage'),
  payload: z.object({
    hat_id: idSchema,
    stage: z.enum([
      'context',
      'seed_queries',
      'web_search',
      'extract_pages',
      'extract_linkedin',
      'extract_linkedin_playwright',
      'sent_incoming_map',
      'language_keyword_extract',
      'hat_initiative_task_hints',
      'contact_candidate_generate',
      'association_upsert',
      'normalize_evidence',
      'summarize',
    ]),
    max_web_results: z.number().int().min(1).max(20).optional(),
    max_pages: z.number().int().min(1).max(20).optional(),
    max_chars: z.number().int().min(500).max(20000).optional(),
  }),
})

const hatOnboardingResearchPersistIntent = z.object({
  intent: z.literal('hat.onboarding_research_persist'),
  payload: z.object({
    hat_id: idSchema,
  }),
})

const agentGetResolvedPromptPreviewIntent = z.object({
  intent: z.literal('agent.get_resolved_prompt_preview'),
  payload: z.object({
    agent_id: idSchema,
    hat_id: idSchema.nullable().optional(),
  }),
})

const automationsCreateIntent = z.object({
  intent: z.literal('automations.create'),
  payload: z.object({
    name: z.string().trim().min(1),
    description: z.string().trim().optional().nullable(),
    is_enabled: z.boolean().optional(),
    dry_run_only: z.boolean().optional(),
    enable_writes: z.boolean().optional(),
    trigger: z.record(z.string(), z.any()),
    filters: z.array(z.record(z.string(), z.any())).optional(),
    aggregation: z.record(z.string(), z.any()).optional(),
    actions: z.array(z.record(z.string(), z.any())).min(1),
    destinations: z.array(z.record(z.string(), z.any())).optional(),
    guards: z.array(z.record(z.string(), z.any())).optional(),
  }),
})

const automationsUpdateIntent = z.object({
  intent: z.literal('automations.update'),
  payload: z.object({
    automation_id: idSchema,
    name: z.string().trim().min(1).optional(),
    description: z.string().trim().optional().nullable(),
    is_enabled: z.boolean().optional(),
    dry_run_only: z.boolean().optional(),
    enable_writes: z.boolean().optional(),
    trigger: z.record(z.string(), z.any()).optional(),
    filters: z.array(z.record(z.string(), z.any())).optional(),
    aggregation: z.record(z.string(), z.any()).optional(),
    actions: z.array(z.record(z.string(), z.any())).optional(),
    destinations: z.array(z.record(z.string(), z.any())).optional(),
    guards: z.array(z.record(z.string(), z.any())).optional(),
  }),
})

const automationsSetEnabledIntent = z.object({
  intent: z.literal('automations.set_enabled'),
  payload: z.object({
    automation_id: idSchema,
    is_enabled: z.boolean(),
  }),
})

const automationsRunNowIntent = z.object({
  intent: z.literal('automations.run_now'),
  payload: z.object({
    automation_id: idSchema,
    dry_run_override: z.boolean().optional(),
  }),
})

const automationsImportIntent = z.object({
  intent: z.literal('automations.import'),
  payload: z.object({
    payload: z.record(z.string(), z.any()),
    overwrite_automation_id: idSchema.optional().nullable(),
    enable_after_import: z.boolean().optional(),
  }),
})

const agentsCreateIntent = z.object({
  intent: z.literal('agents.create'),
  payload: z.object({
    name: z.string().trim().min(1),
    prompt_fragment: z.string().optional().nullable(),
    status: z.enum(['active', 'disabled', 'archived']).optional(),
    role: z.string().optional(),
    role_name: z.string().optional().nullable(),
    department: z.string().optional().nullable(),
    reports_to_role_name: z.string().optional().nullable(),
    display_name: z.string().optional().nullable(),
    default_role_id: idSchema.optional().nullable(),
    policy_id: idSchema.optional().nullable(),
    personality_profile_id: idSchema.optional().nullable(),
    llm_profile_id: idSchema.optional().nullable(),
    hat_id: idSchema.optional().nullable(),
    capabilities: z.record(z.string(), z.any()).optional(),
    active_projects: z.array(z.any()).optional(),
  }),
})

const agentsUpdateIntent = z.object({
  intent: z.literal('agents.update'),
  payload: z.object({
    agent_id: idSchema,
    prompt_fragment: z.string().optional().nullable(),
    name: z.string().trim().min(1).optional(),
    status: z.enum(['active', 'disabled', 'archived']).optional(),
    role: z.string().optional(),
    role_name: z.string().optional().nullable(),
    department: z.string().optional().nullable(),
    reports_to_role_name: z.string().optional().nullable(),
    display_name: z.string().optional().nullable(),
    default_role_id: idSchema.optional().nullable(),
    policy_id: idSchema.optional().nullable(),
    personality_profile_id: idSchema.optional().nullable(),
    llm_profile_id: idSchema.optional().nullable(),
    hat_id: idSchema.optional().nullable(),
    capabilities: z.record(z.string(), z.any()).optional(),
    active_projects: z.array(z.any()).optional(),
  }),
})

const agentsArchiveIntent = z.object({
  intent: z.literal('agents.archive'),
  payload: z.object({
    agent_id: idSchema,
  }),
})

const workItemsCreateIntent = z.object({
  intent: z.literal('work_items.create'),
  payload: z.object({
    project_id: idSchema,
    assigned_agent_id: prefixedIdSchema('agent:'),
    source_thread_id: idSchema.optional(),
    required_skills: z.array(z.string()).optional(),
    required_tools: z.array(z.string()).optional(),
  }),
})

const workItemsStartIntent = z.object({
  intent: z.literal('work_items.start'),
  payload: z.object({
    work_item_id: idSchema,
  }),
})

const workItemsBlockIntent = z.object({
  intent: z.literal('work_items.block'),
  payload: z.object({
    work_item_id: idSchema,
    reason: z.string().trim().min(1),
  }),
})

const workItemsCompleteIntent = z.object({
  intent: z.literal('work_items.complete'),
  payload: z.object({
    work_item_id: idSchema,
    final_post_id: idSchema,
  }),
})

const approvalsCreateIntent = z.object({
  intent: z.literal('approvals.create'),
  payload: z.object({
    work_item_id: idSchema,
    requested_by_agent_id: idSchema,
    reason: z.string().trim().min(1),
  }),
})

const approvalsApproveIntent = z.object({
  intent: z.literal('approvals.approve'),
  payload: z.object({
    approval_id: idSchema,
    approver_id: idSchema,
  }),
})

const approvalsRejectIntent = z.object({
  intent: z.literal('approvals.reject'),
  payload: z.object({
    approval_id: idSchema,
    approver_id: idSchema,
    reason: z.string().trim().min(1),
  }),
})

const capabilitySideEffectPreviewIntent = z.object({
  intent: z.literal('capability.side_effect.preview'),
  payload: z.object({
    capability_id: idSchema,
    capability_version_id: idSchema,
    action_label: z.string().trim().min(1),
    proposed_effect: z.string().trim().min(1),
    target_refs: z.array(z.record(z.string(), z.any())).optional(),
    input: z.record(z.string(), z.any()).optional(),
    rollback_metadata: z.record(z.string(), z.any()).optional(),
    verification_metadata: z.record(z.string(), z.any()).optional(),
  }),
})

const systemAskUserIntent = z.object({
  intent: z.literal('system.ask_user'),
  payload: z.object({
    question: z.string().trim().min(1),
    options: z.array(z.string().trim().min(1)).optional(),
    timeout_ms: z
      .number()
      .int()
      .min(1000)
      .max(7 * 24 * 60 * 60 * 1000)
      .optional(),
  }),
})

export const coreIntentSchema = z.discriminatedUnion('intent', [
  emailDraftCreateIntent,
  chatMessageCreateIntent,
  chatMessageAttachRunIntent,
  tasksSearchIntent,
  tasksReadCurrentIntent,
  tasksProtocolReadCurrentIntent,
  tasksContextBundleReadIntent,
  tasksContextGapsReadIntent,
  tasksCloseReadinessReadIntent,
  tasksMoveStatusIntent,
  tasksCreateIntent,
  tasksReviewIntent,
  notesCreateIntent,
  notesAppendContentIntent,
  calendarEventCreateIntent,
  calendarEventUpdateIntent,
  calendarEventCancelIntent,
  tasksUpdateIntent,
  boardsCreateIntent,
  boardsImportManifestIntent,
  boardsUpdateIntent,
  boardsArchiveIntent,
  boardsReplaceScopesIntent,
  boardsMembershipExplicitSetIntent,
  boardsMembershipExplicitClearIntent,
  boardsViewPositionsReplaceIntent,
  boardsItemsMoveIntent,
  boardsStatusesWriteIntent,
  boardsTaxonomyWriteIntent,
  boardsEntityTypeCreateIntent,
  boardsEntityTypeUpdateIntent,
  boardsEntityTypeArchiveIntent,
  boardsFieldCreateIntent,
  boardsFieldUpdateIntent,
  boardsFieldArchiveIntent,
  boardsFieldOptionsReplaceIntent,
  boardsRecordCreateIntent,
  boardsRecordUpdateIntent,
  boardsRecordArchiveIntent,
  boardsRecordRestoreIntent,
  boardsRecordAssetSetIntent,
  boardsRecordCommentCreateIntent,
  boardsValueSetIntent,
  boardsMembershipValueSetIntent,
  boardsRelationSetIntent,
  boardsCellWriteIntent,
  tasksDeleteIntent,
  tasksAssignIntent,
  initiativesCreateIntent,
  initiativeBundleReadIntent,
  initiativesUpdateIntent,
  initiativesArchiveIntent,
  initiativesRestoreIntent,
  initiativesCompleteIntent,
  initiativeAssignOwnerIntent,
  initiativeAssignLeadAgentIntent,
  initiativeTagsSetIntent,
  initiativeDependenciesSetIntent,
  initiativeStakeholdersSetIntent,
  initiativeStakeholderUpsertIntent,
  initiativeStakeholderRemoveIntent,
  initiativeGoalCreateIntent,
  initiativeGoalUpdateIntent,
  initiativeGoalArchiveIntent,
  initiativeGoalSetCurrentValueIntent,
  initiativeDeliverableCreateIntent,
  initiativeDeliverableUpdateIntent,
  initiativeDeliverableDeleteIntent,
  initiativeDeliverableReorderIntent,
  projectReadCurrentIntent,
  companyReadCurrentIntent,
  companyCreateIntent,
  companyUpdateIntent,
  companyRestoreIntent,
  companySetupApplyFindingsIntent,
  contactReadCurrentIntent,
  tagCreateIntent,
  tagRenameIntent,
  tagDeleteIntent,
  strategyThemeCreateIntent,
  strategyThemeUpdateIntent,
  strategyThemeDeleteIntent,
  metricRegistryCreateIntent,
  metricRegistryUpdateIntent,
  metricRegistryDeleteIntent,
  tasksSubtaskCreateIntent,
  tasksSubtaskAssignIntent,
  tasksSubtaskSetDueDateIntent,
  tasksSubtaskStartIntent,
  tasksSubtaskCompleteIntent,
  tasksSubtaskReopenIntent,
  tasksSubtaskBlockIntent,
  tasksResultCreateIntent,
  tasksResultUpdateIntent,
  tasksResultFinalizeIntent,
  tasksResultValidateIntent,
  tasksCommentCreateIntent,
  tasksInteractionAskHumanIntent,
  tasksInteractionWaitForDependencyIntent,
  proposalsCreateIntent,
  proposalsAcceptIntent,
  proposalsRejectIntent,
  proposalsExecuteIntent,
  proposalsUpdateIntent,
  proposalsCancelIntent,
  proposalsFeedbackIntent,
  proposalsDeleteIntent,
  timelineQueryIntent,
  calendarEntriesRecentIntent,
  workspaceLatestTasksAndMailsIntent,
  workspaceLatestEmailsAndSchedulesIntent,
  workspaceLatestBriefIntent,
  emailThreadQuickInfoIntent,
  emailThreadBodyExcerptIntent,
  emailThreadReadFullIntent,
  hatGetContextPackIntent,
  hatContextBundleReadIntent,
  hatEnrichProposeIntent,
  hatEnrichApplyIntent,
  hatGetInjectionBlockIntent,
  hatGetUnassignedInjectionBlockIntent,
  webSearchIntent,
  webPageExtractIntent,
  linkedInProfileExtractPublicIntent,
  researchSeedQueriesGenerateIntent,
  researchEvidenceNormalizeIntent,
  researchSummarizeIntent,
  researchAgenticExpandIntent,
  researchMergeIntent,
  researchReportPersistIntent,
  hatOnboardingResearchRunIntent,
  hatOnboardingResearchStageIntent,
  hatOnboardingResearchPersistIntent,
  agentGetResolvedPromptPreviewIntent,
  automationsCreateIntent,
  automationsUpdateIntent,
  automationsSetEnabledIntent,
  automationsRunNowIntent,
  automationsImportIntent,
  agentsCreateIntent,
  agentsUpdateIntent,
  agentsArchiveIntent,
  workItemsCreateIntent,
  workItemsStartIntent,
  workItemsBlockIntent,
  workItemsCompleteIntent,
  approvalsCreateIntent,
  approvalsApproveIntent,
  approvalsRejectIntent,
  capabilitySideEffectPreviewIntent,
  systemAskUserIntent,
])

export type CoreIntent = z.infer<typeof coreIntentSchema>
