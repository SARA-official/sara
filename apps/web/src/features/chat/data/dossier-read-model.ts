/**
 * Evidence research run → the dossier result card (D-2).
 *
 * The card is built from the **backend's own result projection** and from nothing else. 6C.4
 * forbids reconstructing a result from an agent run's internal structures, so this mapper reads
 * only what `GET /api/evidence-research/runs/:id` serialises: the question, the coverage
 * projection, the interim result the store publishes, and the resolved source list. It never walks
 * events, node keys or planner state to reconstruct a report.
 *
 * That serialiser is narrower than the card, and the difference is deliberate rather than hidden:
 *
 * - RunCard may display the reviewed `interim_result.chat_report.answer` verbatim, with its own
 *   revision, timestamp and source coverage. Legacy runs retain their published interim findings;
 * - no label/value projection exists, so **facts** stay empty — the card then renders without its
 *   numbers section rather than inventing rows;
 * - findings carry a claim but no stored passage, so **quote** and **attribution** stay null and
 *   each claim renders on its own.
 *
 * Every one of those is listed as a gap in the integration report. Where a field is absent the view
 * renders smaller; it never renders a guess.
 *
 * Coverage scopes (`node:<key>:<CODE>`) are run-internal and are **not** shown: the gaps the reader
 * sees are the backend's own `limitations`. Only the identified legacy machine notices are
 * presented in German; source content and quotations stay verbatim.
 */

import type { EvidenceResearchRunDetail } from '@/lib/chat-queries'

import { researchCoverageAudit, researchCoverageText } from './dossier-coverage-text'

import { toChatSourceView } from './chat-read-model'
import type { ChatSourceView } from '../model/read-model'
import type {
  DossierCoverage,
  DossierEvidenceLink,
  DossierGap,
  DossierSourceRef,
  DossierSourceCoverage,
  DossierView,
} from '../panes/sources/dossier-model'

/** Terminal result states; the RunCard can also opt into a published interim result. */
const RESULT_STATUSES: readonly string[] = ['completed', 'completed_with_warnings']

/** Coverage statuses the backend counts as fully covered. Everything else reads as partial. */
const COMPLETE_COVERAGE_STATUSES: readonly string[] = ['complete', 'sufficient']

/** A finding the backend classified as a limitation is a gap, not a claim. */
const LIMITATION_FINDING_KIND = 'limitation'

/**
 * Resolved-source kinds mapped onto the tokens the rail's segments understand. Both sides are
 * backend vocabularies, so this is a translation and not a classification of content.
 */
const SOURCE_KIND_TOKEN: Readonly<Record<string, string>> = {
  email_message: 'email',
  email_attachment: 'attachment',
  asset: 'document',
  asset_version: 'document',
  document_text: 'document',
  report: 'document',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readTrimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function readCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function readStrings(value: unknown): string[] {
  return readArray(value).flatMap((entry) => {
    const text = readTrimmedString(entry)
    return text ? [text] : []
  })
}

/**
 * One coverage bucket, in either shape the endpoint may send: the nested
 * `{count, scopes}` object of the current projection, or the flat `<name>_count` / `<name>_scopes`
 * pair kept for transitional responses.
 */
function coverageBucketCount(coverage: Record<string, unknown>, name: string): number {
  const nested = isRecord(coverage[name]) ? (coverage[name] as Record<string, unknown>) : null
  const nestedCount = nested ? readCount(nested.count) : null
  if (nestedCount !== null) return nestedCount
  if (nested) return readArray(nested.scopes).length

  const flatCount = readCount(coverage[`${name}_count`])
  if (flatCount !== null) return flatCount
  return readArray(coverage[`${name}_scopes`]).length
}

/**
 * The sources the run resolved, as rail rows.
 *
 * Current Evidence Research sources carry `entity_type` / `entity_id` / `kind` and `evidence_ids`;
 * older resolved-source rows carry `ref` / `source_kind`. Preserve either shape. A canonical row's
 * local dossier id is only a UI key, never a server reference; the backend's explicit evidence ids
 * are aliases for connecting findings to that row. Sources with an identity but no title stay
 * visible because an unresolved source is itself a disclosure.
 */
function projectDossierSources(rawSources: unknown[]): {
  sources: ChatSourceView[]
  refsToSource: ReadonlyMap<string, DossierSourceRef>
} {
  const sources: ChatSourceView[] = []
  const refsToSource = new Map<string, DossierSourceRef>()

  for (const [index, raw] of rawSources.entries()) {
    if (!isRecord(raw)) continue

    const ref = readTrimmedString(raw.ref)
    const backendId = readTrimmedString(raw.id)
    const entityType = readTrimmedString(raw.entity_type)
    const entityId = readTrimmedString(raw.entity_id)
    const sourceKind = readTrimmedString(raw.source_kind)
    const kind = readTrimmedString(raw.kind)
    const evidenceIds = readStrings(raw.evidence_ids)
    const resolvedKind = sourceKind ?? kind

    const sourceOrdinal = sources.length + 1
    const sourceView = toChatSourceView(
      {
        ...raw,
        // A canonical source has no `ref`; this key is local to the projected dossier list.
        id: ref ?? backendId ?? `dossier-source-${index + 1}`,
        entity_type: entityType ?? sourceKind,
        entity_id: entityId ?? ref,
        kind: resolvedKind ? (SOURCE_KIND_TOKEN[resolvedKind] ?? resolvedKind) : null,
      },
      sourceOrdinal - 1
    )
    const source = { ...sourceView, ordinal: sourceOrdinal }
    sources.push(source)

    const sourceRef = { sourceId: source.id, ordinal: sourceOrdinal }
    refsToSource.set(source.id, sourceRef)
    if (ref) refsToSource.set(ref, sourceRef)
    for (const evidenceId of evidenceIds) {
      if (!refsToSource.has(evidenceId)) refsToSource.set(evidenceId, sourceRef)
    }
  }

  return { sources, refsToSource }
}

export function toDossierSourceViews(
  run: EvidenceResearchRunDetail | null | undefined
): ChatSourceView[] {
  const record: Record<string, unknown> = isRecord(run) ? run : {}
  return projectDossierSources(readArray(record.sources)).sources
}

function toSourceRef(
  refs: readonly string[],
  refsToSource: ReadonlyMap<string, DossierSourceRef>
): DossierSourceRef | null {
  for (const ref of refs) {
    const source = refsToSource.get(ref)
    if (source) return source
  }
  return null
}

/**
 * One finding → one link of the evidence chain.
 *
 * The interim projection is loosely typed on the wire, and two shapes are in circulation: the
 * store's own `{finding_key, finding_kind, claim_status, summary, source_refs}` and the transitional
 * `{title, summary, claim, text}`. Both are read by field name; a bare string is taken as the claim
 * itself. A finding with nothing to say is dropped rather than rendered blank.
 */
function toEvidenceLink(
  raw: unknown,
  index: number,
  refsToSource: ReadonlyMap<string, DossierSourceRef>
): DossierEvidenceLink[] {
  if (typeof raw === 'string') {
    const claim = readTrimmedString(raw)
    return claim
      ? [{ id: `finding-${index + 1}`, claim, quote: null, attribution: null, source: null }]
      : []
  }

  if (!isRecord(raw)) return []
  if (raw.finding_kind === LIMITATION_FINDING_KIND || raw.finding_kind === 'coverage') return []

  const claim =
    readTrimmedString(raw.claim) ??
    readTrimmedString(raw.summary) ??
    readTrimmedString(raw.title) ??
    readTrimmedString(raw.text)
  if (!claim) return []

  return [
    {
      id: readTrimmedString(raw.finding_key) ?? `finding-${index + 1}`,
      claim,
      quote: null,
      attribution: null,
      source: toSourceRef(readStrings(raw.source_refs), refsToSource),
    },
  ]
}

/** Gaps the backend named, deduplicated across the interim result and the coverage projection. */
function toGaps(interim: Record<string, unknown>, coverage: Record<string, unknown>): DossierGap[] {
  const seen = new Set<string>()
  const gaps: DossierGap[] = []

  for (const rawMissing of [
    ...readStrings(interim.limitations),
    ...readStrings(coverage.limitations),
  ]) {
    const missing = researchCoverageText(rawMissing, coverage)
    if (seen.has(missing)) continue
    seen.add(missing)
    gaps.push({ id: `gap-${gaps.length + 1}`, missing, needed: null })
  }

  return gaps
}

/** Consume only the explicit human projection, never node scopes or technical status codes. */
function sourceCoverage(run: Record<string, unknown>): DossierSourceCoverage | undefined {
  if (!['searched_sources', 'skipped_sources', 'next_step', 'source_coverage_complete']
    .some(key => run[key] !== undefined)) return undefined
  const searched = run.searched_sources
  const skipped = run.skipped_sources
  return {
    searchedSources: Array.isArray(searched) && searched.every(entry => typeof entry === 'string')
      ? searched : null,
    skippedSources: Array.isArray(skipped) && skipped.every(entry =>
      isRecord(entry) && typeof entry.source === 'string' && typeof entry.reason === 'string')
      ? skipped.map(entry => ({ source: entry.source as string, reason: entry.reason as string })) : null,
    nextStep: typeof run.next_step === 'string' && run.next_step.trim().length > 0 ? run.next_step : null,
    complete: typeof run.source_coverage_complete === 'boolean' ? run.source_coverage_complete : null,
  }
}

export interface DossierViewOptions {
  /** RunCard only: show a non-empty saved interim projection before completion. */
  includeInterim?: boolean
  /**
   * The footer byline, already assembled and formatted by the caller through `@/i18n/formats`.
   * This module never formats a date: it has no locale and no business having one.
   */
  byline?: string | null
}

/**
 * Maps the saved result projection. Other consumers retain the terminal-only contract;
 * RunCard may opt into a non-empty interim result without reconstructing planner state.
 */
export function toDossierView(
  run: EvidenceResearchRunDetail | null | undefined,
  options: DossierViewOptions = {}
): DossierView | null {
  if (!isRecord(run)) return null

  const status = readTrimmedString(run.status)
  if (!status) return null
  const completed = Boolean(status && RESULT_STATUSES.indexOf(status) >= 0)
  if (!completed && !options.includeInterim) return null

  const id = readTrimmedString(run.id)
  if (!id) return null

  const interim = isRecord(run.interim_result) ? run.interim_result : {}
  const savedReport = run.interim_result?.chat_report
  const report = options.includeInterim && savedReport?.schema === 'sara.evidence-research.final-pack.v2' &&
    savedReport.research_run_ref === `evidence_research_run:${id}` &&
    ['interim', 'closing', 'addendum'].includes(savedReport.report_kind) &&
    Number.isSafeInteger(savedReport.report_revision) && savedReport.report_revision > 0 &&
    typeof savedReport.report_at === 'string' && Number.isFinite(Date.parse(savedReport.report_at)) &&
    typeof savedReport.answer === 'string' && savedReport.answer.trim() && savedReport.coverage?.source_review
    ? savedReport : null
  const coverageRecord = isRecord(report?.coverage) ? report.coverage
    : isRecord(run.coverage) ? run.coverage : {}
  const sourceProjection = projectDossierSources(readArray(run.sources))
  const sources = sourceProjection.sources
  const refsToSource = sourceProjection.refsToSource

  const evidence = readArray(report ? [] : interim.findings).flatMap((finding, index) =>
    toEvidenceLink(finding, index, refsToSource)
  )
  const gaps = toGaps(isRecord(report) ? report : interim, coverageRecord)
  const summary = report ? report.answer : readTrimmedString(interim.summary) ?? ''
  const omittedFindingCount = options.includeInterim && !report && typeof interim.finding_count_omitted === 'number' &&
    Number.isSafeInteger(interim.finding_count_omitted) && interim.finding_count_omitted > 0
    ? interim.finding_count_omitted : 0
  if (!completed && !summary && !evidence.length && !gaps.length && !omittedFindingCount) return null

  const coverageStatus =
    report ? readTrimmedString(coverageRecord.status)
      : readTrimmedString(run.coverage_status) ?? readTrimmedString(coverageRecord.status)
  const gapCount =
    coverageBucketCount(coverageRecord, 'uncovered') +
    coverageBucketCount(coverageRecord, 'blocked')

  const coverage: DossierCoverage = {
    status:
      sources.length === 0
        ? 'unknown'
        : coverageStatus === 'partial'
          ? 'partial'
          : coverageStatus && COMPLETE_COVERAGE_STATUSES.indexOf(coverageStatus) >= 0
            ? 'complete'
            : 'partial',
    sourceCount: sources.length,
    gapCount: gapCount > 0 ? gapCount : gaps.length,
  }

  return {
    id,
    /* The research question, verbatim. The endpoint publishes no separate dossier title. */
    title: readTrimmedString(run.question) ?? '',
    summary,
    ...(report ? { report: { kind: report.report_kind, revision: report.report_revision,
      at: report.report_at, sourceReview: report.coverage.source_review } } : {}),
    facts: [],
    evidence,
    coverageAudit: researchCoverageAudit(interim.coverage_audit, readArray(interim.findings)),
    coverage,
    gaps,
    sourceCoverage: sourceCoverage(isRecord(report) ? report : run),
    ...(omittedFindingCount ? { omittedFindingCount } : {}),
    byline: options.byline ?? null,
  }
}

/** True while the run offers an export. Both affordances hang off the one backend flag. */
export function dossierExportAvailable(run: EvidenceResearchRunDetail | null | undefined): boolean {
  return isRecord(run) && run.report_available === true
}
