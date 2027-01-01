import { z } from 'zod'
import { preparedApprovalSchema, preparedOperationKindSchema, validPreparedArguments } from './prepared-approval'
import { START_CONTINUE_TITLE_KEYS } from './start-contract'

export const todayBriefSectionKeySchema = z.enum(['call', 'fix', 'prep', 'know', 'done'])
export type TodayBriefSectionKey = z.infer<typeof todayBriefSectionKeySchema>

export const todayBriefBasisKindSchema = z.enum(['confirmed', 'assumption', 'unchecked'])
export type TodayBriefBasisKind = z.infer<typeof todayBriefBasisKindSchema>

export const todayBriefChipToneSchema = z.enum(['you', 'prep', 'info', 'done'])
export type TodayBriefChipTone = z.infer<typeof todayBriefChipToneSchema>

export const todayBriefSourceKindSchema = z.enum([
  'email', 'event', 'task', 'company', 'file', 'note', 'web', 'chart', 'board', 'knowledge', 'receipt', 'person', 'initiative',
])
export type TodayBriefSourceKind = z.infer<typeof todayBriefSourceKindSchema>

export const todayBriefMarkSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('initials'), text: z.string(), name: z.string() }),
  z.object({ kind: z.literal('logo'), text: z.string(), name: z.string() }),
  z.object({ kind: z.literal('icon'), source: todayBriefSourceKindSchema, name: z.string() }),
])
export type TodayBriefMark = z.infer<typeof todayBriefMarkSchema>

export const todayBriefBarSchema = z.object({ label: z.string(), value: z.number(), text: z.string().optional() })
export type TodayBriefBar = z.infer<typeof todayBriefBarSchema>

export const todayBriefFigureSchema = z.object({ value: z.string(), label: z.string() })
export type TodayBriefFigure = z.infer<typeof todayBriefFigureSchema>

export const todayBriefConflictBarSchema = z.object({
  label: z.string(), start: z.number(), end: z.number(), row: z.union([z.literal(0), z.literal(1)]),
})
export type TodayBriefConflictBar = z.infer<typeof todayBriefConflictBarSchema>

export const todayBriefConflictSchema = z.object({
  id: z.string(), day: z.string(), overlapLabel: z.string(), from: z.number(), to: z.number(),
  overlap: z.tuple([z.number(), z.number()]), bars: z.array(todayBriefConflictBarSchema), choices: z.array(z.string()),
  date_iso:z.string().optional(),duration_minutes:z.number().nonnegative().optional(),
  choice_keys:z.tuple([z.literal('move_a'),z.literal('move_b'),z.literal('keep')]).optional(),
  events:z.array(z.object({ref:z.string(),event_id:z.string().optional(),start_at:z.string().nullable(),end_at:z.string().nullable(),
    start_date:z.string().nullable(),end_date:z.string().nullable(),all_day:z.boolean()})).optional(),
})
export type TodayBriefConflict = z.infer<typeof todayBriefConflictSchema>

export const todayBriefActionSchema = z.object({ label: z.string() })
export type TodayBriefAction = z.infer<typeof todayBriefActionSchema>

/** Producer-declared decision data; action_kind is not a dispatch grant or inferred vocabulary. */
export const todayDecisionOptionSchema=z.object({label:z.string().trim().min(1),action_kind:z.string().trim().min(1)}).strict()
export const todayDecisionOptionsSchema=z.array(todayDecisionOptionSchema).nullable()
export const todayItemKindSchema = z.enum(['decision', 'information', 'warning', 'task'])
export const todayDeadlineStatusSchema = z.enum(['missing', 'ambiguous'])
const todayDeadlineDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u)
const todaySubscriptionEvidenceRoleSchema = z.enum(['annual', 'opt_out', 'choice', 'cancellation', 'offer', 'replacement'])
export const todaySubscriptionStateSchema = z.object({
  status: z.enum(['open_choice', 'settled', 'incomplete']),
  annual: z.boolean(), opt_out: z.boolean(), evidence_roles: z.array(todaySubscriptionEvidenceRoleSchema),
  search_complete: z.boolean().optional(),
}).strict()
export type TodayDecisionOption=z.infer<typeof todayDecisionOptionSchema>

export const todayBriefSourceSchema = z.object({ kind: todayBriefSourceKindSchema, name: z.string(), meta: z.string(),ref:z.string().optional(),meta_text:z.string().optional(),meta_at:z.string().optional() })
export type TodayBriefSource = z.infer<typeof todayBriefSourceSchema>

export const todayFactCheckSchema=z.object({
  status:z.enum(['belegt','schwaecher_belegt','unbelegt','nicht_geprueft']),
  source_certainty:z.string().nullable(),claim_certainty:z.string().nullable(),
  quotes:z.array(z.object({quote:z.string(),source_name:z.string().nullable()})),
  checked_at:z.string().nullable(),server_assignment_not_evidenced:z.boolean(),
  statements:z.array(z.object({status:z.enum(['belegt','schwaecher_belegt','unbelegt','nicht_geprueft']),source_certainty:z.string().nullable(),claim_certainty:z.string().nullable(),checked_at:z.string().nullable(),server_assignment_not_evidenced:z.boolean()})).optional(),
})
export type TodayFactCheck=z.infer<typeof todayFactCheckSchema>

/** Identifies an existing question and the exact option displayed by Today. */
export const todayKeepAsIsSchema = z.object({
  question_key: z.string().regex(/^[a-f0-9]{64}$/),
  option_label: z.string().min(1),
  edition: z.object({
    run_id: z.string().uuid(), entry_ref: z.string().min(1), entry_revision: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict().optional(),
}).strict()
export type TodayKeepAsIs = z.infer<typeof todayKeepAsIsSchema>

const todayBriefItemRecordSchema = z.object({
  fact_check:todayFactCheckSchema.optional(),
  has_proposed_effects:z.literal(true).optional(),
  approval:preparedApprovalSchema.optional(), approval_unavailable:z.string().optional(),
  id: z.string(), ref: z.string().optional(), href: z.string().optional(), source_refs: z.array(z.string()).optional(),
  source_resolution:z.object({requested_count:z.number().int().nonnegative(),resolved_count:z.number().int().nonnegative(),unresolved_count:z.number().int().nonnegative(),unsupported_count:z.number().int().nonnegative()}).optional(),
  entry_kind:z.enum(['task_question','sara_info','mail','overlap']).optional(),overlap_state:z.enum(['pending','ready','stale','unavailable','empty']).optional(),
  section: todayBriefSectionKeySchema, mark: todayBriefMarkSchema, kicker: z.string().optional(),
  chip: z.object({ tone: todayBriefChipToneSchema, text: z.string() }).optional(), time: z.string().optional(),time_at:z.string().optional(),time_label:z.string().optional(), title: z.string(),
  /** Earliest available creation or placement instant. Null means no recorded evidence. */
  card_date_at:z.string().datetime({offset:true}).nullable().optional(),
  paragraphs: z.array(z.string()), points: z.array(z.string()).optional(), bars: z.array(todayBriefBarSchema).optional(),
  figures: z.array(todayBriefFigureSchema).optional(), conflicts: z.array(todayBriefConflictSchema).optional(),
  decision_question: z.string().nullable().optional(),
  decision_options:todayDecisionOptionsSchema.optional(),
  decision_primary_refs:z.array(z.string()).optional(),
  decision_notification_id:z.string().uuid().optional(),
  keep_as_is:todayKeepAsIsSchema.optional(),
  item_kinds:z.array(todayItemKindSchema).optional(),
  subscription_search_incomplete:z.literal(true).optional(),
  deadline_status:todayDeadlineStatusSchema.optional(),
  deadline_at:z.string().datetime({offset:true}).optional(),
  deadline_date:todayDeadlineDateSchema.optional(),
  deadline_time_zone:z.string().optional(),
  /** System C: why the entry is on the page, and the one action it expects (`action_text`); absent without a valid C layer. */
  why_shown:z.string().optional(),expected_text:z.string().optional(),
  entry_ref:z.string().optional(),editorial_run_id:z.string().uuid().optional(),entry_revision:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expected_action:z.enum(['decide','reply','pay','review','attend','follow_up','none']).optional(),action_text:z.string().nullable().optional(),
  urgency:z.enum(['time_critical','high','normal','low']).optional(),importance:z.enum(['high','normal','low']).optional(),editorial_built_at:z.string().datetime({offset:true}).optional(),
  proposal: z.string().optional(), gap: z.tuple([z.string(), z.string().optional()]).optional(),
  basis: z.object({ kind: todayBriefBasisKindSchema, source: z.string().optional() }), actions: z.array(todayBriefActionSchema),
  waiting_since:z.string().optional(),waiting_label:z.string().optional(),carry: z.string().optional(), sources: z.array(todayBriefSourceSchema),
})
export const todayBriefItemSchema=todayBriefItemRecordSchema.extend({source_mail_refs:z.array(z.string()).optional(),display_count:z.number().int().positive().optional(),source_entries:z.array(todayBriefItemRecordSchema).optional()})
export type TodayBriefItem = z.infer<typeof todayBriefItemSchema>

/** Stored calendar provenance; no provider credentials or inferred account identity. */
export const todayCalendarEventSourceSchema = z.object({
  provider:z.string().nullable(),account_id:z.string().nullable(),account_label:z.string().nullable(),
  account_email:z.string().nullable(),calendar_id:z.string().nullable(),calendar_name:z.string().nullable(),
  provider_calendar_id:z.string().nullable(),
})
export type TodayCalendarEventSource = z.infer<typeof todayCalendarEventSourceSchema>
/** Null means no matching own-address attendee; unknown means own response or context was not assessed. */
export const todayCalendarOwnResponseStatusSchema = z.enum(['accepted','tentative','needsAction','declined','unknown'])
export type TodayCalendarOwnResponseStatus = z.infer<typeof todayCalendarOwnResponseStatusSchema>

const occurrenceGroupSchema = z.object({
  anchor: z.string().uuid(), first: z.string().datetime(), last: z.string().datetime(), original: z.string().datetime(),
  step_ms: z.number().int().positive(), duration_ms: z.number().int().nonnegative(), count: z.number().int().positive(),
  through: z.string().datetime(),
})
export const todayBriefDayEventSchema = z.object({ occurrences: occurrenceGroupSchema.optional(), location:z.string().nullable().optional(),selected_source_ref:z.string().optional(),copy_selection_state:z.enum(['last_accepted','provider_modified_fallback','recent_decline','open']).optional(),copy_selection_details:z.object({acceptance_order_unknown:z.boolean(),provider_modified_at:z.string().datetime({offset:true}).nullable(),note:z.string().nullable()}).optional(),id: z.string(), label: z.string(), start: z.number(), end: z.number(), done: z.boolean().optional(),source:todayCalendarEventSourceSchema.optional(),own_response_status:todayCalendarOwnResponseStatusSchema.nullable().optional(),own_response_changed_at:z.string().datetime({offset:true}).nullable().optional(),start_min:z.number().optional(),end_min:z.number().optional(),all_day:z.boolean().optional(),source_refs:z.array(z.string()).optional(),end_at:z.string().optional(),end_date:z.string().optional(),display_count:z.number().int().positive().optional(),calendar_names:z.array(z.string()).optional(),source_variants:z.array(z.object({ref:z.string(),calendar_name:z.string().optional(),status:z.string().optional(),source:todayCalendarEventSourceSchema.optional(),own_response_status:todayCalendarOwnResponseStatusSchema.nullable().optional(),own_response_changed_at:z.string().datetime({offset:true}).nullable().optional()})).optional() })
export type TodayBriefDayEvent = z.infer<typeof todayBriefDayEventSchema>

export const todayBriefFreeSlotSchema = z.object({ start: z.number(), end: z.number(), title: z.string(), hint: z.string() })
export type TodayBriefFreeSlot = z.infer<typeof todayBriefFreeSlotSchema>

export const todayBriefNextDaySchema = z.object({ weekday: z.string(), date: z.string(), title: z.string(), overlap: z.boolean().optional(),date_iso:z.string().optional(),empty:z.boolean().optional(),title_key:z.literal('calendar.agenda.empty').optional(),event_refs:z.array(z.string()).optional(),events:z.array(todayBriefDayEventSchema).optional() })
export type TodayBriefNextDay = z.infer<typeof todayBriefNextDaySchema>

export const todayBriefDaySchema = z.object({
  hidden: z.object({ count:z.number().int().positive(), overlaps:z.number().int().nonnegative() }).optional(),
  coverage:z.object({from_day:z.string(),through_day:z.string(),time_zone:z.string(),requested_next_days:z.literal(7),available_next_days:z.number().int().min(0).max(7),complete_next_day_range:z.boolean()}).optional(),
  dateLabel: z.string(), now: z.number(), from: z.number(), to: z.number(), events: z.array(todayBriefDayEventSchema),
  freeSlot: todayBriefFreeSlotSchema.optional(), freeSlotAdvice: z.string().optional(),
  nextDays: z.array(todayBriefNextDaySchema), nextDaysNote: z.string().optional(),
})
export type TodayBriefDay = z.infer<typeof todayBriefDaySchema>

export const todayBriefResumeSchema = z.object({
  ref: z.string().optional(), href: z.string().optional(), title_key: z.enum(START_CONTINUE_TITLE_KEYS).optional(),
  resume_write: z.object({route:z.string(),entity_type:z.string().nullable(),entity_id:z.string().nullable(),timestamp:z.string().nullable()}).optional(),
  title: z.string(), summary: z.string(), prepared: z.string(), stamp: z.string(), relatedItemId: z.string().optional(),
})
export type TodayBriefResume = z.infer<typeof todayBriefResumeSchema>

export const todayBriefPrioritySchema = z.object({ id: z.string(), ref:z.string().optional(),href:z.string().optional(),title:z.string(),
  observed_at:z.string().optional(),valid_until:z.string().nullable().optional(),done:z.number().optional(),total:z.number().optional(),next:z.string().optional() })
export type TodayBriefPriority = z.infer<typeof todayBriefPrioritySchema>

export const todayBriefRecentSchema = z.object({ id: z.string(), ref:z.string().optional(), href:z.string().optional(), kind: todayBriefSourceKindSchema, title: z.string(), detail: z.string(), when: z.string() })
export type TodayBriefRecent = z.infer<typeof todayBriefRecentSchema>

const todayBriefTaskRecordSchema = z.object({
  id: z.string(), ref:z.string().optional(), href:z.string().optional(), due_at:z.string().nullable().optional(),
  created_at:z.string().nullable().optional(),updated_at:z.string().nullable().optional(),overdue:z.boolean().optional(),status:z.string().optional(),title: z.string(), meta: z.string(), tone: z.enum(['overdue', 'today', 'blocked', 'neutral']),
})
export const todayBriefTaskSchema=todayBriefTaskRecordSchema.extend({display_count:z.number().int().positive().optional(),source_refs:z.array(z.string()).optional(),source_variants:z.array(todayBriefTaskRecordSchema).optional()})
export type TodayBriefTask = z.infer<typeof todayBriefTaskSchema>

export const todayBriefLearnedSchema = z.object({
  metadata:z.object({record_type:z.string().nullable(),primary_entity_type:z.string().nullable(),primary_entity_id:z.string().nullable().optional(),language:z.string().nullable(),content_source:z.enum(['atomic','legacy'])}).optional(), id:z.string(),text:z.string(),source:z.string(),
  source_kind:z.literal('knowledge_entry').optional(),href:z.string().optional(),created_at:z.string().optional(),
  unit_id:z.string().optional(),source_ref:z.string().optional(),mail_source_refs:z.array(z.string()).optional() })
export type TodayBriefLearned = z.infer<typeof todayBriefLearnedSchema>

export const todayBriefWorkSchema = z.object({
  metadata:z.object({run_type:z.string(),requested_by_owner:z.boolean(),origin:z.enum(['chat_message','autonomy_tick','other']),subject_refs:z.array(z.string())}).optional(), id:z.string(),line:z.string(),since:z.string(),summary:z.string().optional(),
  agent_id:z.string().nullable().optional(),agent_label:z.string().optional(),
  status:z.enum(['running','paused','needs_input','completed','failed']).optional(),
  is_since_last_visit:z.boolean().optional(),run_started_at:z.string().nullable().optional(),updated_at:z.string().optional(),
  href:z.string().nullable().optional(),bucket:z.enum(['running','since_last_visit','earlier']).optional() })
export type TodayBriefWork = z.infer<typeof todayBriefWorkSchema>

export const todayDoneItemSchema=z.object({
  ref:z.string(),title:z.string(),href:z.string().nullable(),tool:z.string().nullable(),at:z.string(),
  source:z.enum(['background','completed','result.ready']),object_ref:z.string().optional(),source_refs:z.array(z.string()),
  result:z.object({status:z.string(),evidence_ref:z.string(),text:z.string().optional()}),
})
export type TodayDoneItem=z.infer<typeof todayDoneItemSchema>
export const todayBackgroundHistoryItemSchema=z.object({
  ref:z.string(),kind:z.enum(['info','knowledge']),title:z.string().nullable(),title_is_fallback:z.boolean().optional(),href:z.string().nullable(),at:z.string(),
  tool:z.string().nullable(),source_refs:z.array(z.string()),statement:z.string().optional(),is_since_last_visit:z.boolean(),
})
export type TodayBackgroundHistoryItem=z.infer<typeof todayBackgroundHistoryItemSchema>

export const todayBriefEveningRowSchema = z.object({ text: z.string(), meta: z.string().optional(),ref:z.string().optional(),href:z.string().nullable().optional(),at:z.string().optional() })
export type TodayBriefEveningRow = z.infer<typeof todayBriefEveningRowSchema>

export const todayBriefEveningSchema = z.object({
  summary: z.string(), done_count:z.number().int().nonnegative().optional(),groups: z.array(z.object({ label: z.string(), rows: z.array(todayBriefEveningRowSchema) })),
  tomorrow: z.array(z.string()),
})
export type TodayBriefEvening = z.infer<typeof todayBriefEveningSchema>

export const todayBriefHintSchema = z.object({
  ref: z.string(), type: z.enum(['holiday','overlap','mail','calendar_change']), sentence: z.string(),
  source_refs: z.array(z.string()), link_ref: z.string().optional(),
  overlap_state:z.enum(['pending','ready','stale','unavailable','empty']).optional(),conflicts:z.array(todayBriefConflictSchema).optional(),
})
export type TodayBriefHint = z.infer<typeof todayBriefHintSchema>
export const todayIntegrationIssueSchema = z.object({
  id: z.string(), account_id: z.string().nullable(), provider: z.string().nullable(),
  account_email: z.string().nullable(), error_class: z.string().nullable(), href: z.string().nullable(),
  read_at: z.string().nullable(), created_at: z.string(),
})
export type TodayIntegrationIssue = z.infer<typeof todayIntegrationIssueSchema>

export const todayCountsSchema=z.object({call:z.number().int().nonnegative(),fix:z.number().int().nonnegative(),prep:z.number().int().nonnegative(),know:z.number().int().nonnegative(),done:z.number().int().nonnegative(),work:z.number().int().nonnegative(),tasks_open:z.number().int().nonnegative()})
export const todaySourceCountsSchema=z.object({
  result_ready:z.object({as_of:z.string(),receipt_count:z.number().int().nonnegative(),source_withheld_count:z.number().int().nonnegative()}).optional(),
  background_done:z.object({as_of:z.string().nullable(),visible_count:z.number().int().nonnegative(),withheld_count:z.number().int().nonnegative().optional(),history_count:z.number().int().nonnegative(),total_count:z.number().int().nonnegative().optional(),remaining_count:z.number().int().nonnegative().optional(),href:z.string().optional()}).optional(),
  workforce:z.object({as_of:z.string().nullable(),returned_count:z.number().int().nonnegative(),admitted_count:z.number().int().nonnegative(),excluded_count:z.number().int().nonnegative(),earlier_count:z.number().int().nonnegative().optional(),provenance_unknown_count:z.number().int().nonnegative()}).optional(),
  learnings:z.object({as_of:z.string().nullable(),returned_count:z.number().int().nonnegative(),admitted_count:z.number().int().nonnegative(),excluded_task_digest_count:z.number().int().nonnegative(),excluded_legacy_count:z.number().int().nonnegative().optional(),excluded_digest_count:z.number().int().nonnegative().optional(),excluded_not_current_count:z.number().int().nonnegative().optional(),language_unknown_count:z.number().int().nonnegative()}).optional(),
  sara_info:z.object({as_of:z.string(),open_count:z.number().int().nonnegative(),admitted_count:z.number().int().nonnegative(),test_count:z.number().int().nonnegative(),system_count:z.number().int().nonnegative(),withheld_count:z.number().int().nonnegative()}).optional(),
  mail_waiting:z.object({as_of:z.string().nullable(),scope:z.literal('selected_important_mail'),verified_required_count:z.number().int().nonnegative(),unassessed_count:z.number().int().nonnegative()}).optional(),
  page:z.object({as_of:z.string().datetime({offset:true}),counts:todayCountsSchema}),
  bell:z.object({as_of:z.string().datetime({offset:true}),unread_count:z.number().int().nonnegative(),new_count:z.number().int().nonnegative(),test_count:z.number().int().nonnegative(),active_issue_count:z.number().int().nonnegative(),toast_pending_count:z.number().int().nonnegative()}),
  attention:z.object({as_of:z.string().datetime({offset:true}),total_count:z.number().int().nonnegative(),ordinary_count:z.number().int().nonnegative(),test_count:z.number().int().nonnegative(),task_question_count:z.number().int().nonnegative()}),
})
export const todayTestItemSchema=z.object({section:z.string(),test_marker_reason:z.string().optional(),display_count:z.number().int().positive().optional(),ref:z.string().optional(),title:z.string().optional(),text:z.string().optional(),display_text:z.string().optional(),source_refs:z.array(z.string()),href:z.string().optional(),source_type:z.enum(['sara.info','task_question']).optional(),overlap_state:z.enum(['pending','ready','stale','unavailable','empty']).optional(),conflicts:z.array(todayBriefConflictSchema).optional(),start_at:z.string().optional(),end_at:z.string().optional(),is_all_day:z.boolean().optional()})

export const todayAbsenceEntrySchema=z.object({occurrences:occurrenceGroupSchema.optional(),ref:z.string(),section:z.string(),title:z.string(),at:z.string().nullable(),href:z.string().nullable(),source_refs:z.array(z.string()),deadline_at:z.string().optional(),deadline_expired:z.boolean().optional(),deadline_label:z.string().optional(),group_basis:z.literal('deadline').optional()})
export type TodayAbsenceEntry=z.infer<typeof todayAbsenceEntrySchema>
export const todayAbsenceSchema=z.object({last_visit_at:z.string().nullable(),days_since:z.number().int().nonnegative().nullable(),show:z.boolean(),complete:z.boolean(),limitations:z.array(z.string()),entry_count:z.number().int().nonnegative(),since_count:z.number().int().nonnegative(),
  days:z.array(z.object({day:z.string(),counts:z.record(z.string(),z.number().int().nonnegative()),top_refs:z.array(z.object({section:z.string(),ref:z.string()})),entries:z.array(todayAbsenceEntrySchema)})),other_entries:z.array(todayAbsenceEntrySchema)})
export type TodayAbsence=z.infer<typeof todayAbsenceSchema>

/** N10 exact-object fallback; S-36 will supply the business-matter merge key. */
export const todayPreparedRevisionSchema=z.object({
  ref:z.string(),artifact_ref:z.string(),revision_ref:z.string(),revision_number:z.string(),title:z.string(),summary:z.string().optional(),
  at:z.string(),revision_created_at:z.string(),href:z.string(),source:z.literal('background'),source_refs:z.array(z.string()),
})
export const todayPreparedItemSchema=todayPreparedRevisionSchema.extend({
  key:z.string(),key_kind:z.literal('artifact_instance.public_id'),matter_unknown:z.literal(true),older:z.array(todayPreparedRevisionSchema),
})
export type TodayPreparedItem=z.infer<typeof todayPreparedItemSchema>

export const todayBriefPageSchema = z.object({
  prepared:z.array(todayPreparedItemSchema).optional(),absence:todayAbsenceSchema.optional(),counts:todayCountsSchema.optional(),
  greeting: z.object({ name: z.string(), part: z.enum(['morning', 'afternoon', 'evening']) }),
  /** System C greeting line with the owner name; legacy editions may still contain the full unsplit greeting. */
  editorial_greeting: z.string().optional(),
  /** Original run time when a valid greeting is reused within the same Vienna day. */
  editorial_greeting_reused_at: z.string().datetime({offset:true}).optional(),
  /** Separate C introduction; absent in legacy editions. Never derive this by cutting the greeting. */
  editorial_intro: z.string().optional(),
  withdrawn_sources: z.array(z.enum(['deleted', 'access', 'unavailable'])).optional(),
  summary: z.array(z.string()), day: todayBriefDaySchema, items: z.array(todayBriefItemSchema),
  atHand: z.object({ resume: todayBriefResumeSchema, recent: z.array(todayBriefRecentSchema),
    tasks: z.object({ total: z.number(), items: z.array(todayBriefTaskSchema) }), priorities: z.array(todayBriefPrioritySchema),
    priorities_context:z.object({current_count:z.number(),last_expired:z.object({title:z.string(),valid_until:z.string(),ref:z.string()}).nullable(),href:z.string()}).optional() }),
  done:z.array(todayDoneItemSchema).optional(),background_history:z.array(todayBackgroundHistoryItemSchema).optional(),
  learned: z.array(todayBriefLearnedSchema), work: z.array(todayBriefWorkSchema), work_since_last_visit_count:z.number().int().nonnegative().optional(), work_visit_context:z.object({last_visit_at:z.string().datetime({offset:true}).nullable(),legacy_count:z.number().int().nonnegative().optional()}).optional(), evening: todayBriefEveningSchema,
  visiblePerSection: z.number(),
  hints: z.array(todayBriefHintSchema).optional(),
  hint_types: z.object({holiday:z.boolean(),overlap:z.boolean(),mail:z.boolean(),calendar_change:z.boolean()}).optional(),
  integration_issues: z.array(todayIntegrationIssueSchema).optional(),
})
export type TodayBriefPage = z.infer<typeof todayBriefPageSchema>

export const TODAY_BRIEF_SECTION_ORDER = ['call', 'fix', 'prep', 'know', 'done'] as const satisfies readonly TodayBriefSectionKey[]

export const todayReadStateSchema = z.enum(['pending', 'ready', 'stale', 'unavailable'])
const isoTimestampSchema = z.string().datetime({ offset: true }).nullable()
export const todayReadPartSchema = z.object({
  as_of: isoTimestampSchema,
  state: todayReadStateSchema,
  stale_since: isoTimestampSchema,
  limitations:z.array(z.string()).optional(),
})
export const TODAY_DEFERRED_PARTS = ['absence','recent','items','prepared','test_items','learned','work','background_history','done'] as const
export const todayDeferredPartSchema = z.enum(TODAY_DEFERRED_PARTS)
export type TodayDeferredPart = z.infer<typeof todayDeferredPartSchema>
export const todayDeferredSchema = z.object({snapshot:z.string(),parts:z.record(z.string(),z.object({
  path:z.string(),href:z.string(),item_count:z.number().int().nonnegative().nullable(),initial_count:z.number().int().nonnegative(),
}))})

export const todayDeferredResponseSchema = z.object({
  part:todayDeferredPartSchema,path:z.string(),snapshot:z.string(),value:z.unknown(),
  as_of:isoTimestampSchema,state:todayReadStateSchema,source_reads:z.literal(0),
})
export type TodayDeferredResponse = z.infer<typeof todayDeferredResponseSchema>

/** Run metadata for Processes; snapshots/handle maps stay in tenant-scoped Core storage. */
export const todayEditorialRunSchema = z.object({
  id: z.string(), input_hash: z.string(), started_at: z.string().datetime({offset:true}),
  finished_at: z.string().datetime({offset:true}).nullable(),
  state: z.enum(['running', 'ok', 'unchanged', 'skipped_empty', 'deferred', 'deferred_load', 'failed']),
  trigger: z.enum(['dirty', 'open', 'schedule', 'on_demand']),
  lease_renewed_at: z.string().datetime({offset:true}).optional(),
  phase_ms: z.record(z.string(), z.number().nonnegative()).optional(),
  model: z.string().nullable(), thinking: z.string().nullable(), duration_ms: z.number().nonnegative(),
  input_counts: z.record(z.string(), z.number().int().nonnegative()),
  /** Per kind: how many stored sources existed before any cap, and each announced cap/cut with its criterion (no silent truncation). */
  input_available_counts: z.record(z.string(), z.number().int().nonnegative()).optional(),
  input_caps: z.array(z.object({kind: z.string(), included: z.number().int().nonnegative(), available: z.number().int().nonnegative(), criterion: z.string()})).optional(),
  estimated_tokens: z.number().int().nonnegative().optional(),
  output_counts: z.record(z.string(), z.number().int().nonnegative()),
  tokens: z.object({input: z.number().int().nonnegative().nullable(), output: z.number().int().nonnegative().nullable(), cache: z.number().int().nonnegative().nullable(), fresh: z.number().int().nonnegative().nullable(), total:z.number().int().nonnegative().nullable().optional()}),
  model_requested:z.boolean().optional(),
  source_dirty_version: z.string().nullable().optional(),
  /** Load sample and retry deadline for a scheduled run deferred by host capacity. */
  load_1m: z.number().nonnegative().optional(),
  load_deferred_since: z.string().datetime({offset:true}).optional(),
  cost_usd: z.number().nonnegative().nullable(),
  discarded_refs: z.number().int().nonnegative(), discarded_matters: z.number().int().nonnegative(),
  guards: z.array(z.object({gate: z.string(), reason: z.string(), matter_key: z.string().optional(), handle: z.number().int().optional(), reasons: z.array(z.string()).optional(), rejected_text: z.string().optional(), rejected_intro: z.string().optional()})),
  /** Read-time earliest automatic eligibility from the current owner schedule, not a retry promise. */
  next_due_at:z.string().datetime({offset:true}).nullable().optional(),
  limitations: z.array(z.string()), backoff_until: z.string().datetime({offset:true}).nullable(),
}).strict()
export type TodayEditorialRun = z.infer<typeof todayEditorialRunSchema>

export const todayResponseSchema = z.object({
  page: todayBriefPageSchema,
  as_of: isoTimestampSchema,
  state: todayReadStateSchema,
  stale_since: isoTimestampSchema,
  parts: z.record(z.string(), todayReadPartSchema),
  source_reads: z.literal(0),
  /** The page is being rebuilt right now; `as_of` is the oldest part of what it still shows. */
  refreshing: z.object({ as_of: isoTimestampSchema }).optional(),
  deferred: todayDeferredSchema.optional(),
  pagination: z.object({edition:isoTimestampSchema,totals:z.record(z.string(),z.number().int().nonnegative()),omitted:z.array(z.string()),item_ids:z.array(z.string()),full_href:z.string()}).optional(),
  editorial_run:todayEditorialRunSchema.optional(),
  editorial_status: z.enum(['available', 'no_model', 'preparing', 'unknown']).optional(),
  source_counts:todaySourceCountsSchema.optional(),count_notes:z.record(z.string(),z.object({reason:z.literal('different_populations'),differs_in_saved_snapshot:z.boolean(),text:z.string()})).optional(),
  test_count:z.number().int().nonnegative().optional(),test_counts:z.record(z.string(),z.number().int().nonnegative()).optional(),
  test_items:z.array(todayTestItemSchema).optional(),locale:z.enum(['de','en']).optional(),time_zone:z.string().optional(),
})
export type TodayResponse = z.infer<typeof todayResponseSchema>

/** System C v6 carrier. Semantic/citation checks belong to Core, never Zod effects. */
export const todayEditorialSectionSchema = z.enum(['decision', 'important', 'good_to_know', 'prepared', 'communication', 'calendar', 'tasks'])
export type TodayEditorialSection = z.infer<typeof todayEditorialSectionSchema>
export const todayEditorialExpectedActionSchema = z.enum(['decide', 'reply', 'pay', 'review', 'attend', 'follow_up', 'none'])
export const todayEditorialOptionSchema = z.object({
  // Producer-declared vocabulary (see todayDecisionOptionSchema), e.g. task_create, dismiss, lead_confirm: a closed list here rejected the whole edition.
  // Core guard G9 still requires an exact copy of the cited sources' stored options, so nothing invented reaches the owner.
  label: z.string().min(1), action_kind: z.string().min(1),
}).strict()
export const todayEditorialHistoryReasonSchema = z.enum(['done', 'past', 'not_mine', 'parked', 'covered', 'internal', 'no_action', 'unclear'])
const todayEditorialHandleSchema = z.number().int().positive()
export const todayEditorialEffectsSchema = z.array(z.strictObject({
  id: z.string().min(1), kind: preparedOperationKindSchema,
  target: todayEditorialHandleSchema, retained: z.array(todayEditorialHandleSchema),
  after: z.string().nullable(), subject: z.string().trim().min(1).nullable().optional(),
  depends_on: z.array(z.string().min(1)), reason: z.string().trim().min(1),
}).refine(validPreparedArguments))
export const todayEditorialMatterSchema = z.object({
  effects: todayEditorialEffectsSchema.optional(),
  matter_key: z.string().min(1), section: todayEditorialSectionSchema,
  title: z.string().min(1).max(70), summary: z.string(),
  why_shown: z.string(), expected_action: todayEditorialExpectedActionSchema, action_text: z.string().nullable(),
  deadline: z.string().nullable(), urgency: z.enum(['time_critical', 'high', 'normal', 'low']),
  importance: z.enum(['high', 'normal', 'low']), source_refs: z.array(todayEditorialHandleSchema),
  // The model cites handles only; catalogue titles and links are resolved by Core.
  items: z.array(z.object({source_ref: todayEditorialHandleSchema, role: z.string().nullable()}).strict()),
  options: z.array(todayEditorialOptionSchema),
  // Proposal handles are packet-local; only Core derives the stored subjects, types and deadline.
  primary_source: todayEditorialHandleSchema.optional(),
  context_sources: z.array(todayEditorialHandleSchema).optional(),
  deadline_evidence: z.object({ source_ref: todayEditorialHandleSchema, quote: z.string().min(1),
    date: todayDeadlineDateSchema, time_zone: z.string().optional() }).strict().nullable().optional(),
  deadline_uncertain: todayDeadlineStatusSchema.nullable().optional(),
  subscription_evidence: z.array(z.object({ source_ref: todayEditorialHandleSchema,
    role: todaySubscriptionEvidenceRoleSchema, quote: z.string().min(1) }).strict()).optional(),
  item_kinds: z.array(todayItemKindSchema).optional(),
  primary_subject_keys: z.array(z.string().min(1)).optional(),
  subscription_state: todaySubscriptionStateSchema.optional(),
  deadline_at: z.string().datetime({offset:true}).nullable().optional(),
  deadline_date: todayDeadlineDateSchema.optional(),
  deadline_time_zone: z.string().optional(),
  deadline_status: todayDeadlineStatusSchema.optional(),
}).strict()
export type TodayEditorialMatter = z.infer<typeof todayEditorialMatterSchema>
export const todayEditorialSchema = z.object({
  greeting: z.object({text: z.string(), intro: z.string().optional(), source_refs: z.array(todayEditorialHandleSchema)}).strict(),
  calendar_judgments: z.array(z.object({event_sources: z.array(todayEditorialHandleSchema).min(2), is_personal_conflict: z.boolean().nullable()}).strict()),
  matters: z.array(todayEditorialMatterSchema),
  history: z.array(z.object({source_refs: z.array(todayEditorialHandleSchema), reason_code: todayEditorialHistoryReasonSchema}).strict()),
}).strict()
export type TodayEditorial = z.infer<typeof todayEditorialSchema>
/** Human feedback uses the existing decision-feedback HTTP door, never a chat tool. */
export const todayEditorialFeedbackVerdictSchema = z.enum(['wichtiger', 'unwichtiger', 'falsch_eingeordnet'])
const todayEditorialFeedbackTargetSchema = z.object({
  kind: z.literal('today'), target_id: z.string().uuid(), request_id: z.string().uuid(),
  entry_ref: z.string().min(1), origin: z.literal('today.system_c'), text: z.string().optional(),
})
export const todayEditorialFeedbackRequestSchema = z.union([
  todayEditorialFeedbackTargetSchema.extend({verdict: todayEditorialFeedbackVerdictSchema}).strict(),
  todayEditorialFeedbackTargetSchema.extend({action:z.literal('reopen'),entry_revision:z.string().regex(/^[a-f0-9]{64}$/).optional(),undo_of:z.string().uuid().optional()}).strict(),
  todayEditorialFeedbackTargetSchema.extend({action:z.literal('hide'),entry_revision:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict(),
  todayEditorialFeedbackTargetSchema.extend({action:z.literal('done'),entry_revision:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict(),
  todayEditorialFeedbackTargetSchema.extend({action:z.literal('defer'),defer_until:z.string().datetime({offset:true}),entry_revision:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict(),
])
export type TodayEditorialFeedbackRequest = z.infer<typeof todayEditorialFeedbackRequestSchema>
export const todayEditorialFeedbackSchema = z.object({
  handle: z.number().int().positive(), verdict: todayEditorialFeedbackVerdictSchema,
  comment: z.string().optional(),
}).strict()
export type TodayEditorialFeedback = z.infer<typeof todayEditorialFeedbackSchema>
