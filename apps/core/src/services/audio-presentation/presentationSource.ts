import type { AudioPresentationTranscript } from './AudioPresentationService'
import { PRESENTATION_MAX_SLIDES, type PresentationSpec } from '../../artifacts/render/presentationSpec'

export type PresentationSourceKind = 'audio' | 'text' | 'document'

export type PresentationSourceRequest =
  | { kind: 'audio' | 'document' | 'asset'; asset_id: string }
  | { kind: 'text'; text: string; name?: string | null }

export type PresentationSourceState =
  | { kind: 'audio'; asset_id: string }
  | { kind: 'document'; asset_id: string; asset_version_id: string }
  | { kind: 'text'; text: string; name: string }

export const PRESENTATION_SOURCE_NAME_MAX_CHARS = 80
export const DOCUMENT_TEXT_NOT_COMPLETE_DE =
  'Die Datei enthält keinen vollständigen gespeicherten Text; daraus kann keine Präsentation erstellt werden.'
export const SOURCE_NOT_A_DOCUMENT_DE =
  'Diese Datei ist eine Aufnahme und kein Dokument; starte die Präsentation aus der Aufnahme selbst.'

/**
 * Decided 2026-10-12: a requested number of slides never counts the title (cover) slide.
 * The optional structured count binds creation and revision; the renderer's total bound stays 60.
 */
export const PRESENTATION_SLIDE_COUNT_DEFINITION =
  'A requested number of slides means CONTENT slides and never counts the title (cover) slide.'
export const PRESENTATION_SLIDE_COUNT_CREATE_RULE =
  `${PRESENTATION_SLIDE_COUNT_DEFINITION} Pass an explicit requested number in \`requested_content_slide_count\`; keep the person's thematic focus in \`focus\`. Do not block on a question: when starting, tell the person, in the language of the conversation, that the cover (title) slide is not counted and that the result will be N content slides plus the cover slide, with the requested number as N. An objection is a presentation_revise. When you report a result, state content slides and title slide separately and disclose every condensed topic; never claim full coverage when content was condensed or coverage is unknown.`
export const PRESENTATION_SLIDE_COUNT_REVISE_RULE =
  `${PRESENTATION_SLIDE_COUNT_DEFINITION} Pass an explicit requested number in \`requested_content_slide_count\`, alongside the requested change in \`instruction\`. Assume the cover does not count and tell the person, in the language of the conversation, that the cover (title) slide is not counted and that the result will be N content slides plus the cover slide, with the requested number as N; do not block on a question. When you report a result, state content slides and title slide separately and disclose every condensed topic.`
export const PRESENTATION_MAX_CONTENT_SLIDES = PRESENTATION_MAX_SLIDES - 1

/** Only the opening title slide is the cover; later title-layout slides still carry content. */
export function presentationSlideCounts(spec: PresentationSpec): {
  actual_slide_count: number
  actual_content_slide_count: number
  title_slide_count: number
} {
  const titleSlides = spec.slides[0]?.layout === 'title' ? 1 : 0
  return {
    actual_slide_count: spec.slides.length,
    actual_content_slide_count: spec.slides.length - titleSlides,
    title_slide_count: titleSlides,
  }
}

export function presentationContentCountProblem(spec: PresentationSpec, count: number): string | null {
  const measured = presentationSlideCounts(spec)
  return measured.title_slide_count !== 1 || measured.actual_content_slide_count !== count
    ? `Exactly ${count} CONTENT slides plus one opening title slide are required (${count + 1} slides total); received ${measured.actual_content_slide_count} content slides and ${measured.title_slide_count} opening title slides. Keep the requested count and shorten or rebalance wording within it.`
    : null
}

export function presentationContentCountInstruction(count: number): string {
  return `Build exactly ${count} CONTENT slides plus one opening title slide (${count + 1} slides total). The opening slide must use layout "title". Never add slides beyond this count. Use the measured capacity to shorten wording and rebalance content within these slides first, preserving source citations and factual figures, names, dates and owners. If the content cannot all be carried, keep the count and explicitly identify every condensed or omitted topic in a top-level "condensed_content" array of readable strings in the user's language; use [] when nothing was condensed. This is result metadata for Chat only, never slide content or speaker notes. Never claim that condensed content is complete.`
}

export function presentationCountAssumption(count: number): string {
  return `Say in the person's language: the cover (title) slide is not counted; the result is ${count} content slides plus the cover slide.`
}

/** Required metadata on bounded decks; an absent disclosure is unknown, never an empty list. */
export function readPresentationCondensedContent(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error('condensed_content must be an array naming every condensed or omitted topic; use [] only when nothing was condensed.')
  }
  return value.map((item) => (item as string).trim())
}
/** A failed job is terminal; the service accepts a new start for the same source. */
export const PRESENTATION_RETRY_AFTER_FAILURE_RULE =
  'If an earlier presentation job in this conversation FAILED and the person asks again, call the tool again with the same source; a failed job is never a reason to refuse or to claim the presentation is already done.'

export const COMPLETE_ASSET_TEXT_COVERAGE = ['complete_for_request', 'complete'] as const

export function sourceKindOf(mime: string | null | undefined): 'audio' | 'document' {
  return (mime ?? '').trim().toLowerCase().startsWith('audio/') ? 'audio' : 'document'
}

export function textSourceName(text: string): string {
  const firstLine = text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find(Boolean)
  if (!firstLine) return 'Eingefügter Text'
  return firstLine.length > PRESENTATION_SOURCE_NAME_MAX_CHARS
    ? `${firstLine.slice(0, PRESENTATION_SOURCE_NAME_MAX_CHARS - 1).trimEnd()}…`
    : firstLine
}

/** Text and document sources have sentence citations, never invented recording timestamps. */
export function sourceTranscript(input: {
  text: string
  language: 'de' | 'en' | null
}): AudioPresentationTranscript {
  return {
    status: 'complete',
    text: input.text,
    language: input.language,
    duration_seconds: null,
    missing_ranges: [],
    reused: false,
    dam: null,
  }
}
