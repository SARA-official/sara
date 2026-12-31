import { createHash } from 'crypto'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import * as preparedJob from '../../db/repositories/preparedJob'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_ARTIFACT_SCHEMA,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
} from '../chat/ChatAtomicUnitMaterializationContract'
import {
  PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS,
  getPreparationOutputProbe,
  resolvePreparationLane,
  type PreparationRequirementKey,
} from './PreparationLaneRegistry'
import {
  PreparedAssetReadinessService,
  requirementForAssetJobType,
} from './PreparedAssetReadinessService'

export const PREPARED_SEMANTIC_PROCESSING_OUTCOME_SCHEMA =
  'sara.prepared-semantic-processing-outcome.v1' as const

const HASH_PATTERN = /^[a-f0-9]{64}$/

export interface PreparedRequirementOutputProbeResult {
  verified: boolean
  code:
    | 'OUTPUT_VERIFIED'
    | 'OUTPUT_MISSING'
    | 'OUTPUT_STALE'
    | 'OUTPUT_QUALITY_INSUFFICIENT'
    | 'OUTPUT_PROBE_UNAVAILABLE'
    | 'PREPARED_JOB_MISSING'
  outputFingerprint: string | null
  metadata: Record<string, unknown>
}

function fingerprint(value: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export class PreparedRequirementOutputProbeService {
  constructor(private readonly db: Kysely<Database>) {}

  async verify(input: {
    tenantId: string
    preparedJobId: string
  }): Promise<PreparedRequirementOutputProbeResult> {
    const job = await preparedJob.getOutputProbeJob(this.db, input.tenantId, input.preparedJobId)
    if (!job) {
      return {
        verified: false,
        code: 'PREPARED_JOB_MISSING',
        outputFingerprint: null,
        metadata: {},
      }
    }

    const lane = resolvePreparationLane(job.lane)
    if (!lane) {
      return {
        verified: false,
        code: 'OUTPUT_PROBE_UNAVAILABLE',
        outputFingerprint: null,
        metadata: { lane: job.lane },
      }
    }

    const requirement = job.requirement_id
      ? await preparedJob.getOutputProbeRequirement(this.db, input.tenantId, job.requirement_id)
      : null
    const probe = getPreparationOutputProbe(
      lane.id,
      requirement?.requirement_key as PreparationRequirementKey | undefined
    )
    if (probe === 'object_metadata_current') {
      if (!job.object_ref_id) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const metadata = await this.db
        .selectFrom('prepared_object_metadata')
        .select(['id', 'source_hash', 'metadata_version', 'processing_status', 'expires_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', job.object_ref_id)
        .executeTakeFirst()
      if (!metadata) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      if (
        metadata.source_hash !== job.source_hash ||
        (metadata.expires_at && metadata.expires_at.getTime() <= Date.now())
      ) {
        return {
          verified: false,
          code: 'OUTPUT_STALE',
          outputFingerprint: null,
          metadata: { probe, processing_status: metadata.processing_status },
        }
      }
      if (!['partial', 'completed'].includes(metadata.processing_status)) {
        return {
          verified: false,
          code: 'OUTPUT_QUALITY_INSUFFICIENT',
          outputFingerprint: null,
          metadata: { probe, processing_status: metadata.processing_status },
        }
      }
      const observed = {
        probe,
        artifact_id: metadata.id,
        metadata_version: metadata.metadata_version,
        source_hash: metadata.source_hash,
      }
      return {
        verified: true,
        code: 'OUTPUT_VERIFIED',
        outputFingerprint: fingerprint(observed),
        metadata: observed,
      }
    }

    if (probe === 'asset_text_usable') {
      if (job.source_job_table !== 'asset_processing_jobs' || !job.source_job_id) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const source = await this.db
        .selectFrom('asset_processing_jobs')
        .select(['asset_id', 'asset_version_id', 'job_type', 'payload'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', job.source_job_id)
        .executeTakeFirst()
      if (!source || !['text_extract', 'ocr'].includes(source.job_type)) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const readiness = await new PreparedAssetReadinessService(this.db).resolve({
        tenantId: input.tenantId,
        assetId: source.asset_id,
        assetVersionId: source.asset_version_id,
        requirement: requirementForAssetJobType(source.job_type as 'text_extract' | 'ocr'),
        sourceFingerprint:
          typeof job.metrics_json.asset_version_source_hash === 'string'
            ? job.metrics_json.asset_version_source_hash
            : undefined,
        explicitOcr:
          source.payload?.force === true ||
          source.payload?.force_ocr === true ||
          source.payload?.forceOcr === true,
      })
      const expectedAssetVersionHash =
        typeof job.metrics_json.asset_version_source_hash === 'string'
          ? job.metrics_json.asset_version_source_hash
          : job.source_hash
      if (readiness.state === 'stale') {
        return {
          verified: false,
          code: 'OUTPUT_STALE',
          outputFingerprint: null,
          metadata: { probe, readiness },
        }
      }
      if (
        readiness.state !== 'ready_reusable' &&
        readiness.reason !== 'ocr_not_required_native_usable'
      ) {
        return {
          verified: false,
          code:
            readiness.state === 'missing' || readiness.state === 'in_progress'
              ? 'OUTPUT_MISSING'
              : 'OUTPUT_QUALITY_INSUFFICIENT',
          outputFingerprint: null,
          metadata: { probe, readiness },
        }
      }
      const observed = {
        probe,
        artifact_refs: readiness.artifactRefs,
        artifact_fingerprint: readiness.artifactFingerprint,
        input_fingerprint: readiness.identity.inputFingerprint,
        source_hash: expectedAssetVersionHash,
        object_source_hash: job.source_hash,
      }
      return {
        verified: true,
        code: 'OUTPUT_VERIFIED',
        outputFingerprint: fingerprint(observed),
        metadata: observed,
      }
    }

    if (probe === 'rag_chunks_current') {
      if (!job.object_ref_id) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const chunks = await this.db
        .selectFrom('rag_chunk')
        .select(['id', 'chunk_hash', 'chunk_index'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('source_hash', '=', job.source_hash)
        .where('is_current', '=', true)
        .orderBy('chunk_index', 'asc')
        .execute()
      if (chunks.length === 0) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const observed = {
        probe,
        object_ref_id: job.object_ref_id,
        source_hash: job.source_hash,
        chunk_count: chunks.length,
        chunk_hashes: chunks.map((chunk) => chunk.chunk_hash),
      }
      return {
        verified: true,
        code: 'OUTPUT_VERIFIED',
        outputFingerprint: fingerprint(observed),
        metadata: { ...observed, chunk_hashes: undefined },
      }
    }

    if (probe === 'chunk_embeddings_current') {
      if (!job.object_ref_id) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const counts = await this.db
        .selectFrom('rag_chunk as chunk')
        .leftJoin('prepared_chunk_embedding as embedding', (join) =>
          join
            .onRef('embedding.tenant_id', '=', 'chunk.tenant_id')
            .onRef('embedding.rag_chunk_id', '=', 'chunk.id')
            .on('embedding.is_current', '=', true)
            .on('embedding.status', '=', 'ready')
        )
        .select(({ fn }) => [
          fn.countAll<number>().as('chunk_count'),
          fn.count<number>('embedding.id').as('embedding_count'),
          fn.min<number>('embedding.embedding_dim').as('min_dim'),
          fn.max<number>('embedding.embedding_dim').as('max_dim'),
        ])
        .where('chunk.tenant_id', '=', input.tenantId)
        .where('chunk.object_ref_id', '=', job.object_ref_id)
        .where('chunk.source_hash', '=', job.source_hash)
        .where('chunk.is_current', '=', true)
        .executeTakeFirstOrThrow()
      const chunkCount = Number(counts.chunk_count ?? 0)
      const embeddingCount = Number(counts.embedding_count ?? 0)
      if (chunkCount === 0 || embeddingCount !== chunkCount) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe, chunk_count: chunkCount, embedding_count: embeddingCount },
        }
      }
      if (Number(counts.min_dim ?? 0) <= 0 || counts.min_dim !== counts.max_dim) {
        return {
          verified: false,
          code: 'OUTPUT_QUALITY_INSUFFICIENT',
          outputFingerprint: null,
          metadata: { probe, chunk_count: chunkCount, embedding_count: embeddingCount },
        }
      }
      const rows = await this.db
        .selectFrom('prepared_chunk_embedding')
        .select(['vector_hash', 'embedding_provider', 'embedding_model', 'embedding_dim'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('source_hash', '=', job.source_hash)
        .where('is_current', '=', true)
        .where('status', '=', 'ready')
        .orderBy('rag_chunk_id', 'asc')
        .execute()
      const observed = {
        probe,
        object_ref_id: job.object_ref_id,
        source_hash: job.source_hash,
        embedding_count: rows.length,
        provider: rows[0].embedding_provider,
        model: rows[0].embedding_model,
        dimensions: rows[0].embedding_dim,
        vector_hashes: rows.map((row) => row.vector_hash),
      }
      return {
        verified: true,
        code: 'OUTPUT_VERIFIED',
        outputFingerprint: fingerprint(observed),
        metadata: { ...observed, vector_hashes: undefined },
      }
    }

    if (probe === 'retrieval_index_ready') {
      if (!job.object_ref_id) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const state = await this.db
        .selectFrom('prepared_retrieval_index_state')
        .select([
          'id',
          'status',
          'source_hash',
          'registry_hash',
          'index_version',
          'sparse_chunk_count',
          'dense_embedding_count',
          'artifact_fingerprint',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('invalidated_at', 'is', null)
        .executeTakeFirst()
      if (!state || state.status !== 'ready' || !state.artifact_fingerprint) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      if (state.source_hash !== job.source_hash) {
        return {
          verified: false,
          code: 'OUTPUT_STALE',
          outputFingerprint: null,
          metadata: { probe, index_version: state.index_version },
        }
      }
      if (
        state.sparse_chunk_count <= 0 ||
        state.dense_embedding_count !== state.sparse_chunk_count
      ) {
        return {
          verified: false,
          code: 'OUTPUT_QUALITY_INSUFFICIENT',
          outputFingerprint: null,
          metadata: {
            probe,
            sparse_chunk_count: state.sparse_chunk_count,
            dense_embedding_count: state.dense_embedding_count,
          },
        }
      }
      const observed = {
        probe,
        artifact_id: state.id,
        source_hash: state.source_hash,
        registry_hash: state.registry_hash,
        index_version: state.index_version,
        sparse_chunk_count: state.sparse_chunk_count,
        dense_embedding_count: state.dense_embedding_count,
        artifact_fingerprint: state.artifact_fingerprint,
      }
      return {
        verified: true,
        code: 'OUTPUT_VERIFIED',
        outputFingerprint: fingerprint(observed),
        metadata: observed,
      }
    }

    if (probe === 'email_signals_current') {
      if (!job.object_ref_id || requirement?.requirement_key !== 'email_signals') {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const expected = job.metrics_json.expected_signal_hashes
      if (!expected || typeof expected !== 'object' || Array.isArray(expected)) {
        return {
          verified: false,
          code: 'OUTPUT_PROBE_UNAVAILABLE',
          outputFingerprint: null,
          metadata: { probe, reason: 'expected_signal_hashes_missing' },
        }
      }
      const expectedHashes = Object.entries(expected as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .sort(([left], [right]) => left.localeCompare(right))
      if (expectedHashes.length === 0) {
        return {
          verified: false,
          code: 'OUTPUT_PROBE_UNAVAILABLE',
          outputFingerprint: null,
          metadata: { probe, reason: 'expected_signal_hashes_empty' },
        }
      }
      const rows = await this.db
        .selectFrom('prepared_object_signal')
        .select(['id', 'signal_key', 'signal_version', 'source_hash', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('status', '=', 'active')
        .where(
          'signal_key',
          'in',
          expectedHashes.map(([key]) => key)
        )
        .execute()
      const actualByKey = new Map(rows.map((row) => [row.signal_key, row]))
      const missing = expectedHashes.filter(([key]) => !actualByKey.has(key)).map(([key]) => key)
      if (missing.length > 0) {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe, missing_signal_keys: missing },
        }
      }
      const stale = expectedHashes.filter(
        ([key, sourceHash]) => actualByKey.get(key)?.source_hash !== sourceHash
      )
      if (stale.length > 0) {
        return {
          verified: false,
          code: 'OUTPUT_STALE',
          outputFingerprint: null,
          metadata: { probe, stale_signal_keys: stale.map(([key]) => key) },
        }
      }
      const observed = {
        probe,
        object_ref_id: job.object_ref_id,
        requirement_input_fingerprint: requirement.input_fingerprint,
        signals: expectedHashes.map(([key, sourceHash]) => ({
          key,
          source_hash: sourceHash,
          signal_version: actualByKey.get(key)!.signal_version,
        })),
      }
      return {
        verified: true,
        code: 'OUTPUT_VERIFIED',
        outputFingerprint: fingerprint(observed),
        metadata: { ...observed, signals: expectedHashes.map(([key]) => key) },
      }
    }

    if (probe === 'atomic_units_current') {
      if (!job.object_ref_id || requirement?.requirement_key !== 'atomic_units') {
        return {
          verified: false,
          code: 'OUTPUT_MISSING',
          outputFingerprint: null,
          metadata: { probe },
        }
      }
      const metrics = job.metrics_json
      if (
        PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS.includes(
          requirement.lane_variant as (typeof PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS)[number]
        )
      ) {
        const stateDetails = requirement.state_details_json
        const completedProbe =
          stateDetails.transition === 'output_verified' && isRecord(stateDetails.probe)
            ? stateDetails.probe
            : null
        const details = completedProbe ?? stateDetails
        const outcome = details.processing_outcome
        if (
          job.source_version === null ||
          requirement.source_version === null ||
          !requirement.is_current ||
          requirement.object_ref_id !== job.object_ref_id ||
          requirement.lane_id !== 'prepared.atomic_unit' ||
          job.source_version !== requirement.source_version ||
          requirement.source_hash !== job.source_hash ||
          !job.processing_revision ||
          job.processing_revision !== requirement.processing_revision ||
          !job.admission_policy_revision ||
          job.admission_policy_revision !== requirement.admission_policy_revision ||
          !job.admission_policy_hash ||
          !HASH_PATTERN.test(job.admission_policy_hash) ||
          job.admission_policy_hash !== requirement.admission_policy_hash
        ) {
          return {
            verified: false,
            code: 'OUTPUT_STALE',
            outputFingerprint: null,
            metadata: { probe, profile: requirement.lane_variant },
          }
        }
        if (
          completedProbe &&
          (completedProbe.schema !== PREPARED_SEMANTIC_PROCESSING_OUTCOME_SCHEMA ||
            completedProbe.probe !== probe ||
            completedProbe.profile !== requirement.lane_variant ||
            completedProbe.source_hash !== job.source_hash ||
            completedProbe.source_version !== job.source_version ||
            completedProbe.processing_revision !== job.processing_revision ||
            completedProbe.admission_policy_revision !== job.admission_policy_revision ||
            completedProbe.admission_policy_hash !== job.admission_policy_hash ||
            completedProbe.output_fingerprint !== requirement.output_fingerprint)
        ) {
          return {
            verified: false,
            code: 'OUTPUT_STALE',
            outputFingerprint: null,
            metadata: { probe, profile: requirement.lane_variant },
          }
        }
        if (
          (stateDetails.transition !== 'semantic_processing_outcome' && !completedProbe) ||
          (outcome !== 'processed_zero_units' && outcome !== 'processed_with_units') ||
          requirement.state !== 'satisfied' ||
          requirement.freshness_status !== 'current' ||
          requirement.policy_status !== 'allowed' ||
          requirement.readiness_status !== 'ready' ||
          !requirement.output_verified_at ||
          !requirement.satisfied_at
        ) {
          return {
            verified: false,
            code: 'OUTPUT_QUALITY_INSUFFICIENT',
            outputFingerprint: null,
            metadata: {
              probe,
              profile: requirement.lane_variant,
              processing_outcome: typeof outcome === 'string' ? outcome : null,
            },
          }
        }
        const processedUnitCount = details.processed_unit_count
        if (
          typeof processedUnitCount !== 'number' ||
          !Number.isSafeInteger(processedUnitCount) ||
          processedUnitCount < 0 ||
          (outcome === 'processed_zero_units' && processedUnitCount !== 0) ||
          (outcome === 'processed_with_units' && processedUnitCount === 0)
        ) {
          return {
            verified: false,
            code: 'OUTPUT_QUALITY_INSUFFICIENT',
            outputFingerprint: null,
            metadata: {
              probe,
              profile: requirement.lane_variant,
              processing_outcome: outcome,
              processed_unit_count: processedUnitCount,
            },
          }
        }
        const expectedFingerprint = semanticProcessingOutcomeFingerprint({
          preparedJobId: job.id,
          outcome,
          processedUnitCount,
        })
        if (
          !requirement.output_fingerprint ||
          requirement.output_fingerprint !== expectedFingerprint
        ) {
          return {
            verified: false,
            code: requirement.output_fingerprint ? 'OUTPUT_STALE' : 'OUTPUT_MISSING',
            outputFingerprint: null,
            metadata: {
              probe,
              profile: requirement.lane_variant,
              processing_outcome: outcome,
            },
          }
        }
        const observed = {
          schema: PREPARED_SEMANTIC_PROCESSING_OUTCOME_SCHEMA,
          probe,
          profile: requirement.lane_variant,
          source_hash: job.source_hash,
          source_version: job.source_version,
          processing_revision: job.processing_revision,
          admission_policy_revision: job.admission_policy_revision,
          admission_policy_hash: job.admission_policy_hash,
          processing_outcome: outcome,
          processed_unit_count: processedUnitCount,
          output_fingerprint: requirement.output_fingerprint,
        }
        return {
          verified: true,
          code: 'OUTPUT_VERIFIED',
          outputFingerprint: requirement.output_fingerprint,
          metadata: observed,
        }
      }
      if (requirement.lane_variant === CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID) {
        if (
          metrics.schema !== CHAT_ATOMIC_UNIT_MATERIALIZATION_ARTIFACT_SCHEMA ||
          metrics.profile !== CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID
        ) {
          return {
            verified: false,
            code: 'OUTPUT_PROBE_UNAVAILABLE',
            outputFingerprint: null,
            metadata: { probe, reason: 'materialization_artifact_missing' },
          }
        }
        if (
          requirement.source_version === null ||
          !requirement.processing_revision ||
          job.source_version !== requirement.source_version ||
          job.processing_revision !== requirement.processing_revision ||
          metrics.source_hash !== job.source_hash ||
          metrics.source_version !== job.source_version ||
          metrics.processing_revision !== job.processing_revision
        ) {
          return {
            verified: false,
            code: 'OUTPUT_STALE',
            outputFingerprint: null,
            metadata: { probe, profile: metrics.profile },
          }
        }
        const status = metrics.status
        const processed = Number(metrics.processed)
        const activated = Number(metrics.activated)
        const abstained = Number(metrics.abstained)
        const rejected = Number(metrics.rejected)
        const counts = [processed, activated, abstained, rejected]
        if (
          !['materialized', 'abstained', 'completed_with_rejections'].includes(String(status)) ||
          counts.some((value) => !Number.isSafeInteger(value) || value < 0) ||
          activated + rejected > processed ||
          !Array.isArray(metrics.unit_ids) ||
          !Array.isArray(metrics.operation_ids) ||
          !Array.isArray(metrics.reasons)
        ) {
          return {
            verified: false,
            code: 'OUTPUT_QUALITY_INSUFFICIENT',
            outputFingerprint: null,
            metadata: { probe, processed, activated, abstained, rejected },
          }
        }
        const observed = {
          probe,
          object_ref_id: job.object_ref_id,
          source_hash: job.source_hash,
          source_version: job.source_version,
          processing_revision: job.processing_revision,
          profile: metrics.profile,
          status,
          processed,
          activated,
          abstained,
          rejected,
          unit_ids: metrics.unit_ids,
          operation_ids: metrics.operation_ids,
        }
        return {
          verified: true,
          code: 'OUTPUT_VERIFIED',
          outputFingerprint: fingerprint(observed),
          metadata: {
            ...observed,
            unit_ids: undefined,
            operation_ids: undefined,
          },
        }
      }
      if (
        metrics.schema !== 'sara.prepared-atomic-unit-shadow-artifact.v1' ||
        metrics.status !== 'shadowed' ||
        metrics.profile !== requirement.lane_variant
      ) {
        return {
          verified: false,
          code: 'OUTPUT_PROBE_UNAVAILABLE',
          outputFingerprint: null,
          metadata: { probe, reason: 'shadow_artifact_missing' },
        }
      }
      if (metrics.source_hash !== job.source_hash) {
        return {
          verified: false,
          code: 'OUTPUT_STALE',
          outputFingerprint: null,
          metadata: { probe, profile: metrics.profile },
        }
      }
      const unitCount = Number(metrics.unit_count ?? 0)
      const candidateCount = Number(metrics.candidate_count ?? 0)
      const artifactFingerprint =
        typeof metrics.artifact_fingerprint === 'string' ? metrics.artifact_fingerprint : ''
      const rolloutDecisionId =
        typeof metrics.rollout_decision_id === 'string' ? metrics.rollout_decision_id : ''
      if (
        !Number.isSafeInteger(unitCount) ||
        !Number.isSafeInteger(candidateCount) ||
        unitCount < 0 ||
        candidateCount < 0 ||
        unitCount + candidateCount < 1 ||
        !/^[a-f0-9]{64}$/.test(artifactFingerprint) ||
        !rolloutDecisionId
      ) {
        return {
          verified: false,
          code: 'OUTPUT_QUALITY_INSUFFICIENT',
          outputFingerprint: null,
          metadata: { probe, unit_count: unitCount, candidate_count: candidateCount },
        }
      }
      const observed = {
        probe,
        object_ref_id: job.object_ref_id,
        source_hash: job.source_hash,
        profile: metrics.profile,
        artifact_fingerprint: artifactFingerprint,
        unit_count: unitCount,
        candidate_count: candidateCount,
        rollout_decision_id: rolloutDecisionId,
      }
      return {
        verified: true,
        code: 'OUTPUT_VERIFIED',
        outputFingerprint: fingerprint(observed),
        metadata: observed,
      }
    }

    return {
      verified: false,
      code: 'OUTPUT_PROBE_UNAVAILABLE',
      outputFingerprint: null,
      metadata: { probe },
    }
  }
}

function semanticProcessingOutcomeFingerprint(input: {
  preparedJobId: string
  outcome: 'processed_zero_units' | 'processed_with_units'
  processedUnitCount: number
}): string {
  return fingerprint({
    schema: PREPARED_SEMANTIC_PROCESSING_OUTCOME_SCHEMA,
    prepared_job_id: input.preparedJobId,
    processing_outcome: input.outcome,
    processed_unit_count: input.processedUnitCount,
  })
}
