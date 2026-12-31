import * as emailMessageRepository from '../../db/repositories/emailMessage'
import { findObjectRefId, findObjectRefVisibility } from '../../db/repositories/objectRef'
import { EmailAttachmentSemanticSourceAdapterError } from '../semantic-memory/sources/EmailAttachmentSemanticSourceContracts'
import { atomicUnitEmailExtractionProcessingAllowed } from './promotion/AtomicUnitEmailExtractionPolicyRegistry'
import { semanticSourceDataCode, SemanticSourceInfrastructureError } from '../semantic-memory/admission/SemanticSourceFailure'
import { EmailSemanticMetadataHandoffService } from './EmailSemanticMetadataHandoffService'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { PREPARATION_LANE_REGISTRY_HASH } from '../prepared-work/PreparationLaneRegistry'
import { PreparedAssetReadinessService } from '../prepared-work/PreparedAssetReadinessService'
import { PreparedObjectRequirementService } from '../prepared-work/PreparedObjectRequirementService'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { EmailAttachmentSemanticSourceAdapter } from '../semantic-memory/sources/EmailAttachmentSemanticSourceAdapter'
import { EmailMessageSemanticSourceAdapter } from '../semantic-memory/sources/EmailMessageSemanticSourceAdapter'
import { EmailSemanticSourceAdmissionTrigger } from '../semantic-memory/sources/EmailSemanticSourceAdmissionTrigger'
import {
  EmailSemanticSourceRegistrationService,
  type EmailSemanticSourceReaderPort,
} from '../semantic-memory/sources/EmailSemanticSourceRegistrationService'
import { EmailThreadSemanticSourceAdapter } from '../semantic-memory/sources/EmailThreadSemanticSourceAdapter'
import { KyselyEmailAttachmentSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailAttachmentSemanticSourceRepository'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { KyselyEmailSemanticSourceRegistrationRepository } from '../semantic-memory/sources/KyselyEmailSemanticSourceRegistrationRepository'
import { KyselyEmailThreadSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailThreadSemanticSourceRepository'
import { EMAIL_KNOWLEDGE_NOT_PRECHECKED, KyselyEmailInboundGateVerdictReader } from './EmailInboundGateVerdictReader'
import { mailAdmitted, mailVerdictMatchesMessage } from '../email-index/EmailVerdict'
import type {
  AtomicUnitSourceDiscoveryAdapter,
  AtomicUnitSourceDiscoveryCandidate,
} from './AtomicUnitSourceDiscoveryAdapter'

export type ProductionEmailSemanticSourceAdapter =
  AtomicUnitSourceDiscoveryAdapter<AtomicUnitSourceDiscoveryCandidate>

export interface EmailSemanticSourceWorkState {
  currentRequirementId: string | null
  currentRequirementState: string | null
  jobs: readonly {
    id: string
    status: string
    requirement_id: string | null
    source_hash: string
    source_version: number | null
    attempt: number
    max_attempts: number
    error_json: Record<string, unknown> | null
  }[]
}

/** Retired/age-only work is a gap, never proof that a source is scheduled. */
export function emailSemanticSourceWorkIsStranded(state: EmailSemanticSourceWorkState): boolean {
  return (!state.currentRequirementId || state.currentRequirementState === 'blocked_policy') && state.jobs.length > 0 && state.jobs.every(job =>
    job.status === 'skipped' && (job.error_json?.reason === 'requirement_obsolete' ||
      Object.hasOwn(job.error_json ?? {}, 'max_age_days')))
}

export async function readEmailSemanticSourceWorkState(
  db: Kysely<Database>, input: { tenantId: string; sourceId: string }
): Promise<EmailSemanticSourceWorkState> {
  const ref = await findObjectRefId(db, input.tenantId, 'email_message', input.sourceId)
  if (!ref) return { currentRequirementId: null, currentRequirementState: null, jobs: [] }
  const requirement = await db.selectFrom('prepared_object_requirement').select(['id', 'state'])
    .where('tenant_id', '=', input.tenantId).where('object_ref_id', '=', ref.id)
    .where('requirement_key', '=', 'atomic_units').where('is_current', '=', true).executeTakeFirst()
  const jobs = await db.selectFrom('prepared_job')
    .select(['id', 'status', 'requirement_id', 'source_hash', 'source_version', 'attempt', 'max_attempts', 'error_json'])
    .where('tenant_id', '=', input.tenantId).where('object_ref_id', '=', ref.id)
    .where('lane', '=', 'prepared.atomic_unit').orderBy('id').execute()
  return { currentRequirementId: requirement?.id ?? null, currentRequirementState: requirement?.state ?? null, jobs }
}

/**
 * The one production composition of the admission trigger every email enqueue path shares — the
 * heartbeat discovery adapters below and the explicit operator enqueue script
 * (`src/scripts/atomic-units-enqueue-nora-email-sources.ts`). Keeping one composition is what
 * keeps registration, the current include rules, the admission policy identity, and the
 * `prepared_job` idempotency key in force on every path.
 */
export function createProductionEmailSemanticSourceAdmissionTrigger(
  db: Kysely<Database>,
  options: { currentRequirementsOnly?: boolean } = {}
): EmailSemanticSourceAdmissionTrigger {
  const messages = new KyselyEmailMessageSemanticSourceRepository(db)
  const threads = new KyselyEmailThreadSemanticSourceRepository(db)
  const attachments = new KyselyEmailAttachmentSemanticSourceRepository(db)
  const reader: EmailSemanticSourceReaderPort = {
    readCurrent: async (input) => {
      if (input.sourceFamily === 'email_message') {
        return messages.readRegistrationSource(input)
      }
      if (input.sourceFamily === 'email_thread') {
        return threads.readRegistrationSource(input)
      }
      return attachments.readRegistrationSource(input)
    },
  }
  const registration = new EmailSemanticSourceRegistrationService(
    reader,
    new KyselyEmailSemanticSourceRegistrationRepository(db, {
      laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH,
    })
  )
  const requirements = new PreparedObjectRequirementService(db)
  return new EmailSemanticSourceAdmissionTrigger({
    registration,
    currentRequirementRecovery: options.currentRequirementsOnly,
    alreadyScheduled: async (input) => {
      const withheldKnowledge = sql<boolean>`(prepared_job.status='completed' AND
        (prepared_job.metrics_json->>'abstention_code') IS NOT DISTINCT FROM ${EMAIL_KNOWLEDGE_NOT_PRECHECKED})`
      const job = await db.selectFrom('prepared_job')
        .select(['id', withheldKnowledge.as('withheld_knowledge')])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRefId).where('lane', '=', 'prepared.atomic_unit')
        .where('job_version', '=', input.materializationProfile)
        // Historical discovery retains terminal work. Readmission can reopen a completed
        // precheck abstention, using a fresh requirement and preserving the old envelope.
        .where('status', 'in', options.currentRequirementsOnly
          ? ['pending', 'running', 'retry_scheduled', 'completed']
          : ['pending', 'running', 'retry_scheduled', 'completed', 'permanent_error', 'skipped', 'cancelled'])
        .where('source_hash', '=', input.sourceHash).where('source_version', '=', input.sourceVersion)
        .$if(Boolean(options.currentRequirementsOnly), query => query.where(sql<boolean>`(status='completed' OR EXISTS(
          SELECT 1 FROM prepared_object_requirement current_req WHERE current_req.tenant_id=prepared_job.tenant_id
            AND current_req.id=prepared_job.requirement_id AND current_req.is_current))`))
        .orderBy(sql<number>`CASE
          WHEN prepared_job.status IN ('pending','running','retry_scheduled')
            OR (prepared_job.status='completed' AND NOT ${withheldKnowledge}) THEN 0
          WHEN ${withheldKnowledge} THEN 1 ELSE 2 END`, 'asc')
        .orderBy('created_at', 'desc').orderBy('id', 'desc')
        .limit(1).executeTakeFirst()
      if (!job) return false
      if (!job.withheld_knowledge || options.currentRequirementsOnly) return true
      const readmitted = await sql`SELECT 1 FROM public.email_message message
        JOIN public.email_index_classification verdict ON ${mailVerdictMatchesMessage('verdict', 'message')}
        WHERE message.tenant_id=${input.tenantId}::uuid AND message.id=${input.sourceObjectId}::uuid
          AND message.direction='inbound' AND message.deleted_at IS NULL
          AND verdict.stage_facts->'readmitted'='true'::jsonb
          AND ${mailAdmitted(sql.ref<string | null>('verdict.admission'))}`.execute(db)
      return readmitted.rows.length > 0 ? { replayAfterPrecheckJobId: job.id } : true
    },
    metadata: new EmailSemanticMetadataHandoffService(db),
    admission: createSemanticSourceAdmissionService(db),
    requirements: {
      ensureGeneration: async (input) => {
        const requirement = await requirements.ensureGeneration(input)
        return { ...requirement, source_version: requirement.source_version! }
      },
      markSemanticProcessingOutcome: (input) => requirements.markSemanticProcessingOutcome(input),
    },
    ledger: new PreparedWorkLedgerService(db),
    inboundGate: new KyselyEmailInboundGateVerdictReader(db),
  })
}

/**
 * The one production composition owner for all registered email source adapters. Construction is
 * side-effect free; every canonical read remains behind an adapter call and current include rule.
 */
export function createEmailSemanticSourceProductionAdapters(
  db: Kysely<Database>
): readonly ProductionEmailSemanticSourceAdapter[] {
  const messages = new KyselyEmailMessageSemanticSourceRepository(db)
  const threads = new KyselyEmailThreadSemanticSourceRepository(db)
  const attachments = new KyselyEmailAttachmentSemanticSourceRepository(db)
  const trigger = createProductionEmailSemanticSourceAdmissionTrigger(db)
  const result = Object.freeze([
    new EmailMessageSemanticSourceAdapter(messages, trigger),
    new EmailThreadSemanticSourceAdapter(threads, trigger),
    new EmailAttachmentSemanticSourceAdapter(
      attachments,
      trigger,
      new PreparedAssetReadinessService(db),
      { ensureParentMessage: async (tenantId, sourceObjectId) => {
        const registration = new EmailSemanticSourceRegistrationService(
          { readCurrent: input => messages.readRegistrationSource(input) },
          new KyselyEmailSemanticSourceRegistrationRepository(db, { laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH })
        )
        const result = await registration.register({ tenantId, sourceFamily: 'email_message', sourceObjectId })
        if (result.status === 'failed') {
          if (result.failureKind === 'infrastructure') throw new SemanticSourceInfrastructureError()
          throw new Error('PARENT_REGISTRATION_SYSTEM_FAILURE')
        }
      }, unavailableReason: async (tenantId, versionId) => {
        const ref = await findObjectRefVisibility(db, tenantId, 'asset_version', versionId)
        return !ref ? 'EMAIL_ATTACHMENT_ASSET_VERSION_REF_MISSING'
          : ref.no_ai_usage || ref.deleted_at ? 'EMAIL_ATTACHMENT_SOURCE_POLICY_BLOCKED' : null
      } }
    ),
  ])
  const attachment = result[2] as EmailAttachmentSemanticSourceAdapter
  Object.assign(attachment, { reconcileExistingJobs: (input: { tenantId: string; limit: number }) =>
    reconcileAttachmentJobs(db,attachment,attachments,input) })
  return result
}

/** Resolve old non-running attachment work through the same source owner, not a new scheduler. */
async function reconcileAttachmentJobs(db: Kysely<Database>, adapter: EmailAttachmentSemanticSourceAdapter,
  repository: KyselyEmailAttachmentSemanticSourceRepository, input: { tenantId: string; limit: number }) {
  if (!(await atomicUnitEmailExtractionProcessingAllowed(db,input.tenantId))) return {examined:0,resolved:0}
  const jobs = await db.selectFrom('prepared_job as job').innerJoin('object_ref as object',join=>join
    .onRef('object.tenant_id','=','job.tenant_id').onRef('object.id','=','job.object_ref_id'))
    .select(['job.id','object.object_id','job.status'])
    .where('job.tenant_id','=',input.tenantId).where('job.job_version','=','email-attachment-materialization.v1')
    .where('object.object_type','=','email_attachment')
    .where(sql<boolean>`(job.status IN('pending','retry_scheduled') OR (job.status='skipped' AND job.error_json->>'reason'='stale_reprocess_required'))`)
    .where(sql<boolean>`job.metrics_json->'source_resolution' IS NULL`)
    .orderBy('job.created_at','asc').orderBy('job.id','asc').limit(input.limit).execute()
  let resolved=0
  for (const job of jobs) {
    let current
    try { current = await repository.readCurrent({tenantId:input.tenantId,sourceObjectId:job.object_id}) }
    catch(error) {
      const reason=semanticSourceDataCode(error) ?? (error instanceof EmailAttachmentSemanticSourceAdapterError?error.code:null)
      if(!reason) throw error
      const cursorAt=await repository.readResolutionCursor({tenantId:input.tenantId,sourceObjectId:job.object_id})
      const policy=await adapter.readAdmissionPolicy({tenantId:input.tenantId})
      if(cursorAt && policy && await new PreparedWorkLedgerService(db).resolveAttachmentSource({
        tenantId:input.tenantId,preparedJobId:job.id,sourceId:job.object_id,cursorAt,policyHash:policy.hash,
        sourceHash:null,sourceVersion:null,reason})) resolved++
      continue
    }
    if (!current) {
      const parent = await emailMessageRepository.findAttachmentParentAutoGenerated({
        tenantId: input.tenantId, attachmentId: job.object_id, trx: db,
      })
      if(parent?.is_auto_generated) {
        const cursorAt=await repository.readResolutionCursor({tenantId:input.tenantId,sourceObjectId:job.object_id})
        const policy=await adapter.readAdmissionPolicy({tenantId:input.tenantId})
        if(cursorAt && policy && await new PreparedWorkLedgerService(db).resolveAttachmentSource({tenantId:input.tenantId,
          preparedJobId:job.id,sourceId:job.object_id,cursorAt,policyHash:policy.hash,sourceHash:null,sourceVersion:null,
          reason:'EMAIL_ATTACHMENT_PARENT_AUTO_GENERATED'})) resolved++
      }
      continue
    }
    const parent = await emailMessageRepository.findMessageAutoGenerated({
      tenantId: input.tenantId, messageId: current.source.parentMessage.messageObjectId, trx: db,
    })
    const outcome = parent?.is_auto_generated ? {status:'skipped' as const,idempotent:false as const,
      reason:'EMAIL_ATTACHMENT_PARENT_AUTO_GENERATED'} : await adapter.dispatch({ tenantId:input.tenantId,
        sourceId:job.object_id,cursorAt:current.source.cursorAt,policy:current.policy,source:current.source,
        sourceHash:current.source.sourceHash,sourceVersion:current.source.objectRef ? String(current.source.objectRef.sourceVersion) : null })
    if (outcome.status==='failed') {
      if(outcome.reason==='SOURCE_INFRASTRUCTURE_UNAVAILABLE') throw new SemanticSourceInfrastructureError()
      throw new Error('ATTACHMENT_RESOLUTION_SYSTEM_FAILURE')
    }
    if (outcome.status!=='skipped' || outcome.idempotent || !outcome.reason || outcome.reason==='SOURCE_STATE_CHANGED') continue
    if(await new PreparedWorkLedgerService(db).resolveAttachmentSource({tenantId:input.tenantId,preparedJobId:job.id,
      sourceId:job.object_id,cursorAt:current.source.cursorAt,policyHash:current.policy.policyHash,
      sourceHash:current.source.sourceHash,sourceVersion:current.source.objectRef ? String(current.source.objectRef.sourceVersion) : null,
      reason:outcome.reason})) resolved++
  }
  return {examined:jobs.length,resolved}
}
