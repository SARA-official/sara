import { createHash } from 'node:crypto'

export type CalendarWriteToolName =
  | 'calendar_event_create'
  | 'calendar_event_update'
  | 'calendar_event_cancel'

export function calendarWriteIdempotencyKey(
  input: {
    userId?: string | null
    runtime?: { sessionId: string; runId: string; stepId?: string | null; toolCallId?: string | null }
  },
  toolName: CalendarWriteToolName
): string | null {
  const runtime = input.runtime
  const stepId = runtime?.stepId ?? runtime?.toolCallId ?? null
  if (!runtime?.sessionId || !runtime.runId || !stepId || !input.userId) return null
  return createHash('sha256')
    .update(
      JSON.stringify({
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepId,
        owner_user_id: input.userId,
        tool_name: toolName,
      })
    )
    .digest('hex')
}
