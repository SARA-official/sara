import { createHash } from 'crypto'
import { Kysely, sql, type Selectable } from 'kysely'
import { env } from '../../config/env'
import type { Database, ObjectEnrichmentPromptLayer, ObjectRefTable } from '../../config/database'
import {
  PreparedWorkLedgerService,
  priorityClassFromNumeric,
} from '../prepared-work/PreparedWorkLedgerService'

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value))
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson)

  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = sortJson((value as Record<string, unknown>)[key])
        return acc
      }, {})
  }

  return value
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? {})}::jsonb`
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  return record.code === '23505' || String(record.message ?? '').includes('duplicate key value')
}

export interface PreparedObjectRecipe {
  id: string
  recipe_key: string
  version: number
  prompt_layer: ObjectEnrichmentPromptLayer
  model_profile_key: string | null
  feature_flag: string | null
}

export interface EnqueuePreparedObjectRecipeInput {
  tenantId: string
  objectRef: Selectable<ObjectRefTable>
  recipeKey: string
  jobKind?: 'initial' | 'incremental' | 'refresh' | 'backfill' | 'rebuild'
  priority?: number
  runAfter?: Date
  fullEnrichmentEligible?: boolean
  forceRefresh?: boolean
  refreshKey?: string | null
  traceId?: string | null
  /** Revalidate the canonical bridge when an admitted source generation is retried. */
  ensureCurrentBridge?: boolean
  parentBrokerRunId?: string | null
}

export interface EnqueuePreparedObjectRecipeResult {
  jobId: string | null
  inputHash: string | null
  disabledSkipReason: string | null
  created: boolean
  existingStatus: string | null
  preparedJobId: string | null
}

export class PreparedMetadataRecipeService {
  constructor(
    private db: Kysely<Database>,
    private readonly preparedWorkLedger = new PreparedWorkLedgerService(db)
  ) {}

  async loadActiveRecipe(recipeKey: string): Promise<PreparedObjectRecipe> {
    const recipe = await this.db
      .selectFrom('object_enrichment_recipe')
      .select(['id', 'recipe_key', 'version', 'prompt_layer', 'model_profile_key', 'feature_flag'])
      .where('recipe_key', '=', recipeKey)
      .where('is_active', '=', true)
      .executeTakeFirst()

    if (!recipe) {
      throw new Error(`Unknown object enrichment recipe: ${recipeKey}`)
    }

    return recipe as PreparedObjectRecipe
  }

  getDisabledSkipReason(input: {
    prompt_layer: ObjectEnrichmentPromptLayer | null
  }): string | null {
    if (input.prompt_layer === 'light_llm' && !env.PREPARED_OBJECTS_LIGHT_LLM_ENABLED) {
      return 'PREPARED_OBJECTS_LIGHT_LLM_ENABLED=false'
    }
    if (input.prompt_layer === 'agentic' && !env.PREPARED_OBJECTS_AGENTIC_ENABLED) {
      return 'PREPARED_OBJECTS_AGENTIC_ENABLED=false'
    }
    return null
  }

  buildInputHash(input: {
    objectRef: Selectable<ObjectRefTable>
    recipeKey: string
    recipeVersion: number
    refreshKey?: string | null
  }): string {
    const payload: Record<string, unknown> = {
      object_ref_id: input.objectRef.id,
      object_type: input.objectRef.object_type,
      object_id: input.objectRef.object_id,
      source_hash: input.objectRef.source_hash,
      recipe_key: input.recipeKey,
      recipe_version: input.recipeVersion,
    }
    if (input.refreshKey) {
      payload.refresh_key = input.refreshKey
    }
    return hashPayload(payload)
  }

  private async ensurePreparedWorkBridge(input: {
    tenantId: string
    objectRef: Selectable<ObjectRefTable>
    recipe: PreparedObjectRecipe
    sourceJobId: string
    inputHash: string
    priority: number
    maxAttempts: number
    runAfter: Date
    traceId?: string | null
    parentBrokerRunId?: string | null
  }): Promise<string> {
    const failedPredecessor = await this.db
      .selectFrom('object_enrichment_job as failed')
      .innerJoin('object_enrichment_job as source', join =>
        join.on('source.id', '=', input.sourceJobId).onRef('source.tenant_id', '=', 'failed.tenant_id')
      )
      .select('failed.id')
      .where('failed.tenant_id', '=', input.tenantId)
      .where('failed.object_ref_id', '=', input.objectRef.id)
      .where('failed.recipe_id', '=', input.recipe.id)
      .where('failed.input_hash', '=', input.inputHash)
      .where('failed.status', '=', 'failed')
      .whereRef('failed.created_at', '<', 'source.created_at')
      .executeTakeFirst()
    // A replacement source job owns a new bridge; rechecks of that job keep the same key.
    const idempotencyKey = `prepared:object-enrich:${input.objectRef.id}:${input.inputHash}${
      failedPredecessor ? `:after-failed:${input.sourceJobId}` : ''
    }`
    const envelope = await this.preparedWorkLedger.ensure({
      tenantId: input.tenantId,
      objectRefId: input.objectRef.id,
      parentBrokerRunId: input.parentBrokerRunId ?? null,
      sourceJobTable: 'object_enrichment_job',
      sourceJobId: input.sourceJobId,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: `${input.recipe.recipe_key}@${input.recipe.version}`,
      configVersion: `${input.recipe.recipe_key}@${input.recipe.version}`,
      modelVersion: input.recipe.model_profile_key ?? 'none',
      sourceHash: input.objectRef.source_hash,
      jobVersion: `${input.recipe.recipe_key}@${input.recipe.version}`,
      idempotencyKey,
      priorityClass: priorityClassFromNumeric(input.priority),
      maxAttempts: input.maxAttempts,
      runAfter: input.runAfter,
      traceId: input.traceId ?? null,
      metrics: {
        object_enrichment_job_id: input.sourceJobId,
        input_hash: input.inputHash,
      },
    })

    await this.db
      .updateTable('object_enrichment_job')
      .set({ prepared_job_id: envelope.id } as any)
      .where('id', '=', input.sourceJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('prepared_job_id', 'is', null)
      .execute()

    return envelope.id
  }

  async enqueueRecipeJob(
    input: EnqueuePreparedObjectRecipeInput
  ): Promise<EnqueuePreparedObjectRecipeResult> {
    const recipe = await this.loadActiveRecipe(input.recipeKey)
    if (input.forceRefresh && recipe.prompt_layer !== 'deterministic') {
      throw new Error('forceRefresh is only allowed for deterministic prepared-object recipes')
    }
    const disabledSkipReason = this.getDisabledSkipReason(recipe)
    let refreshKey = input.forceRefresh
      ? input.refreshKey || `${recipe.recipe_key}:force_refresh`
      : null
    const routingContext =
      typeof input.fullEnrichmentEligible === 'boolean'
        ? { full_enrichment_eligible: input.fullEnrichmentEligible }
        : null
    let inputHash = this.buildInputHash({
      objectRef: input.objectRef,
      recipeKey: recipe.recipe_key,
      recipeVersion: recipe.version,
      refreshKey,
    })

    const readExisting = () => this.db
      .selectFrom('object_enrichment_job')
      .select(['id', 'status', 'error', 'prepared_job_id', 'max_attempts', 'run_after'])
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRef.id)
      .where('recipe_id', '=', recipe.id)
      .where('input_hash', '=', inputHash)
      .where('status', 'in', ['pending', 'running', 'completed', 'skipped'])
      .$if(input.ensureCurrentBridge === true, query => query.forUpdate())
      .executeTakeFirst()
    let existing = await readExisting()
    while (input.ensureCurrentBridge && existing?.status === 'skipped' &&
      existing.error?.code === 'OBSOLETE_WORK_RETIRED' && existing.prepared_job_id) {
      const retiredBridge = await this.db.selectFrom('prepared_job').select('id')
        .where('tenant_id', '=', input.tenantId).where('id', '=', existing.prepared_job_id)
        .where('status', 'in', ['skipped', 'cancelled', 'permanent_error']).executeTakeFirst()
      if (!retiredBridge) break
      // Retired work stays historical. The replacement gets its own stable source and bridge.
      refreshKey = `after-retired:${existing.id}`
      inputHash = this.buildInputHash({ objectRef: input.objectRef, recipeKey: recipe.recipe_key,
        recipeVersion: recipe.version, refreshKey })
      existing = await readExisting()
    }

    if (existing?.id) {
      if (disabledSkipReason && existing.status === 'pending') {
        await this.markJobSkipped(existing.id, disabledSkipReason)
      }
      const preparedJobId =
        (input.ensureCurrentBridge ? null : existing.prepared_job_id) ??
        (await this.ensurePreparedWorkBridge({
          tenantId: input.tenantId,
          objectRef: input.objectRef,
          recipe,
          sourceJobId: existing.id,
          inputHash,
          priority: input.priority ?? 100,
          maxAttempts: existing.max_attempts,
          runAfter: existing.run_after,
          traceId: input.traceId,
          parentBrokerRunId: input.parentBrokerRunId,
        }))
      if (disabledSkipReason) {
        await this.preparedWorkLedger.skip({
          tenantId: input.tenantId,
          preparedJobId,
          reason: disabledSkipReason,
        })
      }
      return {
        jobId: existing.id,
        inputHash,
        disabledSkipReason,
        created: false,
        existingStatus: existing.status,
        preparedJobId,
      }
    }

    const priority = input.priority ?? 100
    const runAfter = input.runAfter ?? new Date()
    let inserted: { id: string } | undefined
    try {
      inserted = await this.db
        .insertInto('object_enrichment_job')
        .values({
          tenant_id: input.tenantId,
          workspace_id: input.objectRef.workspace_id,
          object_ref_id: input.objectRef.id,
          recipe_id: recipe.id,
          job_kind: input.jobKind ?? 'incremental',
          status: disabledSkipReason ? 'skipped' : 'pending',
          priority,
          max_attempts: env.HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS,
          run_after: runAfter,
          input_hash: inputHash,
          prompt_version: recipe.recipe_key,
          model_profile_key: recipe.model_profile_key,
          skip_reason: disabledSkipReason,
          completed_at: disabledSkipReason ? new Date() : null,
          token_usage: jsonb({}),
          output_summary: jsonb(
            disabledSkipReason
              ? {
                  skipped: true,
                  reason: disabledSkipReason,
                  routing_context: routingContext,
                  refresh_context: refreshKey ? { refresh_key: refreshKey } : null,
                }
              : {
                  routing_context: routingContext,
                  refresh_context: refreshKey ? { refresh_key: refreshKey } : null,
                }
          ),
        } as any)
        .onConflict((conflict) =>
          conflict
            .columns(['tenant_id', 'object_ref_id', 'recipe_id', 'input_hash'])
            .where('status', 'in', ['pending', 'running', 'completed', 'skipped'])
            .doNothing()
        )
        .returning('id')
        .executeTakeFirst()
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const concurrent = await this.db
        .selectFrom('object_enrichment_job')
        .select(['id', 'status', 'prepared_job_id', 'max_attempts', 'run_after'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRef.id)
        .where('recipe_id', '=', recipe.id)
        .where('input_hash', '=', inputHash)
        .where('status', 'in', ['pending', 'running', 'completed', 'skipped'])
        .$if(input.ensureCurrentBridge === true, query => query.forUpdate())
        .executeTakeFirstOrThrow()
      const preparedJobId =
        (input.ensureCurrentBridge ? null : concurrent.prepared_job_id) ??
        (await this.ensurePreparedWorkBridge({
          tenantId: input.tenantId,
          objectRef: input.objectRef,
          recipe,
          sourceJobId: concurrent.id,
          inputHash,
          priority,
          maxAttempts: concurrent.max_attempts,
          runAfter: concurrent.run_after,
          traceId: input.traceId,
          parentBrokerRunId: input.parentBrokerRunId,
        }))
      return {
        jobId: concurrent.id,
        inputHash,
        disabledSkipReason,
        created: false,
        existingStatus: concurrent.status,
        preparedJobId,
      }
    }

    if (!inserted?.id) {
      const concurrent = await this.db
        .selectFrom('object_enrichment_job')
        .select(['id', 'status', 'prepared_job_id', 'max_attempts', 'run_after'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRef.id)
        .where('recipe_id', '=', recipe.id)
        .where('input_hash', '=', inputHash)
        .where('status', 'in', ['pending', 'running', 'completed', 'skipped'])
        .$if(input.ensureCurrentBridge === true, query => query.forUpdate())
        .executeTakeFirstOrThrow()
      const preparedJobId =
        (input.ensureCurrentBridge ? null : concurrent.prepared_job_id) ??
        (await this.ensurePreparedWorkBridge({
          tenantId: input.tenantId,
          objectRef: input.objectRef,
          recipe,
          sourceJobId: concurrent.id,
          inputHash,
          priority,
          maxAttempts: concurrent.max_attempts,
          runAfter: concurrent.run_after,
          traceId: input.traceId,
          parentBrokerRunId: input.parentBrokerRunId,
        }))
      return {
        jobId: concurrent.id,
        inputHash,
        disabledSkipReason,
        created: false,
        existingStatus: concurrent.status,
        preparedJobId,
      }
    }

    const preparedJobId = inserted?.id
      ? await this.ensurePreparedWorkBridge({
          tenantId: input.tenantId,
          objectRef: input.objectRef,
          recipe,
          sourceJobId: inserted.id,
          inputHash,
          priority,
          maxAttempts: env.HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS,
          runAfter,
          traceId: input.traceId,
          parentBrokerRunId: input.parentBrokerRunId,
        })
      : null

    if (disabledSkipReason && preparedJobId) {
      await this.preparedWorkLedger.skip({
        tenantId: input.tenantId,
        preparedJobId,
        reason: disabledSkipReason,
      })
    }

    return {
      jobId: inserted?.id ?? null,
      inputHash,
      disabledSkipReason,
      created: Boolean(inserted?.id),
      existingStatus: null,
      preparedJobId,
    }
  }

  async markJobCompleted(input: {
    jobId: string
    outputSummary?: Record<string, unknown>
    workerId?: string | null
  }): Promise<boolean> {
    let query = this.db
      .updateTable('object_enrichment_job')
      .set({
        status: 'completed',
        completed_at: new Date(),
        lease_owner: null,
        lease_until: null,
        output_summary: jsonb(input.outputSummary ?? {}),
        updated_at: new Date(),
      } as any)
      .where('id', '=', input.jobId)
    if (input.workerId) {
      query = query.where('status', '=', 'running').where('lease_owner', '=', input.workerId)
    }

    const completed = await query.returning('id').executeTakeFirst()
    return Boolean(completed?.id)
  }

  async markJobSkipped(jobId: string, reason: string) {
    await this.db
      .updateTable('object_enrichment_job')
      .set({
        status: 'skipped',
        skip_reason: reason,
        completed_at: new Date(),
        lease_owner: null,
        lease_until: null,
        output_summary: jsonb({ skipped: true, reason }),
        updated_at: new Date(),
      } as any)
      .where('id', '=', jobId)
      .execute()
  }

  async markJobFailure(params: { jobId: string; error: Error; retryAt?: Date | null }) {
    const job = await this.db
      .selectFrom('object_enrichment_job')
      .select(['id', 'attempt', 'max_attempts'])
      .where('id', '=', params.jobId)
      .executeTakeFirst()

    const retry = job && job.attempt < job.max_attempts && params.retryAt
    await this.db
      .updateTable('object_enrichment_job')
      .set({
        status: retry ? 'pending' : 'failed',
        lease_owner: null,
        lease_until: null,
        run_after: retry ? params.retryAt : new Date(),
        error: jsonb({
          message: params.error.message,
          name: params.error.name,
        }),
        completed_at: retry ? null : new Date(),
        updated_at: new Date(),
      } as any)
      .where('id', '=', params.jobId)
      .execute()
  }
}
