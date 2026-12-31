/** Shared by chat, task and presentation wake prompts. */
export const PRESENTATION_SLIDE_COUNT_RULE =
  'Requested slide counts mean CONTENT slides, excluding one opening title/cover. Pass the explicit requested_content_slide_count; thematic focus stays in focus, revision changes in instruction. Start without asking: explain N content slides plus one cover in your own user-language sentence. Objections use presentation_revise. Report content/title counts separately and every condensed/omitted topic; unknown coverage never means complete.'
