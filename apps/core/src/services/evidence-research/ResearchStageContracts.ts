import type { EvidenceResearchNormalizedRequest } from '../../workplanner/EvidenceResearchPlanBuilder'
import type { EvidenceResearchFindingInput } from '../../workplanner/EvidenceResearchStore'
import type { EvidenceResearchChildBinding } from '../../ai-employees/canonical/subprocess/contracts'

export interface EvidenceResearchAnswerSynthesis {
  answer: string
  evidence_refs: string[]
  limitations: string[]
}

/** One retained activity; its source/read identity stays on the enclosing finding. */
export interface EvidenceResearchReportEntry {
  date: string | null
  participants: string[]
  topics: string[]
  activity: string
  service_type: string
  relevance: string
  classification: string
}

export function parseEvidenceResearchReportEntry(value: unknown): EvidenceResearchReportEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entry = value as Record<string, unknown>
  const keys = ['date', 'participants', 'topics', 'activity', 'service_type', 'relevance', 'classification']
  if (Object.keys(entry).length !== keys.length || keys.some((key) => !Object.hasOwn(entry, key))) {
    return null
  }
  if (entry.date !== null) {
    if (typeof entry.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(entry.date)) return null
    const timestamp = new Date(`${entry.date}T00:00:00Z`)
    if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString().slice(0, 10) !== entry.date) return null
  }
  for (const key of ['participants', 'topics']) {
    if (!Array.isArray(entry[key]) || entry[key].some((item) => typeof item !== 'string' || !item.trim())) return null
  }
  for (const key of ['activity', 'service_type', 'relevance', 'classification']) {
    if (typeof entry[key] !== 'string' || !(entry[key] as string).trim()) return null
  }
  return {
    date: entry.date as string | null,
    participants: (entry.participants as string[]).map((item) => item.trim()),
    topics: (entry.topics as string[]).map((item) => item.trim()),
    activity: (entry.activity as string).trim(),
    service_type: (entry.service_type as string).trim(),
    relevance: (entry.relevance as string).trim(),
    classification: (entry.classification as string).trim(),
  }
}

export interface EvidenceResearchReductionClaim {
  summary: string
  source_refs: string[]
  claim_status: string
}

export interface EvidenceResearchReductionChunk {
  chunk_index: number
  examined_count: number
  selected_count: number
  claims: EvidenceResearchReductionClaim[]
  limitations: string[]
}

export interface EvidenceResearchFrontierTerm {
  value: string
  source_refs: string[]
  reason: 'email_address' | 'identifier' | 'acronym' | 'named_phrase' | 'filename'
  kind: 'email_address' | 'identifier' | 'named_entity' | 'document_name'
  fingerprint: string
  state: 'accepted'
}

export interface EvidenceSynthesisFinding {
  finding_kind: string
  claim_status: string | null
  summary: string
  source_ref: string
  source_refs: string[]
  source_kind: string
  metadata: Record<string, unknown>
  score: number
}

export interface EvidenceResearchAnswerSynthesizer {
  planRequest?(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    request: EvidenceResearchNormalizedRequest
    signal: AbortSignal
  }): Promise<EvidenceResearchNormalizedRequest>
  /**
   * Given how many messages each planned term actually matches, decide which
   * terms every result must contain.
   *
   * The planner cannot know the corpus. `Bieger` matched 68,434 messages and
   * `ORMAVO` 366; OR-ed without an anchor the 366 were buried and the run
   * concluded no relationship existed. Code supplies the counts; the model
   * chooses the anchors (CHAT-009, CHAT-011).
   */
  anchorTerms?(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    question: string
    request: EvidenceResearchNormalizedRequest
    cardinality: Array<{ term: string; matches: number; is_workspace_identity?: boolean }>
    corpusSize: number
    signal: AbortSignal
  }): Promise<string[]>
  discoverFrontier?(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    question: string
    candidates: Array<{ source_ref: string; metadata: Record<string, unknown> }>
    findings: EvidenceResearchFindingInput[]
    history: string[]
    signal: AbortSignal
  }): Promise<EvidenceResearchFrontierTerm[]>
  /**
   * Given how many messages each discovered lead actually matches, decide
   * which leads are worth pursuing as their own unanchored searches.
   *
   * A frontier search deliberately drops the anchor, so a broad lead re-reads
   * the workspace instead of following a thread: on the 2026-08-02 canary ten
   * leads produced 6,527 candidates against the anchored sweep's 310. Code
   * supplies the counts; the model chooses the leads (CHAT-009, CHAT-011).
   */
  selectFrontierLeads?(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    question: string
    leads: Array<{
      value: string
      kind: EvidenceResearchFrontierTerm['kind']
      reason: EvidenceResearchFrontierTerm['reason']
      matches: number
    }>
    corpusSize: number
    signal: AbortSignal
  }): Promise<string[]>
  evaluateEvidence?(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    question: string
    findings: EvidenceResearchFindingInput[]
    reportFormat?: 'chronological_activity'
    signal: AbortSignal
  }): Promise<EvidenceResearchFindingInput[]>
  reduceChunk?(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    question: string
    chunkIndex: number
    examinedCount: number
    findings: EvidenceSynthesisFinding[]
    signal: AbortSignal
  }): Promise<EvidenceResearchReductionChunk>
  synthesize(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    question: string
    interim: Record<string, unknown>
    signal: AbortSignal
  }): Promise<EvidenceResearchAnswerSynthesis>
}
