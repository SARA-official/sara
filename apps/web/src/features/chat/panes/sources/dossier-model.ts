import type { EvidenceResearchRunDetail } from '@/lib/chat-queries'

import { evidenceResearchRunHasDeliveryPending } from '../../data/evidence-research'

/**
 * The dossier view model.
 *
 * D-2: the dossier is a result card inside the 600px measure — not a fourth column and not an
 * overlay. It is rendered from a backend projection only. Every field marked verbatim is stored
 * content: it is shown exactly as it arrived, in its own language, and is never translated (6C.4,
 * 6C.5). Only the card's chrome is translated.
 */

/** A citation pointing back at one row of the sources rail. `ordinal` renders as `#14`. */
export interface DossierSourceRef {
  sourceId: string
  ordinal: number
}

/** One measured line of the result. Label and value are backend content, shown verbatim. */
export interface DossierFact {
  id: string
  /** Verbatim. Never translated. */
  label: string
  /** Verbatim, already formatted by the backend projection. Never translated, never re-formatted. */
  value: string
  source: DossierSourceRef | null
}

/** One link of the evidence chain: a claim, the passage behind it, and the source it came from. */
export interface DossierEvidenceLink {
  id: string
  /** Verbatim. Never translated. */
  claim: string
  /** Quotation in its source language. Never localised (6C.4). */
  quote: string | null
  /** Verbatim attribution line for the quotation, or null. */
  attribution: string | null
  source: DossierSourceRef | null
}

/** Coverage as the backend reported it. Never inferred from how many claims happen to be present. */
export interface DossierCoverage {
  status: 'complete' | 'partial' | 'unknown'
  sourceCount: number
  gapCount: number
}

/** One thing that could not be sourced. Gaps stay gaps: they are named, never smoothed away. */
export interface DossierGap {
  id: string
  /** What is missing, verbatim from the backend. Never translated. */
  missing: string
  /** What is needed from the reader to close it, verbatim, or null. */
  needed?: string | null
}

/** Literal human DTO content; null means that field was not reported. */
export interface DossierSourceCoverage {
  searchedSources: string[] | null
  skippedSources: Array<{ source: string; reason: string }> | null
  nextStep: string | null
  complete: boolean | null
}

export interface DossierView {
  id: string
  /** Reviewed saved report metadata, separate from the live run's changing coverage. */
  report?: {
    kind: 'interim' | 'closing' | 'addendum'
    revision: number
    at: string
    sourceReview: NonNullable<EvidenceResearchRunDetail['source_review']>
  }
  /** Explicit backend omission count; never silently present a bounded preview as complete. */
  omittedFindingCount?: number
  /** Aggregated index-check audit, shown only in the info control, never as a claim. */
  coverageAudit?: string | null
  /** Verbatim. Never translated. */
  title: string
  /** Verbatim. Never translated. */
  summary: string
  facts: DossierFact[]
  evidence: DossierEvidenceLink[]
  coverage: DossierCoverage
  gaps: DossierGap[]
  sourceCoverage?: DossierSourceCoverage
  /**
   * Footer byline, already assembled and formatted by the caller through `@/i18n/formats`. This
   * pane never formats a date or a number itself.
   */
  byline: string | null
}

/** A compact, evidence-only summary of the three independent run states. */
export interface EvidenceResearchLifecycleView {
  researchStatus: string | null
  delivery: 'pending' | 'delivered' | 'not_observed'
}

/**
 * Reads the backend's research and delivery fields without treating technical completion as
 * delivery. A handoff with no final message is pending; absent delivery identifiers stay unknown.
 */
export function evidenceResearchLifecycle(
  run: EvidenceResearchRunDetail | null | undefined
): EvidenceResearchLifecycleView {
  if (!run) return { researchStatus: null, delivery: 'not_observed' }

  const hasThread = Boolean(run.thread_id?.trim())
  const hasFinalMessage = Boolean(run.final_message_id?.trim())

  return {
    researchStatus: run.status === 'waiting_for_user' ? 'needs_input' : run.status,
    delivery:
      hasThread && hasFinalMessage
        ? 'delivered'
        : evidenceResearchRunHasDeliveryPending(run)
          ? 'pending'
          : 'not_observed',
  }
}
