import { decodeHtmlEntities } from '../../../../utils/decodeHtmlEntities'

/**
 * Plain-text fields that are directly visible to users after a canonical agent write.
 * Keep this allowlist tied to the exposed tool schemas: IDs, addresses, URLs, bodies, JSON,
 * and similarly named fields on read tools must not be decoded.
 */
const PLAIN_TEXT_FIELDS_BY_WRITE_TOOL: Readonly<Record<string, readonly string[]>> = {
  task_create: ['title', 'description'],
  task_subtask_create: ['title'],
  task_subtask_update: ['title'],
  task_result_create: ['title'],
  task_result_update: ['title'],
  artifact_create: ['title'],
  audio_presentation_create: ['title', 'focus'],
  presentation_create: ['title', 'focus'],
  initiative_create: ['name'],
  board_create: ['name', 'description'],
  board_field_create: ['name', 'description'],
  board_field_update: ['name', 'description'],
  note_create: ['title'],
  employee_hidden_work_create: ['title', 'description'],
  calendar_event_create: ['title', 'description'],
  calendar_event_update: ['title', 'description'],
  evidence_report_create: ['title'],
  crm_contact_create: ['first_name', 'last_name'],
  crm_contact_update: ['first_name', 'last_name'],
  company_create: ['name'],
  company_update: ['name'],
}

const CALENDAR_EVENT_WRITE_TOOLS = new Set(['calendar_event_create', 'calendar_event_update'])

function normalizePlainText(value: string): string {
  return decodeHtmlEntities(value)
}

/**
 * Decodes only schema-verified user-visible text fields of canonical write tools.
 * This is a one-pass, non-mutating structural normalization; it never walks arbitrary JSON.
 */
export function normalizeCanonicalWriteToolInput(
  toolName: string,
  payload: Record<string, unknown>
): Record<string, unknown> {
  const fields = PLAIN_TEXT_FIELDS_BY_WRITE_TOOL[toolName]
  let normalized = payload
  const copy = (): Record<string, unknown> => {
    if (normalized === payload) normalized = { ...payload }
    return normalized
  }

  for (const field of fields ?? []) {
    const value = payload[field]
    if (typeof value !== 'string') continue

    const decoded = normalizePlainText(value)
    if (decoded !== value) copy()[field] = decoded
  }

  if (CALENDAR_EVENT_WRITE_TOOLS.has(toolName) && Array.isArray(payload.attendees)) {
    let normalizedAttendees: unknown[] | null = null
    for (const [index, attendee] of payload.attendees.entries()) {
      if (!attendee || typeof attendee !== 'object' || Array.isArray(attendee)) continue

      const attendeeRecord = attendee as Record<string, unknown>
      const name = attendeeRecord.name
      if (typeof name !== 'string') continue

      const decodedName = normalizePlainText(name)
      if (decodedName === name) continue

      normalizedAttendees ??= payload.attendees.slice()
      normalizedAttendees[index] = { ...attendeeRecord, name: decodedName }
    }

    if (normalizedAttendees) copy().attendees = normalizedAttendees
  }

  return normalized
}
