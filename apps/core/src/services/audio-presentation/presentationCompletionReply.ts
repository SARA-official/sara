/** Mechanical verification of model-authored presentation facts; no translated answer template. */
export type PresentationCountKind = 'requested_content' | 'content' | 'cover' | 'total'
export interface PresentationFactMentions {
  job_id: string
  reply_span?: string
  counts: Partial<Record<PresentationCountKind, { label: string; span: string }>>
  disclosures: Array<{ ref: string; span: string }>
  outputs: Array<{ format: string; state: string; state_word: string; span: string }>
  claims: Array<{ kind: 'complete' | 'nothing_condensed' | 'nothing_shortened' | 'counts_unknown';
    span: string; count_kind?: PresentationCountKind }>
}
export interface PresentationCompletionFacts {
  job_id: string
  id_labels: { issued_ids: string[]; source_literal_ids: string[]; complete: boolean }
  counts: Record<PresentationCountKind, number | null>
  disclosures: Array<{ ref: string; data: unknown }>
  outputs: Array<{ format: string; state: string }>
  recorded: { condensed: number | null; shortened: number; unverified: number }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

export function buildPresentationCompletionFacts(result: Record<string, unknown>): PresentationCompletionFacts {
  const provenance = record(result.id_label_provenance)
  const exactIds = (value: unknown): string[] => list(value).filter((id): id is string => typeof id === 'string' && id.length > 0)
  const issuedIds = Array.isArray(provenance.issued_ids) ? exactIds(provenance.issued_ids) : exactIds(result.uncovered_fact_ids)
  const sourceLiteralIds = Array.isArray(provenance.source_literal_ids) ? exactIds(provenance.source_literal_ids)
    : issuedIds.filter(id => list(result.warnings).map(record).some(warning => warning.code === 'SOURCE_LITERAL_ID_LABEL' &&
      [warning.message, warning.message_en, warning.message_de].some(message => typeof message === 'string' &&
        new RegExp(`(?<![\\p{L}\\p{N}_])${escape(id)}(?![\\p{L}\\p{N}_])`, 'u').test(message))))
  const disclosures: PresentationCompletionFacts['disclosures'] = []
  for (const key of ['condensed_content', 'incomplete', 'warnings', 'missing_ranges']) {
    list(result[key]).forEach((data, index) => disclosures.push({ ref: `${key}:${index}`, data }))
  }
  if (result.condensed_content == null) disclosures.push({ ref: 'condensation_unreported', data: null })
  if (result.error) disclosures.push({ ref: 'error', data: result.error })
  if (result.output_capability) disclosures.push({ ref: 'output_capability', data: result.output_capability })
  const render = record(result.render)
  if (render.reason || render.error) disclosures.push({ ref: 'render_limitation',
    data: { ...(render.reason ? { reason: render.reason } : {}), ...(render.error ? { error: render.error } : {}) } })
  const notReady = list(render.failed_formats)
  const outputs = list(result.outputs_requested).map(format => {
    const observed = list(render.output_states).map(record).find(output => output.format === format)
    const state = result.status === 'failed' && !result.artifact ? 'not_created'
      : observed ? observed.state
      : render.state === 'partial' && Array.isArray(render.failed_formats) && !notReady.includes(format) ? 'ready'
      : render.state === 'partial' ? 'not_ready' : render.state
    return { format: String(format), state: state === 'queued' ? 'pending'
      : ['ready', 'pending', 'rendering', 'failed', 'cancelled', 'not_ready', 'not_created'].includes(String(state))
        ? String(state) : 'unknown' }
  })
  const incomplete = list(result.incomplete).map(record)
  return { job_id: String(result.job_id), id_labels: { issued_ids: issuedIds,
    source_literal_ids: sourceLiteralIds, complete: Array.isArray(provenance.issued_ids) && Array.isArray(provenance.source_literal_ids) }, counts: {
    requested_content: count(result.requested_content_slide_count) === 0 ? null : count(result.requested_content_slide_count), content: count(result.actual_content_slide_count),
    cover: count(result.title_slide_count), total: count(result.actual_slide_count) }, disclosures, outputs,
    recorded: { condensed: Array.isArray(result.condensed_content) ? result.condensed_content.length : null,
      shortened: incomplete.filter(notice => notice.code === 'PRESENTATION_FIELD_SHORTENED').length,
      unverified: incomplete.filter(notice => ['FACTS_NOT_IN_PRESENTATION', 'SOURCES_NOT_VERIFIED',
        'COVERAGE_NOT_CHECKED', 'CHECKS_NOT_RUN'].includes(String(notice.code))).length } }
}

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function internalIdPattern(facts: readonly PresentationCompletionFacts[]): RegExp | null {
  const literal = new Set(facts.flatMap(fact => fact.id_labels.source_literal_ids))
  const ids = [...new Set(facts.flatMap(fact => fact.id_labels.issued_ids
    .filter(id => !literal.has(id))))]
  return ids.length ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${ids.map(escape).join('|')})(?![\\p{L}\\p{N}_])`, 'gu') : null
}
/** Only exact job-issued, non-source-literal identifiers are mechanical provenance labels. */
export function removePresentationReplyInternalIds(content: string, facts: readonly PresentationCompletionFacts[]): string {
  const pattern = internalIdPattern(facts)
  if (!pattern) return content
  return content.replace(/\([^()\n]*\)/gu, group => {
    const rest = group.slice(1, -1).replace(pattern, '')
    return rest.replace(/[\s,\/]/gu, '') === '' ? '' : group
  }).replace(pattern, '')
}
const digit = /\p{Nd}/u
const token = '[+-]?\\p{Nd}+(?:(?![;；])[\\p{P}\\p{S}]\\p{Nd}+)?\\p{No}?'
// Count adjacency stays on one line and never crosses a comma, semicolon or sentence boundary.
const separator = '[ \\t:：=* _()]*'
function integer(value: string): number | null {
  if (!/^\p{Nd}+$/u.test(value)) return null
  // Unicode decimal digit blocks contain ten digits (sometimes adjacent blocks); modulo ten
  // also handles the adjacent mathematical digit styles without a language/digit dictionary.
  let ascii = ''
  for (const char of value) {
    const code = char.codePointAt(0)!
    let first = code
    while (first > 0 && digit.test(String.fromCodePoint(first - 1))) first -= 1
    ascii += String((code - first) % 10)
  }
  const number = Number(ascii)
  return Number.isSafeInteger(number) ? number : null
}
function adjacent(content: string, index: number, label: string): number[] {
  const before = content.slice(0, index).match(new RegExp(`(${token})${separator}$`, 'u'))
  const after = content.slice(index + label.length).match(new RegExp(`^${separator}?(${token})`, 'u'))
  return [before?.[1], after?.[1]].filter((value): value is string => value !== undefined)
    .map(value => integer(value) ?? -1)
}
function occurrences(content: string, label: string): number[] {
  if (!label || digit.test(label)) return []
  return [...content.matchAll(new RegExp(`(?<![\\p{L}\\p{M}_])${escape(label)}(?![\\p{L}\\p{M}_])`, 'gu'))]
    .map(match => match.index!)
}

export interface PresentationCountIssue {
  job_id: string
  kind: PresentationCountKind
  expected: number | null
  label: string | null
  reason: 'contradiction' | 'omission' | 'absent_request'
}

/** Unicode digit tokens, including digits next to non-Latin words; never a language classifier. */
function numbers(text: string): Array<number | null> {
  return [...text.matchAll(new RegExp(`(?<!\\p{Nd})(${token})(?!\\p{Nd})`, 'gu'))]
    .map(match => integer(match[1]!))
}
function numbersInSpan(text: string, span: string): Array<number | null> {
  const start = text.indexOf(span)
  return [...text.matchAll(new RegExp(`(?<!\\p{Nd})(${token})(?!\\p{Nd})`, 'gu'))]
    .filter(match => match.index! < start + span.length && match.index! + match[0].length > start)
    .map(match => integer(match[1]!))
}

/**
 * BOX6b: a correct digit in the model-marked phrase is sufficient. Single-job reply_span,
 * optional claim/disclosure/output annotations and filename suffixes never reject correct counts.
 * For a broken span, a literal model-owned label with an adjacent digit is a secondary anchor.
 * No usable anchor means unverified, not a semantic guess or annotation-only refusal. With NO
 * numeric token anywhere, known digit counts are omitted and the symbol-only edge applies.
 */
export function checkPresentationCompletionCounts(content: string, facts: readonly PresentationCompletionFacts[], mentions: unknown): {
  issues: PresentationCountIssue[]; unverified: Array<{ job_id: string; kind: PresentationCountKind }>
} {
  const issues: PresentationCountIssue[] = []
  const unverified: Array<{ job_id: string; kind: PresentationCountKind }> = []
  const noNumbers = numbers(content).length === 0
  for (const fact of facts) {
    const matching = list(mentions).map(record).filter(mention => mention.job_id === fact.job_id)
    const mention = matching.length === 1 ? matching[0]! : {}
    // reply_span is needed only to disambiguate multiple jobs, never to cut a single reply down
    // to the opening sentence (the stored case-2 false rejection).
    const suppliedPassage = typeof mention.reply_span === 'string' ? mention.reply_span : ''
    const passage = facts.length > 1 && suppliedPassage && content.includes(suppliedPassage) ? suppliedPassage : content
    for (const [kind, expected] of Object.entries(fact.counts) as Array<[PresentationCountKind, number | null]>) {
      const mark = record(record(mention.counts)[kind])
      if (expected === null) {
        // Only model-owned requested-count annotations identify this claim; no phrase dictionary.
        const markedNumber = typeof mark.span === 'string' && passage.includes(mark.span) && numbers(mark.span).length > 0
        const label = typeof mark.label === 'string' && !digit.test(mark.label) ? mark.label : null
        const adjacentNumber = label && occurrences(passage, label).some(index => adjacent(passage, index, label).length > 0)
        if (kind === 'requested_content' && (markedNumber || adjacentNumber)) {
          issues.push({ job_id: fact.job_id, kind, expected: null, label, reason: 'absent_request' })
        }
        continue
      }
      const span = typeof mark.span === 'string' && mark.span.trim() && passage.includes(mark.span) ? mark.span : ''
      const labelText = typeof mark.label === 'string' ? mark.label : null
      const label = labelText !== null && !digit.test(labelText) && !/[{}\[\]`\r\n]/u.test(labelText) &&
        !fact.disclosures.some(row => typeof record(row.data).code === 'string' && labelText.includes(String(record(row.data).code))) &&
        occurrences(passage, labelText).length ? labelText : null
      const stated = span ? numbersInSpan(passage, span) : []
      if (stated.includes(expected)) continue
      const adjacentValues = label ? occurrences(passage, label).flatMap(index => adjacent(passage, index, label)) : []
      // A corrected literal label/digit still counts even when its optional span is stale.
      if (adjacentValues.includes(expected)) continue
      if ((!span || !span.includes(label ?? '')) && !stated.length && !adjacentValues.length && label && passage.split(/\r?\n/u)
        .some(line => occurrences(line, label).length && numbers(line).includes(expected))) {
        unverified.push({ job_id: fact.job_id, kind })
        continue
      }
      if (label && (stated.length || adjacentValues.length)) {
        issues.push({ job_id: fact.job_id, kind, expected, label, reason: 'contradiction' })
      } else if (label && span && span.includes(label)) {
        issues.push({ job_id: fact.job_id, kind, expected, label, reason: 'omission' })
      } else if (noNumbers) {
        issues.push({ job_id: fact.job_id, kind, expected, label: null, reason: 'omission' })
      } else {
        unverified.push({ job_id: fact.job_id, kind })
      }
    }
  }
  return { issues, unverified }
}

export function verifyPresentationCompletionReply(content: string, facts: readonly PresentationCompletionFacts[], mentions: unknown): string[] {
  const mismatches = checkPresentationCompletionCounts(content, facts, mentions).issues
    .map(issue => issue.reason === 'absent_request' ? `${issue.job_id}: no requested content count is recorded; remove the model-marked requested-count claim.` : `${issue.job_id}: ${issue.kind}=${issue.expected} ${issue.reason} in the visible count statement${issue.label ? ` "${issue.label}"` : ''}.`)
  const ids = internalIdPattern(facts)
  if (ids) for (const match of content.matchAll(ids)) {
    mismatches.push(`Internal issued ID ${match[0]} is visible; remove only this provenance token, preserving the factual text.`)
  }
  return [...new Set(mismatches)]
}

/** One <=160-character plain count correction; never JSON, codes or server-written prose. */
export function measuredPresentationFactsLine(facts: readonly PresentationCompletionFacts[], content: string, mentions: unknown): string {
  const { issues } = checkPresentationCompletionCounts(content, facts, mentions)
  if (!issues.length || issues.some(issue => issue.reason === 'absent_request')) return ''
  if (numbers(content).length === 0) {
    // Root 03:06 grant: this language-neutral edge is ONLY for a reply with no count at all.
    // Unknown legacy values remain unknown; never infer a cover by subtraction.
    const line = facts.map(fact => {
      const value = fact.counts
      const equation = `${value.content ?? '?'}+${value.cover ?? '?'}=${value.total ?? '?'}`
      return value.requested_content !== null && value.content !== null && value.requested_content !== value.content
        ? `${value.requested_content}→${equation}` : equation
    }).join('; ')
    return line.length <= 160 ? line : ''
  }
  const labelled = issues.filter((issue): issue is PresentationCountIssue & { label: string } => issue.label !== null)
  if (!labelled.length) return ''
  // Display excerpts come only from visible model-owned labels; values stay exact. The ellipsis
  // exposes any display shortening, instead of inventing a locale-specific substitute label.
  const fixed = labelled.reduce((size, issue) => size + String(issue.expected).length + 1, 0) + (labelled.length - 1) * 2
  const available = Math.floor((160 - fixed) / labelled.length)
  if (available < 2) return ''
  return labelled.map(issue => {
    let label = issue.label
    if (label.length > available) {
      let prefix = ''
      for (const char of label) {
        if (prefix.length + char.length > available - 1) break
        prefix += char
      }
      label = prefix + '…'
    }
    return `${label}=${issue.expected}`
  }).join('; ')
}
