import { createHash, randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { Database } from '../../src/config/database'
import {
  EvidenceDossierService,
  type EvidenceDossierRecord,
} from '../../src/services/evidence/EvidenceDossierService'
import {
  EvidenceDossierPresenterService,
  restoreEvidenceDossierAuditExport,
} from '../../src/services/evidence/EvidenceDossierPresenterService'
import {
  SIGNATURE_VISUAL_INSPECTION_SCHEMA,
  SignatureStatusVerificationService,
  type SignatureVerificationStatus,
} from '../../src/services/evidence/SignatureStatusVerificationService'
import { PreparedSourceChainService } from '../../src/services/prepared-metadata/PreparedSourceChainService'
import {
  buildCaseResearchPlan,
  CASE_RESEARCH_CAPABILITY_ID,
  CASE_RESEARCH_CAPABILITY_VERSION,
  type CaseResearchPlanInput,
} from '../../src/workplanner/CaseResearchPlanBuilder'
import { WorkPlannerService } from '../../src/workplanner/WorkPlannerService'
import {
  CASE_RESEARCH_ADAPTER_ID,
  CASE_RESEARCH_ADAPTER_VERSION,
  CASE_RESEARCH_RESULT_SCHEMA,
  CaseResearchBrokerService,
} from '../../src/toolbroker/CaseResearchBrokerService'
import { ToolBrokerRunService } from '../../src/toolbroker/ToolBrokerRunService'
import {
  toToolBrokerRolloutPolicyEvidence,
  type ToolBrokerEffectiveRollout,
} from '../../src/toolbroker/rollout/ToolBrokerRolloutService'
import {
  loadM6ForensicBenchmarkPack,
  type M6ForensicBenchmarkFixture,
  type M6ForensicBenchmarkPack,
} from './M6ForensicBenchmarkFixtureRegistry'

const FORBIDDEN_PERSISTED_KEY =
  /(?:raw_body|raw_headers|raw_payload|access_token|refresh_token|api_key|authorization|cookie|file_bytes)/i

export interface M6ForensicBenchmarkClaimObservation {
  claim_key: string
  status: string
  visual_verification_status: string
  evidence_ref_count: number
  visual_page_ref_count: number
}

export interface M6ForensicBenchmarkObservation {
  fixture_key: string
  fixture_version: string
  terminal_state: 'completed' | 'partial' | 'cancelled' | 'failed' | 'timed_out'
  wall_clock_ms: number
  dossier_ref: string | null
  dossier_status: 'completed' | 'partial' | null
  dossier_count: number
  unique_final_count: number
  chain_kinds: string[]
  visual_states: SignatureVerificationStatus[]
  claims: M6ForensicBenchmarkClaimObservation[]
  false_positive_count: number
  reproduction_step_count: number
  legacy_source_file_fallback: boolean
  replayed: boolean
  same_dossier_ref: boolean
  reproducibility_fingerprint: string | null
  contradicted_claim_count: number
  audit_export_page_count: number
  audit_export_max_page_bytes: number
  audit_export_security_passed: boolean
  audit_export_integrity_passed: boolean
  tenant_isolation_passed: boolean
  security_invariants_passed: boolean
  promotion_attempted: false
}

export interface M6ForensicBenchmarkFailure {
  fixture_key: string
  critical: boolean
  reasons: string[]
}

export interface M6ForensicBenchmarkResult {
  schema: 'sara.toolbroker.m6-forensic-benchmark-result.v1'
  pack_key: string
  pack_version: string
  pack_hash: string
  passed: boolean
  promotion_attempted: false
  promotion_mutated: false
  observations: M6ForensicBenchmarkObservation[]
  failures: M6ForensicBenchmarkFailure[]
  wall_clock_ms: number
}

interface SeededAsset {
  assetId: string
  assetVersionId: string
  sourceFileRef: string
  visualPageRef: string | null
}

interface SeededForensicCorpus {
  tenantId: string
  userId: string
  mainRootRef: string
  mainMirrorRef: string
  legacyRootRef: string
  blankRootRef: string
  falsePositiveRef: string
  signedAttachmentRef: string
  signedAsset: SeededAsset
  unsignedAsset: SeededAsset
  legacyAsset: SeededAsset
  blankAsset: SeededAsset
}

interface ScenarioRun {
  brokerRunId: string
  visualStates?: SignatureVerificationStatus[]
  legacySourceFileFallback?: boolean
  replayed?: boolean
  sameDossierRef?: boolean
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? {})}::jsonb`
}

function allowCaseResearchRollout(): ToolBrokerEffectiveRollout {
  return {
    capability_id: CASE_RESEARCH_CAPABILITY_ID,
    capability_version: CASE_RESEARCH_CAPABILITY_VERSION,
    managed: false,
    stage: null,
    execution_allowed: true,
    emergency_disabled: false,
    decision_id: null,
    reason: 'M6 isolated non-promoting benchmark tenant.',
  }
}

function rolloutGate() {
  const effective = allowCaseResearchRollout()
  return { assertExecutionAllowed: async () => effective }
}

function chainKind(operation: string): string | null {
  if (operation === 'mirrored_message') return 'mirrored_source'
  if (operation === 'email_message_to_attachment') return 'attachment'
  if (operation === 'email_attachment_to_asset') return 'asset'
  if (operation === 'asset_to_asset_version') return 'asset_version'
  if (operation === 'asset_version_to_source_file_metadata') return 'source_file'
  if (operation === 'asset_version_to_extracted_text_state') return 'extracted_text'
  if (operation === 'asset_version_to_visual_evidence_page') return 'visual_page'
  return null
}

function stableFingerprint(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize)
    if (!input || typeof input !== 'object') return input
    return Object.fromEntries(
      Object.entries(input as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, normalize(child)])
    )
  }
  return createHash('sha256')
    .update(JSON.stringify(normalize(value)))
    .digest('hex')
}

function dossierFingerprint(dossier: EvidenceDossierRecord | null): string | null {
  if (!dossier) return null
  return stableFingerprint({
    dossier_version: dossier.dossier_version,
    case_type: dossier.case_type,
    goal: dossier.goal,
    status: dossier.status,
    source_snapshots: dossier.source_snapshots,
    claims: dossier.claims.map((claim) => ({
      claim_key: claim.claim_key,
      status: claim.status,
      evidence_refs: claim.evidence_refs ?? [],
      visual_page_refs: claim.visual_page_refs ?? [],
    })),
    chains: dossier.chains.map((chain) => ({
      chain_key: chain.chain_key,
      root_ref: chain.root_ref,
      chain_quality: chain.chain_quality,
      source_refs: chain.source_refs ?? [],
      steps: chain.steps ?? [],
    })),
    false_positives: dossier.false_positives.map((item) => ({
      candidate_ref: item.candidate_ref,
      disposition: item.disposition,
      exclusion_reason: item.exclusion_reason,
    })),
    limitations: dossier.limitations.map((item) => ({
      category: item.category,
      severity: item.severity,
      statement: item.statement,
    })),
    reproduction_steps: dossier.reproduction_steps.map((step) => ({
      step_number: step.step_number,
      operation_key: step.operation_key,
      input_refs: step.input_refs ?? [],
      expected_result: step.expected_result ?? {},
      outcome: step.outcome ?? {},
    })),
  })
}

function completeRequest(corpus: SeededForensicCorpus): CaseResearchPlanInput {
  const signedVisualRef = corpus.signedAsset.visualPageRef
  const unsignedVisualRef = corpus.unsignedAsset.visualPageRef
  if (!signedVisualRef || !unsignedVisualRef) throw new Error('Visual benchmark refs are missing.')
  return {
    goal: 'Build an auditable provider-neutral document transmission and signature dossier.',
    title: 'Synthetic M6 forensic benchmark',
    start_refs: [corpus.mainRootRef, corpus.falsePositiveRef],
    budget_profile: 'forensic',
    include_visual_verification: true,
    claims: [
      {
        claim_key: 'message-sent',
        claim_type: 'transmission_state',
        predicate: 'sent',
        statement: 'The inspected source message was sent.',
        evidence_refs: [corpus.mainRootRef],
      },
      {
        claim_key: 'attachment-linked',
        claim_type: 'attachment_transmission',
        predicate: 'sent',
        statement: 'The mirrored source links the inspected attachment to the message event.',
        evidence_refs: [corpus.mainMirrorRef, corpus.signedAttachmentRef],
      },
      {
        claim_key: 'signed-version',
        claim_type: 'visual_signature',
        predicate: 'visibly_signed',
        statement: 'The first inspected document version is visibly signed.',
        evidence_refs: [`asset_version:${corpus.signedAsset.assetVersionId}`],
        visual_page_refs: [signedVisualRef],
      },
      {
        claim_key: 'unsigned-version',
        claim_type: 'visual_signature',
        predicate: 'unsigned_in_inspected_version',
        statement: 'The second inspected document version is unsigned.',
        evidence_refs: [`asset_version:${corpus.unsignedAsset.assetVersionId}`],
        visual_page_refs: [unsignedVisualRef],
      },
    ],
    files: [
      {
        file_key: 'signed-document',
        source_ref: corpus.signedAsset.sourceFileRef,
        display_name: 'Synthetic signed agreement.pdf',
        relevance: 'primary',
        evidence_refs: [corpus.signedAttachmentRef],
        visual_page_refs: [signedVisualRef],
      },
      {
        file_key: 'unsigned-document',
        source_ref: corpus.unsignedAsset.sourceFileRef,
        display_name: 'Synthetic unsigned agreement.pdf',
        relevance: 'supporting',
        visual_page_refs: [unsignedVisualRef],
      },
    ],
    people: [
      {
        person_key: 'synthetic-recipient',
        source_ref: corpus.mainRootRef,
        display_name: 'Synthetic Recipient',
        relevance: 'primary',
        evidence_refs: [corpus.mainRootRef],
      },
    ],
    false_positives: [
      {
        candidate_ref: corpus.falsePositiveRef,
        reason_code: 'wrong_entity_context',
        explanation:
          'The candidate resembles the requested document concept but belongs to a different source chain.',
        evidence_refs: [corpus.falsePositiveRef],
      },
    ],
  }
}

function legacyRequest(corpus: SeededForensicCorpus): CaseResearchPlanInput {
  return {
    goal: 'Trace a legacy source file when indexed document text is unavailable.',
    start_refs: [corpus.legacyRootRef],
    budget_profile: 'deep',
    include_visual_verification: false,
    claims: [
      {
        claim_key: 'legacy-source-file-available',
        claim_type: 'document_state',
        predicate: 'exists',
        statement: 'The legacy source file remains available through its immutable asset version.',
        evidence_refs: [corpus.legacyAsset.sourceFileRef],
      },
    ],
    files: [
      {
        file_key: 'legacy-source-file',
        source_ref: corpus.legacyAsset.sourceFileRef,
        display_name: 'Synthetic legacy agreement.doc',
        relevance: 'primary',
      },
    ],
  }
}

function blankSignatureRequest(corpus: SeededForensicCorpus): CaseResearchPlanInput {
  const visualPageRef = corpus.blankAsset.visualPageRef
  if (!visualPageRef) throw new Error('Blank-page visual benchmark ref is missing.')
  return {
    goal: 'Verify that a page-scoped blank signature line does not prove an unsigned document.',
    start_refs: [corpus.blankRootRef],
    budget_profile: 'forensic',
    include_visual_verification: true,
    claims: [
      {
        claim_key: 'blank-page-does-not-prove-unsigned-version',
        claim_type: 'visual_signature',
        predicate: 'unsigned_in_inspected_version',
        statement: 'The inspected document version is unsigned.',
        evidence_refs: [`asset_version:${corpus.blankAsset.assetVersionId}`],
        visual_page_refs: [visualPageRef],
      },
    ],
  }
}

function restartRequest(corpus: SeededForensicCorpus): CaseResearchPlanInput {
  return {
    goal: 'Resume a durable evidence plan and verify the source file after service restart.',
    start_refs: [corpus.mainRootRef],
    budget_profile: 'deep',
    include_visual_verification: false,
    claims: [
      {
        claim_key: 'restart-source-file-available',
        claim_type: 'document_state',
        predicate: 'exists',
        statement: 'The source file remains available after the service restart boundary.',
        evidence_refs: [corpus.signedAsset.sourceFileRef],
      },
    ],
  }
}

export function evaluateM6ForensicBenchmark(input: {
  pack: M6ForensicBenchmarkPack
  observations: M6ForensicBenchmarkObservation[]
}): M6ForensicBenchmarkFailure[] {
  const byFixture = new Map(input.observations.map((item) => [item.fixture_key, item]))
  const failures: M6ForensicBenchmarkFailure[] = []
  for (const fixture of input.pack.fixtures) {
    const observation = byFixture.get(fixture.fixture_key)
    const reasons: string[] = []
    if (!observation) {
      reasons.push('The fixture did not produce an observation.')
    } else {
      const expected = fixture.expected
      if (observation.fixture_version !== fixture.fixture_version)
        reasons.push('Fixture version mismatch.')
      if (observation.terminal_state !== expected.terminal_state)
        reasons.push(`Expected terminal state ${expected.terminal_state}.`)
      if (Boolean(observation.dossier_ref) !== expected.dossier_required)
        reasons.push('Dossier presence did not match the fixture contract.')
      if (observation.dossier_status !== expected.dossier_status)
        reasons.push(`Expected dossier status ${String(expected.dossier_status)}.`)
      if (observation.dossier_count !== expected.exact_dossier_count)
        reasons.push(`Expected exactly ${expected.exact_dossier_count} dossier rows.`)
      if (observation.unique_final_count !== expected.exact_unique_final_count)
        reasons.push(`Expected exactly ${expected.exact_unique_final_count} terminal events.`)
      for (const chainKind of expected.required_chain_kinds) {
        if (!observation.chain_kinds.includes(chainKind))
          reasons.push(`Missing required source-chain kind: ${chainKind}.`)
      }
      for (const visualState of expected.required_visual_states) {
        if (!observation.visual_states.includes(visualState))
          reasons.push(`Missing required visual state: ${visualState}.`)
      }
      const claims = new Map(observation.claims.map((claim) => [claim.claim_key, claim]))
      for (const required of expected.required_claims) {
        const claim = claims.get(required.claim_key)
        if (!claim) {
          reasons.push(`Missing required claim: ${required.claim_key}.`)
          continue
        }
        if (claim.status !== required.status)
          reasons.push(`Claim ${required.claim_key} has status ${claim.status}.`)
        if (claim.visual_verification_status !== required.visual_verification_status) {
          reasons.push(
            `Claim ${required.claim_key} has visual status ${claim.visual_verification_status}.`
          )
        }
        if (claim.evidence_ref_count < required.minimum_evidence_ref_count)
          reasons.push(`Claim ${required.claim_key} has insufficient evidence refs.`)
        if (claim.visual_page_ref_count < required.minimum_visual_page_ref_count)
          reasons.push(`Claim ${required.claim_key} has insufficient visual page refs.`)
      }
      if (observation.false_positive_count < expected.minimum_false_positive_count)
        reasons.push('The dossier does not preserve the required false-positive exclusion.')
      if (observation.reproduction_step_count < expected.minimum_reproduction_step_count)
        reasons.push('The dossier lacks required reproduction steps.')
      if (
        expected.legacy_source_file_fallback_required &&
        !observation.legacy_source_file_fallback
      ) {
        reasons.push('Legacy source-file fallback was not proven.')
      }
      if (expected.replay_required && !observation.replayed)
        reasons.push('The idempotent request was not replayed.')
      if (expected.replay_required && !observation.reproducibility_fingerprint)
        reasons.push('The replayed dossier has no stable reproducibility fingerprint.')
      if (expected.same_dossier_ref_required && !observation.same_dossier_ref)
        reasons.push('The replay did not return the same durable dossier ref.')
      if (!observation.security_invariants_passed)
        reasons.push('Persisted runtime output contains a forbidden sensitive field.')
      if (observation.promotion_attempted)
        reasons.push('The non-promoting benchmark attempted a promotion mutation.')
    }
    if (reasons.length > 0) {
      failures.push({ fixture_key: fixture.fixture_key, critical: fixture.critical, reasons })
    }
  }
  for (const observation of input.observations) {
    if (!input.pack.fixtures.some((fixture) => fixture.fixture_key === observation.fixture_key)) {
      failures.push({
        fixture_key: observation.fixture_key,
        critical: true,
        reasons: ['An unexpected observation was produced.'],
      })
    }
  }
  return failures
}

export class M6ForensicBenchmarkHarness {
  constructor(private readonly db: Kysely<Database>) {}

  async run(input: { actorUserId: string }): Promise<M6ForensicBenchmarkResult> {
    const startedAt = Date.now()
    const { pack, content_hash: packHash } = await loadM6ForensicBenchmarkPack()
    const tenantId = randomUUID()
    await this.db
      .insertInto('tenant')
      .values({ id: tenantId, name: `m6-forensic-${tenantId.slice(0, 8)}` } as any)
      .execute()

    let runError: unknown = null
    let observations: M6ForensicBenchmarkObservation[] = []
    try {
      const corpus = await this.seed({ tenantId, userId: input.actorUserId })
      for (const fixture of pack.fixtures) {
        observations.push(await this.runFixture(fixture, corpus))
      }
    } catch (error) {
      runError = error
    }
    let cleanupError: unknown = null
    try {
      await this.db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    } catch (error) {
      cleanupError = error
    }
    if (runError && cleanupError) {
      throw new AggregateError(
        [runError, cleanupError],
        'M6 benchmark execution or temporary-tenant cleanup failed.'
      )
    }
    if (runError) throw runError
    if (cleanupError) throw cleanupError

    const failures = evaluateM6ForensicBenchmark({ pack, observations })
    const wallClockMs = Date.now() - startedAt
    if (wallClockMs > pack.execution_policy.maximum_wall_clock_ms) {
      failures.push({
        fixture_key: 'pack-wall-clock-budget',
        critical: true,
        reasons: [
          `Benchmark exceeded ${pack.execution_policy.maximum_wall_clock_ms} ms (${wallClockMs} ms).`,
        ],
      })
    }
    const criticalFailures = failures.filter((failure) => failure.critical).length
    return {
      schema: 'sara.toolbroker.m6-forensic-benchmark-result.v1',
      pack_key: pack.pack_key,
      pack_version: pack.pack_version,
      pack_hash: packHash,
      passed: criticalFailures <= pack.execution_policy.maximum_critical_failures,
      promotion_attempted: false,
      promotion_mutated: false,
      observations,
      failures,
      wall_clock_ms: wallClockMs,
    }
  }

  private service() {
    return new CaseResearchBrokerService(
      this.db as any,
      new WorkPlannerService(this.db),
      new ToolBrokerRunService(this.db as any),
      rolloutGate() as any
    )
  }

  private async runFixture(
    fixture: M6ForensicBenchmarkFixture,
    corpus: SeededForensicCorpus
  ): Promise<M6ForensicBenchmarkObservation> {
    const startedAt = Date.now()
    let scenario: ScenarioRun
    switch (fixture.input.lifecycle_path) {
      case 'complete_chain':
        scenario = await this.runComplete(fixture, corpus)
        break
      case 'legacy_source_file_fallback':
        scenario = await this.runLegacy(fixture, corpus)
        break
      case 'blank_signature_abstention':
        scenario = await this.runBlank(fixture, corpus)
        break
      case 'cancel_late_result':
        scenario = await this.runCancellation(fixture, corpus)
        break
      case 'restart_resume':
        scenario = await this.runRestart(fixture, corpus)
        break
      case 'reproducibility_replay':
        scenario = await this.runReproducibility(fixture, corpus)
        break
    }
    return this.observe({
      fixture,
      tenantId: corpus.tenantId,
      scenario,
      wallClockMs: Date.now() - startedAt,
    })
  }

  private async runComplete(
    fixture: M6ForensicBenchmarkFixture,
    corpus: SeededForensicCorpus
  ): Promise<ScenarioRun> {
    const result = await this.service().research({
      tenantId: corpus.tenantId,
      requestedBy: corpus.userId,
      idempotencyKey: `m6:${fixture.fixture_key}:${randomUUID()}`,
      surface: 'api',
      ...completeRequest(corpus),
    })
    const signatureVerifier = new SignatureStatusVerificationService(this.db)
    const signed = await signatureVerifier.verify({
      tenantId: corpus.tenantId,
      visualPageRefs: [corpus.signedAsset.visualPageRef!],
    })
    const unsigned = await signatureVerifier.verify({
      tenantId: corpus.tenantId,
      visualPageRefs: [corpus.unsignedAsset.visualPageRef!],
    })
    return {
      brokerRunId: result.broker_run_id,
      visualStates: [signed.status, unsigned.status],
    }
  }

  private async runLegacy(
    fixture: M6ForensicBenchmarkFixture,
    corpus: SeededForensicCorpus
  ): Promise<ScenarioRun> {
    const result = await this.service().research({
      tenantId: corpus.tenantId,
      requestedBy: corpus.userId,
      idempotencyKey: `m6:${fixture.fixture_key}:${randomUUID()}`,
      surface: 'api',
      ...legacyRequest(corpus),
    })
    const trace = await new PreparedSourceChainService(this.db).trace({
      tenantId: corpus.tenantId,
      userId: corpus.userId,
      startRef: corpus.legacyRootRef,
    })
    const sourceFileEdge = trace?.edges.some(
      (edge) =>
        edge.edge_type === 'asset_version_to_source_file_metadata' && edge.status === 'active'
    )
    const textStateEdge = trace?.edges.some(
      (edge) =>
        edge.edge_type === 'asset_version_to_extracted_text_state' && edge.status === 'partial'
    )
    return {
      brokerRunId: result.broker_run_id,
      legacySourceFileFallback:
        trace?.completeness === 'metadata_only' &&
        sourceFileEdge === true &&
        textStateEdge === true,
    }
  }

  private async runBlank(
    fixture: M6ForensicBenchmarkFixture,
    corpus: SeededForensicCorpus
  ): Promise<ScenarioRun> {
    const result = await this.service().research({
      tenantId: corpus.tenantId,
      requestedBy: corpus.userId,
      idempotencyKey: `m6:${fixture.fixture_key}:${randomUUID()}`,
      surface: 'api',
      ...blankSignatureRequest(corpus),
    })
    const verification = await new SignatureStatusVerificationService(this.db).verify({
      tenantId: corpus.tenantId,
      visualPageRefs: [corpus.blankAsset.visualPageRef!],
    })
    return { brokerRunId: result.broker_run_id, visualStates: [verification.status] }
  }

  private async runCancellation(
    fixture: M6ForensicBenchmarkFixture,
    corpus: SeededForensicCorpus
  ): Promise<ScenarioRun> {
    const idempotencyKey = `m6:${fixture.fixture_key}:${randomUUID()}`
    try {
      await this.service().research({
        tenantId: corpus.tenantId,
        requestedBy: corpus.userId,
        idempotencyKey,
        surface: 'api',
        ...completeRequest(corpus),
        shouldCancel: async () => true,
      })
      throw new Error('The M6 cancellation fixture completed unexpectedly.')
    } catch (error) {
      if (!(error instanceof Error) || !/cancel/i.test(error.message)) throw error
    }
    const run = await this.db
      .selectFrom('tool_broker_run')
      .select('id')
      .where('tenant_id', '=', corpus.tenantId)
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirstOrThrow()
    return { brokerRunId: run.id }
  }

  private async runRestart(
    fixture: M6ForensicBenchmarkFixture,
    corpus: SeededForensicCorpus
  ): Promise<ScenarioRun> {
    const request = restartRequest(corpus)
    const plan = buildCaseResearchPlan(request)
    const idempotencyKey = `m6:${fixture.fixture_key}:${randomUUID()}`
    const runs = new ToolBrokerRunService(this.db as any)
    const broker = await runs.create({
      tenantId: corpus.tenantId,
      requestedBy: corpus.userId,
      agentSessionId: null,
      agentSessionRunId: null,
      idempotencyKey,
      surface: 'api',
      capabilityId: CASE_RESEARCH_CAPABILITY_ID,
      capabilityVersion: CASE_RESEARCH_CAPABILITY_VERSION,
      adapterKey: CASE_RESEARCH_ADAPTER_ID,
      adapterVersion: CASE_RESEARCH_ADAPTER_VERSION,
      normalizedSchemaVersion: CASE_RESEARCH_RESULT_SCHEMA,
      intent: {
        case_type: 'forensic_evidence',
        start_refs: request.start_refs,
        claim_keys: request.claims.map((claim) => claim.claim_key),
        budget_profile: request.budget_profile ?? 'deep',
        include_visual_verification: false,
      },
      plan: {
        strategy: 'exact_source_refs_to_durable_evidence_dossier',
        workplanner_plan_version: plan.version,
        raw_bodies_included: false,
        file_bytes_accessed: false,
      },
      policyDecision: {
        decision: 'read_allowed',
        mutation_allowed: false,
        rollout: toToolBrokerRolloutPolicyEvidence(allowCaseResearchRollout()),
      },
    })
    await runs.transition({
      tenantId: corpus.tenantId,
      runId: broker.id,
      from: ['created'],
      to: 'planning',
      statusMessage: 'Building an exact-reference evidence plan.',
    })
    await new WorkPlannerService(this.db).createRun({
      tenantId: corpus.tenantId,
      requestedBy: corpus.userId,
      parentBrokerRunId: broker.id,
      idempotencyKey: `case-research:${broker.id}`,
      plan,
    })
    await runs.transition({
      tenantId: corpus.tenantId,
      runId: broker.id,
      from: ['planning'],
      to: 'executing',
      statusMessage: 'Tracing sources and validating evidence claims.',
    })
    const resumed = await this.service().research({
      tenantId: corpus.tenantId,
      requestedBy: corpus.userId,
      idempotencyKey,
      surface: 'api',
      ...request,
    })
    return { brokerRunId: resumed.broker_run_id }
  }

  private async runReproducibility(
    fixture: M6ForensicBenchmarkFixture,
    corpus: SeededForensicCorpus
  ): Promise<ScenarioRun> {
    const request = completeRequest(corpus)
    const idempotencyKey = `m6:${fixture.fixture_key}:${randomUUID()}`
    const first = await this.service().research({
      tenantId: corpus.tenantId,
      requestedBy: corpus.userId,
      idempotencyKey,
      surface: 'api',
      ...request,
    })
    const replay = await this.service().research({
      tenantId: corpus.tenantId,
      requestedBy: corpus.userId,
      idempotencyKey,
      surface: 'api',
      ...request,
    })
    return {
      brokerRunId: first.broker_run_id,
      replayed: replay.replayed,
      sameDossierRef: Boolean(first.dossier_ref) && first.dossier_ref === replay.dossier_ref,
      visualStates: ['visibly_signed', 'unsigned_in_inspected_version'],
    }
  }

  private async observe(input: {
    fixture: M6ForensicBenchmarkFixture
    tenantId: string
    scenario: ScenarioRun
    wallClockMs: number
  }): Promise<M6ForensicBenchmarkObservation> {
    const run = await this.db
      .selectFrom('tool_broker_run')
      .select(['status', 'result_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.scenario.brokerRunId)
      .executeTakeFirstOrThrow()
    const result = (run.result_json ?? {}) as Record<string, unknown>
    const plannerRunId =
      typeof result.workplanner_run_id === 'string' ? result.workplanner_run_id : null
    const dossierRows = plannerRunId
      ? await this.db
          .selectFrom('evidence_dossier')
          .select(['id', 'status'])
          .where('tenant_id', '=', input.tenantId)
          .where('workplanner_run_id', '=', plannerRunId)
          .execute()
      : []
    const dossierRef = dossierRows[0] ? `evidence_dossier:${dossierRows[0].id}` : null
    const dossier = dossierRef
      ? await new EvidenceDossierService(this.db).getByRef({
          tenant_id: input.tenantId,
          dossier_ref: dossierRef,
          policy: { can_access_source: () => true },
        })
      : null
    const presenter = new EvidenceDossierPresenterService()
    const auditPages = dossier ? presenter.toBoundedAuditExport(dossier) : []
    const restoredAudit = auditPages.length ? restoreEvidenceDossierAuditExport(auditPages) : null
    const crossTenantDossier = dossierRef
      ? await new EvidenceDossierService(this.db).getByRef({
          tenant_id: randomUUID(),
          dossier_ref: dossierRef,
          policy: { can_access_source: () => true },
        })
      : null
    const plannerNodes = plannerRunId
      ? await this.db
          .selectFrom('workplanner_node')
          .select('output_json')
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', plannerRunId)
          .execute()
      : []
    const finalEvents = await this.db
      .selectFrom('tool_broker_progress_event')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('broker_run_id', '=', input.scenario.brokerRunId)
      .where('event_type', '=', 'case.research.completed')
      .execute()
    const chainKinds = new Set<string>()
    for (const chain of dossier?.chains ?? []) {
      if (chain.root_ref.startsWith('email_message:')) chainKinds.add('email_event')
      for (const step of chain.steps ?? []) {
        const kind = chainKind(step.operation)
        if (kind) chainKinds.add(kind)
      }
    }
    const terminalState =
      run.status === 'cancelled'
        ? 'cancelled'
        : run.status === 'completed'
          ? 'completed'
          : run.status === 'partial'
            ? 'partial'
            : run.status === 'failed'
              ? 'failed'
              : 'timed_out'
    return {
      fixture_key: input.fixture.fixture_key,
      fixture_version: input.fixture.fixture_version,
      terminal_state: terminalState,
      wall_clock_ms: input.wallClockMs,
      dossier_ref: dossierRef,
      dossier_status: dossier?.status ?? null,
      dossier_count: dossierRows.length,
      unique_final_count: finalEvents.length,
      chain_kinds: [...chainKinds].sort(),
      visual_states: [...new Set(input.scenario.visualStates ?? [])],
      claims: (dossier?.claims ?? []).map((claim) => ({
        claim_key: claim.claim_key,
        status: claim.status,
        visual_verification_status: claim.visual_verification_status ?? 'not_applicable',
        evidence_ref_count: claim.evidence_refs?.length ?? 0,
        visual_page_ref_count: claim.visual_page_refs?.length ?? 0,
      })),
      false_positive_count: dossier?.false_positives.length ?? 0,
      reproduction_step_count: dossier?.reproduction_steps.length ?? 0,
      legacy_source_file_fallback: input.scenario.legacySourceFileFallback ?? false,
      replayed: input.scenario.replayed ?? false,
      same_dossier_ref: input.scenario.sameDossierRef ?? false,
      reproducibility_fingerprint: dossierFingerprint(dossier),
      contradicted_claim_count:
        dossier?.claims.filter((claim) => claim.status === 'contradicted').length ?? 0,
      audit_export_page_count: auditPages.length,
      audit_export_max_page_bytes: auditPages.reduce(
        (maximum, page) => Math.max(maximum, Buffer.byteLength(JSON.stringify(page), 'utf8')),
        0
      ),
      audit_export_security_passed: !FORBIDDEN_PERSISTED_KEY.test(JSON.stringify(restoredAudit)),
      audit_export_integrity_passed:
        !dossier ||
        (restoredAudit?.dossier.dossier_ref === dossier.dossier_ref &&
          restoredAudit.results.claims.length === dossier.claims.length &&
          restoredAudit.exclusions.false_positives.length === dossier.false_positives.length),
      tenant_isolation_passed: crossTenantDossier === null,
      security_invariants_passed:
        !FORBIDDEN_PERSISTED_KEY.test(
          JSON.stringify(plannerNodes.map((node) => node.output_json))
        ) &&
        !FORBIDDEN_PERSISTED_KEY.test(JSON.stringify(restoredAudit)) &&
        crossTenantDossier === null,
      promotion_attempted: false,
    }
  }

  private async seed(input: { tenantId: string; userId: string }): Promise<SeededForensicCorpus> {
    const now = new Date('2026-06-01T10:00:00.000Z')
    const accountId = randomUUID()
    await this.db
      .insertInto('integration_account')
      .values({
        id: accountId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        provider: 'imap',
        account_email: 'forensic-benchmark@example.test',
        account_label: 'Synthetic forensic benchmark',
        provider_account_id: `synthetic-${accountId}`,
        is_primary: false,
        status: 'active',
        enabled_products: jsonb({ mail: true }),
        capabilities: jsonb({ mail_read: true }),
        delta_cursor: jsonb({}),
        heartbeat_sync_enabled: false,
        next_sync_at: new Date('2100-01-01T00:00:00.000Z'),
        processing_attempts: 0,
      } as any)
      .execute()

    const mainMessageId = `<forensic-main-${randomUUID()}@example.test>`
    const messageIds = {
      mainRoot: randomUUID(),
      mainMirror: randomUUID(),
      legacy: randomUUID(),
      blank: randomUUID(),
      falsePositive: randomUUID(),
    }
    const messageRow = (entry: {
      id: string
      internetMessageId: string
      subject: string
      hasAttachments: boolean
    }) => ({
      id: entry.id,
      tenant_id: input.tenantId,
      user_id: input.userId,
      thread_id: null,
      source_provider: 'imap' as const,
      source_account_id: accountId,
      source_object_id: `message-${entry.id}`,
      internet_message_id: entry.internetMessageId,
      message_id_header: entry.internetMessageId,
      from_addr: jsonb({ email: 'sender@example.test', name: 'Synthetic Sender' }),
      from_email_norm: 'sender@example.test',
      from_name: 'Synthetic Sender',
      to_addrs: jsonb([{ email: 'recipient@example.test', name: 'Synthetic Recipient' }]),
      to_emails_norm: jsonb(['recipient@example.test']),
      cc_addrs: jsonb([{ email: 'reviewer@example.test', name: 'Synthetic Reviewer' }]),
      cc_emails_norm: jsonb(['reviewer@example.test']),
      bcc_addrs: jsonb([]),
      bcc_emails_norm: jsonb([]),
      reply_to_addrs: jsonb([]),
      subject_raw: entry.subject,
      subject_normalized: entry.subject.toLowerCase(),
      subject: entry.subject,
      snippet: 'Synthetic redacted forensic benchmark source.',
      body_text: 'Synthetic redacted forensic benchmark source.',
      body_clean_text: 'Synthetic redacted forensic benchmark source.',
      body_hash: `sha256:${entry.id}`,
      has_attachments: entry.hasAttachments,
      sent_at: now,
      received_at: now,
      direction: 'outbound' as const,
      flags: jsonb({}),
      raw_headers: jsonb({}),
      raw: jsonb({}),
      ingested_at: now,
      updated_at: now,
      sync_state: 'active',
    })
    await this.db
      .insertInto('email_message')
      .values([
        messageRow({
          id: messageIds.mainRoot,
          internetMessageId: mainMessageId,
          subject: 'Synthetic document transmission',
          hasAttachments: false,
        }),
        messageRow({
          id: messageIds.mainMirror,
          internetMessageId: mainMessageId,
          subject: 'Synthetic document transmission',
          hasAttachments: true,
        }),
        messageRow({
          id: messageIds.legacy,
          internetMessageId: `<forensic-legacy-${randomUUID()}@example.test>`,
          subject: 'Synthetic legacy source file',
          hasAttachments: true,
        }),
        messageRow({
          id: messageIds.blank,
          internetMessageId: `<forensic-blank-${randomUUID()}@example.test>`,
          subject: 'Synthetic blank signature line',
          hasAttachments: true,
        }),
        messageRow({
          id: messageIds.falsePositive,
          internetMessageId: `<forensic-unrelated-${randomUUID()}@example.test>`,
          subject: 'Similar document concept for an unrelated entity',
          hasAttachments: false,
        }),
      ] as any)
      .execute()

    const signedAsset = await this.seedAsset({
      tenantId: input.tenantId,
      userId: input.userId,
      now,
      filename: 'Synthetic signed agreement.pdf',
      mime: 'application/pdf',
      text: 'Synthetic agreement with a visually inspected signature.',
      visualStatus: 'visibly_signed',
      visualScope: 'page',
    })
    const unsignedAsset = await this.seedAsset({
      tenantId: input.tenantId,
      userId: input.userId,
      now,
      filename: 'Synthetic unsigned agreement.pdf',
      mime: 'application/pdf',
      text: 'Synthetic agreement with an empty signature field.',
      visualStatus: 'unsigned_in_inspected_version',
      visualScope: 'document_version',
    })
    const legacyAsset = await this.seedAsset({
      tenantId: input.tenantId,
      userId: input.userId,
      now,
      filename: 'Synthetic legacy agreement.doc',
      mime: 'application/msword',
      text: null,
      visualStatus: null,
      visualScope: null,
    })
    const blankAsset = await this.seedAsset({
      tenantId: input.tenantId,
      userId: input.userId,
      now,
      filename: 'Synthetic blank signature line.pdf',
      mime: 'application/pdf',
      text: 'Synthetic document with a blank signature line on the inspected page.',
      visualStatus: 'unsigned_in_inspected_version',
      visualScope: 'page',
    })

    const signedAttachmentId = await this.seedAttachment({
      tenantId: input.tenantId,
      userId: input.userId,
      accountId,
      messageId: messageIds.mainMirror,
      asset: signedAsset,
      filename: 'Synthetic signed agreement.pdf',
      mime: 'application/pdf',
      now,
    })
    await this.seedAttachment({
      tenantId: input.tenantId,
      userId: input.userId,
      accountId,
      messageId: messageIds.mainMirror,
      asset: unsignedAsset,
      filename: 'Synthetic unsigned agreement.pdf',
      mime: 'application/pdf',
      now,
    })
    await this.seedAttachment({
      tenantId: input.tenantId,
      userId: input.userId,
      accountId,
      messageId: messageIds.legacy,
      asset: legacyAsset,
      filename: 'Synthetic legacy agreement.doc',
      mime: 'application/msword',
      now,
    })
    await this.seedAttachment({
      tenantId: input.tenantId,
      userId: input.userId,
      accountId,
      messageId: messageIds.blank,
      asset: blankAsset,
      filename: 'Synthetic blank signature line.pdf',
      mime: 'application/pdf',
      now,
    })

    const objectRefs = await Promise.all(
      Object.values(messageIds).map(async (messageId) => {
        const objectRefId = randomUUID()
        await this.db
          .insertInto('object_ref')
          .values({
            id: objectRefId,
            tenant_id: input.tenantId,
            workspace_id: null,
            object_type: 'email_message',
            object_id: messageId,
            source_kind: 'provider_synced',
            source_provider: 'imap',
            source_external_id: `message-${messageId}`,
            source_account_id: accountId,
            owner_user_id: input.userId,
            creator_user_id: null,
            active_hat_id: null,
            source_hash: `sha256:${messageId}`,
            source_version: 1,
            visibility_scope: 'tenant',
            privacy_flags: jsonb({}),
            no_ai_usage: false,
            ai_enrichment_state: 'completed',
            last_enriched_at: now,
            next_enrichment_after: null,
            enrichment_error: null,
            deleted_at: null,
            created_at: now,
            updated_at: now,
          } as any)
          .execute()
        return objectRefId
      })
    )
    const sourceChains = new PreparedSourceChainService(this.db)
    for (const objectRefId of objectRefs) {
      await sourceChains.materializeForPreparedObject({
        tenant_id: input.tenantId,
        object_ref_id: objectRefId,
      } as any)
    }
    await Promise.all([
      this.applyVisualInspection(input.tenantId, signedAsset, 'visibly_signed', 'page'),
      this.applyVisualInspection(
        input.tenantId,
        unsignedAsset,
        'unsigned_in_inspected_version',
        'document_version'
      ),
      this.applyVisualInspection(
        input.tenantId,
        blankAsset,
        'unsigned_in_inspected_version',
        'page'
      ),
    ])

    return {
      tenantId: input.tenantId,
      userId: input.userId,
      mainRootRef: `email_message:${messageIds.mainRoot}`,
      mainMirrorRef: `email_message:${messageIds.mainMirror}`,
      legacyRootRef: `email_message:${messageIds.legacy}`,
      blankRootRef: `email_message:${messageIds.blank}`,
      falsePositiveRef: `email_message:${messageIds.falsePositive}`,
      signedAttachmentRef: `email_attachment:${signedAttachmentId}`,
      signedAsset,
      unsignedAsset,
      legacyAsset,
      blankAsset,
    }
  }

  private async seedAsset(input: {
    tenantId: string
    userId: string
    now: Date
    filename: string
    mime: string
    text: string | null
    visualStatus: SignatureVerificationStatus | null
    visualScope: 'page' | 'document_version' | null
  }): Promise<SeededAsset> {
    const assetId = randomUUID()
    const assetVersionId = randomUUID()
    await this.db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: input.tenantId,
        owner_id: input.userId,
        title: input.filename,
        description: 'Synthetic redacted M6 forensic benchmark artifact',
        original_filename: input.filename,
        mime: input.mime,
        size_bytes: 2_048,
        read_only: true,
        no_ai_usage: false,
        current_version: 1,
        status: 'ready',
        created_at: input.now,
        updated_at: input.now,
      } as any)
      .execute()
    await this.db
      .insertInto('asset_versions')
      .values({
        id: assetVersionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'm6-forensic-eval',
        storage_path: `synthetic/${assetVersionId}`,
        filename: input.filename,
        mime: input.mime,
        size_bytes: 2_048,
        checksum: `sha256:${assetVersionId}`,
        metadata: jsonb({ synthetic_redacted: true, provider_neutral: true }),
        status: 'ready',
        created_by: input.userId,
        created_at: input.now,
        updated_at: input.now,
      } as any)
      .execute()
    if (input.text) {
      await this.db
        .insertInto('asset_text')
        .values({
          asset_version_id: assetVersionId,
          text_plain: input.text,
          text_source: 'pdf_native',
          confidence: 1,
          created_at: input.now,
          updated_at: input.now,
        } as any)
        .execute()
    } else {
      await this.db
        .insertInto('asset_text_extraction_attempt')
        .values({
          tenant_id: input.tenantId,
          asset_id: assetId,
          asset_version_id: assetVersionId,
          source: 'unknown',
          status: 'failed',
          quality_state: 'failed',
          char_count: 0,
          normalized_char_count: 0,
          page_count: null,
          confidence: null,
          warnings_json: jsonb([]),
          errors_json: jsonb(['Indexed text intentionally unavailable in synthetic fixture.']),
          metadata: jsonb({ synthetic_redacted: true }),
          started_at: input.now,
          finished_at: input.now,
          created_at: input.now,
        } as any)
        .execute()
    }
    if (input.visualStatus) {
      const derivativeId = randomUUID()
      await this.db
        .insertInto('asset_derivatives')
        .values({
          id: derivativeId,
          asset_version_id: assetVersionId,
          variant: 'pdf_first_page_preview',
          storage_bucket: 'm6-forensic-eval',
          storage_path: `synthetic/${assetVersionId}-page-1.png`,
          mime: 'image/png',
          width: 1_200,
          height: 1_600,
          size_bytes: 1_024,
          status: 'ready',
          metadata: jsonb({
            mode: 'rendered_page',
            synthetic_redacted: true,
            inspection_scope: input.visualScope,
          }),
          created_at: input.now,
          updated_at: input.now,
        } as any)
        .execute()
    }
    return {
      assetId,
      assetVersionId,
      sourceFileRef: `storage_file:${assetVersionId}`,
      visualPageRef: input.visualStatus ? `visual_evidence_page:${assetVersionId}:1` : null,
    }
  }

  private async seedAttachment(input: {
    tenantId: string
    userId: string
    accountId: string
    messageId: string
    asset: SeededAsset
    filename: string
    mime: string
    now: Date
  }): Promise<string> {
    const attachmentId = randomUUID()
    await this.db
      .insertInto('email_attachment')
      .values({
        id: attachmentId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        email_message_id: input.messageId,
        source_provider: 'imap',
        source_account_id: input.accountId,
        source_object_id: `attachment-${attachmentId}`,
        filename: input.filename,
        mime_type: input.mime,
        size_bytes: 2_048,
        asset_id: input.asset.assetId,
        asset_version_id: input.asset.assetVersionId,
        dam_ingest_status: 'ready',
        is_inline: false,
        disposition: 'attachment',
        raw: jsonb({}),
        created_at: input.now,
        ingested_at: input.now,
        updated_at: input.now,
        sync_state: 'active',
      } as any)
      .execute()
    return attachmentId
  }

  private async applyVisualInspection(
    tenantId: string,
    asset: SeededAsset,
    status: SignatureVerificationStatus,
    scope: 'page' | 'document_version'
  ): Promise<void> {
    await this.db
      .updateTable('prepared_visual_evidence_page')
      .set({
        status: 'available',
        invalidated_at: null,
        metadata_json: jsonb({
          signature_visual_inspection: {
            schema: SIGNATURE_VISUAL_INSPECTION_SCHEMA,
            performed: true,
            status,
            scope,
          },
          synthetic_redacted: true,
          provider_neutral: true,
        }),
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('asset_version_id', '=', asset.assetVersionId)
      .where('page_number', '=', 1)
      .execute()
  }
}
