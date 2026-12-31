import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import {
  getDatabase,
  type Database,
  type PreparedMetadataPromptRevisionTable,
} from '../../config/database'
import { PersistentAIWorkloadResolver } from '../../ai-runtime/workloads'
import { createAIService, type AIUsage } from '../AIService'
import { MemoryFirewallService } from '../memory/MemoryFirewallService'
import { ObjectContextPackService } from './ObjectIntelligenceServices'
import { ObjectIntelligenceValidationService } from './ObjectIntelligenceValidationService'
import {
  PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
  type PreparedMetadataPromptRuntimeKey,
} from './PreparedMetadataPromptRuntimeService'
import {
  objectPromptBackfillPolicyService,
  type PromptBackfillObjectFamilyKey,
} from './ObjectPromptBackfillPolicyService'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'

const START_APPROVAL = 'START_PROMPT_CANARY'
const PROMPT_1_RECIPE_KEY = 'light_llm.object_prepare_v1'
const PROMPT_2_RECIPE_KEY = 'agentic.deep_object_review_v1'
const MAX_CANARY_OBJECTS = 10

type JsonRecord = Record<string, any>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? {})}::jsonb`
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function renderPromptTemplate(template: string, snapshot: unknown): string {
  const snapshotJson = JSON.stringify(snapshot, null, 2)
  return template
    .replaceAll('{{input_snapshot_json}}', snapshotJson)
    .replaceAll('{{input_json}}', snapshotJson)
}

function extractJsonObjectFromText(value: string): JsonRecord {
  const trimmed = value.trim()
  if (!trimmed) throw new Error('Model returned empty output.')
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as JsonRecord
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      const parsed = JSON.parse(trimmed.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as JsonRecord
      }
    }
  }
  throw new Error('Model output did not contain a JSON object.')
}

function confidenceLabel(score: number | null | undefined): 'high' | 'medium' | 'low' {
  const value = typeof score === 'number' ? score : 0
  if (value >= 80) return 'high'
  if (value >= 50) return 'medium'
  return 'low'
}

function runtimeRecipeKey(runtimeKey: PreparedMetadataPromptRuntimeKey): string {
  return runtimeKey === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY
    ? PROMPT_1_RECIPE_KEY
    : PROMPT_2_RECIPE_KEY
}

function readMaxTokens(modelProfile: JsonRecord): number {
  const value = modelProfile.max_tokens ?? modelProfile.maxTokens
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(Math.trunc(value), 256)
    : 4096
}

function readModelOverride(modelProfile: JsonRecord): string | null {
  return textOrNull(modelProfile.model) ?? textOrNull(modelProfile.model_id)
}

export interface StartObjectPromptCanaryInput {
  tenantId: string
  userId: string
  runtimeKey: PreparedMetadataPromptRuntimeKey
  approval: string | null
  dryRunPlanHash?: string | null
  objectType?: PromptBackfillObjectFamilyKey | null
  sampleLimit?: number | null
  executeModel?: boolean
}

export class ObjectPromptRunService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly contextPackService = new ObjectContextPackService(db),
    private readonly validationService = new ObjectIntelligenceValidationService(db),
    private readonly modelRuntimeResolver = new PersistentAIWorkloadResolver(db)
  ) {}

  async listRuns(tenantId: string, limit = 25) {
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100)
    const runs = await this.db
      .selectFrom('object_prompt_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .limit(safeLimit)
      .execute()

    const ledgers = runs.length
      ? await this.db
          .selectFrom('object_prompt_processing_ledger as ledger')
          .innerJoin('object_ref as ref', 'ref.id', 'ledger.object_ref_id')
          .select([
            'ledger.id',
            'ledger.run_id',
            'ledger.object_ref_id',
            'ledger.runtime_key',
            'ledger.recipe_key',
            'ledger.status',
            'ledger.skip_reason',
            'ledger.cost_microcents',
            'ledger.created_at',
            'ledger.updated_at',
            'ref.object_type',
            'ref.object_id',
          ])
          .where('ledger.tenant_id', '=', tenantId)
          .where(
            'ledger.run_id',
            'in',
            runs.map((run) => run.id)
          )
          .orderBy('ledger.created_at', 'desc')
          .limit(200)
          .execute()
      : []

    return {
      runs,
      ledger_entries: ledgers,
      generated_at: new Date().toISOString(),
    }
  }

  async startCanary(input: StartObjectPromptCanaryInput) {
    if (input.approval !== START_APPROVAL) {
      throw new Error(`Type ${START_APPROVAL} to start a guarded prompt canary.`)
    }

    const sampleLimit = Math.min(
      Math.max(Math.trunc(input.sampleLimit ?? 1), 1),
      MAX_CANARY_OBJECTS
    )
    const { effectivePolicy } = await objectPromptBackfillPolicyService.getEffectivePolicy({
      tenantId: input.tenantId,
      userId: input.userId,
    })
    const runtimeAllowed =
      input.runtimeKey === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY
        ? effectivePolicy.prompt_1_canary_enabled
        : effectivePolicy.prompt_2_canary_enabled
    if (!runtimeAllowed) {
      throw new Error(`${input.runtimeKey} canary is disabled by effective policy.`)
    }

    const dryRun = await objectPromptBackfillPolicyService.buildDryRunPlan({
      tenantId: input.tenantId,
      userId: input.userId,
      effectivePolicy,
      sampleLimitPerFamily: sampleLimit,
    })
    if (effectivePolicy.dry_run_required && input.dryRunPlanHash !== dryRun.plan_hash) {
      throw new Error('Dry-run preview is stale. Refresh the dry-run before starting a canary.')
    }

    const revision = await this.loadActiveRevision(input.tenantId, input.runtimeKey)
    if (!revision) {
      throw new Error(`No active prompt revision for ${input.runtimeKey}.`)
    }

    const groups = input.objectType
      ? dryRun.groups.filter((group) => group.object_type === input.objectType)
      : dryRun.groups
    const candidatePool = groups
      .filter((group) => group.enabled)
      .flatMap((group) => group.candidates.filter((candidate) => !candidate.already_processed))
      .slice(0, sampleLimit)
    const candidates = [] as typeof candidatePool
    for (const candidate of candidatePool) {
      if (await this.isContactSourceAiVisible(input.tenantId, candidate.object_ref_id)) {
        candidates.push(candidate)
      }
    }
    const dryRunAlreadyProcessed = dryRun.groups.reduce(
      (sum, group) => sum + group.already_processed_count,
      0
    )

    const runId = randomUUID()
    const now = new Date()
    await this.db
      .insertInto('object_prompt_run')
      .values({
        id: runId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        runtime_key: input.runtimeKey,
        prompt_revision_id: revision.id,
        run_kind: 'canary',
        status: 'running',
        approval_phrase: START_APPROVAL,
        dry_run_plan_hash: dryRun.plan_hash,
        object_type: input.objectType ?? null,
        requested_lookback_months: input.objectType
          ? effectivePolicy.object_scopes[input.objectType].lookback_months
          : null,
        sample_limit: sampleLimit,
        selected_count: candidates.length,
        already_processed_count: dryRunAlreadyProcessed,
        blocked_count: dryRun.groups.reduce((sum, group) => sum + group.blocked_count, 0),
        settings_snapshot: jsonb({
          effective_policy: effectivePolicy,
          dry_run_totals: dryRun.totals,
          dry_run_plan_hash: dryRun.plan_hash,
          execute_model: input.executeModel !== false,
        }),
        result_summary: jsonb({ status: 'started', candidates: candidates.length }),
        token_usage: jsonb({}),
        started_at: now,
        created_at: now,
        updated_at: now,
      } as any)
      .execute()

    let completed = 0
    let failed = 0
    let alreadyProcessed = 0
    let reviewCandidates = 0
    let costMicrocents = 0
    const errors: string[] = []

    for (const candidate of candidates) {
      const objectRef = await this.db
        .selectFrom('object_ref')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', candidate.object_ref_id)
        .executeTakeFirst()
      if (!objectRef) continue

      const ledgerId = randomUUID()
      const inserted = await this.db
        .insertInto('object_prompt_processing_ledger')
        .values({
          id: ledgerId,
          tenant_id: input.tenantId,
          run_id: runId,
          user_id: input.userId,
          object_ref_id: objectRef.id,
          runtime_key: input.runtimeKey,
          recipe_key: runtimeRecipeKey(input.runtimeKey),
          source_hash: objectRef.source_hash,
          prompt_hash: revision.prompt_hash,
          prompt_revision_id: revision.id,
          status: 'running',
          output_summary: jsonb({
            object_type: objectRef.object_type,
            object_id: objectRef.object_id,
          }),
          token_usage: jsonb({}),
          created_at: new Date(),
          updated_at: new Date(),
        } as any)
        .onConflict((oc) =>
          oc
            .columns([
              'tenant_id',
              'object_ref_id',
              'runtime_key',
              'recipe_key',
              'source_hash',
              'prompt_hash',
            ])
            .doNothing()
        )
        .returning('id')
        .executeTakeFirst()

      if (!inserted?.id) {
        alreadyProcessed += 1
        continue
      }

      try {
        const result =
          input.executeModel === false
            ? {
                status: 'skipped' as const,
                output_summary: { skipped: true, reason: 'model_execution_disabled_by_request' },
                token_usage: {},
                cost_microcents: 0,
                review_candidates_written: 0,
              }
            : input.runtimeKey === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY
              ? await this.executePrompt1({
                  tenantId: input.tenantId,
                  userId: input.userId,
                  revision,
                  objectRef,
                })
              : await this.executePrompt2({
                  tenantId: input.tenantId,
                  userId: input.userId,
                  revision,
                  objectRef,
                })

        await this.markLedgerResult(ledgerId, result)
        if (result.status === 'completed' || result.status === 'skipped') completed += 1
        else failed += 1
        reviewCandidates += result.review_candidates_written
        costMicrocents += result.cost_microcents
      } catch (error) {
        failed += 1
        const message = error instanceof Error ? error.message : String(error)
        errors.push(`${objectRef.object_type}:${objectRef.object_id}: ${message}`)
        await this.markLedgerFailure(ledgerId, message)
      }
    }

    const totalAlreadyProcessed = dryRunAlreadyProcessed + alreadyProcessed
    const status = failed > 0 && completed > 0 ? 'partial' : failed > 0 ? 'failed' : 'completed'
    await this.db
      .updateTable('object_prompt_run')
      .set({
        status,
        completed_count: completed,
        failed_count: failed,
        already_processed_count: totalAlreadyProcessed,
        review_candidate_count: reviewCandidates,
        cost_microcents: costMicrocents,
        result_summary: jsonb({
          completed,
          failed,
          already_processed: totalAlreadyProcessed,
          already_processed_in_dry_run: dryRunAlreadyProcessed,
          already_processed_race_skips: alreadyProcessed,
          review_candidates_written: reviewCandidates,
          errors: errors.slice(0, 10),
        }),
        error: errors.length ? jsonb({ messages: errors.slice(0, 10) }) : null,
        completed_at: new Date(),
        updated_at: new Date(),
      } as any)
      .where('id', '=', runId)
      .execute()

    return {
      run_id: runId,
      status,
      selected_count: candidates.length,
      completed_count: completed,
      failed_count: failed,
      already_processed_count: totalAlreadyProcessed,
      review_candidate_count: reviewCandidates,
      dry_run_plan_hash: dryRun.plan_hash,
    }
  }

  private async loadActiveRevision(
    tenantId: string,
    runtimeKey: PreparedMetadataPromptRuntimeKey
  ): Promise<PreparedMetadataPromptRevisionTable | null> {
    const row = await this.db
      .selectFrom('prepared_metadata_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('runtime_key', '=', runtimeKey)
      .where('status', '=', 'active')
      .orderBy('version', 'desc')
      .executeTakeFirst()
    return row ?? null
  }

  private async isContactSourceAiVisible(tenantId: string, objectRefId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('object_ref as ref')
      .select([
        'ref.object_type',
        sql<boolean>`CASE
          WHEN ref.object_type <> 'contact' THEN TRUE
          ELSE EXISTS (
            SELECT 1
            FROM public.contact AS contact_source
            WHERE contact_source.tenant_id = ref.tenant_id
              AND contact_source.id::text = ref.object_id
              AND contact_source.deleted_at IS NULL
              AND ${connectorContactAiVisibilityPredicate({
                tenantIdColumn: 'contact_source.tenant_id',
                contactIdColumn: 'contact_source.id',
              })}
          )
        END`.as('connector_source_ai_visible'),
      ])
      .where('ref.tenant_id', '=', tenantId)
      .where('ref.id', '=', objectRefId)
      .executeTakeFirst()

    // Contact is a canonical alias over the person identity used by
    // contact_source_link. A missing ref fails closed for this AI operation.
    if (!row) return false
    if (row.object_type !== 'contact') return true
    return row.connector_source_ai_visible === true
  }

  private async executePrompt1(input: {
    tenantId: string
    userId: string
    revision: PreparedMetadataPromptRevisionTable
    objectRef: { id: string; object_type: string; object_id: string; source_hash: string }
  }) {
    const snapshot = await this.buildObjectSnapshot(input.tenantId, input.objectRef.id, 'prompt_1')
    // Recheck after snapshot construction and immediately before model egress. A
    // source can be revoked after the canary candidate list was built.
    if (!(await this.isContactSourceAiVisible(input.tenantId, input.objectRef.id))) {
      return {
        status: 'skipped' as const,
        output_summary: { skipped: true, reason: 'connector_contact_source_unavailable' },
        token_usage: {},
        cost_microcents: 0,
        review_candidates_written: 0,
      }
    }
    const model = await this.runModel(input.userId, input.tenantId, input.revision, snapshot, [])
    const parsed = extractJsonObjectFromText(model.content)
    if (parsed.schema_version !== 'prepared_metadata_light_gate_v1') {
      throw new Error('Prompt 1 output did not match prepared_metadata_light_gate_v1.')
    }

    await this.db
      .updateTable('prepared_object_metadata')
      .set({
        prompt_1_result: jsonb(parsed),
        full_enrichment_eligible:
          typeof parsed.full_enrichment_eligible === 'boolean'
            ? parsed.full_enrichment_eligible
            : undefined,
        detail_required:
          typeof parsed.answerability?.detail_required === 'boolean'
            ? parsed.answerability.detail_required
            : undefined,
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRef.id)
      .execute()

    return {
      status: 'completed' as const,
      output_summary: {
        schema_version: parsed.schema_version,
        gate_decision: parsed.gate_decision,
        routing_decision: parsed.routing_decision,
        full_enrichment_eligible: parsed.full_enrichment_eligible,
      },
      token_usage: model.usage,
      cost_microcents: 0,
      review_candidates_written: 0,
    }
  }

  private async executePrompt2(input: {
    tenantId: string
    userId: string
    revision: PreparedMetadataPromptRevisionTable
    objectRef: { id: string; object_type: string; object_id: string; source_hash: string }
  }) {
    const snapshot = await this.buildObjectSnapshot(input.tenantId, input.objectRef.id, 'prompt_2')
    // Recheck after snapshot construction and immediately before model egress.
    if (!(await this.isContactSourceAiVisible(input.tenantId, input.objectRef.id))) {
      return {
        status: 'skipped' as const,
        output_summary: { skipped: true, reason: 'connector_contact_source_unavailable' },
        token_usage: {},
        cost_microcents: 0,
        review_candidates_written: 0,
      }
    }
    const model = await this.runModel(input.userId, input.tenantId, input.revision, snapshot, [])
    const parsed = extractJsonObjectFromText(model.content)
    const validation = await this.validationService.validateResult(parsed, {
      tenantId: input.tenantId,
    })
    if (!validation.ok || !validation.result) {
      throw new Error(`Prompt 2 output failed validation: ${validation.errors.join('; ')}`)
    }

    const written = await this.writePrompt2ReviewData({
      tenantId: input.tenantId,
      objectRef: input.objectRef,
      result: validation.result,
    })

    await this.db
      .updateTable('prepared_object_metadata')
      .set({
        prompt_2_result: jsonb(parsed),
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRef.id)
      .execute()

    return {
      status: 'completed' as const,
      output_summary: {
        schema_version: parsed.schema_version,
        fields_written: written.fields,
        snippets_written: written.snippets,
        items_written: written.items,
        relation_candidates_written: written.relationCandidates,
      },
      token_usage: model.usage,
      cost_microcents: 0,
      review_candidates_written: written.fields + written.items + written.relationCandidates,
    }
  }

  private async buildObjectSnapshot(
    tenantId: string,
    objectRefId: string,
    runtime: 'prompt_1' | 'prompt_2'
  ): Promise<JsonRecord> {
    const pack = await this.contextPackService.getContextPack(tenantId, {
      objectRefId,
      recipeKey: runtime === 'prompt_1' ? 'prompt_1_compiler_pack' : 'prompt_2_enrichment_pack',
      runtime,
      includeSourceText: false,
      limit: runtime === 'prompt_1' ? 30 : 50,
    })
    if (!pack) throw new Error('Object context pack not found.')
    return {
      schema_version: 'object_prompt_canary_snapshot.v1',
      runtime,
      context_pack: pack,
      source_policy: {
        full_raw_source_included: false,
        source_detail_tools_required_for_exact_claims: true,
      },
    }
  }

  private async runModel(
    userId: string,
    tenantId: string,
    revision: PreparedMetadataPromptRevisionTable,
    snapshot: JsonRecord,
    tools: any[]
  ): Promise<{ content: string; usage: AIUsage }> {
    const modelProfile = asRecord(revision.model_profile)
    const { execution: runtime } = readModelOverride(modelProfile)
      ? await this.modelRuntimeResolver.resolve({
          workload: 'prepared_metadata.object_prompt',
          userId,
          tenantId,
          overrideModel: readModelOverride(modelProfile),
          overrideSource: 'operation_override',
          maxTokens: readMaxTokens(modelProfile),
          allowEnvironmentFallback: false,
        })
      : await this.modelRuntimeResolver.resolve({
          workload: 'prepared_metadata.object_prompt',
          userId,
          tenantId,
          maxTokens: readMaxTokens(modelProfile),
          allowEnvironmentFallback: false,
        })
    const ai = createAIService({
      tenantId,
      actorUserId: userId,
      workload: 'prepared_metadata.object_prompt',
      runtimeKey: 'prepared_metadata.object_prompt',
      lane: 'prepared-metadata',
      resolvedProvider: runtime.provider_name,
      credentialId: runtime.credentialId,
      provider: runtime.provider,
      model: runtime.model,
      apiKey: runtime.apiKey,
      baseURL: runtime.baseURL || undefined,
      maxTokens: runtime.maxTokens ?? undefined,
      thinking: runtime.thinking,
    })
    const turn = await ai.chatCompletionWithTools({
      systemPrompt: renderPromptTemplate(revision.system_prompt_template, snapshot),
      messages: [
        { role: 'user', content: renderPromptTemplate(revision.user_prompt_template, snapshot) },
      ],
      tools,
    })
    return {
      content: turn.content,
      usage: {
        prompt_tokens: turn.usage?.prompt_tokens ?? 0,
        completion_tokens: turn.usage?.completion_tokens ?? 0,
        total_tokens: turn.usage?.total_tokens ?? 0,
      },
    }
  }

  private async writePrompt2ReviewData(input: {
    tenantId: string
    objectRef: { id: string; source_hash: string }
    result: JsonRecord
  }): Promise<{ snippets: number; fields: number; items: number; relationCandidates: number }> {
    const snippetIds = new Map<string, string>()
    let snippets = 0
    for (const snippet of asArray(input.result.verified_snippets).map(asRecord)) {
      const snippetKey = textOrNull(snippet.snippet_key)
      const snippetText = textOrNull(snippet.snippet_text)
      if (!snippetKey || !snippetText) continue
      const row = await this.db
        .insertInto('verified_snippet')
        .values({
          tenant_id: input.tenantId,
          object_ref_id: input.objectRef.id,
          snippet_key: snippetKey,
          snippet_text: snippetText,
          supports_field_keys: asArray(snippet.supports_field_keys).filter(
            (item): item is string => typeof item === 'string'
          ),
          locator_json: jsonb(asRecord(snippet.locator)),
          verification_method: 'prompt_2_verified',
          confidence: confidenceLabel(snippet.confidence_score),
          confidence_score:
            typeof snippet.confidence_score === 'number' ? snippet.confidence_score : null,
          source_hash: input.objectRef.source_hash,
        } as any)
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'object_ref_id', 'snippet_key', 'source_hash']).doUpdateSet({
            snippet_text: sql`excluded.snippet_text`,
            supports_field_keys: sql`excluded.supports_field_keys`,
            locator_json: sql`excluded.locator_json`,
            confidence: sql`excluded.confidence`,
            confidence_score: sql`excluded.confidence_score`,
            updated_at: new Date(),
          } as any)
        )
        .returning(['id', 'snippet_key'])
        .executeTakeFirst()
      if (row?.id) {
        snippetIds.set(snippetKey, row.id)
        snippets += 1
      }
    }

    const fields = await this.writePrompt2Fields(input, snippetIds)
    const items = await this.writePrompt2Items(input, snippetIds)
    const relationCandidates = await this.writePrompt2RelationCandidates(input, snippetIds)
    return { snippets, fields, items, relationCandidates }
  }

  private async writePrompt2Fields(
    input: { tenantId: string; objectRef: { id: string }; result: JsonRecord },
    snippetIds: Map<string, string>
  ): Promise<number> {
    const fields = asArray(input.result.fields).map(asRecord)
    if (!fields.length) return 0
    const definitions = await this.db
      .selectFrom('object_field_definition')
      .select(['field_key', 'label'])
      .where(
        'field_key',
        'in',
        fields.map((field) => String(field.field_key))
      )
      .execute()
    const labels = new Map(
      definitions.map((definition) => [definition.field_key, definition.label])
    )
    let written = 0
    for (const field of fields) {
      const fieldKey = textOrNull(field.field_key)
      if (!fieldKey || !labels.has(fieldKey)) continue
      const value = asRecord(field.value)
      const verifiedSnippetIds = asArray(field.verified_snippet_keys)
        .map((key) => (typeof key === 'string' ? snippetIds.get(key) : null))
        .filter((id): id is string => Boolean(id))
      await this.db
        .insertInto('prepared_object_field')
        .values({
          tenant_id: input.tenantId,
          object_ref_id: input.objectRef.id,
          field_key: fieldKey,
          field_label: labels.get(fieldKey) ?? fieldKey,
          source_method: 'prompt_2',
          confidence: confidenceLabel(field.confidence_score),
          confidence_score:
            typeof field.confidence_score === 'number' ? field.confidence_score : null,
          value_text: textOrNull(value.text),
          value_number: typeof value.number === 'number' ? value.number : null,
          value_boolean: typeof value.boolean === 'boolean' ? value.boolean : null,
          value_date: textOrNull(value.date),
          value_datetime: textOrNull(value.datetime),
          value_json: value.json ? jsonb(value.json) : null,
          evidence_refs: jsonb(asArray(field.evidence_refs)),
          verified_snippet_ids: verifiedSnippetIds,
          is_verified: false,
        } as any)
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'object_ref_id', 'field_key', 'source_method']).doUpdateSet({
            value_text: sql`excluded.value_text`,
            value_number: sql`excluded.value_number`,
            value_boolean: sql`excluded.value_boolean`,
            value_date: sql`excluded.value_date`,
            value_datetime: sql`excluded.value_datetime`,
            value_json: sql`excluded.value_json`,
            confidence: sql`excluded.confidence`,
            confidence_score: sql`excluded.confidence_score`,
            evidence_refs: sql`excluded.evidence_refs`,
            verified_snippet_ids: sql`excluded.verified_snippet_ids`,
            updated_at: new Date(),
          } as any)
        )
        .execute()
      written += 1
    }
    return written
  }

  private async writePrompt2Items(
    input: { tenantId: string; objectRef: { id: string }; result: JsonRecord },
    snippetIds: Map<string, string>
  ): Promise<number> {
    let written = 0
    for (const item of asArray(input.result.items).map(asRecord)) {
      const label =
        textOrNull(item.label) ??
        textOrNull(item.title) ??
        textOrNull(item.field_key) ??
        'Prompt item'
      const verifiedSnippetIds = asArray(item.verified_snippet_keys)
        .map((key) => (typeof key === 'string' ? snippetIds.get(key) : null))
        .filter((id): id is string => Boolean(id))
      await this.db
        .insertInto('prepared_object_item')
        .values({
          tenant_id: input.tenantId,
          object_ref_id: input.objectRef.id,
          item_type: textOrNull(item.item_type) ?? 'prompt_item',
          item_status: 'candidate',
          label,
          payload: jsonb(item),
          confidence_score: typeof item.confidence_score === 'number' ? item.confidence_score : 0,
          field_key: textOrNull(item.field_key),
          value_text: textOrNull(item.value_text),
          value_number: typeof item.value_number === 'number' ? item.value_number : null,
          value_boolean: typeof item.value_boolean === 'boolean' ? item.value_boolean : null,
          value_date: textOrNull(item.value_date),
          value_datetime: textOrNull(item.value_datetime),
          value_json: item.value_json ? jsonb(item.value_json) : null,
          verified_snippet_ids: verifiedSnippetIds,
        } as any)
        .execute()
      written += 1
    }
    return written
  }

  private async writePrompt2RelationCandidates(
    input: { tenantId: string; objectRef: { id: string }; result: JsonRecord },
    snippetIds: Map<string, string>
  ): Promise<number> {
    let written = 0
    for (const candidate of asArray(input.result.relation_candidates).map(asRecord)) {
      const relationType = textOrNull(candidate.relation_type)
      if (!relationType) continue
      const verifiedSnippetIds = asArray(candidate.verified_snippet_keys)
        .map((key) => (typeof key === 'string' ? snippetIds.get(key) : null))
        .filter((id): id is string => Boolean(id))
      const evidenceRefs = asArray(candidate.evidence_refs)
      await new MemoryFirewallService(this.db).proposeUnresolvedIdentityCandidate({
        tenantId: input.tenantId,
        sourceObjectRefId: input.objectRef.id,
        targetObjectType: textOrNull(candidate.target_object_type),
        targetObjectId: textOrNull(candidate.target_object_id),
        targetLabel: textOrNull(candidate.target_label),
        relationType,
        relationLabel: relationType,
        resolutionTier: 'contextual_link',
        evidenceRefs: evidenceRefs.filter(
          (value): value is string => typeof value === 'string' && value.startsWith('object_ref:')
        ),
        confidenceScore:
          typeof candidate.confidence_score === 'number' ? candidate.confidence_score : 0,
        candidateSource: 'prompt_2',
        conflictFlags: asArray(candidate.conflict_flags).filter(
          (value): value is string => typeof value === 'string'
        ),
        reasoningSummary: textOrNull(candidate.reasoning_summary),
        evidenceMetadata: { reported_evidence_ref_count: evidenceRefs.length },
        verifiedSnippetIds,
      })
      written += 1
    }
    return written
  }

  private async markLedgerResult(
    ledgerId: string,
    result: {
      status: 'completed' | 'skipped' | 'failed'
      output_summary: JsonRecord
      token_usage: JsonRecord
      cost_microcents: number
      review_candidates_written: number
    }
  ) {
    await this.db
      .updateTable('object_prompt_processing_ledger')
      .set({
        status: result.status,
        skip_reason: result.status === 'skipped' ? textOrNull(result.output_summary.reason) : null,
        output_summary: jsonb(result.output_summary),
        token_usage: jsonb(result.token_usage),
        cost_microcents: result.cost_microcents,
        processed_at: new Date(),
        updated_at: new Date(),
      } as any)
      .where('id', '=', ledgerId)
      .execute()
  }

  private async markLedgerFailure(ledgerId: string, message: string) {
    await this.db
      .updateTable('object_prompt_processing_ledger')
      .set({
        status: 'failed',
        output_summary: jsonb({ error: message }),
        processed_at: new Date(),
        updated_at: new Date(),
      } as any)
      .where('id', '=', ledgerId)
      .execute()
  }
}

export const objectPromptRunService = new ObjectPromptRunService()
