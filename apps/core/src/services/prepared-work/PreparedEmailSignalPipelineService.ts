import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import { Kysely } from 'kysely'
import type { Database, PreparedJobPriorityClass } from '../../config/database'
import {
  PREPARED_EMAIL_INTELLIGENCE_SIGNAL_VERSION,
  PreparedEmailIntelligenceService,
} from '../prepared-metadata/PreparedEmailIntelligenceService'
import type { PreparedObjectMetadataJob } from '../prepared-metadata/PreparedMetadataDeterministicService'
import { getPreparationLaneOperationalPolicy } from './PreparationLaneRegistry'
import { PreparedWorkLedgerService, type PreparedWorkEnvelopeV1 } from './PreparedWorkLedgerService'

export const PREPARED_EMAIL_SIGNAL_JOB_VERSION = 'email-intelligence.v2' as const

export interface PreparedEmailSignalExecutionResult {
  preparedJobId: string
  lane: 'prepared.signal'
  completed: boolean
  nextPreparedJobId: string | null
  metrics: Record<string, unknown>
}

export class PreparedEmailSignalPipelineService {
  private readonly ledger: PreparedWorkLedgerService
  private readonly intelligence: PreparedEmailIntelligenceService

  constructor(private readonly db: Kysely<Database>) {
    this.ledger = new PreparedWorkLedgerService(db)
    this.intelligence = new PreparedEmailIntelligenceService(db)
  }

  async ensureForObject(input: {
    tenantId: string
    objectRefId: string
    priorityClass?: PreparedJobPriorityClass
    parentBrokerRunId?: string | null
    traceId?: string | null
  }): Promise<PreparedWorkEnvelopeV1 | null> {
    const objectRef = await this.db
      .selectFrom('object_ref')
      .select(['object_type', 'object_id', 'source_hash', 'no_ai_usage', 'deleted_at'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectRefId)
      .executeTakeFirst()
    if (
      !objectRef ||
      objectRef.object_type !== 'email_message' ||
      objectRef.deleted_at ||
      objectRef.no_ai_usage
    ) {
      return null
    }

    const plan = await this.intelligence.getMaterializationPlan({
      tenantId: input.tenantId,
      messageId: objectRef.object_id,
    })
    if (!plan || plan.blocked_by_policy || plan.object_source_hash !== objectRef.source_hash) {
      return null
    }

    const lanePolicy = getPreparationLaneOperationalPolicy('prepared.signal')
    return this.ledger.ensure({
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
      parentBrokerRunId: input.parentBrokerRunId ?? null,
      lane: 'prepared.signal',
      requirementKey: 'email_signals',
      requirementProfileKey: 'email_intelligence',
      requirementVariant: PREPARED_EMAIL_SIGNAL_JOB_VERSION,
      sourceHash: objectRef.source_hash,
      jobVersion: PREPARED_EMAIL_SIGNAL_JOB_VERSION,
      configVersion: plan.dependency_fingerprint,
      modelVersion: 'none',
      idempotencyKey: [
        'prepared',
        'prepared.signal',
        input.objectRefId,
        objectRef.source_hash,
        PREPARED_EMAIL_SIGNAL_JOB_VERSION,
        plan.dependency_fingerprint,
      ].join(':'),
      priorityClass: input.priorityClass ?? 'p3',
      maxAttempts: lanePolicy.retry.maxAttempts,
      traceId: input.traceId ?? null,
      metrics: {
        signal_version: PREPARED_EMAIL_INTELLIGENCE_SIGNAL_VERSION,
        signal_dependency_fingerprint: plan.dependency_fingerprint,
        expected_signal_hashes: plan.expected_signal_hashes,
        expected_signal_count: plan.signal_count,
      },
    })
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PreparedEmailSignalExecutionResult> {
    const row = await this.db
      .selectFrom('prepared_job as job')
      .innerJoin('prepared_object_requirement as requirement', (join) =>
        join
          .onRef('requirement.tenant_id', '=', 'job.tenant_id')
          .onRef('requirement.id', '=', 'job.requirement_id')
      )
      .innerJoin('object_ref as object_ref', (join) =>
        join
          .onRef('object_ref.tenant_id', '=', 'job.tenant_id')
          .onRef('object_ref.id', '=', 'job.object_ref_id')
      )
      .select([
        'job.lane',
        'job.object_ref_id',
        'job.source_hash',
        'job.priority_class',
        'job.parent_broker_run_id',
        'job.metrics_json',
        'requirement.requirement_key',
        'requirement.lane_variant',
        'object_ref.workspace_id',
        'object_ref.object_type',
        'object_ref.object_id',
        'object_ref.source_kind',
      ])
      .where('job.tenant_id', '=', input.tenantId)
      .where('job.id', '=', input.preparedJobId)
      .where('job.status', '=', 'running')
      .where('job.lease_owner', '=', input.workerId)
      .where('job.lease_generation', '=', String(input.leaseGeneration))
      .executeTakeFirstOrThrow()

    if (
      row.lane !== 'prepared.signal' ||
      row.requirement_key !== 'email_signals' ||
      row.lane_variant !== PREPARED_EMAIL_SIGNAL_JOB_VERSION ||
      row.object_type !== 'email_message' ||
      !row.object_ref_id
    ) {
      throw new Error('UNSUPPORTED_PREPARED_EMAIL_SIGNAL_JOB')
    }

    try {
      const plan = await this.intelligence.getMaterializationPlan({
        tenantId: input.tenantId,
        messageId: row.object_id,
      })
      if (!plan) throw new Error('PREPARED_EMAIL_SIGNAL_SOURCE_UNAVAILABLE')
      const expectedFingerprint = row.metrics_json.signal_dependency_fingerprint
      if (
        typeof expectedFingerprint !== 'string' ||
        expectedFingerprint !== plan.dependency_fingerprint
      ) {
        await this.ledger.fail({
          tenantId: input.tenantId,
          preparedJobId: input.preparedJobId,
          workerId: input.workerId,
          leaseGeneration: input.leaseGeneration,
          error: {
            code: 'PREPARED_EMAIL_SIGNAL_INPUT_STALE',
            class: 'invalid_input',
            retryable: false,
          },
          retryAt: null,
        })
        const next = await this.ensureForObject({
          tenantId: input.tenantId,
          objectRefId: row.object_ref_id,
          priorityClass: row.priority_class,
          parentBrokerRunId: row.parent_broker_run_id,
        })
        return {
          preparedJobId: input.preparedJobId,
          lane: 'prepared.signal',
          completed: true,
          nextPreparedJobId: next?.id ?? null,
          metrics: { superseded_by_dependency_change: true },
        }
      }

      const job: PreparedObjectMetadataJob = {
        tenant_id: input.tenantId,
        workspace_id: row.workspace_id,
        object_ref_id: row.object_ref_id,
        object_type: row.object_type,
        object_id: row.object_id,
        source_hash: row.source_hash,
        source_kind: row.source_kind,
      }
      const materialized = await this.intelligence.materializeForPreparedObject(job)
      if (!materialized.materialized) {
        throw new Error(
          `PREPARED_EMAIL_SIGNAL_NOT_MATERIALIZED:${materialized.reason ?? 'unknown'}`
        )
      }
      const metrics = {
        signal_count: materialized.signal_count,
        signal_dependency_fingerprint: plan.dependency_fingerprint,
        signal_version: PREPARED_EMAIL_INTELLIGENCE_SIGNAL_VERSION,
      }
      const completed = await this.ledger.complete({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        metrics,
      })
      if (!completed) throw new Error('PREPARED_EMAIL_SIGNAL_COMPLETION_FENCE_REJECTED')

      await this.ensureReplyDependents({
        tenantId: input.tenantId,
        messageId: row.object_id,
        priorityClass: row.priority_class,
        parentBrokerRunId: row.parent_broker_run_id,
      })
      return {
        preparedJobId: input.preparedJobId,
        lane: 'prepared.signal',
        completed: true,
        nextPreparedJobId: null,
        metrics,
      }
    } catch (error) {
      await this.ledger.fail({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        // A budget refusal is recognised by the ledger and parks the job (finding F38).
        cause: error,
        error: {
          code: 'PREPARED_EMAIL_SIGNAL_EXECUTION_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      })
      throw error
    }
  }

  async execute(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
  }): Promise<PreparedEmailSignalExecutionResult> {
    const policy = getPreparationLaneOperationalPolicy('prepared.signal')
    const claim = await this.ledger.claim({
      tenantId: input.tenantId,
      preparedJobId: input.preparedJobId,
      workerId: input.workerId,
      leaseSeconds: policy.timeoutSeconds,
    })
    if (!claim.claimed || !claim.envelope) {
      throw new Error(`PREPARED_EMAIL_SIGNAL_NOT_CLAIMED:${claim.reason}`)
    }
    return this.executeClaimed({
      ...input,
      leaseGeneration: claim.envelope.leaseGeneration,
    })
  }

  private async ensureReplyDependents(input: {
    tenantId: string
    messageId: string
    priorityClass: PreparedJobPriorityClass
    parentBrokerRunId: string | null
  }): Promise<void> {
    const source = await this.db
      .selectFrom('email_message')
      .where(emailMessageCorrespondencePredicate('email_message'))
      .select(['thread_id', 'direction'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.messageId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!source?.thread_id || source.direction !== 'outbound') return

    let cursor: string | null = null
    do {
      let query = this.db
        .selectFrom('email_message as message')
      .where(emailMessageCorrespondencePredicate('message'))
        .innerJoin('object_ref as object_ref', (join) =>
          join
            .onRef('object_ref.tenant_id', '=', 'message.tenant_id')
            .on('object_ref.object_type', '=', 'email_message')
            .onRef('object_ref.object_id', '=', 'message.id')
        )
        .select(['message.id', 'object_ref.id as object_ref_id'])
        .where('message.tenant_id', '=', input.tenantId)
        .where('message.thread_id', '=', source.thread_id)
        .where('message.direction', '=', 'inbound')
        .where('message.deleted_at', 'is', null)
        .where('object_ref.deleted_at', 'is', null)
        .where('object_ref.no_ai_usage', '=', false)
        .orderBy('message.id', 'asc')
        .limit(100)
      if (cursor) query = query.where('message.id', '>', cursor)
      const rows = await query.execute()
      for (const row of rows) {
        await this.ensureForObject({
          tenantId: input.tenantId,
          objectRefId: row.object_ref_id,
          priorityClass: input.priorityClass,
          parentBrokerRunId: input.parentBrokerRunId,
        })
      }
      cursor = rows.length === 100 ? rows[rows.length - 1].id : null
    } while (cursor)
  }
}
