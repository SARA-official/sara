/**
 * Clipboard pastes keep their author inside the stored message text.
 *
 * The browser sends the spans of a message that were pasted (character offsets into the text as
 * typed). This module wraps each span in `<inserted_text author="…">…</inserted_text>` so that the
 * memory guard, the transcript builder and the model request all see the same marked text without
 * a second channel, and returns the spans recomputed onto the wrapped text.
 *
 * Messages stored before an internal task carry the historical form
 * `<eingefuegt verfasser="…">…</eingefuegt>`; it is never written anew and stays readable as text.
 *
 * Offsets are UTF-16 code units, exactly what `String.prototype.slice` counts, so the caller's
 * browser offsets and the stored text line up.
 */

export interface PastedBlock {
  start: number
  end: number
  author_label?: string
}

export interface PastedBlockSpan {
  start: number
  end: number
  author_label: string
}

export interface WrappedPastedBlocks {
  content: string | null
  /** Spans onto the wrapped text; each one still selects exactly its pasted characters. */
  blocks: PastedBlockSpan[]
}

const DEFAULT_AUTHOR = 'unknown'

/**
 * A label never carries markup characters, so the marker cannot be broken by one. The label the
 * browser still sends for a clipboard paste (`unbekannt`) names the same author as the default;
 * every other label, `owner` included, is written as received.
 */
const markerLabel = (value: unknown): string => {
  const label = typeof value === 'string' ? value.replace(/["<>]/g, '').trim() : ''
  if (!label) return DEFAULT_AUTHOR
  return label === 'unbekannt' ? DEFAULT_AUTHOR : label
}

/** Accepts the JSON string the executor stores in `message_params.pasted_blocks` or an array. */
function readBlocks(blocks: unknown): unknown[] {
  if (Array.isArray(blocks)) return blocks
  if (typeof blocks === 'string') {
    if (blocks.trim().length === 0) return []
    try {
      const parsed: unknown = JSON.parse(blocks)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

/**
 * Wraps every valid pasted span and returns the text plus the spans onto it.
 *
 * Reads the spans as a JSON string or an array, accepts only `0 <= start <= end <= content.length`,
 * skips invalid and overlapping spans, and inserts the markers from the back towards the front.
 * Without spans the content comes back unchanged.
 */
export function wrapPastedBlocks(content: string | null, blocks: unknown): WrappedPastedBlocks {
  if (content === null) return { content: null, blocks: [] }

  const candidates: { start: number; end: number; author_label: string }[] = []
  for (const entry of readBlocks(blocks)) {
    if (entry === null || typeof entry !== 'object') continue
    const { start, end, author_label } = entry as Record<string, unknown>
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue
    const from = start as number
    const to = end as number
    if (from < 0 || to < from || to > content.length) continue
    candidates.push({ start: from, end: to, author_label: markerLabel(author_label) })
  }
  candidates.sort((a, b) => a.start - b.start)
  // Overlapping spans are dropped: each one has to start at or after the end of the last accepted.
  const accepted: typeof candidates = []
  for (const span of candidates) {
    if (accepted.length === 0 || span.start >= accepted[accepted.length - 1]!.end) accepted.push(span)
  }
  if (accepted.length === 0) return { content, blocks: [] }

  // Back towards the front, so every insertion leaves the offsets of the earlier spans untouched.
  let wrapped = content
  for (let index = accepted.length - 1; index >= 0; index--) {
    const span = accepted[index]!
    const open = `<inserted_text author="${span.author_label}">`
    wrapped = wrapped.slice(0, span.end) + '</inserted_text>' + wrapped.slice(span.end)
    wrapped = wrapped.slice(0, span.start) + open + wrapped.slice(span.start)
  }

  // Front towards the back: every span moves by the markers that now sit before its text.
  let shift = 0
  const spans: PastedBlockSpan[] = []
  for (const span of accepted) {
    const openLength = `<inserted_text author="${span.author_label}">`.length
    const textAt = span.start + shift + openLength
    spans.push({ start: textAt, end: textAt + (span.end - span.start), author_label: span.author_label })
    shift += openLength + '</inserted_text>'.length
  }
  return { content: wrapped, blocks: spans }
}
