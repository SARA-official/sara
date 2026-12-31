import { emailAtomicUnitPolicyCompatible } from '../prepared-work/EmailAtomicUnitSettingsPolicyCompatibility'
import { sql, type Kysely } from 'kysely'
import type { Database, PreparedJobPriorityClass } from '../../config/database'
import { preparedMailMetadataLiveFrom } from '../../config/env-loader'
import { priorityClassFromNumeric } from '../prepared-work/PreparedWorkLedgerService'
import { PreparedMetadataRecipeService } from '../prepared-metadata/PreparedMetadataRecipeService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../prepared-work/PreparationLaneRegistry'
import {
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
  EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
} from '../semantic-memory/sources/EmailSemanticSourceAdmissionTrigger'
import { preparedMailKnowledgeSource } from '../prepared-work/PreparedWorkAdmissionService'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { KyselyEmailInboundGateVerdictReader } from './EmailInboundGateVerdictReader'

export interface EmailSemanticMetadataHandoffInput {
  tenantId: string
  objectRefId: string
  objectId: string
  sourceHash: string
  sourceVersion: number
  policyRevision: string
  policyHash: string
  /** New mail is P1; catch-up is P2. Retries retain the locked job's priority. */
  priorityClass?: 'p1' | 'p2'
  /** Exact AU envelope already validated by the initial canonical admission trigger. */
  dependentPreparedJobId?: string
  lease?: { preparedJobId: string; workerId: string; leaseGeneration: number }
}

/** Ensures derivative metadata from the existing canonical generation; never registers a ref. */
export class EmailSemanticMetadataHandoffService {
  constructor(private readonly db: Kysely<Database>) {}

  async ensure(input: EmailSemanticMetadataHandoffInput): Promise<boolean> {
    const execute = async (db: Kysely<Database>) => {
      const liveFrom = preparedMailMetadataLiveFrom()
      // Canonical mail readers lock message before ref; prepared settlement then locks
      // source -> requirement -> job. No source content or identity is rewritten here.
      const message = await db
        .selectFrom('email_message')
        .select(['id', 'deleted_at'])
        .select((liveFrom
          ? sql<boolean>`COALESCE(received_at, sent_at) > ${liveFrom}`
          : sql<boolean>`FALSE`).as('after_live_epoch'))
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.objectId)
        .forUpdate()
        .executeTakeFirst()
      if (!message || message.deleted_at) return false
      const ref = await db
        .selectFrom('object_ref')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.objectRefId)
        .forUpdate()
        .executeTakeFirst()
      if (
        !ref ||
        ref.object_type !== 'email_message' ||
        ref.object_id !== input.objectId ||
        ref.source_hash !== input.sourceHash ||
        ref.source_version !== input.sourceVersion ||
        ref.no_ai_usage ||
        ref.deleted_at
      )
        return false
      const identity = await new KyselyEmailMessageSemanticSourceRepository(db).readCurrentIdentity(
        {
          tenantId: input.tenantId,
          sourceObjectId: input.objectId,
        }
      )
      if (
        !identity ||
        identity.sourceHash !== ref.source_hash ||
        identity.noAiUsage ||
        identity.deleted
      )
        return false
      let priorityClass: PreparedJobPriorityClass | undefined =
        input.priorityClass === 'p1' || input.priorityClass === 'p2' ? input.priorityClass : undefined
      let waitingDependent = false
      const dependentId = input.lease?.preparedJobId ?? input.dependentPreparedJobId
      if (dependentId) {
        const requirement = await db
          .selectFrom('prepared_object_requirement as requirement')
          .select('requirement.id')
          .where('requirement.tenant_id', '=', input.tenantId)
          .where(
            'requirement.id',
            '=',
            db
              .selectFrom('prepared_job')
              .select('requirement_id')
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', dependentId)
          )
          .where('requirement.is_current', '=', true)
          .where('requirement.policy_status', '=', 'allowed')
          .where('requirement.lane_id', '=', 'prepared.atomic_unit')
          .where('requirement.lane_variant', '=', EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE)
          .where('requirement.registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
          .where('requirement.processing_revision', '=', EMAIL_ATOMIC_UNIT_PROCESSING_REVISION)
          .where('requirement.profile_key', '=', 'email')
          .where('requirement.requirement_key', '=', 'atomic_units')
          .where('requirement.object_ref_id', '=', ref.id)
          .where('requirement.source_hash', '=', ref.source_hash)
          .where('requirement.source_version', '=', ref.source_version)
          .where('requirement.admission_policy_revision', '=', input.policyRevision)
          .where('requirement.admission_policy_hash', '=', input.policyHash)
          .forShare()
          .executeTakeFirst()
        if (!requirement) return false
        const job = await db
          .selectFrom('prepared_job')
          .select(['id', 'priority_class', 'status'])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', dependentId)
          .where('requirement_id', '=', requirement.id)
          .where('object_ref_id', '=', ref.id)
          .where('lane', '=', 'prepared.atomic_unit')
          .where('job_version', '=', EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE)
          .where('lane_registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
          .where('processing_revision', '=', EMAIL_ATOMIC_UNIT_PROCESSING_REVISION)
          .$if(Boolean(input.lease), (query) => query.where('status', '=', 'running'))
          .where('source_job_table', '=', 'email_message')
          .where('source_job_id', '=', ref.object_id)
          .where('source_hash', '=', ref.source_hash)
          .where('source_version', '=', ref.source_version)
          .where('admission_policy_revision', '=', input.policyRevision)
          .where('admission_policy_hash', '=', input.policyHash)
          .$if(Boolean(input.lease), (query) => query
            .where('lease_owner', '=', input.lease!.workerId)
            .where('lease_generation', '=', String(input.lease!.leaseGeneration))
            .where('lease_until', '>', sql<Date>`statement_timestamp()`))
          .forShare()
          .executeTakeFirst()
        if (!job) return false
        priorityClass = job.priority_class
        waitingDependent = Boolean(input.lease) || job.status === 'pending' || job.status === 'retry_scheduled'
      }
      // This is exclusively a mail-knowledge prerequisite. Use its current saved setting,
      // not the environment-wide cutoff retained for unrelated background work. The source
      // version/hash, metadata generation, gate and admission fences above/below still apply.
      if (!(await db
        .selectFrom('object_ref as ref')
        .select('ref.id')
        .where('ref.tenant_id', '=', input.tenantId)
        .where('ref.id', '=', ref.id)
        .where(preparedMailKnowledgeSource('ref'))
        .executeTakeFirst())) return false
      const admission = createSemanticSourceAdmissionService(db)
      const allowed = async () => {
        const current = await admission.read({ tenantId: input.tenantId, objectRefId: ref.id })
        const gate = await new KyselyEmailInboundGateVerdictReader(db).read({
          tenantId: input.tenantId,
          messageId: ref.object_id,
          purpose: 'assessment',
        })
        return Boolean(
          current?.admitted &&
          current.applicable &&
          current.sourceFamily === 'email_message' &&
          current.object.objectId === ref.object_id &&
          current.object.sourceHash === ref.source_hash &&
          current.object.sourceVersion === String(ref.source_version) &&
          !current.object.deleted &&
          !current.object.noAiUsage &&
          await emailAtomicUnitPolicyCompatible(db, {
            tenantId: input.tenantId, sourceFamily: 'email_message',
            policyRevision: input.policyRevision, policyHash: input.policyHash, current,
          }) &&
          (gate === 'keep' || gate === 'not_applicable')
        )
      }
      if (!(await allowed())) return false
      const producer = new PreparedMetadataRecipeService(db)
      const recipe = await producer.loadActiveRecipe('deterministic.object_ref_v1')
      // Canonical recipe reads share this SERIALIZABLE snapshot. A locking SELECT would
      // require the recipe's platform-admin UPDATE policy and hide it from tenant workers.
      if (recipe.prompt_layer !== 'deterministic' || recipe.model_profile_key !== null) return false
      if (!priorityClass) return false
      if (waitingDependent && priorityClass === 'p2' && message.after_live_epoch) {
        // The canonical read owner distinguishes missing body/segment preparation from an
        // already ready source or unrelated missing context. This method never invokes a claim.
        const { KyselyPreparedAtomicUnitEmailSourceRepository } = await import(
          '../prepared-work/KyselyPreparedAtomicUnitEmailSourceRepository'
        )
        if (await new KyselyPreparedAtomicUnitEmailSourceRepository(db).isMetadataPrerequisiteBlocking({
          tenant_id: input.tenantId, workspace_id: ref.workspace_id, object_ref_id: ref.id,
          object_type: 'email_message', object_id: ref.object_id,
          source_hash: ref.source_hash, source_kind: 'provider_synced',
        })) priorityClass = 'p1'
      }

      const numericPriority: Record<PreparedJobPriorityClass, number> = {
        p0: 20,
        p1: 40,
        p2: 60,
        p3: 80,
        p4: 100,
        p5: 120,
      }
      const result = await producer.enqueueRecipeJob({
        tenantId: input.tenantId,
        objectRef: ref,
        recipeKey: recipe.recipe_key,
        priority: numericPriority[priorityClass],
        ensureCurrentBridge: true,
      })
      const work =
        result.preparedJobId &&
        (await db
          .selectFrom('prepared_job as work')
          .innerJoin(
            'prepared_object_requirement as requirement',
            'requirement.id',
            'work.requirement_id'
          )
          .innerJoin('object_enrichment_job as source', (join) =>
            join.on(sql<boolean>`source.id::text = work.source_job_id`)
          )
          .select([
            'work.id',
            'work.status',
            'work.requirement_id',
            'source.status as source_status',
            'work.priority_class',
            'requirement.priority_class as requirement_priority',
            'source.priority as source_priority',
          ])
          .where('work.id', '=', result.preparedJobId)
          .where('work.status', 'in', ['pending', 'retry_scheduled', 'running', 'completed'])
          .where('work.tenant_id', '=', input.tenantId)
          .where('work.object_ref_id', '=', ref.id)
          .where('work.source_job_table', '=', 'object_enrichment_job')
          .where('work.source_hash', '=', ref.source_hash)
          .where('source.id', '=', result.jobId!)
          .whereRef('source.prepared_job_id', '=', 'work.id')
          .where('source.tenant_id', '=', input.tenantId)
          .where('source.object_ref_id', '=', ref.id)
          .where('source.recipe_id', '=', recipe.id)
          .where('source.input_hash', '=', result.inputHash!)
          .where('requirement.tenant_id', '=', input.tenantId)
          .where('requirement.object_ref_id', '=', ref.id)
          .where('requirement.profile_key', '=', 'base')
          .where('requirement.policy_status', '=', 'allowed')
          .where('requirement.lane_id', '=', 'prepared.object_enrich')
          .where('requirement.registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
          .where('requirement.requirement_key', '=', 'metadata')
          .where('requirement.source_hash', '=', ref.source_hash)
          .where('requirement.is_current', '=', true)
          .where('requirement.lane_variant', '=', `${recipe.recipe_key}@${recipe.version}`)
          .executeTakeFirst())
      // Throw after writes so the entire handoff rolls back on identity/policy drift.
      if (!work || !(await allowed())) throw new Error('EMAIL_METADATA_HANDOFF_GENERATION_DRIFT')
      if (
        (work.status === 'pending' || work.status === 'retry_scheduled') &&
        work.source_status === 'pending'
      ) {
        // A prerequisite inherits this exact admitted work's urgency. Preserve identity,
        // attempts, arrival, created_at and retry timing; never revive cancelled/terminal work.
        const order: PreparedJobPriorityClass[] = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']
        const target =
          order[
            Math.min(
              ...[
                priorityClass,
                work.priority_class,
                work.requirement_priority,
                priorityClassFromNumeric(work.source_priority),
              ].map((value) => order.indexOf(value))
            )
          ]!
        if (work.requirement_priority !== target)
          await db
            .updateTable('prepared_object_requirement')
            .set({ priority_class: target })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', work.requirement_id!)
            .where('is_current', '=', true)
            .where('source_hash', '=', ref.source_hash)
            .execute()
        if (work.priority_class !== target)
          await db
            .updateTable('prepared_job')
            .set({ priority_class: target })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', work.id)
            .where('requirement_id', '=', work.requirement_id)
            .where('source_hash', '=', ref.source_hash)
            .where('status', 'in', ['pending', 'retry_scheduled'])
            .execute()
        if (work.source_priority > numericPriority[target])
          await db
            .updateTable('object_enrichment_job')
            .set({ priority: Math.min(work.source_priority, numericPriority[target]) })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', result.jobId!)
            .where('prepared_job_id', '=', work.id)
            .where('status', '=', 'pending')
            .execute()
      }
      return true
    }
    return this.db.isTransaction
      ? execute(this.db)
      : this.db.transaction().setIsolationLevel('serializable').execute(execute)
  }
}
