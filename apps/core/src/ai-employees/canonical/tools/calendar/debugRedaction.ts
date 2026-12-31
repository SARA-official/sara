export function redactCalendarEventForDebug(event: unknown): unknown {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return event
  }

  const source = event as Record<string, unknown>
  const redacted: Record<string, unknown> = { ...source }
  const countArray = (value: unknown): number => (Array.isArray(value) ? value.length : 0)
  const sanitizeSemanticMatches = (value: unknown): unknown[] => {
    if (!Array.isArray(value)) {
      return []
    }

    return value.map((match) => {
      if (!match || typeof match !== 'object' || Array.isArray(match)) {
        return { redacted: true }
      }
      const item = match as Record<string, unknown>
      const evidence =
        item.evidence && typeof item.evidence === 'object' && !Array.isArray(item.evidence)
          ? (item.evidence as Record<string, unknown>)
          : {}

      return {
        semantic_type: typeof item.semantic_type === 'string' ? item.semantic_type : 'unknown',
        confidence: typeof item.confidence === 'number' ? item.confidence : null,
        source_field: typeof evidence.source_field === 'string' ? evidence.source_field : null,
        redacted: true,
      }
    })
  }

  redacted.title = null
  redacted.title_redacted = true
  redacted.location = null
  redacted.location_redacted = true
  redacted.calendar_label = null
  redacted.calendar_label_redacted = true
  redacted.organizer = null
  redacted.organizer_redacted = true
  redacted.attendees = []
  redacted.attendee_details_redacted = true
  redacted.description_preview = null
  redacted.description_summary = null
  redacted.description_text = null
  redacted.description_redacted = true
  redacted.ai_summary = null
  redacted.ai_action_items = undefined
  redacted.meeting_url = null
  redacted.meeting_url_redacted = true

  redacted.inferred_person_count = countArray(source.inferred_persons)
  redacted.inferred_company_count = countArray(source.inferred_companies)
  redacted.inferred_topic_count = countArray(source.inferred_topics)
  redacted.inferred_persons = []
  redacted.inferred_companies = []
  redacted.inferred_topics = []
  redacted.inferred_entities_redacted = true

  const sanitizedSemanticMatches = sanitizeSemanticMatches(
    source.semantic_matches ?? source.semantic_interpretations
  )
  redacted.semantic_match_count = sanitizedSemanticMatches.length
  redacted.semantic_matches = sanitizedSemanticMatches
  redacted.semantic_interpretations = sanitizedSemanticMatches

  return redacted
}
