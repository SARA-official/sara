import type {
  EvidenceResearchReductionClaim,
  EvidenceSynthesisFinding,
} from './ResearchStageContracts'

export const EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA = 'sara.evidence-research.final-pack.v2'
export const EVIDENCE_RESEARCH_SYNTHESIS_SCHEMA = 'sara.evidence-research.synthesis.v2'
export const EVIDENCE_RESEARCH_SYNTHESIS_COMPLETE_MARKER =
  '<!-- SARA_EVIDENCE_SYNTHESIS_COMPLETE -->'

export function finalizeEvidenceSynthesisPresentation(value: string): {
  answer: string
  completionMarkerPresent: boolean
  presentationBounded: boolean
} {
  const completionMarkerPresent = value.includes(EVIDENCE_RESEARCH_SYNTHESIS_COMPLETE_MARKER)
  if (!completionMarkerPresent) {
    throw new Error('Evidence synthesis ended before its completion marker.')
  }
  const withoutMarker = value.replaceAll(EVIDENCE_RESEARCH_SYNTHESIS_COMPLETE_MARKER, '').trim()
  if (!withoutMarker) {
    throw new Error('Evidence synthesis model returned no complete answer block.')
  }
  return {
    answer: withoutMarker,
    completionMarkerPresent,
    presentationBounded: false,
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function stringList(value: unknown, maximum = 128): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    ),
  ].slice(0, maximum)
}

function searchableTerms(value: string): string[] {
  return value
    .toLocaleLowerCase()
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}@._-]+/u)
    .filter((term) => term.length > 2)
}

/**
 * Produces the exact answer bytes that the chat handoff may deliver.
 *
 * Keep this operation deliberately narrow: it is the existing handoff
 * projection's outer trim and character bound, moved ahead of independent
 * review so approval applies to the eventual user-visible text.
 */
export function normalizeEvidenceResearchDeliveryText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 24_000) : null
}

export function normalizeEvidenceSynthesisCitations(
  answer: string,
  sourceRefs: string[],
  citationLabels: string[] = [],
  answerProjection?: (value: string) => string | null
): {
  answer: string
  citedRefs: string[]
  citationFallbackUsed: boolean
} {
  const indexedRefs = sourceRefs.filter(Boolean)
  const occurrences: Array<{ ref: string; label: string }> = []
  const citationNormalizedAnswer = answer
    .replace(/\[S(\d+)\]/gi, (_token, rawIndex: string) => {
      const index = Number(rawIndex) - 1
      const ref = Number.isInteger(index) ? indexedRefs[index] : undefined
      if (!ref) return '[unverified source]'
      const suppliedLabel = citationLabels[index]
      const label =
        typeof suppliedLabel === 'string' && suppliedLabel.trim()
          ? suppliedLabel.trim().replaceAll('[', '(').replaceAll(']', ')').slice(0, 160)
          : `Source ${index + 1}`
      occurrences.push({ ref, label })
      return `[${label}]`
    })
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  const normalizedAnswer = answerProjection
    ? (answerProjection(citationNormalizedAnswer) ?? '')
    : citationNormalizedAnswer
  return {
    answer: normalizedAnswer,
    citedRefs: [
      ...new Set(
        occurrences
          .filter((citation) => normalizedAnswer.includes(`[${citation.label}]`))
          .map((citation) => citation.ref)
      ),
    ],
    citationFallbackUsed: false,
  }
}

/**
 * Characters of evidence the synthesis stage may be given.
 *
 * Sized against the stage's 6,000-token output allowance: a pack the model
 * cannot finish writing about produces a truncated answer with no completion
 * marker, which fails the whole stage and delivers nothing.
 */
export const EVIDENCE_SYNTHESIS_PACK_CHARACTERS = 60_000

/**
 * Floor for the per-attempt pack, which halves after every truncated attempt.
 *
 * 60,000 was not small enough on its own: the 2026-08-01 runs truncated on all
 * four attempts against it and delivered nothing. Halving converges quickly but
 * has to stop somewhere — a pack of a handful of findings cannot answer a
 * research question, and failing loudly beats delivering a confidently thin one.
 */
export const EVIDENCE_SYNTHESIS_PACK_MINIMUM_CHARACTERS = 7_500

/**
 * Shortest truncated answer still worth delivering on the final attempt.
 *
 * Below this the model barely started, so there is no dossier to salvage and the
 * stage should fail rather than hand a fragment to the reader.
 */
export const EVIDENCE_SYNTHESIS_MINIMUM_DELIVERABLE_CHARACTERS = 1_500

/**
 * Trims an evidence pack to what the synthesis stage can actually write about,
 * keeping the highest-ranked findings and reporting what was left out.
 *
 * Never silent: the caller surfaces the omission as a limitation, so a reader
 * sees that the dossier was drawn from part of the evidence (CHAT-012).
 */
export function boundSynthesisPack(
  findings: EvidenceSynthesisFinding[],
  maximumCharacters: number
): { findings: EvidenceSynthesisFinding[]; omitted: number } {
  const kept: EvidenceSynthesisFinding[] = []
  let used = 0
  for (const finding of findings) {
    const cost = (finding.summary?.length ?? 0) + 120
    if (kept.length > 0 && used + cost > maximumCharacters) break
    kept.push(finding)
    used += cost
  }
  return { findings: kept, omitted: findings.length - kept.length }
}

export function evidenceCitationLabel(finding: EvidenceSynthesisFinding, index: number): string {
  const metadata = finding.metadata
  const title =
    stringValue(metadata.subject) ??
    stringValue(metadata.filename) ??
    stringValue(metadata.document_name) ??
    stringValue(metadata.title) ??
    stringValue(metadata.name)
  const timestamp =
    stringValue(metadata.sent_at) ??
    stringValue(metadata.received_at) ??
    stringValue(metadata.effective_timestamp) ??
    stringValue(metadata.created_at)
  const date =
    timestamp && !Number.isNaN(new Date(timestamp).getTime()) ? timestamp.slice(0, 10) : null
  return title ? `${title.slice(0, 120)}${date ? ` · ${date}` : ''}` : `Source ${index + 1}`
}

export function selectSynthesisFindings(
  rows: Array<{
    finding_kind: string
    claim_status: string | null
    summary_text: string | null
    source_refs_json: unknown
    finding_metadata_json: unknown
    source_kind: string | null
    source_ref: string | null
    candidate_metadata_json: unknown
  }>,
  question: string,
  options: {
    maximumFindings?: number
    maximumCharacters?: number
    maximumPerSourceRef?: number
  } = {}
): EvidenceSynthesisFinding[] {
  const questionTerms = new Set(searchableTerms(question))
  const maximumFindings = Math.max(1, options.maximumFindings ?? Number.MAX_SAFE_INTEGER)
  const maximumCharacters = Math.max(1, options.maximumCharacters ?? Number.MAX_SAFE_INTEGER)
  const maximumPerSourceRef = Math.max(1, options.maximumPerSourceRef ?? Number.MAX_SAFE_INTEGER)
  const seen = new Set<string>()
  const sourceCounts = new Map<string, number>()
  let selectedCharacters = 0
  const ranked = rows
    .flatMap((row): EvidenceSynthesisFinding[] => {
      const summary = stringValue(row.summary_text)
      const sourceRefs = [
        ...new Set([
          ...(stringValue(row.source_ref) ? [stringValue(row.source_ref)!] : []),
          ...stringList(row.source_refs_json),
        ]),
      ]
      if (!summary || sourceRefs.length === 0) return []
      return [
        {
          finding_kind: row.finding_kind,
          claim_status: row.claim_status,
          summary,
          source_ref: sourceRefs[0]!,
          source_refs: sourceRefs,
          source_kind: stringValue(row.source_kind) ?? 'unknown',
          metadata: {
            ...record(row.candidate_metadata_json),
            ...record(row.finding_metadata_json),
          },
          score: searchableTerms(summary).reduce(
            (score, term) => score + (questionTerms.has(term) ? 1 : 0),
            0
          ),
        },
      ]
    })
    .filter((finding) => {
      const key = `${finding.source_refs.join('\0')}\0${finding.summary}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((left, right) => right.score - left.score)

  return ranked.filter((finding, index) => {
    if (index >= maximumFindings) return false
    if (selectedCharacters + finding.summary.length > maximumCharacters) return false
    if (
      finding.source_refs.some(
        (sourceRef) => (sourceCounts.get(sourceRef) ?? 0) >= maximumPerSourceRef
      )
    ) {
      return false
    }
    selectedCharacters += finding.summary.length
    for (const sourceRef of finding.source_refs) {
      sourceCounts.set(sourceRef, (sourceCounts.get(sourceRef) ?? 0) + 1)
    }
    return true
  })
}

export function reductionClaimsFromValue(value: unknown): EvidenceResearchReductionClaim[] {
  const claims = Array.isArray(value) ? value : []
  return claims.map(record).flatMap((claim): EvidenceResearchReductionClaim[] => {
    const summary = stringValue(claim.summary)
    const sourceRefs = stringList(claim.source_refs, 64)
    if (!summary || sourceRefs.length === 0) return []
    return [
      {
        summary,
        source_refs: sourceRefs,
        claim_status: stringValue(claim.claim_status) ?? 'supported',
      },
    ]
  })
}

export function reductionFindingsFromInterim(
  interim: Record<string, unknown>
): EvidenceSynthesisFinding[] {
  const chunks = Array.isArray(interim.reduction_chunks) ? interim.reduction_chunks : []
  return chunks.flatMap((chunkValue, chunkIndex) =>
    reductionClaimsFromValue(record(chunkValue).claims).map((claim, claimIndex) => ({
      finding_kind: 'claim',
      claim_status: claim.claim_status,
      summary: claim.summary,
      source_ref: claim.source_refs[0]!,
      source_refs: claim.source_refs,
      source_kind: claim.source_refs[0]!.split(':', 1)[0] ?? 'unknown',
      metadata: {
        reduction_chunk: chunkIndex,
        reduction_claim: claimIndex,
        corroborating_source_refs: claim.source_refs,
      },
      score: 0,
    }))
  )
}
