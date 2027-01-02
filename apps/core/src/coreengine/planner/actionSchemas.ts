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
const emailDraftCreateActionSchema = z.object({
  type: z.literal('email.draft.create'),
  payload: OutboundDraftCreateSchema,
})
const prefixedIdSchema = (prefix: 'user:' | 'agent:') =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value
    return value.startsWith(prefix) ? value.slice(prefix.length) : value
  }, idSchema)

export const chatMessageCreateActionSchema = z.object({
  type: z.literal('chat.message.create'),
  payload: z.object({
    thread_id: idSchema,
    role: z.enum(['user', 'assistant', 'system']),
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
    // Legacy shadow metadata is not accepted by the live chat action surface.
    /* atomic_unit_shadow: z.unknown().nullable().optional(), */
  }),
})

export const chatMessageAttachRunActionSchema = z.object({
  type: z.literal('chat.message.attach_run'),
  payload: z.object({
    message_id: idSchema,
    run_id: idSchema,
  }),
})

export const taskReviewActionSchema = z.object({
  type: z.literal('task.review'),
  payload: z.object({
    task_id: idSchema,
    change: TaskReviewActionSchema,
  }),
})

export const taskCreateActionSchema = z.object({
  type: z.literal('task.create'),
  payload: z.object({
    origin: TaskOriginSchema.optional(),
    title: z.string().min(1),
    parent_task_id: idSchema.nullable().optional(),
    description: z.string().nullable().optional(),
    status_id: idSchema.optional(),
    waiting_reason: z.string().nullable().optional(),
    blocked_reason: z.string().nullable().optional(),
    status: z.enum(['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled']).optional(),
    priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
    contact_id: idSchema.nullable().optional(),
    company_id: idSchema.nullable().optional(),
    board_id: idSchema.nullable().optional(),
    goal_id: idSchema.nullable().optional(),
    hat_id: idSchema.nullable().optional(),
    project_id: idSchema.nullable().optional(),
    initiative_id: idSchema.nullable().optional(),
    assignee_id: idSchema.nullable().optional(),
    assignee_user_profile_id: prefixedIdSchema('user:').nullable().optional(),
    assigned_agent_id: prefixedIdSchema('agent:').nullable().optional(),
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
    agent_loop_version: z.string().trim().min(1).nullable().optional(),
    start_date: z.string().datetime().nullable().optional(),
    effort_minutes: z.number().int().nullable().optional(),
    milestone_id: idSchema.nullable().optional(),
    due_date: z.string().datetime().nullable().optional(),
  }),
})

export const noteCreateActionSchema = z.object({
  type: z.literal('note.create'),
  payload: z.object({
    owner_id: idSchema,
    title: z.string().trim().min(1).max(300).optional(),
    initial_markdown: z.string().max(1_000_000).default(''),
    note_folder_id: idSchema.nullable().optional(),
  }),
})

export const noteAppendContentActionSchema = z.object({
  type: z.literal('note.append_content'),
  payload: z.object({
    requested_by_user_id: idSchema,
    note_id: idSchema,
    markdown: z.string().trim().min(1).max(1_000_000).optional(),
    title: z.string().trim().min(1).max(300).optional(),
  }).refine(change => change.markdown !== undefined || change.title !== undefined, { message: 'Supply markdown, title or both.' }),
})

const calendarAttendeeActionSchema = z
  .object({
    email: z.string().trim().email().max(320),
    name: z.string().trim().min(1).max(300).optional(),
    required: z.boolean().optional(),
  })
  .strict()

export const calendarEventCreateActionSchema = z.object({
  type: z.literal('calendar.event.create'),
  payload: z
    .object({
      calendar_id: idSchema.optional(),
      title: z.string().trim().min(1).max(500),
      description: z.string().max(20_000).nullable().optional(),
      location: z.string().max(2_000).nullable().optional(),
      start_time: z.string().datetime(),
      end_time: z.string().datetime(),
      recurrence_rule: z.string().regex(/^RRULE:[^\r\n]+$/).optional(),
      time_zone: z.string().trim().min(1).optional(),
      all_day: z.boolean().optional(),
      attendees: z.array(calendarAttendeeActionSchema).max(100).optional(),
    })
    .strict(),
})

export const calendarEventUpdateActionSchema = z.object({
  type: z.literal('calendar.event.update'),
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
      attendees: z.array(calendarAttendeeActionSchema).max(100).optional(),
    })
    .strict()
    .refine(
      ({ event_id: _eventId, ...changes }) => Object.keys(changes).length > 0,
      'At least one calendar event field must be changed.'
    ),
})

export const calendarEventCancelActionSchema = z.object({
  type: z.literal('calendar.event.cancel'),
  payload: z.object({
    event_id: idSchema,
    // A series reference alone never grants authority. The matching approval is server-only.
    whole_series: z.object({ master_id: z.string().min(1), revision: z.string().min(1) }).strict().optional(),
  }).strict(),
})

export const taskMoveStatusActionSchema = z.object({
  type: z.literal('task.move_status'),
  payload: z.object({
    task_ids: z.array(idSchema).min(1),
    status_id: idSchema.optional(),
    waiting_reason: z.string().nullable().optional(),
    status: z.string().min(1).optional(),
    expected_updated_at: z.string().datetime().nullable().optional(),
  }).refine((value) => value.status !== undefined || value.status_id !== undefined, {
    message: 'A task status or status_id is required',
  }),
})

export const taskAssignActionSchema = z.object({
  type: z.literal('task.assign'),
  payload: z.object({
    task_id: idSchema,
    assignee_id: idSchema.nullable().optional(),
    assignee_user_profile_id: prefixedIdSchema('user:').nullable().optional(),
    assigned_agent_id: prefixedIdSchema('agent:').nullable().optional(),
    expected_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskUpdateActionSchema = z.object({
  type: z.literal('tasks.update'),
  payload: z.object({
    task_id: idSchema,
    runs_per_day_limit: z.number().int().positive().optional(),
    title: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
    status_id: idSchema.optional(),
    waiting_reason: z.string().nullable().optional(),
    blocked_reason: z.string().nullable().optional(),
    status: z.string().min(1).optional(),
    start_date: z.string().datetime().nullable().optional(),
    effort_minutes: z.number().int().nullable().optional(),
    milestone_id: idSchema.nullable().optional(),
    ...TaskTaxonomyPatchSchema.shape,
    due_date: z.string().datetime().nullable().optional(),
    priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
    completed_at: z.string().datetime().nullable().optional(),
    contact_id: idSchema.nullable().optional(),
    company_id: idSchema.nullable().optional(),
    assignee_user_profile_id: prefixedIdSchema('user:').nullable().optional(),
    assigned_agent_id: prefixedIdSchema('agent:').nullable().optional(),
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
    board_id: idSchema.nullable().optional(),
    project_id: idSchema.nullable().optional(),
    initiative_id: idSchema.nullable().optional(),
    hat_id: idSchema.nullable().optional(),
    agent_loop_version: z.string().trim().min(1).nullable().optional(),
    expected_updated_at: z.string().datetime().nullable().optional(),
  }),
})

const boardObjectScopeActionInputSchema = z
  .object({
    scope_type: z.enum(['initiative', 'goal']),
    mode: z.enum(['include', 'exclude']),
    scope_object_id: idSchema,
    include_descendants: z.boolean(),
    is_default_creation_context: z.boolean(),
    sort_order: z.number().int().min(0),
  })
  .strict()

const boardScopeActionInputSchema = z.union([
  boardObjectScopeActionInputSchema,
  z
    .object({
      scope_type: z.literal('filter'),
      mode: z.enum(['include', 'exclude']),
      filter: BoardQueryFilterSchema,
      sort_order: z.number().int().min(0),
    })
    .strict(),
])

const boardDefaultScopeActionInputSchema = boardObjectScopeActionInputSchema.extend({
  is_default_creation_context: z.literal(true),
})

export const boardCreateActionSchema = z.object({
  type: z.literal('boards.create'),
  payload: z
    .object({
      name: z.string().min(1),
      description: z.string().nullable().optional(),
      primary_entity_type_id: idSchema.optional(),
      type_rule: z.enum(['auto', 'on', 'off']).optional(),
      scopes: z.array(boardScopeActionInputSchema).max(100).optional(),
    })
    .strict(),
})

export const boardManifestApplyActionSchema = z.object({
  type: z.literal('boards.import_manifest'),
  payload: BoardManifestApplyConfirmedRequestSchema,
})

export const boardUpdateActionSchema = z.object({
  type: z.literal('boards.update'),
  payload: z
    .object({
      board_id: idSchema,
      inactivity_days: BoardInactivityDaysSchema.optional(),
      owner_company_id: idSchema.nullable().optional(),
      owner_person_id: idSchema.nullable().optional(),
      summary_text: z.string().optional(),
      name: z.string().min(1).optional(),
      description: z.string().nullable().optional(),
      default_scope: boardDefaultScopeActionInputSchema.nullable().optional(),
    })
    .strict(),
})

export const boardArchiveActionSchema = z.object({
  type: z.literal('boards.archive'),
  payload: z.object({ board_id: idSchema }).strict(),
})

export const boardReplaceScopesActionSchema = z.object({
  type: z.literal('boards.scopes.replace'),
  payload: z
    .object({
      board_id: idSchema,
      scopes: z.array(boardScopeActionInputSchema).max(100),
      type_rule: z.enum(['auto', 'on', 'off']).optional(),
    })
    .strict(),
})

export const boardMembershipExplicitSetActionSchema = z.object({
  type: z.literal('boards.memberships.explicit.set'),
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

export const boardMembershipExplicitClearActionSchema = z.object({
  type: z.literal('boards.memberships.explicit.clear'),
  payload: z.union([
    z.object({ task_id: idSchema, board_id: idSchema }).strict(),
    z.object({ object_ref_id: idSchema, record_id: idSchema, board_id: idSchema }).strict(),
  ]),
})

export const boardViewPositionsReplaceActionSchema = z.object({
  type: z.literal('boards.views.positions.replace'),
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

const boardStatusesWriteActionSchema = z.object({
  type: z.literal('boards.statuses.write'),
  payload: BoardTaskStatusWriteSchema,
})

const boardTaxonomyWriteActionSchema = z.object({
  type: z.literal('boards.taxonomy.write'),
  payload: BoardTaxonomyWriteSchema,
})

export const boardItemsMoveActionSchema = z.object({
  type: z.literal('boards.items.move'),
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
 * BRD3 schema actions.
 *
 * These mirror the seven schema intents one-for-one. The action payload is deliberately the same
 * shape as the intent payload rather than a widened one: `buildPlan` performs no normalisation for
 * these, so a divergence between the two schemas would be a payload the planner can emit and the
 * executor cannot validate.
 */
const boardFieldOptionActionInputSchema = z
  .object({
    key: BoardStableKeySchema,
    label: z.string().min(1),
    color: z.string().nullable().optional(),
    sort_order: z.number().int().min(0).optional(),
    is_default: z.boolean().optional(),
  })
  .strict()

const boardEntityFieldTypeActionSchema = z.enum(BOARD_ENTITY_FIELD_TYPES_V1)
const boardFieldScopeActionSchema = z.enum(BOARD_FIELD_SCOPES_V1)
const boardJsonObjectActionSchema = z.record(z.string(), z.unknown())

export const boardEntityTypeCreateActionSchema = z.object({
  type: z.literal('boards.entity_types.create'),
  payload: z
    .object({
      key: BoardStableKeySchema,
      name_singular: z.string().min(1),
      name_plural: z.string().min(1),
      description: z.string().nullable().optional(),
      icon: z.string().nullable().optional(),
      color: z.string().nullable().optional(),
      expected_schema_version: z.number().int().nonnegative().optional(),
      title_field: z
        .object({ key: BoardStableKeySchema.optional(), name: z.string().min(1).optional() })
        .strict()
        .optional(),
      confirmed: z.literal(true),
    })
    .strict(),
})

export const boardEntityTypeUpdateActionSchema = z.object({
  type: z.literal('boards.entity_types.update'),
  payload: z
    .object({
      entity_type_id: idSchema,
      expected_schema_version: z.number().int().nonnegative().optional(),
      name_singular: z.string().min(1).optional(),
      name_plural: z.string().min(1).optional(),
      description: z.string().nullable().optional(),
      icon: z.string().nullable().optional(),
      color: z.string().nullable().optional(),
      title_field_id: idSchema.nullable().optional(),
      confirmed: z.literal(true),
    })
    .strict(),
})

export const boardEntityTypeArchiveActionSchema = z.object({
  type: z.literal('boards.entity_types.archive'),
  payload: z
    .object({
      entity_type_id: idSchema,
      confirmed: z.literal(true),
      expected_schema_version: z.number().int().nonnegative().optional(),
    })
    .strict(),
})

export const boardFieldCreateActionSchema = z.object({
  type: z.literal('boards.fields.create'),
  payload: z
    .object({
      entity_type_id: idSchema,
      seed_from_task_status: z.literal(true).optional(),
      expected_schema_version: z.number().int().nonnegative().optional(),
      board_id: idSchema.nullable().optional(),
      key: BoardStableKeySchema,
      name: z.string().min(1),
      description: z.string().nullable().optional(),
      field_type: boardEntityFieldTypeActionSchema,
      scope: boardFieldScopeActionSchema,
      is_required: z.boolean().optional(),
      is_unique: z.boolean().optional(),
      default_value: z.unknown().optional(),
      validation_json: boardJsonObjectActionSchema.optional(),
      config_json: boardJsonObjectActionSchema.optional(),
      sort_order: z.number().int().min(0).optional(),
      options: z.array(boardFieldOptionActionInputSchema).max(500).optional(),
      confirmed: z.literal(true),
    })
    .strict(),
})

export const boardFieldUpdateActionSchema = z.object({
  type: z.literal('boards.fields.update'),
  payload: z
    .object({
      field_id: idSchema,
      expected_schema_version: z.number().int().nonnegative().optional(),
      name: z.string().min(1).optional(),
      description: z.string().nullable().optional(),
      is_required: z.boolean().optional(),
      is_unique: z.boolean().optional(),
      default_value: z.unknown().optional(),
      validation_json: boardJsonObjectActionSchema.optional(),
      config_json: boardJsonObjectActionSchema.optional(),
      sort_order: z.number().int().min(0).optional(),
      confirmed: z.literal(true),
    })
    .strict(),
})

export const boardFieldArchiveActionSchema = z.object({
  type: z.literal('boards.fields.archive'),
  payload: z
    .object({
      field_id: idSchema,
      confirmed: z.literal(true),
      expected_schema_version: z.number().int().nonnegative().optional(),
    })
    .strict(),
})

export const boardFieldOptionsReplaceActionSchema = z.object({
  type: z.literal('boards.field_options.replace'),
  payload: z
    .object({
      field_id: idSchema,
      expected_schema_version: z.number().int().nonnegative().optional(),
      confirmed: z.literal(true),
      options: z.array(boardFieldOptionActionInputSchema).max(500),
    })
    .strict(),
})

export const boardRecordCreateActionSchema = z.object({
  type: z.literal('boards.records.create'),
  payload: z
    .object({
      entity_type_id: idSchema,
      title: z.string().min(1),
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

export const boardRecordUpdateActionSchema = z.object({
  type: z.literal('boards.records.update'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      expected_record_version: z.string().regex(/^[1-9][0-9]{0,17}$/),
      title: z.string().min(1).optional(),
      canonical_key: BoardStableKeySchema.nullable().optional(),
    })
    .strict(),
})

export const boardRecordArchiveActionSchema = z.object({
  type: z.literal('boards.records.archive'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      expected_record_version: z.string().regex(/^[1-9][0-9]{0,17}$/),
    })
    .strict(),
})

export const boardRecordRestoreActionSchema = z.object({
  type: z.literal('boards.records.restore'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      expected_record_version: z.string().regex(/^[1-9][0-9]{0,17}$/),
    })
    .strict(),
})

export const boardRecordAssetSetActionSchema = z.object({
  type: z.literal('boards.records.assets.set'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      asset_id: idSchema,
      operation: z.enum(['link', 'unlink']),
    })
    .strict(),
})

export const boardRecordCommentCreateActionSchema = z.object({
  type: z.literal('boards.records.comments.create'),
  payload: z
    .object({
      board_id: idSchema.optional(),
      record_id: idSchema,
      body: z.string().min(1),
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

export const boardValueSetActionSchema = z.object({
  type: z.literal('boards.values.set'),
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
      value: BoardFieldValueInputSchema.nullable(),
    })
    .strict(),
})

export const boardMembershipValueSetActionSchema = z.object({
  type: z.literal('boards.membership_values.set'),
  payload: z
    .object({
      board_id: idSchema,
      board_membership_id: idSchema,
      field_id: idSchema,
      value: BoardFieldValueInputSchema.nullable(),
    })
    .strict(),
})

export const boardRelationSetActionSchema = z.object({
  type: z.literal('boards.relations.set'),
  payload: z
    .object({
      source_object_ref_id: idSchema,
      field_id: idSchema,
      target_object_ref_ids: z.array(idSchema).max(1000),
      expected_target_object_ref_ids: z.array(idSchema).max(1000).optional(),
      allowed_target_object_types: z
        .array(z.enum(['task', 'contact', 'company']))
        .max(3)
        .optional(),
    })
    .strict(),
})

export const boardCellWriteActionSchema = z.object({
  type: z.literal('boards.cells.write'),
  payload: z.union([
    z
      .object({
        board_id: idSchema,
        board_membership_id: idSchema,
        field: z.object({ scope: boardFieldScopeActionSchema, field_id: idSchema }).strict(),
        expected: z
          .object({
            value_id: idSchema,
            value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/),
          })
          .strict()
          .nullable(),
        value: BoardFieldValueInputSchema.nullable(),
      })
      .strict(),
    z
      .object({
        board_id: idSchema,
        board_membership_id: idSchema,
        changes: z.tuple([
          z
            .object({
              field: z.object({ scope: boardFieldScopeActionSchema, field_id: idSchema }).strict(),
              expected: z
                .object({
                  value_id: idSchema,
                  value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/),
                })
                .strict()
                .nullable(),
              value: BoardFieldValueInputSchema.nullable(),
            })
            .strict(),
          z
            .object({
              field: z.object({ scope: boardFieldScopeActionSchema, field_id: idSchema }).strict(),
              expected: z
                .object({
                  value_id: idSchema,
                  value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/),
                })
                .strict()
                .nullable(),
              value: BoardFieldValueInputSchema.nullable(),
            })
            .strict(),
        ]),
      })
      .strict(),
  ]),
})

export const taskDeleteActionSchema = z.object({
  type: z.literal('tasks.delete'),
  payload: z.object({
    task_id: idSchema,
  }),
})

export const taskSubtaskCreateActionSchema = z.object({
  type: z.literal('tasks.subtask.create'),
  payload: z.object({
    task_id: idSchema,
    title: z.string().min(1),
    assignee_user_profile_id: prefixedIdSchema('user:').nullable().optional(),
    due_date: z.string().datetime().nullable().optional(),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
  }),
})

const taskSubtaskExecutionStatusSchema = z.enum([
  'pending',
  'in_progress',
  'waiting_for_human',
  'waiting_for_ai',
  'blocked',
  'completed',
])

const taskResultStatusSchema = z.enum(['draft', 'final', 'superseded'])
const taskResultTypeSchema = z.enum(['text', 'markdown', 'json', 'link', 'file', 'proposal'])

export const taskSubtaskAssignActionSchema = z.object({
  type: z.literal('tasks.subtask.assign'),
  payload: z.object({
    subtask_id: idSchema,
    assignee_user_profile_id: prefixedIdSchema('user:').nullable().optional(),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
    expected_subtask_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskSubtaskSetDueDateActionSchema = z.object({
  type: z.literal('tasks.subtask.set_due_date'),
  payload: z.object({
    subtask_id: idSchema,
    due_date: z.string().datetime().nullable().optional(),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
    expected_subtask_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskSubtaskStartActionSchema = z.object({
  type: z.literal('tasks.subtask.start'),
  payload: z.object({
    subtask_id: idSchema,
    expected_task_updated_at: z.string().datetime().nullable().optional(),
    expected_subtask_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskSubtaskCompleteActionSchema = z.object({
  type: z.literal('tasks.subtask.complete'),
  payload: z.object({
    subtask_id: idSchema,
    expected_task_updated_at: z.string().datetime().nullable().optional(),
    expected_subtask_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskSubtaskReopenActionSchema = z.object({
  type: z.literal('tasks.subtask.reopen'),
  payload: z.object({
    subtask_id: idSchema,
    status: taskSubtaskExecutionStatusSchema
      .extract(['pending', 'in_progress', 'waiting_for_human', 'waiting_for_ai'])
      .optional(),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
    expected_subtask_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskSubtaskBlockActionSchema = z.object({
  type: z.literal('tasks.subtask.block'),
  payload: z.object({
    subtask_id: idSchema,
    blocked_reason: z.string().min(1),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
    expected_subtask_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskResultCreateActionSchema = z.object({
  type: z.literal('tasks.result.create'),
  payload: z.object({
    task_id: idSchema,
    subtask_id: idSchema.nullable().optional(),
    result_type: taskResultTypeSchema,
    title: z.string().min(1),
    content: z.string().nullable().optional(),
    content_json: z.record(z.string(), z.any()).nullable().optional(),
    metadata_json: z.record(z.string(), z.any()).nullable().optional(),
    status: taskResultStatusSchema.optional(),
    agent_session_id: idSchema.nullable().optional(),
    agent_session_run_id: idSchema.nullable().optional(),
    agent_session_step_id: idSchema.nullable().optional(),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskResultUpdateActionSchema = z.object({
  type: z.literal('tasks.result.update'),
  payload: z.object({
    result_id: idSchema,
    title: z.string().min(1).optional(),
    content: z.string().nullable().optional(),
    content_json: z.record(z.string(), z.any()).nullable().optional(),
    metadata_json: z.record(z.string(), z.any()).nullable().optional(),
    status: taskResultStatusSchema.optional(),
    expected_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskResultFinalizeActionSchema = z.object({
  type: z.literal('tasks.result.finalize'),
  payload: z.object({
    result_id: idSchema,
    expected_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskResultValidateActionSchema = z.object({
  type: z.literal('tasks.result.validate'),
  payload: z.object({
    task_id: idSchema,
    result_id: idSchema.nullable().optional(),
  }),
})

export const taskCommentCreateActionSchema = z.object({
  type: z.literal('tasks.comment.create'),
  payload: z.object({
    task_id: idSchema,
    body: z.string().min(1),
    parent_comment_id: idSchema.nullable().optional(),
    mentions: z
      .array(
        z.object({
          user_profile_id: idSchema.nullable().optional(),
          agent_id: idSchema.nullable().optional(),
        })
      )
      .optional(),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskInteractionAskHumanActionSchema = z.object({
  type: z.literal('tasks.interaction.ask_human'),
  payload: z.object({
    task_id: idSchema,
    question: z.string().min(1),
    reasons: z.array(z.string().min(1)).optional(),
    recommended_next_step: z.string().nullable().optional(),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const taskInteractionWaitForDependencyActionSchema = z.object({
  type: z.literal('tasks.interaction.wait_for_dependency'),
  payload: z.object({
    task_id: idSchema,
    dependency_task_id: idSchema.nullable().optional(),
    dependency_subtask_id: idSchema.nullable().optional(),
    reason: z.string().nullable().optional(),
    expected_task_updated_at: z.string().datetime().nullable().optional(),
  }),
})

export const proposalCreateActionSchema = z.object({
  type: z.literal('proposal.create'),
  payload: z
    .object({
      interaction_id: idSchema.nullable().optional(),
      agent_id: idSchema,
      contact_id: idSchema.nullable().optional(),
      project_id: idSchema.nullable().optional(),
      company_id: idSchema.nullable().optional(),
      hat_id: idSchema.nullable().optional(),
      type: z.string().min(1),
      title: z.string().nullable().optional(),
      summary: z.string().nullable().optional(),
      original_text: z.string().min(1),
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

export const proposalAcceptActionSchema = z.object({
  type: z.literal('proposal.accept'),
  payload: z.object({
    proposal_id: idSchema,
  }),
})

export const proposalRejectActionSchema = z.object({
  type: z.literal('proposal.reject'),
  payload: z.object({
    proposal_id: idSchema,
    reason: z.string().nullable().optional(),
  }),
})

export const proposalExecuteActionSchema = z.object({
  type: z.literal('proposal.execute'),
  payload: z.object({
    proposal_id: idSchema,
  }),
})

export const toolBrokerControlledWriteExecuteActionSchema = z.object({
  type: z.literal('tool_broker.controlled_write.execute'),
  payload: z
    .object({
      proposal_id: idSchema,
      execution_kind: z.literal('tool_broker_controlled_write'),
      expected_proposal_hash: z.string().regex(/^[a-f0-9]{64}$/),
      expected_command_id: idSchema,
    })
    .strict(),
})

export const proposalUpdateActionSchema = z.object({
  type: z.literal('proposals.update'),
  payload: z.object({
    proposal_id: idSchema,
    title: z.string().optional(),
    summary: z.string().nullable().optional(),
    final_text: z.string().optional(),
    was_edited: z.boolean().optional(),
    feedback_notes: z.string().nullable().optional(),
    status: z
      .enum(['draft', 'proposed', 'accepted', 'rejected', 'executed', 'cancelled'])
      .optional(),
    hat_id: idSchema.optional(),
    actions: z.array(z.any()).optional(),
    plan: z.record(z.string(), z.any()).optional(),
    auto_execute: z.boolean().optional(),
  }),
})

export const proposalCancelActionSchema = z.object({
  type: z.literal('proposals.cancel'),
  payload: z.object({
    proposal_id: idSchema,
    reason: z.string().optional(),
  }),
})

export const proposalFeedbackActionSchema = z.object({
  type: z.literal('proposals.feedback'),
  payload: z.object({
    proposal_id: idSchema,
    feedback: z.string().min(1),
  }),
})

export const proposalDeleteActionSchema = z.object({
  type: z.literal('proposals.delete'),
  payload: z.object({
    proposal_id: idSchema,
  }),
})

export const tasksSearchActionSchema = z.object({
  type: z.literal('tasks.search'),
  payload: z.object({
    query: z.string().optional(),
    status: z.string().optional(),
    board_id: idSchema.optional(),
    without_board: z.boolean().optional(),
    project_id: idSchema.optional(),
    initiative_id: idSchema.optional(),
    hat_id: idSchema.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
})

export const tasksReadCurrentActionSchema = z.object({
  type: z.literal('tasks.read_current'),
  payload: z.object({
    task_id: idSchema,
  }),
})

export const tasksProtocolReadCurrentActionSchema = z.object({
  type: z.literal('tasks.protocol.read_current'),
  payload: z.object({
    task_id: idSchema,
  }),
})

export const tasksContextBundleReadActionSchema = z.object({
  type: z.literal('tasks.context_bundle.read'),
  payload: z.object({
    task_id: idSchema,
  }),
})

export const tasksContextGapsReadActionSchema = z.object({
  type: z.literal('tasks.context_gaps.read'),
  payload: z.object({
    task_id: idSchema,
  }),
})

export const tasksCloseReadinessReadActionSchema = z.object({
  type: z.literal('tasks.close_readiness.read'),
  payload: z.object({
    task_id: idSchema,
  }),
})

const dateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date format YYYY-MM-DD')

export const initiativeCreateActionSchema = z.object({
  type: z.literal('initiative.create'),
  payload: z.object({
    hat_id: idSchema,
    name: z.string().min(1),
    code: z.string().min(1).max(120).nullable().optional(),
    definition: z.string().nullable().optional(),
    status: z.enum(['active', 'paused', 'completed', 'archived']).optional(),
    type: z.enum(['standard', 'ongoing', 'campaign', 'transformation', 'experiment']).optional(),
    owner_person_id: idSchema.nullable().optional(),
    lead_agent_id: idSchema.nullable().optional(),
    strategic_theme_id: idSchema.nullable().optional(),
    start_date: dateOnlySchema.nullable().optional(),
    target_date: dateOnlySchema.nullable().optional(),
    estimated_weeks: z.number().int().min(0).nullable().optional(),
    notes: z.string().nullable().optional(),
    budget_planned: z.number().nullable().optional(),
    resource_alloc_pct: z.number().min(0).max(100).nullable().optional(),
    kpi_snapshot_json: z.record(z.string(), z.any()).nullable().optional(),
    end_date: dateOnlySchema.nullable().optional(),
    budget_external: z.number().nullable().optional(),
    budget_internal: z.number().nullable().optional(),
    budget_tokens: z.number().nullable().optional(),
    kpi_json: z.array(z.record(z.string(), z.any())).nullable().optional(),
    risk_level: z.string().nullable().optional(),
    priority: z.number().int().nullable().optional(),
  }),
})

export const initiativeBundleReadActionSchema = z.object({
  type: z.literal('initiative.bundle.read'),
  payload: z.object({
    initiative_id: idSchema,
  }),
})

export const initiativeUpdateActionSchema = z.object({
  type: z.literal('initiative.update'),
  payload: z.object({
    initiative_id: idSchema,
    hat_id: idSchema.optional(),
    name: z.string().min(1).optional(),
    code: z.string().min(1).max(120).nullable().optional(),
    definition: z.string().nullable().optional(),
    status: z.enum(['active', 'paused', 'completed', 'archived']).optional(),
    type: z.enum(['standard', 'ongoing', 'campaign', 'transformation', 'experiment']).optional(),
    owner_person_id: idSchema.nullable().optional(),
    lead_agent_id: idSchema.nullable().optional(),
    strategic_theme_id: idSchema.nullable().optional(),
    start_date: dateOnlySchema.nullable().optional(),
    target_date: dateOnlySchema.nullable().optional(),
    estimated_weeks: z.number().int().min(0).nullable().optional(),
    notes: z.string().nullable().optional(),
    budget_planned: z.number().nullable().optional(),
    resource_alloc_pct: z.number().min(0).max(100).nullable().optional(),
    kpi_snapshot_json: z.record(z.string(), z.any()).nullable().optional(),
    end_date: dateOnlySchema.nullable().optional(),
    budget_external: z.number().nullable().optional(),
    budget_internal: z.number().nullable().optional(),
    budget_tokens: z.number().nullable().optional(),
    kpi_json: z.array(z.record(z.string(), z.any())).nullable().optional(),
    risk_level: z.string().nullable().optional(),
    priority: z.number().int().nullable().optional(),
  }),
})

export const initiativeArchiveActionSchema = z.object({
  type: z.literal('initiative.archive'),
  payload: z.object({
    initiative_id: idSchema,
    confirmed: z.literal(true),
    expected_updated_at: z.string().datetime({ offset: true }),
  }),
})

export const initiativeRestoreActionSchema = z.object({
  type: z.literal('initiative.restore'),
  payload: z.object({
    initiative_id: idSchema,
  }),
})

export const initiativeCompleteActionSchema = z.object({
  type: z.literal('initiative.complete'),
  payload: z.object({
    initiative_id: idSchema,
    force: z.boolean().optional(),
  }),
})

export const initiativeAssignOwnerActionSchema = z.object({
  type: z.literal('initiative.assign_owner'),
  payload: z.object({
    initiative_id: idSchema,
    owner_person_id: idSchema.nullable(),
  }),
})

export const initiativeAssignLeadAgentActionSchema = z.object({
  type: z.literal('initiative.assign_lead_agent'),
  payload: z.object({
    initiative_id: idSchema,
    lead_agent_id: idSchema.nullable(),
  }),
})

export const initiativeTagsSetActionSchema = z.object({
  type: z.literal('initiative.tags.set'),
  payload: z.object({
    initiative_id: idSchema,
    tag_ids: z.array(idSchema).max(200),
  }),
})

export const initiativeDependenciesSetActionSchema = z.object({
  type: z.literal('initiative.dependencies.set'),
  payload: z.object({
    initiative_id: idSchema,
    items: z
      .array(
        z.object({
          depends_on_initiative_id: idSchema,
          dependency_type: z.enum(['blocks', 'related', 'requires']).optional(),
          note: z.string().nullable().optional(),
        })
      )
      .max(500),
  }),
})

export const initiativeStakeholdersSetActionSchema = z.object({
  type: z.literal('initiative.stakeholders.set'),
  payload: z.object({
    initiative_id: idSchema,
    items: z
      .array(
        z.object({
          person_id: idSchema.nullable().optional(),
          agent_id: idSchema.nullable().optional(),
          role: z.string().nullable().optional(),
          influence: z.number().int().min(1).max(5).nullable().optional(),
          note: z.string().nullable().optional(),
        })
      )
      .max(500),
  }),
})

/** One person's participation in one initiative; never touches another stakeholder's row. */
export const initiativeStakeholderUpsertActionSchema = z.object({
  type: z.literal('initiative.stakeholder.upsert'),
  payload: z.object({
    initiative_id: idSchema,
    person_id: idSchema,
    role: z.string().nullable().optional(),
    influence: z.number().int().min(1).max(5).nullable().optional(),
    note: z.string().nullable().optional(),
  }),
})

export const initiativeStakeholderRemoveActionSchema = z.object({
  type: z.literal('initiative.stakeholder.remove'),
  payload: z.object({
    initiative_id: idSchema,
    person_id: idSchema,
  }),
})

export const initiativeGoalCreateActionSchema = z.object({
  type: z.literal('initiative.goal.create'),
  payload: z.object({
    initiative_id: idSchema,
    title: z.string().min(1),
    status: z.enum(['active', 'paused', 'completed', 'archived']).optional(),
    priority: z.number().int().min(1).max(5).nullable().optional(),
    start_date: dateOnlySchema.nullable().optional(),
    end_date: dateOnlySchema.nullable().optional(),
    metric_id: idSchema,
    target_value: z.number().min(0),
    notes: z.string().nullable().optional(),
  }),
})

export const initiativeGoalUpdateActionSchema = z.object({
  type: z.literal('initiative.goal.update'),
  payload: z.object({
    initiative_id: idSchema,
    goal_id: idSchema,
    title: z.string().min(1).optional(),
    status: z.enum(['active', 'paused', 'completed', 'archived']).optional(),
    priority: z.number().int().min(1).max(5).nullable().optional(),
    start_date: dateOnlySchema.nullable().optional(),
    end_date: dateOnlySchema.nullable().optional(),
    metric_id: idSchema.optional(),
    target_value: z.number().min(0).optional(),
    notes: z.string().nullable().optional(),
  }),
})

export const initiativeGoalArchiveActionSchema = z.object({
  type: z.literal('initiative.goal.archive'),
  payload: z.object({
    initiative_id: idSchema,
    goal_id: idSchema,
  }),
})

export const initiativeGoalSetCurrentValueActionSchema = z.object({
  type: z.literal('initiative.goal.set_current_value'),
  payload: z.object({
    goal_id: idSchema,
    current_value: z.number().min(0),
  }),
})

export const initiativeDeliverableCreateActionSchema = z.object({
  type: z.literal('initiative.deliverable.create'),
  payload: z.object({
    initiative_id: idSchema,
    title: z.string().min(1),
    description: z.string().nullable().optional(),
    status: z.enum(['planned', 'in_progress', 'done', 'blocked']).optional(),
    due_date: dateOnlySchema.nullable().optional(),
    owner_person_id: idSchema.nullable().optional(),
    owner_agent_id: idSchema.nullable().optional(),
    sort_order: z.number().int().min(0).optional(),
  }),
})

export const initiativeDeliverableUpdateActionSchema = z.object({
  type: z.literal('initiative.deliverable.update'),
  payload: z.object({
    initiative_id: idSchema,
    deliverable_id: idSchema,
    title: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
    status: z.enum(['planned', 'in_progress', 'done', 'blocked']).optional(),
    due_date: dateOnlySchema.nullable().optional(),
    owner_person_id: idSchema.nullable().optional(),
    owner_agent_id: idSchema.nullable().optional(),
    sort_order: z.number().int().min(0).optional(),
  }),
})

export const initiativeDeliverableDeleteActionSchema = z.object({
  type: z.literal('initiative.deliverable.delete'),
  payload: z.object({
    initiative_id: idSchema,
    deliverable_id: idSchema,
  }),
})

export const initiativeDeliverableReorderActionSchema = z.object({
  type: z.literal('initiative.deliverable.reorder'),
  payload: z.object({
    initiative_id: idSchema,
    ordered_ids: z.array(idSchema).max(500),
  }),
})

export const projectReadCurrentActionSchema = z.object({
  type: z.literal('project.read_current'),
  payload: z.object({
    project_id: idSchema,
  }),
})

export const companyReadCurrentActionSchema = z.object({
  type: z.literal('company.read_current'),
  payload: z.object({
    company_id: idSchema,
  }),
})

export const companyCreateActionSchema = z.object({
  type: z.literal('company.create'),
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

export const companyUpdateActionSchema = z.object({
  type: z.literal('company.update'),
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

export const companyRestoreActionSchema = z.object({
  type: z.literal('company.restore'),
  payload: z
    .object({
      company_id: idSchema,
    })
    .strict(),
})

export const companySetupApplyFindingsActionSchema = z.object({
  type: z.literal('company.setup.apply_findings'),
  payload: companySetupFindingsSubmissionSchema,
})

export const contactReadCurrentActionSchema = z.object({
  type: z.literal('contact.read_current'),
  payload: z.object({
    contact_id: idSchema,
  }),
})

export const tagCreateActionSchema = z.object({
  type: z.literal('tag.create'),
  payload: z.object({
    name: z.string().min(1).max(120),
    color: z.string().max(40).nullable().optional(),
  }),
})

export const tagRenameActionSchema = z.object({
  type: z.literal('tag.rename'),
  payload: z.object({
    tag_id: idSchema,
    name: z.string().min(1).max(120),
    color: z.string().max(40).nullable().optional(),
  }),
})

export const tagDeleteActionSchema = z.object({
  type: z.literal('tag.delete'),
  payload: z.object({
    tag_id: idSchema,
  }),
})

export const strategyThemeCreateActionSchema = z.object({
  type: z.literal('strategy_theme.create'),
  payload: z.object({
    name: z.string().min(1).max(160),
    sort_order: z.number().int().optional(),
  }),
})

export const strategyThemeUpdateActionSchema = z.object({
  type: z.literal('strategy_theme.update'),
  payload: z.object({
    strategy_theme_id: idSchema,
    name: z.string().min(1).max(160).optional(),
    sort_order: z.number().int().optional(),
  }),
})

export const strategyThemeDeleteActionSchema = z.object({
  type: z.literal('strategy_theme.delete'),
  payload: z.object({
    strategy_theme_id: idSchema,
  }),
})

export const metricRegistryCreateActionSchema = z.object({
  type: z.literal('metric_registry.create'),
  payload: z.object({
    key: z.string().min(1).max(160),
    label: z.string().min(1).max(200),
    unit: z.string().max(60).nullable().optional(),
    value_type: z.string().min(1).max(60),
    source: z.string().max(120).nullable().optional(),
  }),
})

export const metricRegistryUpdateActionSchema = z.object({
  type: z.literal('metric_registry.update'),
  payload: z.object({
    metric_id: idSchema,
    key: z.string().min(1).max(160).optional(),
    label: z.string().min(1).max(200).optional(),
    unit: z.string().max(60).nullable().optional(),
    value_type: z.string().min(1).max(60).optional(),
    source: z.string().max(120).nullable().optional(),
  }),
})

export const metricRegistryDeleteActionSchema = z.object({
  type: z.literal('metric_registry.delete'),
  payload: z.object({
    metric_id: idSchema,
  }),
})

export const timelineQueryActionSchema = z.object({
  type: z.literal('timeline.query'),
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

export const calendarEntriesRecentActionSchema = z.object({
  type: z.literal('calendar.entries_recent'),
  payload: z.object({
    limit: z.number().int().min(1).max(50).optional(),
  }),
})

export const workspaceLatestTasksAndMailsActionSchema = z.object({
  type: z.literal('workspace.latest_tasks_and_mails'),
  payload: z.object({
    limit: z.number().int().min(1).max(20).optional(),
    focus: z.enum(['all', 'mails', 'tasks']).optional(),
  }),
})

export const workspaceLatestEmailsAndSchedulesActionSchema = z.object({
  type: z.literal('workspace.latest_emails_and_schedules'),
  payload: z.object({
    limit: z.number().int().min(1).max(20).optional(),
  }),
})

export const workspaceLatestBriefActionSchema = z.object({
  type: z.literal('workspace.latest_brief'),
  payload: z.object({
    limit: z.number().int().min(1).max(20).optional(),
    domains: z
      .array(z.enum(['tasks', 'mails', 'schedules']))
      .min(1)
      .max(3)
      .optional(),
  }),
})

export const emailThreadQuickInfoActionSchema = z.object({
  type: z.literal('email.thread_quick_info'),
  payload: z.object({
    subject_query: z.string().trim().min(2),
  }),
})

export const emailThreadBodyExcerptActionSchema = z.object({
  type: z.literal('email.thread_body_excerpt'),
  payload: z.object({
    thread_id: idSchema.optional(),
    subject_query: z.string().trim().min(2).optional(),
    latest: z.boolean().optional(),
  }),
})

export const emailThreadReadFullActionSchema = z.object({
  type: z.literal('email.thread_read_full'),
  payload: z.object({
    thread_id: idSchema,
  }),
})

export const hatGetContextPackActionSchema = z.object({
  type: z.literal('hat.get_context_pack'),
  payload: z.object({
    hat_id: idSchema,
    mode: z.enum(['runtime', 'debug']).optional(),
    limit_timeline: z.number().int().min(1).max(100).optional(),
    limit_tasks: z.number().int().min(1).max(100).optional(),
    limit_opportunities: z.number().int().min(1).max(100).optional(),
  }),
})

export const hatContextBundleReadActionSchema = z.object({
  type: z.literal('hat.context_bundle.read'),
  payload: z.object({
    hat_id: idSchema,
    mode: z.enum(['runtime', 'debug']).optional(),
    limit_tasks: z.number().int().min(1).max(100).optional(),
  }),
})

export const hatEnrichProposeActionSchema = z.object({
  type: z.literal('hat.enrich_propose'),
  payload: z.object({
    hat_id: idSchema,
    fields: z.array(z.string()).optional(),
  }),
})

export const hatEnrichApplyActionSchema = z.object({
  type: z.literal('hat.enrich_apply'),
  payload: z.object({
    hat_id: idSchema,
    proposal_id: idSchema,
  }),
})

export const hatGetInjectionBlockActionSchema = z.object({
  type: z.literal('hat.get_injection_block'),
  payload: z.object({
    hat_id: idSchema,
  }),
})

export const hatGetUnassignedInjectionBlockActionSchema = z.object({
  type: z.literal('hat.get_unassigned_injection_block'),
  payload: z.object({}),
})

export const webSearchActionSchema = z.object({
  type: z.literal('web.search'),
  payload: z.object({
    query: z.string().trim().min(1),
    provider: z.enum(['brave', 'serper', 'auto']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    country: z.string().trim().min(2).max(2).optional(),
    language: z.string().trim().min(2).max(10).optional(),
    freshness: z.enum(['p', 'pw', 'pm', 'py', 'd', 'w', 'm', 'y']).optional(),
  }),
})

export const webPageExtractActionSchema = z.object({
  type: z.literal('web.page_extract'),
  payload: z.object({
    urls: z.array(z.string().url()).min(1).max(30),
    max_chars: z.number().int().min(500).max(20000).optional(),
  }),
})

export const linkedInProfileExtractPublicActionSchema = z.object({
  type: z.literal('linkedin.profile_extract_public'),
  payload: z.object({
    urls: z.array(z.string().url()).min(1).max(15),
    max_chars: z.number().int().min(500).max(20000).optional(),
  }),
})

export const researchSeedQueriesGenerateActionSchema = z.object({
  type: z.literal('research.seed_queries_generate'),
  payload: z.object({
    hat_id: idSchema,
  }),
})

export const researchEvidenceNormalizeActionSchema = z.object({
  type: z.literal('research.evidence_normalize'),
  payload: z.object({
    evidence_items: z.array(z.record(z.string(), z.any())).min(1).max(500),
  }),
})

export const researchSummarizeActionSchema = z.object({
  type: z.literal('research.summarize'),
  payload: z.object({
    hat_id: idSchema,
    normalized_evidence: z.array(z.record(z.string(), z.any())).min(1).max(500),
  }),
})

export const researchAgenticExpandActionSchema = z.object({
  type: z.literal('research.agentic_expand'),
  payload: z.object({
    hat_id: idSchema,
    seed_queries: z.array(z.string().trim().min(1)).min(1).max(100),
    max_queries: z.number().int().min(1).max(30).optional(),
  }),
})

export const researchMergeActionSchema = z.object({
  type: z.literal('research.merge'),
  payload: z.object({
    deterministic_result: z.record(z.string(), z.any()).default({}),
    agentic_result: z.record(z.string(), z.any()).default({}),
  }),
})

export const researchReportPersistActionSchema = z.object({
  type: z.literal('research.report_persist'),
  payload: z.object({
    hat_id: idSchema,
    report: z.record(z.string(), z.any()),
    evidence_items: z.array(z.record(z.string(), z.any())).max(1000).optional().default([]),
  }),
})

export const hatOnboardingResearchRunActionSchema = z.object({
  type: z.literal('hat.onboarding_research_run'),
  payload: z.object({
    hat_id: idSchema,
    max_web_results: z.number().int().min(1).max(20).optional(),
    max_pages: z.number().int().min(1).max(20).optional(),
    max_chars: z.number().int().min(500).max(20000).optional(),
  }),
})

export const hatOnboardingResearchStageActionSchema = z.object({
  type: z.literal('hat.onboarding_research_stage'),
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

export const hatOnboardingResearchPersistActionSchema = z.object({
  type: z.literal('hat.onboarding_research_persist'),
  payload: z.object({
    hat_id: idSchema,
  }),
})

export const agentGetResolvedPromptPreviewActionSchema = z.object({
  type: z.literal('agent.get_resolved_prompt_preview'),
  payload: z.object({
    agent_id: idSchema,
    hat_id: idSchema.nullable().optional(),
  }),
})

export const automationsCreateActionSchema = z.object({
  type: z.literal('automations.create'),
  payload: z.object({
    name: z.string().min(1),
    description: z.string().nullable().optional(),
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

export const automationsUpdateActionSchema = z.object({
  type: z.literal('automations.update'),
  payload: z.object({
    automation_id: idSchema,
    name: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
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

export const automationsSetEnabledActionSchema = z.object({
  type: z.literal('automations.set_enabled'),
  payload: z.object({
    automation_id: idSchema,
    is_enabled: z.boolean(),
  }),
})

export const automationsRunNowActionSchema = z.object({
  type: z.literal('automations.run_now'),
  payload: z.object({
    automation_id: idSchema,
    dry_run_override: z.boolean().optional(),
  }),
})

export const automationsImportActionSchema = z.object({
  type: z.literal('automations.import'),
  payload: z.object({
    payload: z.record(z.string(), z.any()),
    overwrite_automation_id: idSchema.optional().nullable(),
    enable_after_import: z.boolean().optional(),
  }),
})

export const agentsCreateActionSchema = z.object({
  type: z.literal('agents.create'),
  payload: z.object({
    name: z.string().min(1),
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

export const agentsUpdateActionSchema = z.object({
  type: z.literal('agents.update'),
  payload: z.object({
    agent_id: idSchema,
    prompt_fragment: z.string().optional().nullable(),
    name: z.string().min(1).optional(),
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

export const agentsArchiveActionSchema = z.object({
  type: z.literal('agents.archive'),
  payload: z.object({
    agent_id: idSchema,
  }),
})

export const workItemsCreateActionSchema = z.object({
  type: z.literal('work_items.create'),
  payload: z.object({
    project_id: idSchema,
    assigned_agent_id: idSchema,
    source_thread_id: idSchema.optional(),
    required_skills: z.array(z.string()).optional(),
    required_tools: z.array(z.string()).optional(),
  }),
})

export const workItemsStartActionSchema = z.object({
  type: z.literal('work_items.start'),
  payload: z.object({
    work_item_id: idSchema,
  }),
})

export const workItemsBlockActionSchema = z.object({
  type: z.literal('work_items.block'),
  payload: z.object({
    work_item_id: idSchema,
    reason: z.string().min(1),
  }),
})

export const workItemsCompleteActionSchema = z.object({
  type: z.literal('work_items.complete'),
  payload: z.object({
    work_item_id: idSchema,
    final_post_id: idSchema,
  }),
})

export const approvalsCreateActionSchema = z.object({
  type: z.literal('approvals.create'),
  payload: z.object({
    work_item_id: idSchema,
    requested_by_agent_id: idSchema,
    reason: z.string().min(1),
  }),
})

export const approvalsApproveActionSchema = z.object({
  type: z.literal('approvals.approve'),
  payload: z.object({
    approval_id: idSchema,
    approver_id: idSchema,
  }),
})

export const approvalsRejectActionSchema = z.object({
  type: z.literal('approvals.reject'),
  payload: z.object({
    approval_id: idSchema,
    approver_id: idSchema,
    reason: z.string().min(1),
  }),
})

export const capabilitySideEffectPreviewActionSchema = z.object({
  type: z.literal('capability.side_effect.preview'),
  payload: z.object({
    capability_id: idSchema,
    capability_version_id: idSchema,
    action_label: z.string().min(1),
    proposed_effect: z.string().min(1),
    target_refs: z.array(z.record(z.string(), z.any())).optional(),
    input: z.record(z.string(), z.any()).optional(),
    rollback_metadata: z.record(z.string(), z.any()).optional(),
    verification_metadata: z.record(z.string(), z.any()).optional(),
  }),
})

export const systemAskUserActionSchema = z.object({
  type: z.literal('system.ask_user'),
  payload: z.object({
    question: z.string().min(1),
    options: z.array(z.string().min(1)).optional(),
    timeout_ms: z
      .number()
      .int()
      .min(1000)
      .max(7 * 24 * 60 * 60 * 1000)
      .optional(),
  }),
})

export const coreActionSchema = z.discriminatedUnion('type', [
  emailDraftCreateActionSchema,
  chatMessageCreateActionSchema,
  chatMessageAttachRunActionSchema,
  taskCreateActionSchema,
  taskReviewActionSchema,
  noteCreateActionSchema,
  noteAppendContentActionSchema,
  calendarEventCreateActionSchema,
  calendarEventUpdateActionSchema,
  calendarEventCancelActionSchema,
  taskMoveStatusActionSchema,
  taskAssignActionSchema,
  taskUpdateActionSchema,
  boardCreateActionSchema,
  boardManifestApplyActionSchema,
  boardUpdateActionSchema,
  boardArchiveActionSchema,
  boardReplaceScopesActionSchema,
  boardMembershipExplicitSetActionSchema,
  boardMembershipExplicitClearActionSchema,
  boardViewPositionsReplaceActionSchema,
  boardItemsMoveActionSchema,
  boardStatusesWriteActionSchema,
  boardTaxonomyWriteActionSchema,
  boardEntityTypeCreateActionSchema,
  boardEntityTypeUpdateActionSchema,
  boardEntityTypeArchiveActionSchema,
  boardFieldCreateActionSchema,
  boardFieldUpdateActionSchema,
  boardFieldArchiveActionSchema,
  boardFieldOptionsReplaceActionSchema,
  boardRecordCreateActionSchema,
  boardRecordUpdateActionSchema,
  boardRecordArchiveActionSchema,
  boardRecordRestoreActionSchema,
  boardRecordAssetSetActionSchema,
  boardRecordCommentCreateActionSchema,
  boardValueSetActionSchema,
  boardMembershipValueSetActionSchema,
  boardRelationSetActionSchema,
  boardCellWriteActionSchema,
  taskDeleteActionSchema,
  tasksReadCurrentActionSchema,
  tasksProtocolReadCurrentActionSchema,
  tasksContextBundleReadActionSchema,
  tasksContextGapsReadActionSchema,
  tasksCloseReadinessReadActionSchema,
  taskSubtaskCreateActionSchema,
  taskSubtaskAssignActionSchema,
  taskSubtaskSetDueDateActionSchema,
  taskSubtaskStartActionSchema,
  taskSubtaskCompleteActionSchema,
  taskSubtaskReopenActionSchema,
  taskSubtaskBlockActionSchema,
  taskResultCreateActionSchema,
  taskResultUpdateActionSchema,
  taskResultFinalizeActionSchema,
  taskResultValidateActionSchema,
  taskCommentCreateActionSchema,
  taskInteractionAskHumanActionSchema,
  taskInteractionWaitForDependencyActionSchema,
  initiativeCreateActionSchema,
  initiativeUpdateActionSchema,
  initiativeArchiveActionSchema,
  initiativeRestoreActionSchema,
  initiativeCompleteActionSchema,
  initiativeAssignOwnerActionSchema,
  initiativeAssignLeadAgentActionSchema,
  initiativeTagsSetActionSchema,
  initiativeDependenciesSetActionSchema,
  initiativeStakeholdersSetActionSchema,
  initiativeStakeholderUpsertActionSchema,
  initiativeStakeholderRemoveActionSchema,
  initiativeGoalCreateActionSchema,
  initiativeGoalUpdateActionSchema,
  initiativeGoalArchiveActionSchema,
  initiativeGoalSetCurrentValueActionSchema,
  initiativeDeliverableCreateActionSchema,
  initiativeDeliverableUpdateActionSchema,
  initiativeDeliverableDeleteActionSchema,
  initiativeDeliverableReorderActionSchema,
  initiativeBundleReadActionSchema,
  projectReadCurrentActionSchema,
  companyReadCurrentActionSchema,
  companyCreateActionSchema,
  companyUpdateActionSchema,
  companyRestoreActionSchema,
  companySetupApplyFindingsActionSchema,
  contactReadCurrentActionSchema,
  tagCreateActionSchema,
  tagRenameActionSchema,
  tagDeleteActionSchema,
  strategyThemeCreateActionSchema,
  strategyThemeUpdateActionSchema,
  strategyThemeDeleteActionSchema,
  metricRegistryCreateActionSchema,
  metricRegistryUpdateActionSchema,
  metricRegistryDeleteActionSchema,
  proposalCreateActionSchema,
  proposalAcceptActionSchema,
  proposalRejectActionSchema,
  proposalExecuteActionSchema,
  toolBrokerControlledWriteExecuteActionSchema,
  proposalUpdateActionSchema,
  proposalCancelActionSchema,
  proposalFeedbackActionSchema,
  proposalDeleteActionSchema,
  tasksSearchActionSchema,
  timelineQueryActionSchema,
  calendarEntriesRecentActionSchema,
  workspaceLatestTasksAndMailsActionSchema,
  workspaceLatestEmailsAndSchedulesActionSchema,
  workspaceLatestBriefActionSchema,
  emailThreadQuickInfoActionSchema,
  emailThreadBodyExcerptActionSchema,
  emailThreadReadFullActionSchema,
  hatGetContextPackActionSchema,
  hatContextBundleReadActionSchema,
  hatEnrichProposeActionSchema,
  hatEnrichApplyActionSchema,
  hatGetInjectionBlockActionSchema,
  hatGetUnassignedInjectionBlockActionSchema,
  webSearchActionSchema,
  webPageExtractActionSchema,
  linkedInProfileExtractPublicActionSchema,
  researchSeedQueriesGenerateActionSchema,
  researchEvidenceNormalizeActionSchema,
  researchSummarizeActionSchema,
  researchAgenticExpandActionSchema,
  researchMergeActionSchema,
  researchReportPersistActionSchema,
  hatOnboardingResearchRunActionSchema,
  hatOnboardingResearchStageActionSchema,
  hatOnboardingResearchPersistActionSchema,
  agentGetResolvedPromptPreviewActionSchema,
  automationsCreateActionSchema,
  automationsUpdateActionSchema,
  automationsSetEnabledActionSchema,
  automationsRunNowActionSchema,
  automationsImportActionSchema,
  agentsCreateActionSchema,
  agentsUpdateActionSchema,
  agentsArchiveActionSchema,
  workItemsCreateActionSchema,
  workItemsStartActionSchema,
  workItemsBlockActionSchema,
  workItemsCompleteActionSchema,
  approvalsCreateActionSchema,
  approvalsApproveActionSchema,
  approvalsRejectActionSchema,
  capabilitySideEffectPreviewActionSchema,
  systemAskUserActionSchema,
])

export const actionPlanSchema = z.object({
  actions: z.array(coreActionSchema).min(1),
})

export type CoreAction = z.infer<typeof coreActionSchema>
export type CoreActionPlan = z.infer<typeof actionPlanSchema>
