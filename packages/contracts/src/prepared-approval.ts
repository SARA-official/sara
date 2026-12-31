import { z } from 'zod'

const ref = z.string().min(1)
const revision = z.string().regex(/^[a-f0-9]{64}$/)
export const preparedOperationDescriptions = {
  task_create: 'Create a task from cited evidence. Set after to its exact title.',
  task_due: 'Change the task deadline. Set after to an ISO timestamp with offset, or null to clear it.',
  task_start: 'Change the task start. Set after to an ISO timestamp with offset, or null to clear it.',
  task_priority: 'Change task priority. Set after to low, medium, high or urgent.',
  task_status: 'Move a task. Set after to backlog, todo, in_progress, review, done or cancelled.',
  task_title: 'Rename a task. Set after to the exact new title.',
  routine_enabled: 'Enable or pause an owned scheduled routine. Set after to the string true or false.',
  routine_delete: 'Move an owned routine with a pending deletion request to trash. Set after to null.',
  email_draft: 'Save an unsent draft to the cited event organizer or incoming message sender. Provide subject separately. Put the exact plain-text body in after. Never send.',
  calendar_hide: 'Hide in SARA only. Set after to occurrence, series or from. No remote, availability, RSVP or reminder change.',
  calendar_stop_reminders: 'Dismiss real pending SARA reminders only. Set after to occurrence, series or from. No provider change.',
  calendar_remove_copy: 'Remove an independent calendar copy. Set after to occurrence or series. No RSVP or cancellation.',
  calendar_decline: 'Explicitly decline an invitation once. Set after to occurrence or series, adding _notify to request a response message (required for Google and CalDAV). Never use as cleanup.',
  calendar_cancel: 'Cancel for all participants as organizer. Set after to occurrence or series.',
  calendar_move: 'Move one occurrence. Set after to the new ISO start/end interval, both with offset or both all-day dates.',
  calendar_end: 'End a managed series starting at the cited original slot, preserving earlier history. Set after to null.',
  calendar_silence: 'Disable only the acting account’s provider reminders (Google popups only, preserving email). Set after to occurrence or series. This does not remove a meeting.',
  calendar_remove: 'Remove an entire writable Google calendar series without guests, including history and exceptions. Set after to null and cite any retained series.',
} as const
export type PreparedOperationKind = keyof typeof preparedOperationDescriptions
export const preparedOperationKinds = Object.keys(preparedOperationDescriptions) as [PreparedOperationKind, ...PreparedOperationKind[]]
export const preparedOperationKindSchema = z.enum(preparedOperationKinds)


/** A proposal contains references only. The server resolves these against the published matter. */
const effectSchema = z.strictObject({
  id: ref, kind: preparedOperationKindSchema, subject: ref.nullable().optional(), target_ref: ref, after: z.string().nullable(), depends_on: z.array(ref),
  source_refs: z.array(ref).min(1), retained_refs: z.array(ref), reason: ref,
  reason_code: z.enum(['covered_duplicate', 'declined_replacement', 'clarify_slots']).optional(),
  before: z.string().nullable(), updated_at: z.string().nullable(),
})
export function validPreparedArguments(effect: {
  kind: PreparedOperationKind; after: string | null; subject?: string | null
}): boolean {
  const { kind, after, subject } = effect
  if (kind !== 'email_draft' && subject != null) return false
  switch (kind) {
    case 'task_start': case 'task_due': return after === null || z.string().datetime({ offset: true }).safeParse(after).success
    case 'task_priority': return ['low', 'medium', 'high', 'urgent'].includes(after ?? '')
    case 'task_status': return ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'].includes(after ?? '')
    case 'task_title': case 'task_create': return Boolean(after?.trim())
    case 'routine_enabled': return after === 'true' || after === 'false'
    case 'calendar_move': {
      const interval = after?.split('/')
      if (!interval || interval.length !== 2) return false
      const [start, end] = interval
      return (interval.every(value => z.string().datetime({ offset: true }).safeParse(value).success) ||
        interval.every(value => z.string().date().safeParse(value).success)) && Date.parse(start!) < Date.parse(end!)
    }
    case 'calendar_hide': case 'calendar_stop_reminders':
      return after === 'occurrence' || after === 'series' || after === 'from'
    case 'calendar_decline': return /^(occurrence|series)(_notify)?$/.test(after ?? '')
    case 'calendar_remove_copy': case 'calendar_cancel': case 'calendar_silence':
      return after === 'occurrence' || after === 'series'
    case 'calendar_end':
    case 'routine_delete': case 'calendar_remove': return after === null
    case 'email_draft': return Boolean(after?.trim() && subject?.trim() && !/[\r\n]/.test(subject))
  }
}
export const chatProposedEffectSchema = effectSchema.omit({ before: true, updated_at: true, reason_code: true }).refine(validPreparedArguments)
export const proposedEffectSchema = effectSchema.refine(validPreparedArguments)
export type ProposedEffect = z.infer<typeof proposedEffectSchema>

export const preparedApprovalDecisionSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('accept'), revision, effect_ids: z.array(ref).min(1) }),
  z.strictObject({ decision: z.literal('decline'), revision }),
])
export type PreparedApprovalDecision = z.infer<typeof preparedApprovalDecisionSchema>

const calendarSummarySchema = z.strictObject({
  title: z.string(), account: z.string(), calendar: z.string(), date: z.string(), timeZone: z.string().nullable(),
  recurrence: z.array(z.string()), exceptions: z.array(z.strictObject({
    original: z.string(), start: z.string().nullable(), end: z.string().nullable(),
  })),
})
export type CalendarSummary = z.infer<typeof calendarSummarySchema>

export const preparedApprovalSchema = z.strictObject({
  id: z.string().uuid(), kind: z.literal('prepared'), revision,
  source: z.strictObject({ run_id: z.string().uuid(), entry_ref: ref, entry_revision: revision }),
  state: z.enum(['pending', 'accepted', 'declined', 'withdrawn']),
  calendar_choices: z.strictObject({
    unavailable: z.array(z.strictObject({ kind: preparedOperationKindSchema, target_ref: ref, after: z.string().nullable() })),
  }).optional(),
  effects: z.array(effectSchema.extend({
    // A direct Chat calendar call can produce a server-bound edit without
    // introducing a second proposal language for the model or System C.
    kind: preparedOperationKindSchema.or(z.literal('calendar_edit')),
    name: ref, before: z.string().nullable(), consequences: z.array(ref), cost: ref,
    routine: z.strictObject({ cadence: z.strictObject({
      kind: z.enum(['hourly', 'daily', 'weekly', 'monthly_day', 'monthly_first_workday']),
      time: z.string().optional(), weekdays: z.array(z.number()).optional(), day: z.number().optional(),
    }), zone: z.string().nullable() }).optional(),
    draft: z.strictObject({ sender: ref, recipient: ref, subject: ref, body: ref }).optional(),
    decision: z.strictObject({
      provider: z.enum(['google', 'microsoft', 'caldav', 'sara']),
      scope: z.enum(['occurrence', 'series', 'from']),
      role: z.enum(['organizer', 'invitee', 'independent', 'local']), organizer: z.string().nullable(),
      participants: z.array(z.string()), notifications: z.enum(['none', 'organizer', 'guests', 'possible']),
      reminders: z.number().int().nonnegative(), original: ref, actual: ref, ends: ref,
      changes: z.array(z.strictObject({
        field: z.enum(['title', 'description', 'location', 'start_time', 'end_time', 'all_day']),
        before: z.string().nullable(), after: z.string().nullable(),
      })).optional(),
      sendResponse: z.boolean().optional(),
      inheritsDefaults: z.boolean().optional(), reminderMinutes: z.array(z.number()).optional(), response: z.string().optional(),
    }).optional(),
    conflicts: z.array(ref).optional(),
    removed_source: z.boolean().optional(),
    calendar: z.strictObject({ target: calendarSummarySchema, retained: z.array(calendarSummarySchema) }).optional(),
  })).min(1),
  result: z.strictObject({
    decision: z.enum(['accept', 'decline']),
    entries: z.array(z.strictObject({
      effect_id: ref,
      state: z.enum(['unattempted', 'verified', 'failed', 'uncertain', 'declined', 'running']),
      reason: z.string().nullable(),
      updated_at: z.string().optional(),
      target: z.strictObject({ kind: z.enum(['task', 'draft', 'routine']), id: z.string().uuid() }).optional(),
    })),
  }).nullable(),
  decided_by: z.string().uuid().nullable(),
  decided_at: z.string().datetime().nullable(),
})
export type PreparedApproval = z.infer<typeof preparedApprovalSchema>
