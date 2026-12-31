import { mailHasAtomicEvidence, lastMailProcessedAt } from '../../../db/repositories/atomicUnitCoverageSelectors'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../../config/database'
import type { EmailInboundGateVerdictCounts } from '../../atomic-units/EmailInboundGateVerdictReader'
import { mailDiscoveryFailureCode, summarizeMailKnowledgeCatchUp } from './SemanticMemorySettingsProgress'
import {
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
  type SemanticSourceCoverageState,
} from '../../atomic-units/AtomicUnitSourceAdmissionCheckpointContract'
import { emailAttachmentEnabledIncludePredicate, emailMessageEnabledIncludePredicate } from '../sources/EmailSemanticSourcePolicyMatcher'
import { mailKnowledgeSettingsPermit } from '../../prepared-work/PreparedWorkAdmissionService'
import { listSemanticSourceAdapterRegistrations } from '../registries/SemanticSourceAdapterRegistry'
import { SemanticSourceOutcomeStore, STRANDED_MAIL_GAP_CODE } from './SemanticSourceOutcomeStore'
import type { SemanticSourceAdmissionDatabase } from './SemanticSourceAdmissionRuleContracts'

export interface SemanticSourceCoverageSnapshot {
  readonly forcePartial: boolean
  readonly stale: boolean
  readonly limitations: readonly string[]
}

/** Private workspace-settings detail; never included in model-facing coverage responses. */
export interface SemanticMemorySettingsRuntimeSnapshot {
  readonly lastUnitAt: string | null
  readonly limitationDetails?: readonly {code:string;count?:number;source_family?:'email_message'|'email_attachment'}[]
  readonly limitations: readonly string[]
  readonly catchUp: {
    readonly since: string | null
    readonly total: number
    readonly completed: number
    readonly failed: number
    readonly admission_excluded_count: number
    readonly gate_counts: EmailInboundGateVerdictCounts
  }
}

interface SemanticMemorySettingsRuntimeInput {
  readonly tenantId: string
  readonly historyStartAt: string | null
  readonly excludedContainers: readonly string[]
}

/**
 * One source family's content-safe status. Timestamps and states only: never a count, a hash, or a
 * source identifier beyond the family constant itself (C6-1, C6-2).
 */
export interface SemanticSourceFamilyStatus {
  readonly sourceFamily: string
  readonly adapterState: 'existing_compatibility' | 'registered' | 'reserved_disabled'
  readonly admissionEnabled: boolean
  readonly coverageState: SemanticSourceCoverageState
  readonly controlState: 'active' | 'paused' | 'cancel_requested'
  readonly limitationCodes: readonly string[]
  readonly historyStartAt: string | null
  readonly historyEndAt: string | null
  readonly updatedAt: string | null
  readonly admissionRevision: number | null
}

export interface SemanticSourceCoverageReader {
  readTenant(input: { tenantId: string }): Promise<SemanticSourceCoverageSnapshot>
  /** Optional so a reader built before C13 keeps satisfying the aggregate-only contract. */
  readTenantSources?(input: { tenantId: string }): Promise<readonly SemanticSourceFamilyStatus[]>
}

/** Per-tenant requirement existence signals; only limitation codes reach a surface. */
export interface SemanticSourceRequirementAggregate {
  readonly hasNonTerminal: boolean
  readonly hasRetryable: boolean
  readonly hasStale: boolean
  readonly hasLegacyUnversioned: boolean
  readonly truncated: boolean
}

interface SemanticSourceCoverageRepository {
  readSettingsRuntime?(
    input: SemanticMemorySettingsRuntimeInput
  ): Promise<SemanticMemorySettingsRuntimeSnapshot>
  readCurrentEnabledIncludeFamilies(input: { tenantId: string }): Promise<readonly string[]>
  readCurrent(input: { tenantId: string; sourceFamilies: readonly string[] }): Promise<
    readonly {
      sourceFamily: string
      coverageState: SemanticSourceCoverageState
      controlState: 'active' | 'paused' | 'cancel_requested'
    }[]
  >
  /** Optional so a repository without it keeps the pre-C4 snapshot exactly. */
  readRequirementAggregate?(input: {
    tenantId: string
  }): Promise<SemanticSourceRequirementAggregate>
  /**
   * Per-family detail for the source-status list. Separate from `readCurrent` on purpose: the
   * aggregate path must keep reading exactly the three columns it reads today.
   */
  readCurrentDetailed?(input: { tenantId: string; sourceFamilies: readonly string[] }): Promise<
    readonly {
      sourceFamily: string
      coverageState: SemanticSourceCoverageState
      controlState: 'active' | 'paused' | 'cancel_requested'
      historyStartAt: Date | string | null
      historyEndAt: Date | string | null
      updatedAt: Date | string | null
    }[]
  >
  /** Current tenant-wide admission rules, one row per family, newest revision. */
  readCurrentAdmissionRules?(input: { tenantId: string }): Promise<
    readonly {
      sourceFamily: string
      enabled: boolean
      admissionAction: string
      revision: number
      historyStartAt: Date | string | null
      historyEndAt: Date | string | null
    }[]
  >
}

/** Content-safe coverage status for canonical semantic reads. */
export class SemanticSourceCoverageService implements SemanticSourceCoverageReader {
  constructor(private readonly repository: SemanticSourceCoverageRepository) {}

  async readSettingsRuntime(
    input: SemanticMemorySettingsRuntimeInput
  ): Promise<SemanticMemorySettingsRuntimeSnapshot> {
    if (!input.tenantId || !this.repository.readSettingsRuntime) {
      throw new Error('SEMANTIC_MEMORY_RUNTIME_STATUS_UNAVAILABLE')
    }
    return this.repository.readSettingsRuntime(input)
  }

  async readTenant(input: { tenantId: string }): Promise<SemanticSourceCoverageSnapshot> {
    const requirement = await this.readRequirementWork(input.tenantId)
    const enabledFamilies = new Set(
      await this.repository.readCurrentEnabledIncludeFamilies({ tenantId: input.tenantId })
    )
    const sourceFamilies = listSemanticSourceAdapterRegistrations().flatMap((registration) => {
      if (registration.state === 'existing_compatibility') return [registration.source_family]
      if (registration.state === 'registered' && enabledFamilies.has(registration.source_family)) {
        return [registration.source_family]
      }
      return []
    })
    const limitations = [...requirement.limitations]
    let stale = requirement.stale
    if (sourceFamilies.length > 0) {
      const rows = await this.repository.readCurrent({
        tenantId: input.tenantId,
        sourceFamilies,
      })
      const coveredFamilies = new Set(rows.map((row) => row.sourceFamily))
      limitations.push(...rows.flatMap((row) => coverageLimitations(row)))
      for (const family of sourceFamilies) {
        if (!coveredFamilies.has(family)) limitations.push('SOURCE_COVERAGE_UNKNOWN')
      }
      stale ||= rows.some((row) =>
        ['stale_reprocess_required', 'invalidating'].includes(row.coverageState)
      )
    }
    const bounded = [...new Set(limitations)].sort().slice(0, 50)
    return {
      forcePartial: requirement.forcePartial || bounded.length > 0,
      stale,
      limitations: bounded,
    }
  }

  /**
   * Per-family status for `GET /api/settings/semantic-memory/source-status/sources`.
   *
   * Every registered adapter appears, including the ones nobody has switched on -- "this source
   * exists and is off" is an answer a reader needs, and leaving the family out would look like the
   * source does not exist at all. A family with no checkpoint is reported `idle`, and marked
   * unknown only when admission is actually enabled for it: we expected coverage and found none.
   */
  async readTenantSources(input: {
    tenantId: string
  }): Promise<readonly SemanticSourceFamilyStatus[]> {
    const registrations = listSemanticSourceAdapterRegistrations()
    const rules = this.repository.readCurrentAdmissionRules
      ? await this.repository.readCurrentAdmissionRules.call(this.repository, {
          tenantId: input.tenantId,
        })
      : []
    const ruleByFamily = new Map(rules.map((rule) => [rule.sourceFamily, rule]))

    const families = registrations.map((registration) => registration.source_family)
    const checkpoints = this.repository.readCurrentDetailed
      ? await this.repository.readCurrentDetailed.call(this.repository, {
          tenantId: input.tenantId,
          sourceFamilies: families,
        })
      : []
    const checkpointByFamily = new Map(checkpoints.map((row) => [row.sourceFamily, row]))

    return registrations.map((registration) => {
      const family = registration.source_family
      const rule = ruleByFamily.get(family) ?? null
      const checkpoint = checkpointByFamily.get(family) ?? null
      const admissionEnabled = Boolean(rule && rule.enabled && rule.admissionAction === 'include')
      const coverageState: SemanticSourceCoverageState = checkpoint?.coverageState ?? 'idle'
      const controlState = checkpoint?.controlState ?? 'active'
      const limitationCodes = checkpoint
        ? coverageLimitations({ coverageState, controlState })
        : admissionEnabled
          ? ['SOURCE_COVERAGE_UNKNOWN']
          : []
      return {
        sourceFamily: family,
        adapterState: registration.state,
        admissionEnabled,
        coverageState,
        controlState,
        limitationCodes: [...new Set(limitationCodes)].sort().slice(0, 50),
        historyStartAt: isoOrNull(checkpoint?.historyStartAt ?? rule?.historyStartAt ?? null),
        historyEndAt: isoOrNull(checkpoint?.historyEndAt ?? rule?.historyEndAt ?? null),
        updatedAt: isoOrNull(checkpoint?.updatedAt ?? null),
        admissionRevision: rule ? rule.revision : null,
      }
    })
  }

  private async readRequirementWork(tenantId: string): Promise<{
    limitations: readonly string[]
    stale: boolean
    forcePartial: boolean
  }> {
    const read = this.repository.readRequirementAggregate
    if (!read) return { limitations: [], stale: false, forcePartial: false }
    let aggregate: SemanticSourceRequirementAggregate
    try {
      aggregate = await read.call(this.repository, { tenantId })
    } catch {
      // A status surface must never report clean coverage because its own read broke.
      return {
        limitations: ['REQUIREMENT_AGGREGATE_UNAVAILABLE'],
        stale: false,
        forcePartial: true,
      }
    }
    const limitations: string[] = []
    if (aggregate.hasNonTerminal) limitations.push('REQUIREMENT_WORK_OPEN')
    if (aggregate.hasRetryable) limitations.push('REQUIREMENT_WORK_RETRYING')
    if (aggregate.hasStale) limitations.push('REQUIREMENT_GENERATION_STALE')
    if (aggregate.hasLegacyUnversioned) limitations.push('LEGACY_UNVERSIONED_LINEAGE')
    if (aggregate.truncated) limitations.push('REQUIREMENT_AGGREGATE_BOUNDED')
    return {
      limitations,
      stale: aggregate.hasStale,
      forcePartial: aggregate.truncated,
    }
  }
}

export function createSemanticSourceCoverageService(
  db: Kysely<Database>
): SemanticSourceCoverageService {
  const coverageDb = db as unknown as Kysely<SemanticSourceAdmissionDatabase>
  return new SemanticSourceCoverageService({
    readSettingsRuntime: async (input) => {
      // Counts belong to the authenticated settings (i), not the content-safe source-status API.
      // Each mail is counted once even if the ledger retains several historical job generations.
      const window = input.historyStartAt
        ? sql`AND COALESCE(message.sent_at, message.received_at, message.ingested_at) >= ${new Date(input.historyStartAt)}`
        : sql``
      const result = await sql<{
        total: string
        completed: string
        failed: string
        is_total: number
        admitted: boolean
        direction: string | null
        gate_state: string | null
        gate_decision: string | null
        bulk_band: string | null
        last_unit_at: Date | string | null
      }>`
        WITH eligible_mail AS (
          SELECT message.id, message.direction, message.gate_state, object.id AS source_ref_id,
            object.source_hash, object.source_version,
            date_trunc('milliseconds', GREATEST(message.updated_at, COALESCE(message.sent_at, message.received_at, message.ingested_at))) AS source_cursor,
            (${mailKnowledgeSettingsPermit('message')} AND ${emailMessageEnabledIncludePredicate()}) AS admitted
          FROM email_message message
          LEFT JOIN object_ref object ON object.tenant_id = message.tenant_id
            AND object.object_type = 'email_message' AND object.object_id = message.id
          WHERE message.tenant_id = ${input.tenantId} AND message.deleted_at IS NULL
            AND message.sync_state IS DISTINCT FROM 'tombstoned'
            AND COALESCE(message.is_auto_generated, false) = false
            AND message.folder_role IS DISTINCT FROM 'drafts'
            AND (object.id IS NULL OR (object.deleted_at IS NULL AND object.no_ai_usage = false))
            ${window}
        ), mail_progress_raw AS (
          SELECT mail.id, mail.direction, mail.gate_state, mail.admitted,
            qualification.gate_decision, qualification.bulk_band,
            (${mailHasAtomicEvidence(input.tenantId)} OR EXISTS (
              SELECT 1 FROM semantic_source_outcome observation
              WHERE observation.tenant_id = ${input.tenantId} AND observation.source_family = 'email_message'
                AND observation.source_id = mail.id
                AND observation.outcome_kind IN ('unavailable', 'abstained')
                AND observation.event_order = (SELECT max(latest_observation.event_order) FROM semantic_source_outcome latest_observation
                  WHERE latest_observation.tenant_id = observation.tenant_id AND latest_observation.workspace_key = observation.workspace_key
                    AND latest_observation.source_family = observation.source_family AND latest_observation.source_id = observation.source_id
                    AND latest_observation.outcome_kind IN ('processed', 'unavailable', 'abstained'))
                AND ((observation.source_hash IS NOT NULL AND observation.source_hash = mail.source_hash
                    AND observation.source_version IS NOT DISTINCT FROM mail.source_version::text)
                  OR (observation.source_hash IS NULL AND observation.cursor_at = mail.source_cursor))
            ) OR EXISTS (SELECT 1 FROM prepared_job completed_job
              WHERE completed_job.tenant_id = ${input.tenantId} AND completed_job.object_ref_id = mail.source_ref_id
                AND completed_job.lane = 'prepared.atomic_unit'
                AND completed_job.job_version = 'email-message-materialization.v1'
                AND completed_job.status = 'completed' AND completed_job.source_hash = mail.source_hash
                AND completed_job.source_version = mail.source_version
                AND completed_job.metrics_json ->> 'processing_outcome' = 'processed_zero_units'
                AND NULLIF(completed_job.metrics_json ->> 'abstention_code', '') IS NOT NULL)) AS completed,
            latest_job.status = 'permanent_error' AS has_failed_job
          FROM eligible_mail mail
          LEFT JOIN LATERAL (
            SELECT job.status, job.metrics_json, job.source_hash, job.source_version FROM prepared_job job
            WHERE job.tenant_id = ${input.tenantId} AND job.object_ref_id = mail.source_ref_id
              AND job.lane = 'prepared.atomic_unit'
            ORDER BY job.created_at DESC, job.id DESC LIMIT 1
          ) latest_job ON TRUE
          LEFT JOIN LATERAL (
            SELECT value.gate_decision, value.mailbox_context_json ->> 'bulk_band' AS bulk_band
            FROM email_qualification value
            WHERE value.tenant_id = ${input.tenantId} AND value.email_id = mail.id
            ORDER BY value.processed_at DESC LIMIT 1
          ) qualification ON TRUE
        ), mail_progress AS (SELECT *, (NOT completed AND COALESCE(has_failed_job, false)) AS failed FROM mail_progress_raw)
        SELECT count(*)::text AS total,
          count(*) FILTER (WHERE completed)::text AS completed,
          count(*) FILTER (WHERE failed)::text AS failed,
          grouping(admitted, direction, gate_state, gate_decision, bulk_band) AS is_total,
          admitted, direction, gate_state, gate_decision, bulk_band,
          ${lastMailProcessedAt(input.tenantId)} AS last_unit_at
        FROM mail_progress
        GROUP BY GROUPING SETS ((admitted, direction, gate_state, gate_decision, bulk_band), ())
      `.execute(db)
      const row = result.rows.find((entry) => Number(entry.is_total) !== 0)
      if (!row) throw new Error('SEMANTIC_MEMORY_RUNTIME_STATUS_UNAVAILABLE')
      const discovery = await db.selectFrom('semantic_source_admission_checkpoint')
        .select(['source_family', 'last_error_code', 'coverage_state', 'gap_codes', 'admission_policy_hash'])
        .where('tenant_id', '=', input.tenantId)
        .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
        .where('owner_user_id', 'is', null)
        .where('source_family', 'in', ['email_message', 'email_attachment'])
        .where(sql<boolean>`(coverage_state = 'failed' OR ${STRANDED_MAIL_GAP_CODE} = ANY(gap_codes))`)
        .orderBy('source_family', 'asc').execute()
      const mailWithGaps = discovery.find(checkpoint => checkpoint.source_family === 'email_message' &&
        checkpoint.gap_codes.includes(STRANDED_MAIL_GAP_CODE))
      const openMailGaps = mailWithGaps
        ? await new SemanticSourceOutcomeStore(db).countOpenStrandedMail({
            tenantId: input.tenantId, policyHash: mailWithGaps.admission_policy_hash,
          })
        : 0
      const rejected = await db.selectFrom('prepared_job')
        .select(sql<string>`count(*)`.as('count'))
        .where('tenant_id', '=', input.tenantId)
        .where('lane', '=', 'prepared.atomic_unit')
        .where('job_version', 'in', ['email-message-materialization.v1', 'email-thread-materialization.v1', 'email-attachment-materialization.v1'])
        .where('status', 'in', ['pending', 'running', 'retry_scheduled'])
        .where(sql<boolean>`metrics_json ->> 'error_code' = 'PREPARED_ATOMIC_UNIT_EMAIL_COMPLETION_FENCE_REJECTED'`)
        .executeTakeFirstOrThrow()
      const missingAttachments = await sql<{ count: string }>`
        SELECT count(DISTINCT attachment.id)::text AS count
        FROM email_attachment attachment
        JOIN email_message message ON message.tenant_id = attachment.tenant_id
          AND message.id = attachment.email_message_id
        LEFT JOIN object_ref object ON object.tenant_id = message.tenant_id
          AND object.object_type = 'email_message' AND object.object_id = message.id
        WHERE attachment.tenant_id = ${input.tenantId} AND attachment.asset_id IS NULL
          AND attachment.deleted_at IS NULL AND attachment.sync_state IS DISTINCT FROM 'tombstoned'
          AND ${mailKnowledgeSettingsPermit('message')}
          AND ${emailMessageEnabledIncludePredicate()} ${window}
          AND NOT EXISTS (SELECT 1 FROM object_ref parent
            WHERE parent.tenant_id = message.tenant_id AND parent.object_type = 'email_message'
              AND parent.object_id = message.id AND (parent.no_ai_usage OR parent.deleted_at IS NOT NULL))
      `.execute(db)
      // Reasons describe the current canonical source, not the identity of a settings row.
      // A queued observation cannot erase a still-valid terminal observation of the same source.
      const reasons = await sql<{ source_family: string; reason_code: string; count: string }>`
        WITH latest AS (
          SELECT DISTINCT ON (source_family, source_id) * FROM semantic_source_outcome
          WHERE tenant_id = ${input.tenantId} AND workspace_key = '00000000-0000-0000-0000-000000000000'
            AND outcome_kind IN ('processed', 'unavailable', 'abstained')
          ORDER BY source_family, source_id, event_order DESC
        ), visible AS (
          SELECT latest.* FROM latest JOIN email_message message ON message.tenant_id = latest.tenant_id
            AND latest.source_family = 'email_message' AND message.id = latest.source_id
          LEFT JOIN object_ref object ON object.tenant_id = message.tenant_id
            AND object.object_type = 'email_message' AND object.object_id = message.id
          WHERE ${mailKnowledgeSettingsPermit('message')} AND ${emailMessageEnabledIncludePredicate()}
            AND (object.id IS NULL OR (object.no_ai_usage = false AND object.deleted_at IS NULL))
            AND (latest.reason_code <> 'EMAIL_MESSAGE_KIND_UNCLASSIFIED' OR message.message_kind IS NULL)
            AND (latest.reason_code <> 'EMAIL_MESSAGE_BODY_NOT_PREPARED' OR message.body_hash IS NULL)
            AND (latest.reason_code <> 'EMAIL_MESSAGE_SENDER_MISSING' OR message.from_email_norm IS NULL)
            AND (latest.reason_code <> 'EMAIL_THREAD_REFERENCE_MISSING' OR NOT EXISTS(SELECT 1 FROM object_ref thread_ref
              WHERE thread_ref.tenant_id=message.tenant_id AND thread_ref.object_type='email_thread' AND thread_ref.object_id=message.thread_id))
            AND ((latest.source_hash IS NOT NULL AND latest.source_version IS NOT NULL
              AND latest.source_hash = object.source_hash AND latest.source_version = object.source_version::text)
              OR ((latest.source_hash IS NULL OR latest.source_version IS NULL) AND latest.cursor_at =
                date_trunc('milliseconds', GREATEST(message.updated_at,COALESCE(message.sent_at,message.received_at,message.ingested_at)))))
          UNION ALL
          SELECT latest.* FROM latest JOIN email_attachment attachment ON attachment.tenant_id = latest.tenant_id
            AND latest.source_family = 'email_attachment' AND attachment.id = latest.source_id
          JOIN email_message message ON message.tenant_id = attachment.tenant_id AND message.id = attachment.email_message_id
          LEFT JOIN object_ref object ON object.tenant_id = message.tenant_id AND object.object_type = 'email_message' AND object.object_id = message.id
          LEFT JOIN object_ref attachment_object ON attachment_object.tenant_id = attachment.tenant_id AND attachment_object.object_type = 'email_attachment' AND attachment_object.object_id = attachment.id
          LEFT JOIN assets asset ON asset.tenant_id = attachment.tenant_id AND asset.id = attachment.asset_id
          LEFT JOIN asset_versions version ON version.asset_id = asset.id AND version.id = attachment.asset_version_id
          LEFT JOIN asset_text text ON text.asset_version_id = version.id
          WHERE attachment.deleted_at IS NULL AND attachment.sync_state IS DISTINCT FROM 'tombstoned'
            AND ((latest.reason_code = 'EMAIL_ATTACHMENT_PARENT_AUTO_GENERATED' AND message.is_auto_generated = true)
              OR (${mailKnowledgeSettingsPermit('message')} AND ${emailAttachmentEnabledIncludePredicate()}))
            AND (object.id IS NULL OR (object.no_ai_usage = false AND object.deleted_at IS NULL))
            AND (attachment_object.id IS NULL OR (attachment_object.no_ai_usage = false AND attachment_object.deleted_at IS NULL))
            AND (latest.reason_code <> 'EMAIL_ATTACHMENT_ASSET_LINK_MISSING' OR attachment.asset_id IS NULL)
            AND (latest.reason_code <> 'EMAIL_ATTACHMENT_ASSET_VERSION_MISSING' OR version.id IS NULL)
            AND (latest.reason_code <> 'EMAIL_ATTACHMENT_PARENT_MESSAGE_REF_MISSING' OR object.id IS NULL)
            AND (latest.reason_code <> 'EMAIL_ATTACHMENT_ASSET_VERSION_REF_MISSING' OR NOT EXISTS(SELECT 1 FROM object_ref version_ref
              WHERE version_ref.tenant_id=attachment.tenant_id AND version_ref.object_type='asset_version' AND version_ref.object_id=attachment.asset_version_id))
            AND (latest.reason_code <> 'EMAIL_ATTACHMENT_THREAD_REF_MISSING' OR NOT EXISTS(SELECT 1 FROM object_ref thread_ref
              WHERE thread_ref.tenant_id=message.tenant_id AND thread_ref.object_type='email_thread' AND thread_ref.object_id=message.thread_id))
            AND ((latest.source_hash IS NOT NULL AND latest.source_version IS NOT NULL
              AND latest.source_hash = attachment_object.source_hash AND latest.source_version = attachment_object.source_version::text)
              OR ((latest.source_hash IS NULL OR latest.source_version IS NULL) AND latest.cursor_at =
                date_trunc('milliseconds',GREATEST(attachment.updated_at,COALESCE(asset.updated_at,attachment.updated_at),
                  COALESCE(version.updated_at,attachment.updated_at),COALESCE(text.updated_at,attachment.updated_at),
                  COALESCE((SELECT max(segment.updated_at) FROM asset_text_segment segment WHERE segment.tenant_id = attachment.tenant_id
                    AND segment.asset_id = attachment.asset_id AND segment.asset_version_id = attachment.asset_version_id),attachment.updated_at)))))
        ) SELECT source_family,reason_code,count(*)::text AS count FROM visible
          WHERE outcome_kind IN ('unavailable','abstained') GROUP BY source_family,reason_code ORDER BY source_family,reason_code
      `.execute(db)
      const rolloutHolds = await db.selectFrom('prepared_job').select(sql<string>`count(*)`.as('count'))
        .where('tenant_id', '=', input.tenantId).where('lane', '=', 'prepared.atomic_unit')
        .where('status', 'in', ['pending', 'running', 'retry_scheduled'])
        .where(sql<boolean>`metrics_json ->> 'waiting_reason' = 'EMAIL_MATERIALIZATION_NOT_RELEASED'`)
        .executeTakeFirstOrThrow()
      const infrastructureHolds = await db.selectFrom('prepared_job').select(sql<string>`count(*)`.as('count'))
        .where('tenant_id', '=', input.tenantId).where('lane', '=', 'prepared.atomic_unit')
        .where('status', 'in', ['pending', 'running', 'retry_scheduled'])
        .where(sql<boolean>`metrics_json ->> 'waiting_reason' = 'EMAIL_SOURCE_INFRASTRUCTURE_WAITING'`)
        .executeTakeFirstOrThrow()
      const rejectionCount = Number(rejected.count)
      const limitationDetails = [
        ...(Number(infrastructureHolds.count) > 0 ? [{code:'EMAIL_SOURCE_INFRASTRUCTURE_HOLDS',count:Number(infrastructureHolds.count)}] : []),
        ...reasons.rows.filter(row => row.reason_code !== 'EMAIL_ATTACHMENT_ASSET_LINK_MISSING').map(row => ({
          code:row.reason_code,source_family:row.source_family === 'email_attachment' ? 'email_attachment' as const : 'email_message' as const,count:Number(row.count),
        })),
        {code:'EMAIL_ATTACHMENT_METADATA_ONLY',count:Number(missingAttachments.rows[0]?.count ?? 0)},
        ...(Number(rolloutHolds.count) > 0 ? [{code:'EMAIL_MATERIALIZATION_NOT_RELEASED',count:Number(rolloutHolds.count)}] : []),
        ...(openMailGaps > 0 ? [{ code: 'SOURCE_COVERAGE_PARTIAL',
          source_family: 'email_message' as const, count: openMailGaps }] : []),
        ...discovery.filter(checkpoint => checkpoint.coverage_state === 'failed')
          .map(failure => ({code:mailDiscoveryFailureCode(failure.last_error_code),
          source_family:failure.source_family === 'email_attachment' ? 'email_attachment' as const : 'email_message' as const,count:1})),
        ...(rejectionCount > 0 ? [{code:'EMAIL_EXTRACTION_SETTLEMENT_RETRYING',count:rejectionCount}] : []),
      ]
      return {
        lastUnitAt: isoOrNull(row.last_unit_at),
        limitations: limitationDetails.map(detail => detail.code),
        limitationDetails,
        catchUp: {
          since: input.historyStartAt,
          ...summarizeMailKnowledgeCatchUp(result.rows),
        },
      }
    },
    readCurrentEnabledIncludeFamilies: async (input) => {
      const rows = await coverageDb
        .selectFrom('semantic_source_admission_rule')
        .select('source_family')
        .where('tenant_id', '=', input.tenantId)
        .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
        .where('owner_user_id', 'is', null)
        .where('is_current', '=', true)
        .where('enabled', '=', true)
        .where('admission_action', '=', 'include')
        .where((expression) =>
          expression.or([
            expression('source_family', '!=', 'email_attachment'),
            expression('include_attachments', 'is', null),
            expression('include_attachments', '=', true),
          ])
        )
        .distinct()
        .execute()
      return rows.map((row) => row.source_family)
    },
    readCurrent: async (input) => {
      const rows = await coverageDb
        .selectFrom('semantic_source_admission_checkpoint')
        .select(['source_family', 'coverage_state', 'control_state'])
        .where('tenant_id', '=', input.tenantId)
        // Schema V1 owns these columns; workspace/coverage/control are NOT NULL.
        // Keep the exact tenant-wide/owner fence as typed column predicates.
        .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
        .where('owner_user_id', 'is', null)
        .where('source_family', 'in', [...input.sourceFamilies])
        .execute()
      return rows.map((row) => ({
        sourceFamily: row.source_family,
        coverageState: row.coverage_state,
        controlState: row.control_state,
      }))
    },
    readCurrentAdmissionRules: async (input) => {
      // One query, the same tenant-wide/current predicate the aggregate path uses, plus the two
      // columns the per-family surface needs: the numeric revision and the configured window.
      const rows = await coverageDb
        .selectFrom('semantic_source_admission_rule')
        .select([
          'source_family',
          'enabled',
          'admission_action',
          'revision',
          'history_start_at',
          'history_end_at',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
        .where('owner_user_id', 'is', null)
        .where('is_current', '=', true)
        .orderBy('source_family')
        .orderBy('revision', 'desc')
        .execute()
      const newestByFamily = new Map<string, (typeof rows)[number]>()
      for (const row of rows) {
        if (!newestByFamily.has(row.source_family)) newestByFamily.set(row.source_family, row)
      }
      return [...newestByFamily.values()].map((row) => ({
        sourceFamily: row.source_family,
        enabled: row.enabled,
        admissionAction: row.admission_action,
        revision: row.revision,
        historyStartAt: row.history_start_at,
        historyEndAt: row.history_end_at,
      }))
    },
    readCurrentDetailed: async (input) => {
      if (input.sourceFamilies.length === 0) return []
      const rows = await coverageDb
        .selectFrom('semantic_source_admission_checkpoint')
        .select([
          'source_family',
          sql<SemanticSourceCoverageState>`
            to_jsonb(semantic_source_admission_checkpoint) ->> 'coverage_state'
          `.as('coverage_state'),
          sql<'active' | 'paused' | 'cancel_requested'>`
            to_jsonb(semantic_source_admission_checkpoint) ->> 'control_state'
          `.as('control_state'),
          sql<string | null>`
            to_jsonb(semantic_source_admission_checkpoint) ->> 'history_start_at'
          `.as('history_start_at'),
          sql<string | null>`
            to_jsonb(semantic_source_admission_checkpoint) ->> 'history_end_at'
          `.as('history_end_at'),
          sql<string | null>`
            to_jsonb(semantic_source_admission_checkpoint) ->> 'updated_at'
          `.as('updated_at'),
        ])
        .where('tenant_id', '=', input.tenantId)
        .where(
          sql<boolean>`
            COALESCE(
              to_jsonb(semantic_source_admission_checkpoint) ->> 'workspace_key',
              ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}
            ) = ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}
          `
        )
        .where(
          sql<boolean>`(
            NOT (to_jsonb(semantic_source_admission_checkpoint) ? 'owner_user_id')
            OR to_jsonb(semantic_source_admission_checkpoint) ->> 'owner_user_id' IS NULL
          )`
        )
        .where(sql<boolean>`to_jsonb(semantic_source_admission_checkpoint) ? 'coverage_state'`)
        .where(sql<boolean>`to_jsonb(semantic_source_admission_checkpoint) ? 'control_state'`)
        .where('source_family', 'in', [...input.sourceFamilies])
        .execute()
      return rows.map((row) => ({
        sourceFamily: row.source_family,
        coverageState: row.coverage_state,
        controlState: row.control_state,
        historyStartAt: row.history_start_at,
        historyEndAt: row.history_end_at,
        updatedAt: row.updated_at,
      }))
    },
    readRequirementAggregate: async (input) => {
      const current = db.selectFrom('prepared_object_requirement')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('is_current', '=', true)
      // Only presence reaches readRequirementWork. EXISTS retains a complete negative check
      // while a positive signal can stop at its first witness instead of counting every row.
      const row = await db.selectNoFrom(eb => [
        eb.exists(current.where('state', 'in', [...NON_TERMINAL_REQUIREMENT_STATES]))
          .as('has_non_terminal'),
        eb.exists(current.where('retry_status', 'in', ['eligible', 'scheduled']))
          .as('has_retryable'),
        eb.exists(current.where(inner => inner.or([
          inner('freshness_status', 'in', ['stale', 'expired']),
          inner('state', '=', 'stale'),
          inner('readiness_status', '=', 'stale'),
        ]))).as('has_stale'),
        eb.exists(current.where('source_version', 'is', null)).as('has_legacy_unversioned'),
      ]).executeTakeFirstOrThrow()
      return {
        hasNonTerminal: Boolean(row.has_non_terminal),
        hasRetryable: Boolean(row.has_retryable),
        hasStale: Boolean(row.has_stale),
        hasLegacyUnversioned: Boolean(row.has_legacy_unversioned),
        // EXISTS is exact for each predicate; no population or transport bound is applied.
        truncated: false,
      }
    },
  })
}

/** Complement of the terminal requirement states the completeness projector recognizes. */
const NON_TERMINAL_REQUIREMENT_STATES = [
  'pending',
  'waiting_dependency',
  'running',
  'retry_scheduled',
  'stale',
  'blocked_policy',
  'blocked_unavailable',
] as const

/** The wire wants an ISO instant or an honest null; an unparseable value becomes null, not a guess. */
function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

export function coverageLimitations(input: {
  coverageState: SemanticSourceCoverageState
  controlState: 'active' | 'paused' | 'cancel_requested'
}): string[] {
  if (input.controlState === 'paused') return ['SOURCE_COVERAGE_PAUSED']
  if (input.controlState === 'cancel_requested') return ['SOURCE_COVERAGE_CANCEL_REQUESTED']
  switch (input.coverageState) {
    case 'current':
      return []
    case 'coverage_expanding':
      return ['SOURCE_COVERAGE_EXPANDING']
    case 'stale_reprocess_required':
      return ['SOURCE_REPROCESS_REQUIRED']
    case 'partial':
      return ['SOURCE_COVERAGE_PARTIAL']
    case 'invalidating':
      return ['SOURCE_POLICY_INVALIDATING']
    case 'scanning':
      return ['SOURCE_COVERAGE_SCANNING']
    case 'blocked':
      return ['SOURCE_COVERAGE_BLOCKED']
    case 'failed':
      return ['SOURCE_COVERAGE_FAILED']
    case 'paused':
      return ['SOURCE_COVERAGE_PAUSED']
    case 'cancelled':
      return ['SOURCE_COVERAGE_CANCELLED']
    case 'idle':
      return ['SOURCE_COVERAGE_IDLE']
  }
}
