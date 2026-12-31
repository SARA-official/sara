import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import {
  EvidenceDossierService,
  type CreateEvidenceDossierInput,
  type EvidenceDossierClaimInput,
  type EvidenceDossierFileInput,
  type EvidenceDossierLimitationInput,
  type EvidenceDossierContactInput,
  type EvidenceSourceSnapshot,
  type SafeJsonObject,
} from '../services/evidence/EvidenceDossierService'
import {
  EvidenceSynthesizerService,
  type EvidenceClaimProposal,
  type EvidenceSynthesisResult,
  type EvidenceVisualVerification,
  type SynthesizableSourceChainTrace,
} from '../services/evidence/EvidenceSynthesizerService'
import {
  SignatureStatusVerificationService,
  parseVisualEvidencePageRef,
} from '../services/evidence/SignatureStatusVerificationService'
import {
  PreparedSourceChainService,
  SOURCE_CHAIN_INCLUDE_OPTIONS,
  type PreparedSourceChainTrace,
  type SourceChainInclude,
} from '../services/prepared-metadata/PreparedSourceChainService'
import type {
  WorkPlannerNodeExecutionContext,
  WorkPlannerNodeExecutor,
} from './EmailRetrievalWorkPlannerNodeExecutor'
import type { WorkPlannerNodeExecutionResult, WorkPlannerNodeType } from './types'

const TRACE_SCHEMA = 'sara.workplanner.source-chain-trace-node.v1'
const SYNTHESIS_SCHEMA = 'sara.workplanner.evidence-synthesis-node.v1'
const DOSSIER_SCHEMA = 'sara.workplanner.evidence-dossier-node.v1'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.filter((item): item is string => typeof item === 'string' && item.length > 0)
        ),
      ]
    : []
}

function assertActive(context: WorkPlannerNodeExecutionContext): Promise<void> | void {
  context.signal.throwIfAborted()
  return context.isCancellationRequested().then((cancelled) => {
    if (cancelled) throw new DOMException('WorkPlanner cancellation requested.', 'AbortError')
  })
}

function safeTrace(trace: PreparedSourceChainTrace): SynthesizableSourceChainTrace {
  return {
    start_ref: trace.start_ref,
    root_ref: trace.root_ref,
    status: trace.status,
    completeness: trace.completeness,
    edges: trace.edges.map((edge) => ({
      from_ref: edge.from_ref,
      to_ref: edge.to_ref,
      edge_type: edge.edge_type,
      resolution_method: edge.resolution_method,
      confidence_kind: edge.confidence_kind,
      status: edge.status,
    })),
    visual_pages: trace.visual_pages.map((page) => ({ ref: page.ref, status: page.status })),
    limitations: trace.limitations,
  }
}

function dependencyValues(
  context: WorkPlannerNodeExecutionContext
): Array<Record<string, unknown>> {
  return Object.values(context.dependencyOutputs).map(record)
}

function traceOutputs(context: WorkPlannerNodeExecutionContext): Array<{
  trace: SynthesizableSourceChainTrace
  source_snapshots: EvidenceSourceSnapshot[]
}> {
  return dependencyValues(context).flatMap((output) => {
    const trace = record(output.trace) as unknown as SynthesizableSourceChainTrace
    const snapshots = Array.isArray(output.source_snapshots)
      ? (output.source_snapshots as EvidenceSourceSnapshot[])
      : []
    return trace.start_ref && trace.root_ref ? [{ trace, source_snapshots: snapshots }] : []
  })
}

function claimProposals(value: unknown): EvidenceClaimProposal[] {
  if (!Array.isArray(value)) throw new Error('Case research claims must be an array.')
  return value as EvidenceClaimProposal[]
}

export class PreparedSourceChainWorkPlannerNodeExecutor implements WorkPlannerNodeExecutor {
  constructor(private readonly sourceChains = new PreparedSourceChainService()) {}

  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean {
    return nodeType === 'prepared_lookup' && input.operation === 'source_chain_trace'
  }

  async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
    if (context.input.operation !== 'source_chain_trace') {
      throw new Error(`Unsupported prepared lookup operation: ${String(context.input.operation)}`)
    }
    const startRef = typeof context.input.start_ref === 'string' ? context.input.start_ref : ''
    if (!startRef) throw new Error('Source-chain tracing requires an exact start_ref.')
    const requestedInclude = strings(context.input.include)
    const include = requestedInclude.filter((item): item is SourceChainInclude =>
      (SOURCE_CHAIN_INCLUDE_OPTIONS as readonly string[]).includes(item)
    )
    await assertActive(context)
    // The run's requester is the acting user: every email the trace reads lies in that user's own
    // mailboxes, and a run without one reads no email at all.
    const trace = await this.sourceChains.trace({
      tenantId: context.tenantId,
      userId: context.requestedBy ?? null,
      startRef,
      include,
    })
    await assertActive(context)
    if (!trace) throw new Error(`No tenant-visible source chain resolved for ${startRef}.`)

    const projected = safeTrace(trace)
    const evidenceRefs = trace.source_snapshots.map((snapshot) => snapshot.source_ref)
    const visualPageRefs = trace.visual_pages
      .filter((page) => page.status === 'available')
      .map((page) => page.ref)
    return {
      status: 'completed',
      output: {
        schema: TRACE_SCHEMA,
        trace: projected,
        source_snapshots: trace.source_snapshots,
        source_chain_refs: evidenceRefs,
        evidence_refs: evidenceRefs,
        visual_page_refs: visualPageRefs,
        limitations: trace.limitations,
      },
      coverage: {
        completeness: trace.completeness,
        source_ref_count: evidenceRefs.length,
        visual_page_count: visualPageRefs.length,
      },
      safe_detail: {
        start_ref: trace.start_ref,
        completeness: trace.completeness,
        edge_count: trace.edges.length,
        visual_page_count: trace.visual_pages.length,
      },
    }
  }
}

export class EvidenceSynthesisWorkPlannerNodeExecutor implements WorkPlannerNodeExecutor {
  constructor(
    private readonly synthesizer = new EvidenceSynthesizerService(),
    private readonly signatureVerifier: Pick<
      SignatureStatusVerificationService,
      'verify'
    > | null = null
  ) {}

  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean {
    return nodeType === 'evidence_synthesize' && input.operation === 'evidence_claim_synthesis'
  }

  async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
    if (context.input.operation !== 'evidence_claim_synthesis') {
      throw new Error(
        `Unsupported evidence synthesis operation: ${String(context.input.operation)}`
      )
    }
    await assertActive(context)
    const traces = traceOutputs(context).map((item) => item.trace)
    if (traces.length === 0) throw new Error('Evidence synthesis requires traced source chains.')
    const claims = claimProposals(context.input.claims)
    const requestedVisualRefs = [
      ...new Set(
        claims
          .flatMap((claim) => claim.visual_page_refs ?? [])
          .filter((ref) => parseVisualEvidencePageRef(ref) !== null)
      ),
    ]
    let visualVerifications: EvidenceVisualVerification[] = []
    if (this.signatureVerifier && requestedVisualRefs.length > 0) {
      const verification = await this.signatureVerifier.verify({
        tenantId: context.tenantId,
        visualPageRefs: requestedVisualRefs,
        userId: context.requestedBy ?? null,
      })
      visualVerifications = verification.pages.map((page) => ({
        page_ref: page.page_ref,
        verification_status: page.verification_status,
        current: page.current,
      }))
    }
    const result = this.synthesizer.synthesize({
      traces,
      claims,
      visualVerifications,
    })
    const evidenceRefs = result.claims.flatMap((claim) => [
      ...claim.evidence_refs,
      ...claim.contradiction_refs,
      ...claim.visual_page_refs,
    ])
    return {
      status: 'completed',
      output: {
        schema: SYNTHESIS_SCHEMA,
        synthesis: result,
        evidence_refs: [...new Set(evidenceRefs)],
        contradiction_refs: [
          ...new Set(result.claims.flatMap((claim) => claim.contradiction_refs)),
        ],
        visual_page_refs: [...new Set(result.claims.flatMap((claim) => claim.visual_page_refs))],
      },
      coverage: result.coverage,
      safe_detail: {
        claim_count: result.claims.length,
        supported_claim_count: result.claims.filter((claim) => claim.status === 'supported').length,
        limitation_count: result.limitations.length,
      },
    }
  }
}

function synthesisOutput(context: WorkPlannerNodeExecutionContext): EvidenceSynthesisResult {
  const value = dependencyValues(context)
    .map((output) => output.synthesis)
    .find((item) => record(item).schema === 'sara.evidence-synthesis.v1')
  if (!value) throw new Error('Dossier persistence requires synthesized claims.')
  return value as EvidenceSynthesisResult
}

function dossierClaims(synthesis: EvidenceSynthesisResult): EvidenceDossierClaimInput[] {
  return synthesis.claims.map((claim) => ({
    claim_key: claim.claim_key,
    claim_type: claim.claim_type,
    claim_text: claim.statement,
    status: claim.status,
    contradiction_state: claim.status === 'contradicted' ? 'confirmed' : 'none',
    visual_verification_status:
      claim.claim_type === 'visual_signature' || claim.claim_type === 'visual_stamp'
        ? claim.visual_page_refs.length > 0
          ? 'verified'
          : 'unavailable'
        : 'not_applicable',
    evidence_refs: claim.evidence_refs,
    contradiction_refs: claim.contradiction_refs,
    visual_page_refs: claim.visual_page_refs,
    limitations: claim.limitations,
    metadata: { predicate: claim.predicate },
  }))
}

function inputLimitations(value: unknown): EvidenceDossierLimitationInput[] {
  if (!Array.isArray(value)) return []
  return value.map((item, index) => {
    const entry = record(item)
    const severity = entry.severity
    return {
      limitation_key: `input_${index + 1}`,
      category: typeof entry.code === 'string' ? entry.code : 'input_limitation',
      severity: severity === 'blocking' ? 'high' : severity === 'warning' ? 'medium' : 'low',
      statement:
        typeof entry.message === 'string' ? entry.message : 'A declared limitation applies.',
      source_refs: strings(entry.related_refs),
    }
  })
}

function stableArtifactKey(prefix: string, ref: string): string {
  return `${prefix}_${createHash('sha256').update(ref).digest('hex').slice(0, 24)}`
}

function fileLikeRef(ref: string): boolean {
  return /^(?:email_attachment|asset|asset_version|source_file_metadata|visual_evidence_page):/i.test(
    ref
  )
}

function dossierFiles(
  value: unknown,
  snapshotMap: ReadonlyMap<string, EvidenceSourceSnapshot>
): EvidenceDossierFileInput[] {
  const byRef = new Map<string, EvidenceDossierFileInput>()
  for (const ref of snapshotMap.keys()) {
    if (!fileLikeRef(ref)) continue
    byRef.set(ref, {
      file_key: stableArtifactKey('source', ref),
      source_ref: ref,
      relevance: 'context',
      verification_status: ref.startsWith('visual_evidence_page:') ? 'verified' : 'metadata_only',
      evidence_refs: [ref],
      visual_page_refs: ref.startsWith('visual_evidence_page:') ? [ref] : [],
    })
  }
  if (!Array.isArray(value)) return [...byRef.values()]
  for (const item of value) {
    const entry = record(item)
    const sourceRef = typeof entry.source_ref === 'string' ? entry.source_ref : ''
    if (!sourceRef || !snapshotMap.has(sourceRef)) continue
    const visualPageRefs = strings(entry.visual_page_refs).filter((ref) => snapshotMap.has(ref))
    byRef.set(sourceRef, {
      file_key:
        typeof entry.file_key === 'string' && entry.file_key.trim()
          ? entry.file_key.trim().slice(0, 200)
          : stableArtifactKey('file', sourceRef),
      source_ref: sourceRef,
      display_name: typeof entry.display_name === 'string' ? entry.display_name : null,
      relevance:
        entry.relevance === 'primary' ||
        entry.relevance === 'supporting' ||
        entry.relevance === 'excluded'
          ? entry.relevance
          : 'context',
      verification_status: visualPageRefs.length > 0 ? 'verified' : 'metadata_only',
      evidence_refs: strings(entry.evidence_refs).filter((ref) => snapshotMap.has(ref)),
      visual_page_refs: visualPageRefs,
    })
  }
  return [...byRef.values()]
}

function dossierPeople(
  value: unknown,
  snapshotMap: ReadonlyMap<string, EvidenceSourceSnapshot>
): EvidenceDossierContactInput[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const entry = record(item)
    const displayName = typeof entry.display_name === 'string' ? entry.display_name.trim() : ''
    const sourceRef = typeof entry.source_ref === 'string' ? entry.source_ref : null
    const evidenceRefs = strings(entry.evidence_refs).filter((ref) => snapshotMap.has(ref))
    if (
      !displayName ||
      (sourceRef && !snapshotMap.has(sourceRef)) ||
      (!sourceRef && evidenceRefs.length === 0)
    ) {
      return []
    }
    return [
      {
        person_key:
          typeof entry.person_key === 'string' && entry.person_key.trim()
            ? entry.person_key.trim().slice(0, 200)
            : stableArtifactKey('person', `${displayName}:${sourceRef ?? evidenceRefs.join(',')}`),
        source_ref: sourceRef,
        display_name: displayName,
        role_text: typeof entry.role_text === 'string' ? entry.role_text : null,
        relevance:
          entry.relevance === 'primary' ||
          entry.relevance === 'supporting' ||
          entry.relevance === 'excluded'
            ? entry.relevance
            : 'context',
        evidence_scope: ['evidence_dossier_create'],
        evidence_refs: evidenceRefs,
      },
    ]
  })
}

export class EvidenceDossierWorkPlannerNodeExecutor implements WorkPlannerNodeExecutor {
  constructor(
    db: Kysely<any> = getDatabase() as any,
    private readonly dossiers = new EvidenceDossierService(db)
  ) {}

  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean {
    return nodeType === 'final_pack' && input.operation === 'evidence_dossier_persist'
  }

  async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
    if (context.input.operation !== 'evidence_dossier_persist') {
      throw new Error(`Unsupported final-pack operation: ${String(context.input.operation)}`)
    }
    await assertActive(context)
    const traced = traceOutputs(context)
    const synthesis = synthesisOutput(context)
    const snapshotMap = new Map<string, EvidenceSourceSnapshot>()
    for (const item of traced) {
      for (const snapshot of item.source_snapshots) {
        const previous = snapshotMap.get(snapshot.source_ref)
        if (
          previous &&
          (previous.source_hash !== snapshot.source_hash ||
            previous.source_version !== snapshot.source_version)
        ) {
          throw new Error(`Conflicting source snapshots resolved for ${snapshot.source_ref}.`)
        }
        snapshotMap.set(snapshot.source_ref, snapshot)
      }
    }
    const sourceSnapshots = [...snapshotMap.values()]
    if (sourceSnapshots.length === 0) {
      throw new Error('Dossier persistence requires immutable source snapshots.')
    }

    const inputFalsePositives = Array.isArray(context.input.false_positives)
      ? context.input.false_positives
      : []
    const falsePositives = inputFalsePositives.flatMap((item) => {
      const entry = record(item)
      const candidateRef = typeof entry.candidate_ref === 'string' ? entry.candidate_ref : ''
      if (!candidateRef || !snapshotMap.has(candidateRef)) return []
      return [
        {
          candidate_ref: candidateRef,
          candidate_label: candidateRef,
          disposition: 'excluded' as const,
          exclusion_reason:
            typeof entry.explanation === 'string'
              ? entry.explanation
              : typeof entry.reason_code === 'string'
                ? entry.reason_code
                : 'Excluded by the case-research plan.',
          evidence_refs: strings(entry.evidence_refs).filter((ref) => snapshotMap.has(ref)),
          metadata: {
            reason_code:
              typeof entry.reason_code === 'string' ? entry.reason_code : 'not_specified',
          },
        },
      ]
    })
    const synthesisLimitations: EvidenceDossierLimitationInput[] = synthesis.limitations.map(
      (statement, index) => ({
        limitation_key: `synthesis_${index + 1}`,
        category: 'evidence_coverage',
        severity: 'medium',
        statement,
      })
    )
    const limitations = [
      ...inputLimitations(context.input.limitations).map((item) => ({
        ...item,
        source_refs: (item.source_refs ?? []).filter((ref) => snapshotMap.has(ref)),
      })),
      ...synthesisLimitations,
    ]
    const claims = dossierClaims(synthesis)
    const status =
      claims.every((claim) => claim.status === 'supported') && limitations.length === 0
        ? 'completed'
        : 'partial'
    const caseType =
      typeof context.input.case_type === 'string' ? context.input.case_type : 'forensic_evidence'
    const goal = typeof context.input.goal === 'string' ? context.input.goal.trim() : ''
    if (!goal) throw new Error('Dossier persistence requires a goal.')

    const createInput: CreateEvidenceDossierInput = {
      tenant_id: context.tenantId,
      // The dossier is built from the requester's own mailboxes, so it is readable only by them.
      requested_by: context.requestedBy ?? null,
      workplanner_run_id: context.runId,
      dossier_key: `case-research:${context.runId}`,
      case_type: caseType,
      goal,
      status,
      budget_profile:
        context.input.budget_profile === 'balanced' ||
        context.input.budget_profile === 'deep' ||
        context.input.budget_profile === 'forensic'
          ? context.input.budget_profile
          : 'forensic',
      freshness_status: 'current',
      contradiction_status: claims.some((claim) => claim.status === 'contradicted')
        ? 'present'
        : 'none',
      summary: {
        title: typeof context.input.title === 'string' ? context.input.title : goal,
        claim_count: claims.length,
        supported_claim_count: claims.filter((claim) => claim.status === 'supported').length,
      },
      coverage: synthesis.coverage as unknown as SafeJsonObject,
      coverage_limits: { limitation_count: limitations.length },
      trust: { calibrated: false },
      freshness: { source_snapshot_count: sourceSnapshots.length },
      contradiction: {
        contradicted_claim_count: claims.filter((claim) => claim.status === 'contradicted').length,
      },
      generation_metadata: {
        planner_node: context.nodeKey,
        raw_source_inspected: false,
        raw_bodies_included: false,
        file_bytes_accessed: false,
      },
      recommended_next_actions:
        status === 'partial' ? ['Resolve listed coverage gaps before making stronger claims.'] : [],
      source_snapshots: sourceSnapshots,
      claims,
      chains: traced.map((item, index) => ({
        chain_key: `trace_${index + 1}`,
        root_ref: item.trace.root_ref,
        status: item.trace.status === 'active' ? 'active' : 'unavailable',
        chain_quality:
          item.trace.completeness === 'complete'
            ? 'complete'
            : item.trace.completeness === 'metadata_only'
              ? 'metadata_only'
              : 'partial',
        source_refs: item.source_snapshots.map((snapshot) => snapshot.source_ref),
        steps: item.trace.edges.map((edge) => ({
          operation: edge.edge_type,
          source_ref: edge.to_ref,
        })),
        missing_steps: item.trace.limitations,
        coverage: { completeness: item.trace.completeness },
        limitations: item.trace.limitations,
      })),
      files: dossierFiles(context.input.files, snapshotMap),
      people: dossierPeople(context.input.people, snapshotMap),
      false_positives: falsePositives,
      limitations,
      reproduction_steps: traced.map((item, index) => ({
        step_number: index + 1,
        operation_key: 'source_chain_trace',
        instruction: 'Resolve the immutable prepared source chain for the exact source reference.',
        status: 'completed',
        input_refs: [item.trace.start_ref],
        expected_result: { source_chain_resolved: true },
        outcome: { completeness: item.trace.completeness },
      })),
    }
    const dossier = await this.dossiers.create(createInput)
    await assertActive(context)
    return {
      status: 'completed',
      output: {
        schema: DOSSIER_SCHEMA,
        dossier_ref: dossier.dossier_ref,
        dossier_refs: [dossier.dossier_ref],
        dossier_status: dossier.status,
        created: dossier.created,
        evidence_refs: claims.flatMap((claim) => claim.evidence_refs ?? []),
      },
      coverage: synthesis.coverage,
      safe_detail: {
        dossier_ref: dossier.dossier_ref,
        dossier_status: dossier.status,
        claim_count: claims.length,
        source_snapshot_count: sourceSnapshots.length,
      },
    }
  }
}
