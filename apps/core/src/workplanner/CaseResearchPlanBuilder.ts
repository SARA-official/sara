import type { EvidenceClaimProposal } from '../services/evidence/EvidenceSynthesizerService'
import {
  WORKPLANNER_PLAN_VERSION,
  type WorkPlannerBudgetProfile,
  type WorkPlannerPlan,
} from './types'

export const CASE_RESEARCH_CAPABILITY_ID = 'case.research'
export const CASE_RESEARCH_CAPABILITY_VERSION = '1.0.0'
export const CASE_RESEARCH_PLAN_VERSION = 'sara.case-research.plan.v1'

export interface CaseResearchPlanInput {
  goal: string
  title?: string | null
  start_refs: string[]
  claims: EvidenceClaimProposal[]
  budget_profile?: Extract<WorkPlannerBudgetProfile, 'balanced' | 'deep' | 'forensic'>
  include_visual_verification?: boolean
  files?: Array<{
    file_key: string
    source_ref: string
    display_name?: string | null
    relevance?: 'primary' | 'supporting' | 'context' | 'excluded'
    evidence_refs?: string[]
    visual_page_refs?: string[]
  }>
  people?: Array<{
    person_key: string
    source_ref?: string | null
    display_name: string
    role_text?: string | null
    relevance?: 'primary' | 'supporting' | 'context' | 'excluded'
    evidence_refs?: string[]
  }>
  false_positives?: Array<{
    candidate_ref: string
    reason_code: string
    explanation: string
    evidence_refs?: string[]
  }>
  limitations?: Array<{
    code: string
    severity: 'info' | 'warning' | 'blocking'
    message: string
    related_refs?: string[]
  }>
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function timeoutFor(profile: WorkPlannerBudgetProfile): number {
  if (profile === 'forensic') return 15 * 60_000
  if (profile === 'deep') return 4 * 60_000
  return 45_000
}

export function buildCaseResearchPlan(input: CaseResearchPlanInput): WorkPlannerPlan {
  const startRefs = unique(input.start_refs).slice(0, 12)
  if (startRefs.length === 0)
    throw new Error('Case research requires at least one exact source ref.')
  if (input.claims.length === 0)
    throw new Error('Case research requires at least one claim proposal.')
  const budgetProfile = input.budget_profile ?? 'deep'
  const traceNodes = startRefs.map((startRef, index) => ({
    node_key: `trace_${String(index + 1).padStart(2, '0')}`,
    node_type: 'prepared_lookup' as const,
    input: {
      operation: 'source_chain_trace',
      start_ref: startRef,
      include: [
        'message',
        'mirrored_sources',
        'attachments',
        'asset',
        'asset_versions',
        'source_file_metadata',
        'extracted_text_state',
        ...(input.include_visual_verification ? ['visual_pages'] : []),
      ],
    },
    required: true,
    priority: 300,
    cost_class: 'low' as const,
    latency_class: 'fast' as const,
    parallelizable: true,
    timeout_ms: Math.min(timeoutFor(budgetProfile), 60_000),
    max_attempts: 2,
  }))
  const traceKeys = traceNodes.map((node) => node.node_key)

  return {
    version: WORKPLANNER_PLAN_VERSION,
    capability_id: CASE_RESEARCH_CAPABILITY_ID,
    capability_version: CASE_RESEARCH_CAPABILITY_VERSION,
    budget_profile: budgetProfile,
    nodes: [
      ...traceNodes,
      {
        node_key: 'synthesize_claims',
        node_type: 'evidence_synthesize',
        depends_on: traceKeys,
        input: {
          operation: 'evidence_claim_synthesis',
          claims: input.claims,
        },
        required: true,
        priority: 200,
        cost_class: 'low',
        latency_class: 'fast',
        parallelizable: false,
        timeout_ms: 15_000,
        max_attempts: 1,
      },
      {
        node_key: 'persist_dossier',
        node_type: 'final_pack',
        depends_on: [...traceKeys, 'synthesize_claims'],
        input: {
          operation: 'evidence_dossier_persist',
          artifact_schema_version: 'sara.evidence-dossier.v1',
          case_type: 'forensic_evidence',
          profile: 'forensic_evidence',
          budget_profile: budgetProfile,
          goal: input.goal.trim(),
          title: input.title?.trim() || null,
          files: input.files ?? [],
          people: input.people ?? [],
          false_positives: input.false_positives ?? [],
          limitations: input.limitations ?? [],
        },
        required: true,
        priority: 100,
        cost_class: 'low',
        latency_class: 'fast',
        parallelizable: false,
        timeout_ms: 30_000,
        max_attempts: 1,
      },
    ],
    metadata: {
      case_research_plan_version: CASE_RESEARCH_PLAN_VERSION,
      exact_source_ref_count: startRefs.length,
      claim_count: input.claims.length,
      include_visual_verification: Boolean(input.include_visual_verification),
      raw_source_inspected: false,
      raw_bodies_included: false,
      file_bytes_accessed: false,
    },
  }
}
