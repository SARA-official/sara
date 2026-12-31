import { createHash } from 'node:crypto'

import { Kysely, type Transaction } from 'kysely'
import type { AssetTextExtractionQualityState, Database } from '../../config/database'
import { normalizedTextCharCount, resolveAssetTextExtractionSupport } from '../assetTextExtraction'
import {
  assetVersionSourceFingerprint,
  buildPreparedAssetReadinessIdentity,
  type PreparedAssetReadinessIdentity,
  type PreparedAssetRequirement,
} from '../AssetVersionSourceIdentity'

export {
  PREPARED_ASSET_READINESS_CONTRACT_VERSION,
  assetVersionSourceFingerprint,
  buildPreparedAssetReadinessIdentity,
  type PreparedAssetReadinessIdentity,
  type PreparedAssetRequirement,
} from '../AssetVersionSourceIdentity'

export const PREPARED_ASSET_ALGORITHM_VERSIONS = {
  native_text: 'asset_text.v1',
  ocr: 'asset_text.v1',
  segments: 'asset_text.segment.v2',
  embedding: 'prepared_asset_embedding.v1',
  visual: 'prepared_asset_visual.v1',
} as const

export const PREPARED_ASSET_CONFIG_VERSIONS = {
  native_text: 'asset_text.native.default.v1',
  ocr: 'asset_text.ocr.de-en.default.v1',
  segments: 'asset_text.segment.window-50000-overlap-2000.v1',
  embedding: 'prepared_asset_embedding.unconfigured.v1',
  visual: 'prepared_asset_visual.unconfigured.v1',
} as const

export type PreparedAssetReadinessState =
  | 'ready_reusable'
  | 'missing'
  | 'stale'
  | 'in_progress'
  | 'blocked_unsupported'
  | 'failed_retryable'

export interface PreparedAssetReadiness {
  identity: PreparedAssetReadinessIdentity
  state: PreparedAssetReadinessState
  artifactRefs: string[]
  artifactFingerprint: string | null
  observedAlgorithmVersion: string | null
  observedConfigVersion: string | null
  observedSourceFingerprint: string | null
  quality: AssetTextExtractionQualityState | null
  reason: string
}

export interface ResolvePreparedAssetReadinessInput {
  tenantId: string
  assetId?: string
  assetVersionId: string
  requirement: PreparedAssetRequirement
  variant?: string
  algorithmVersion?: string
  configVersion?: string
  sourceFingerprint?: string
  explicitOcr?: boolean
}

interface SourceRow {
  tenant_id: string
  asset_id: string
  asset_version_id: string
  version_number: number
  checksum: string | null
  mime: string
  filename: string
  no_ai_usage: boolean
  asset_deleted_at: Date | null
  version_deleted_at: Date | null
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function requirementForAssetJobType(
  jobType: 'text_extract' | 'ocr'
): Extract<PreparedAssetRequirement, 'native_text' | 'ocr'> {
  return jobType === 'ocr' ? 'ocr' : 'native_text'
}

export function shouldEnqueuePreparedAssetWork(
  readiness: Pick<PreparedAssetReadiness, 'state'>
): boolean {
  return ['missing', 'stale', 'failed_retryable'].includes(readiness.state)
}

function variantFor(requirement: PreparedAssetRequirement, requested?: string): string {
  const normalized = requested?.trim()
  if (normalized) return normalized
  if (requirement === 'native_text') return 'native'
  return requirement
}

function terminalAttemptIsReusable(input: {
  status: string
  qualityState: AssetTextExtractionQualityState
}): boolean {
  return (
    ['completed', 'completed_empty'].includes(input.status) &&
    !['failed', 'skipped'].includes(input.qualityState)
  )
}

/**
 * The fixed-point authority for asset preparation.
 *
 * A caller may reuse output only when this resolver returns `ready_reusable` for
 * the exact tenant, immutable asset version, requirement variant, algorithm
 * and config versions, and source fingerprint represented by
 * `identity.inputFingerprint`.
 */
export class PreparedAssetReadinessService {
  constructor(private readonly db: Kysely<Database> | Transaction<Database>) {}

  async resolve(input: ResolvePreparedAssetReadinessInput): Promise<PreparedAssetReadiness> {
    const source = await this.loadSource(input)
    const actualSourceFingerprint = assetVersionSourceFingerprint({
      assetVersionId: source.asset_version_id,
      versionNumber: source.version_number,
      checksum: source.checksum,
    })
    const algorithmVersion =
      input.algorithmVersion ?? PREPARED_ASSET_ALGORITHM_VERSIONS[input.requirement]
    const configVersion = input.configVersion ?? PREPARED_ASSET_CONFIG_VERSIONS[input.requirement]
    const requestedSourceFingerprint = input.sourceFingerprint ?? actualSourceFingerprint
    const variant = variantFor(input.requirement, input.variant)
    const identity = buildPreparedAssetReadinessIdentity({
      tenantId: source.tenant_id,
      assetId: source.asset_id,
      assetVersionId: source.asset_version_id,
      assetVersionNumber: source.version_number,
      requirement: input.requirement,
      variant,
      algorithmVersion,
      configVersion,
      sourceFingerprint: requestedSourceFingerprint,
    })

    if (source.asset_deleted_at || source.version_deleted_at) {
      return this.result(identity, 'blocked_unsupported', 'source_deleted')
    }
    if (source.no_ai_usage) {
      return this.result(identity, 'blocked_unsupported', 'blocked_by_policy:no_ai_usage')
    }
    if (requestedSourceFingerprint !== actualSourceFingerprint) {
      return this.result(identity, 'stale', 'source_fingerprint_changed', {
        observedSourceFingerprint: actualSourceFingerprint,
      })
    }

    const support = resolveAssetTextExtractionSupport({
      mime: source.mime,
      filename: source.filename,
    })
    if (
      (input.requirement === 'native_text' && (!support.supported || !support.nativeExtraction)) ||
      (input.requirement === 'ocr' && !support.ocrSupported)
    ) {
      return this.result(identity, 'blocked_unsupported', support.reason ?? 'producer_unsupported')
    }

    if (input.requirement === 'embedding') {
      return this.result(identity, 'missing', 'registered_embedding_output_missing')
    }
    if (input.requirement === 'visual') {
      return this.result(identity, 'blocked_unsupported', 'producer_not_registered')
    }
    if (input.requirement === 'segments') {
      return this.resolveSegments(identity)
    }
    return this.resolveText(identity, input.explicitOcr === true)
  }

  private async loadSource(input: ResolvePreparedAssetReadinessInput): Promise<SourceRow> {
    let query = this.db
      .selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select([
        'asset.tenant_id',
        'asset.id as asset_id',
        'version.id as asset_version_id',
        'version.version_number',
        'version.checksum',
        'version.mime',
        'version.filename',
        'asset.no_ai_usage',
        'asset.deleted_at as asset_deleted_at',
        'version.deleted_at as version_deleted_at',
      ])
      .where('asset.tenant_id', '=', input.tenantId)
      .where('version.id', '=', input.assetVersionId)
    if (input.assetId) query = query.where('asset.id', '=', input.assetId)
    const source = await query.executeTakeFirst()
    if (!source) {
      throw new Error('PREPARED_ASSET_SOURCE_NOT_FOUND')
    }
    return source
  }

  private async resolveText(
    identity: PreparedAssetReadinessIdentity,
    explicitOcr: boolean
  ): Promise<PreparedAssetReadiness> {
    const [text, attempts, jobs] = await Promise.all([
      this.db
        .selectFrom('asset_text')
        .select([
          'text_plain',
          'text_source',
          'content_hash',
          'coverage_status',
          'extraction_version',
        ])
        .where('asset_version_id', '=', identity.assetVersionId)
        .executeTakeFirst(),
      this.db
        .selectFrom('asset_text_extraction_attempt')
        .select(['id', 'source', 'status', 'quality_state', 'metadata', 'finished_at'])
        .where('tenant_id', '=', identity.tenantId)
        .where('asset_version_id', '=', identity.assetVersionId)
        .orderBy('finished_at', 'desc')
        .execute(),
      this.db
        .selectFrom('asset_processing_jobs')
        .select(['id', 'status', 'attempts', 'max_attempts'])
        .where('tenant_id', '=', identity.tenantId)
        .where('asset_version_id', '=', identity.assetVersionId)
        .where('job_type', '=', identity.requirement === 'ocr' ? 'ocr' : 'text_extract')
        .orderBy('created_at', 'desc')
        .execute(),
    ])

    if (
      identity.requirement === 'ocr' &&
      !explicitOcr &&
      text &&
      text.text_source !== 'ocr' &&
      normalizedTextCharCount(text.text_plain) >= 80
    ) {
      return this.result(identity, 'blocked_unsupported', 'ocr_not_required_native_usable', {
        artifactRefs: [`asset_text:${identity.assetVersionId}`],
        artifactFingerprint: text.content_hash,
        observedAlgorithmVersion: text.extraction_version,
        quality: 'usable',
      })
    }

    const relevantAttempts = attempts.filter((attempt) =>
      identity.requirement === 'ocr' ? attempt.source === 'ocr' : attempt.source !== 'ocr'
    )
    const reusableAttempt = relevantAttempts.find((attempt) =>
      terminalAttemptIsReusable({
        status: attempt.status,
        qualityState: attempt.quality_state,
      })
    )
    const canonicalMatchesSource =
      text &&
      (identity.requirement === 'ocr' ? text.text_source === 'ocr' : text.text_source !== 'ocr')
    const canonicalReusable =
      Boolean(canonicalMatchesSource) &&
      Boolean(text && normalizedTextCharCount(text.text_plain) > 0)
    const observedAlgorithmVersion =
      (
        reusableAttempt?.metadata as Record<string, unknown> | null | undefined
      )?.readiness_algorithm_version?.toString() ??
      (reusableAttempt ? PREPARED_ASSET_ALGORITHM_VERSIONS[identity.requirement] : null) ??
      (canonicalReusable ? (text?.extraction_version ?? null) : null)
    const observedConfigVersion =
      (
        reusableAttempt?.metadata as Record<string, unknown> | null | undefined
      )?.readiness_config_version?.toString() ??
      PREPARED_ASSET_CONFIG_VERSIONS[identity.requirement]

    if (reusableAttempt || canonicalReusable) {
      if (
        observedAlgorithmVersion !== identity.algorithmVersion ||
        observedConfigVersion !== identity.configVersion
      ) {
        return this.result(identity, 'stale', 'algorithm_or_config_version_changed', {
          artifactRefs: [
            ...(reusableAttempt ? [`asset_text_extraction_attempt:${reusableAttempt.id}`] : []),
            ...(canonicalReusable ? [`asset_text:${identity.assetVersionId}`] : []),
          ],
          observedAlgorithmVersion,
          observedConfigVersion,
          observedSourceFingerprint: identity.sourceFingerprint,
          quality: reusableAttempt?.quality_state ?? null,
        })
      }
      const artifacts = [
        ...(reusableAttempt ? [`asset_text_extraction_attempt:${reusableAttempt.id}`] : []),
        ...(canonicalReusable ? [`asset_text:${identity.assetVersionId}`] : []),
      ]
      return this.result(identity, 'ready_reusable', 'exact_fixed_point_reusable', {
        artifactRefs: artifacts,
        artifactFingerprint: hash({
          inputFingerprint: identity.inputFingerprint,
          artifacts,
          contentHash: canonicalReusable ? (text?.content_hash ?? null) : null,
          quality: reusableAttempt?.quality_state ?? null,
        }),
        observedAlgorithmVersion,
        observedConfigVersion,
        observedSourceFingerprint: identity.sourceFingerprint,
        quality: reusableAttempt?.quality_state ?? null,
      })
    }

    if (jobs.some((job) => ['pending', 'running'].includes(job.status))) {
      return this.result(identity, 'in_progress', 'matching_preparation_in_progress', {
        artifactRefs: jobs
          .filter((job) => ['pending', 'running'].includes(job.status))
          .map((job) => `asset_processing_job:${job.id}`),
      })
    }
    if (
      jobs.some((job) => job.status === 'failed' && Number(job.attempts) < Number(job.max_attempts))
    ) {
      return this.result(identity, 'failed_retryable', 'matching_preparation_retryable')
    }
    if (
      relevantAttempts.length > 0 ||
      jobs.some((job) => ['failed', 'dead_letter'].includes(job.status))
    ) {
      return this.result(identity, 'blocked_unsupported', 'preparation_terminal_without_output')
    }
    return this.result(identity, 'missing', 'matching_preparation_missing')
  }

  private async resolveSegments(
    identity: PreparedAssetReadinessIdentity
  ): Promise<PreparedAssetReadiness> {
    const [text, segments] = await Promise.all([
      this.db
        .selectFrom('asset_text')
        .select(['text_plain', 'content_hash'])
        .where('asset_version_id', '=', identity.assetVersionId)
        .executeTakeFirst(),
      this.db
        .selectFrom('asset_text_segment')
        .select([
          'id',
          'segment_index',
          'text_exact',
          'char_start',
          'char_end',
          'content_hash',
          'extraction_version',
          'metadata_json',
        ])
        .where('tenant_id', '=', identity.tenantId)
        .where('asset_version_id', '=', identity.assetVersionId)
        .orderBy('segment_index', 'asc')
        .execute(),
    ])
    if (!text) return this.result(identity, 'missing', 'complete_source_text_missing')
    if (segments.length === 0) return this.result(identity, 'missing', 'segments_missing')

    const exact = segments.filter(
      (segment) =>
        segment.extraction_version === identity.algorithmVersion &&
        String(segment.metadata_json.readiness_config_version ?? '') === identity.configVersion
    )
    if (exact.length !== segments.length) {
      return this.result(identity, 'stale', 'segment_algorithm_version_changed', {
        artifactRefs: segments.map((segment) => `asset_text_segment:${segment.id}`),
        observedAlgorithmVersion: segments[0]?.extraction_version ?? null,
        observedConfigVersion:
          String(segments[0]?.metadata_json.readiness_config_version ?? '') || null,
        observedSourceFingerprint: identity.sourceFingerprint,
      })
    }
    let coveredThrough = 0
    const complete = exact.every((segment, index) => {
      if (
        segment.segment_index !== index ||
        segment.char_start < 0 ||
        segment.char_end <= segment.char_start ||
        segment.char_start > coveredThrough ||
        segment.char_end > text.text_plain.length ||
        segment.text_exact !== text.text_plain.slice(segment.char_start, segment.char_end)
      ) {
        return false
      }
      coveredThrough = Math.max(coveredThrough, segment.char_end)
      return true
    })
    if (!complete || coveredThrough !== text.text_plain.length) {
      return this.result(identity, 'stale', 'segment_coverage_incomplete', {
        artifactRefs: exact.map((segment) => `asset_text_segment:${segment.id}`),
        observedAlgorithmVersion: identity.algorithmVersion,
        observedConfigVersion: identity.configVersion,
        observedSourceFingerprint: identity.sourceFingerprint,
      })
    }
    const artifacts = exact.map((segment) => `asset_text_segment:${segment.id}`)
    return this.result(identity, 'ready_reusable', 'exact_fixed_point_reusable', {
      artifactRefs: artifacts,
      artifactFingerprint: hash({
        inputFingerprint: identity.inputFingerprint,
        sourceContentHash: text.content_hash,
        segmentHashes: exact.map((segment) => segment.content_hash),
        ranges: exact.map((segment) => [segment.char_start, segment.char_end]),
      }),
      observedAlgorithmVersion: identity.algorithmVersion,
      observedConfigVersion: identity.configVersion,
      observedSourceFingerprint: identity.sourceFingerprint,
    })
  }

  private result(
    identity: PreparedAssetReadinessIdentity,
    state: PreparedAssetReadinessState,
    reason: string,
    overrides: Partial<Omit<PreparedAssetReadiness, 'identity' | 'state' | 'reason'>> = {}
  ): PreparedAssetReadiness {
    return {
      identity,
      state,
      artifactRefs: [],
      artifactFingerprint: null,
      observedAlgorithmVersion: null,
      observedConfigVersion: null,
      observedSourceFingerprint: null,
      quality: null,
      reason,
      ...overrides,
    }
  }
}
