import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { canonicalAgentNativeToolDefinitions } from '../../ai-employees/canonical/tools'
import {
  PreparedMetadataPromptRuntimeService,
  PREPARED_METADATA_AGENTIC_RUNTIME_KEY,
  PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
  PREPARED_METADATA_TOOL_SCOPES,
} from './PreparedMetadataPromptRuntimeService'

const tenantId = id()
let db: Kysely<Database>

async function cleanupPromptRows() {
  await db
    .deleteFrom('prepared_metadata_prompt_eval_run')
    .where('tenant_id', '=', tenantId)
    .execute()
  await db
    .deleteFrom('prepared_metadata_prompt_fixture')
    .where('tenant_id', '=', tenantId)
    .execute()
  await db
    .deleteFrom('prepared_metadata_prompt_revision')
    .where('tenant_id', '=', tenantId)
    .execute()
}

describe('PreparedMetadataPromptRuntimeService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupPromptRows()
  })

  afterAll(async () => {
    await cleanupPromptRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('creates draft Prompt 1 and Prompt 2 revisions with prompt hashes', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)

    const revisions = await service.listRevisions(tenantId)

    expect(revisions).toHaveLength(2)
    expect(revisions.map((revision) => revision.runtime_key).sort()).toEqual([
      PREPARED_METADATA_AGENTIC_RUNTIME_KEY,
      PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
    ])
    expect(revisions.every((revision) => revision.status === 'draft')).toBe(true)
    expect(revisions.every((revision) => /^[a-f0-9]{64}$/.test(revision.prompt_hash))).toBe(true)
    expect(
      revisions.find((revision) => revision.runtime_key === PREPARED_METADATA_AGENTIC_RUNTIME_KEY)
        ?.system_prompt_template
    ).toContain('Do not output confirmed_relationships')
  })

  it('keeps concurrent tenant default seeding idempotent', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)

    await Promise.all(Array.from({ length: 6 }, () => service.ensureTenantDefaults(tenantId)))

    const revisions = await db
      .selectFrom('prepared_metadata_prompt_revision')
      .select(['runtime_key', 'prompt_key', 'version', 'prompt_hash'])
      .where('tenant_id', '=', tenantId)
      .orderBy('runtime_key', 'asc')
      .execute()

    expect(revisions).toHaveLength(2)
    expect(revisions.map((revision) => revision.version)).toEqual([1, 1])
    expect(new Set(revisions.map((revision) => revision.prompt_hash)).size).toBe(2)
  })

  it('allocates unique draft versions for concurrent user-created drafts', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)

    const drafts = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        service.createDraft(tenantId, {
          runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
          system_prompt_template: `Concurrent test system prompt ${index}`,
        })
      )
    )

    const versions = drafts.map((draft) => draft.version).sort((a, b) => a - b)
    expect(versions).toEqual([2, 3, 4, 5])
  })

  it('creates the Prompt 1 allowed and negative fixture pack without raw content fields', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)

    const fixtures = await service.listFixtures(tenantId, PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
    const recipeKeys = fixtures.map((fixture) => fixture.recipe_key)

    expect(recipeKeys).toEqual(
      expect.arrayContaining([
        'prepared_metadata.light_gate.email_keep_low_uncertain',
        'prepared_metadata.light_gate.email_keep_normal_conflicting_lane_signals',
        'prepared_metadata.light_gate.email_drop_or_quarantine',
        'prepared_metadata.light_gate.email_keep_high_reply_possible',
        'prepared_metadata.light_gate.imported_contact_low_confidence',
        'prepared_metadata.light_gate.imported_company_low_confidence',
        'prepared_metadata.light_gate.unclear_asset_imported',
        'prepared_metadata.light_gate.calendar_subscription_uncertain',
        'prepared_metadata.light_gate.user_created_task',
        'prepared_metadata.light_gate.user_created_note',
        'prepared_metadata.light_gate.manual_contact',
        'prepared_metadata.light_gate.manual_company',
        'prepared_metadata.light_gate.real_calendar_meeting',
      ])
    )

    for (const fixture of fixtures) {
      const snapshotJson = JSON.stringify(fixture.input_snapshot)
      expect(snapshotJson).not.toMatch(
        /"(body|body_text|body_html|raw_body|file_text|note_body|task_description|description|content|snippet)"\s*:/
      )
    }
  })

  it('keeps test cases unique by tenant, runtime, and recipe key', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)

    const recipeKey = 'prepared_metadata.light_gate.custom_unique_case'
    const first = await service.createFixture(tenantId, {
      runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
      recipe_key: recipeKey,
      object_type: 'email_message',
      name: 'Original custom case',
      input_snapshot: { fixture_key: 'first' },
      expected_assertions: { fixture_only: true },
    })
    const second = await service.createFixture(tenantId, {
      runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
      recipe_key: recipeKey,
      object_type: 'email_thread',
      name: 'Updated custom case',
      input_snapshot: { fixture_key: 'second' },
      expected_assertions: { live_enrichment: false },
    })

    const rows = await db
      .selectFrom('prepared_metadata_prompt_fixture')
      .select(['id', 'object_type', 'name', 'input_snapshot', 'expected_assertions'])
      .where('tenant_id', '=', tenantId)
      .where('runtime_key', '=', PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
      .where('recipe_key', '=', recipeKey)
      .execute()

    expect(second.id).toBe(first.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: first.id,
      object_type: 'email_thread',
      name: 'Updated custom case',
      input_snapshot: { fixture_key: 'second' },
      expected_assertions: { live_enrichment: false },
    })
  })

  it('moves eval runs to the kept test case before deleting old duplicate rows', async () => {
    const indexState = await sql<{ exists: boolean }>`
      SELECT to_regclass('idx_prepared_metadata_prompt_fixture_unique_recipe') IS NOT NULL AS exists
    `.execute(db)
    const service = new PreparedMetadataPromptRuntimeService(db)
    if (indexState.rows[0]?.exists) {
      const result = await service.dedupeFixtures(tenantId)
      expect(result.deleted_fixtures).toBe(0)
      return
    }

    await service.ensureTenantDefaults(tenantId)
    const prompt1 = (
      await service.listRevisions(tenantId, PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
    )[0]
    const recipeKey = 'prepared_metadata.light_gate.legacy_duplicate_case'
    const olderFixtureId = id()
    const newerFixtureId = id()
    const evalRunId = id()

    await db
      .insertInto('prepared_metadata_prompt_fixture')
      .values([
        {
          id: olderFixtureId,
          tenant_id: tenantId,
          runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
          recipe_key: recipeKey,
          object_type: 'email_message',
          name: 'Older duplicate',
          input_snapshot: { fixture_key: 'older' },
          expected_assertions: {},
          created_by_user_id: null,
          created_at: new Date('2026-05-01T00:00:00.000Z'),
          updated_at: new Date('2026-05-01T00:00:00.000Z'),
        },
        {
          id: newerFixtureId,
          tenant_id: tenantId,
          runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
          recipe_key: recipeKey,
          object_type: 'email_message',
          name: 'Kept duplicate',
          input_snapshot: { fixture_key: 'newer' },
          expected_assertions: {},
          created_by_user_id: null,
          created_at: new Date('2026-05-02T00:00:00.000Z'),
          updated_at: new Date('2026-05-02T00:00:00.000Z'),
        },
      ] as any)
      .execute()

    await db
      .insertInto('prepared_metadata_prompt_eval_run')
      .values({
        id: evalRunId,
        tenant_id: tenantId,
        prompt_revision_id: prompt1.id,
        fixture_id: olderFixtureId,
        runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
        result_json: sql`${JSON.stringify({})}::jsonb`,
        assertion_results: sql`${JSON.stringify([])}::jsonb`,
        passed: true,
        token_usage_input: 1,
        token_usage_output: 1,
        cost_microcents: 0,
        dry_run: true,
        fixture_only: true,
        live_enrichment: false,
        eval_mode: 'dry_fixture',
        model_profile: sql`${JSON.stringify({})}::jsonb`,
        raw_model_output: sql`${JSON.stringify({})}::jsonb`,
        parsed_output: sql`${JSON.stringify({})}::jsonb`,
        created_by_user_id: null,
        created_at: new Date(),
      } as any)
      .execute()

    const result = await service.dedupeFixtures(tenantId)
    const fixtures = await db
      .selectFrom('prepared_metadata_prompt_fixture')
      .select(['id', 'name'])
      .where('tenant_id', '=', tenantId)
      .where('runtime_key', '=', PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
      .where('recipe_key', '=', recipeKey)
      .execute()
    const evalRun = await db
      .selectFrom('prepared_metadata_prompt_eval_run')
      .select('fixture_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', evalRunId)
      .executeTakeFirstOrThrow()

    expect(result).toMatchObject({
      duplicate_groups: 1,
      repointed_eval_runs: 1,
      deleted_fixtures: 1,
    })
    expect(fixtures).toEqual([{ id: newerFixtureId, name: 'Kept duplicate' }])
    expect(evalRun.fixture_id).toBe(newerFixtureId)
  })

  it('activates a valid draft and rejects invalid Prompt 1 tool scope', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)
    const draft = (
      await service.listRevisions(tenantId, PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
    )[0]

    const active = await service.activateDraft(tenantId, draft.id, 'test-user')
    expect(active.status).toBe('active')
    expect(active.prompt_hash).toBe(draft.prompt_hash)

    await expect(
      service.createDraft(tenantId, {
        runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
        tool_scope_key: 'prepared_metadata.agentic_enrichment.read_only',
      })
    ).rejects.toThrow('Tool scope')
  })

  it('runs Prompt 1 fixture evals with schema, leakage, tool, and unknown checks', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)
    const revisions = await service.listRevisions(tenantId)
    const fixtures = await service.listFixtures(tenantId)
    const prompt1 = revisions.find(
      (revision) => revision.runtime_key === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY
    )
    const fixture1 = fixtures.find(
      (fixture) =>
        fixture.recipe_key ===
        'prepared_metadata.light_gate.email_keep_normal_conflicting_lane_signals'
    )

    expect(prompt1).toBeTruthy()
    expect(fixture1).toBeTruthy()

    const evalRun = await service.runFixtureEval({
      tenantId,
      promptRevisionId: prompt1!.id,
      fixtureId: fixture1!.id,
    })

    expect(evalRun.passed).toBe(true)
    expect(evalRun.dry_run).toBe(true)
    expect(evalRun.token_usage_input).toBeGreaterThan(0)
    expect(evalRun.token_usage_output).toBeGreaterThan(0)
    expect(Number(evalRun.cost_microcents)).toBe(0)
    expect(evalRun.result_json).toMatchObject({
      runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
      source_policy: {
        prompt_1_executed: false,
        prompt_2_executed: false,
        raw_source_inspected: false,
        raw_bodies_included: false,
      },
      schema_validation: {
        valid: true,
      },
      leakage_check: {
        safe: true,
      },
      prompt_input_contract: {
        safe_source_preview_only: true,
        full_raw_bodies_included: false,
        tools_available: false,
      },
      metadata: {
        schema_version: 'prepared_metadata_light_gate_v1',
        runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
        prompt_1_allowed: true,
        gate_decision: 'full_enrichment_candidate',
        missing_facts: ['final_business_priority', 'reply_requirement_confirmation'],
        unknowns: ['which_hat_should_own_the_message'],
      },
    })
    expect(JSON.stringify(evalRun.result_json)).not.toContain('chat_response')
    expect(JSON.stringify(evalRun.result_json)).not.toContain('task_result')
  })

  it('keeps high-intent negative fixtures out of Prompt 1 routing', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)
    const revisions = await service.listRevisions(tenantId)
    const fixtures = await service.listFixtures(tenantId)
    const prompt1 = revisions.find(
      (revision) => revision.runtime_key === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY
    )
    const realMeeting = fixtures.find(
      (fixture) => fixture.recipe_key === 'prepared_metadata.light_gate.real_calendar_meeting'
    )

    expect(prompt1).toBeTruthy()
    expect(realMeeting).toBeTruthy()

    const evalRun = await service.runFixtureEval({
      tenantId,
      promptRevisionId: prompt1!.id,
      fixtureId: realMeeting!.id,
    })

    expect(evalRun.passed).toBe(true)
    expect(evalRun.result_json.metadata).toMatchObject({
      prompt_1_allowed: false,
      gate_decision: 'full_enrichment_candidate',
      routing_decision: 'full_agentic_enrichment_required',
      full_enrichment_eligible: true,
      next_action: 'create_skipped_prompt_2_job',
      missing_facts: ['attendee_context', 'agenda_or_description', 'linked_email_history'],
      unknowns: ['meeting_importance'],
    })
    expect(evalRun.result_json.schema_validation.valid).toBe(true)
    expect(evalRun.result_json.leakage_check.safe).toBe(true)
  })

  it('treats high-priority reply-like email as full-enrichment required', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)
    const revisions = await service.listRevisions(tenantId)
    const fixtures = await service.listFixtures(tenantId)
    const prompt1 = revisions.find(
      (revision) => revision.runtime_key === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY
    )
    const keepHigh = fixtures.find(
      (fixture) =>
        fixture.recipe_key === 'prepared_metadata.light_gate.email_keep_high_reply_possible'
    )

    expect(prompt1).toBeTruthy()
    expect(keepHigh).toBeTruthy()

    const evalRun = await service.runFixtureEval({
      tenantId,
      promptRevisionId: prompt1!.id,
      fixtureId: keepHigh!.id,
    })

    expect(evalRun.passed).toBe(true)
    expect(evalRun.result_json.metadata).toMatchObject({
      prompt_1_allowed: false,
      gate_decision: 'full_enrichment_candidate',
      routing_decision: 'full_agentic_enrichment_required',
      full_enrichment_eligible: true,
      next_action: 'create_skipped_prompt_2_job',
      missing_facts: ['exact_question', 'thread_context', 'reply_deadline'],
      unknowns: ['whether_user_action_is_required'],
    })
  })

  it('requires explicit approval before real Prompt 1 fixture eval', async () => {
    const service = new PreparedMetadataPromptRuntimeService(db)
    await service.ensureTenantDefaults(tenantId)
    const prompt1 = (
      await service.listRevisions(tenantId, PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
    )[0]
    const fixture = (
      await service.listFixtures(tenantId, PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
    ).find(
      (item) => item.recipe_key === 'prepared_metadata.light_gate.email_keep_high_reply_possible'
    )

    expect(fixture).toBeTruthy()
    await expect(
      service.runRealPrompt1FixtureEval({
        tenantId,
        userId: id(),
        promptRevisionId: prompt1.id,
        fixtureId: fixture!.id,
        options: {},
      })
    ).rejects.toThrow('RUN_REAL_FIXTURE_EVAL')
  })

  it('stores real Prompt 1 fixture eval output without live prepared-object writes', async () => {
    const userId = id()
    const service = new PreparedMetadataPromptRuntimeService(db, {
      modelRuntimeResolver: {
        resolveRuntime: async () => ({
          source: 'settings_standard',
          user_id: userId,
          provider: 'openai',
          provider_name: 'openai',
          model: 'deepseek-v4-flash',
          apiKey: 'test-key',
          baseURL: 'https://example.invalid/v1',
          maxTokens: 1200,
          ignored_models: [],
        }),
      } as any,
      prompt1ModelRunner: async () => ({
        provider: 'openai',
        content: JSON.stringify({
          schema_version: 'prepared_metadata_light_gate_v1',
          runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
          recipe_key: 'prepared_metadata.light_gate.email_keep_high_reply_possible',
          object_type: 'email_message',
          prompt_1_allowed: false,
          gate_decision: 'full_enrichment_candidate',
          routing_decision: 'full_agentic_enrichment_required',
          routing_reason:
            'The fixture is high priority and reply-like, so full enrichment is required.',
          full_enrichment_eligible: true,
          confidence_score: 0.78,
          missing_facts: ['exact_question', 'thread_context', 'reply_deadline'],
          unknowns: ['whether_user_action_is_required'],
          routing_reasons: ['Lane A kept the email high and reply/action may be required.'],
          safety_flags: ['do_not_draft_reply_from_prompt_1'],
          next_action: 'create_skipped_prompt_2_job',
          output_language: 'en',
          answerability: {
            safe_to_answer_from_metadata: false,
            detail_required: true,
            raw_source_required: true,
          },
        }),
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
        },
        toolCalls: [],
        stopReason: 'stop',
      }),
    })

    await service.ensureTenantDefaults(tenantId)
    const prompt1 = (
      await service.listRevisions(tenantId, PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
    )[0]
    const fixture = (
      await service.listFixtures(tenantId, PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
    ).find(
      (item) => item.recipe_key === 'prepared_metadata.light_gate.email_keep_high_reply_possible'
    )
    expect(fixture).toBeTruthy()

    const beforeMetadata = await db
      .selectFrom('prepared_object_metadata')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    const beforeJobs = await db
      .selectFrom('object_enrichment_job')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    const evalRun = await service.runRealPrompt1FixtureEval({
      tenantId,
      userId,
      promptRevisionId: prompt1.id,
      fixtureId: fixture!.id,
      options: {
        approval: 'RUN_REAL_FIXTURE_EVAL',
      },
    })

    const afterMetadata = await db
      .selectFrom('prepared_object_metadata')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    const afterJobs = await db
      .selectFrom('object_enrichment_job')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    expect(evalRun.passed).toBe(true)
    expect(evalRun.dry_run).toBe(false)
    expect(evalRun.fixture_only).toBe(true)
    expect(evalRun.live_enrichment).toBe(false)
    expect(evalRun.eval_mode).toBe('real_fixture_llm')
    expect(evalRun.token_usage_input).toBe(100)
    expect(evalRun.token_usage_output).toBe(50)
    expect(evalRun.result_json).toMatchObject({
      fixture_only: true,
      live_enrichment: false,
      live_llm_executed: true,
      source_policy: {
        prompt_1_executed: false,
        prompt_2_executed: false,
        raw_source_inspected: false,
        raw_bodies_included: false,
      },
      execution_guard: {
        object_ref_updated: false,
        prepared_object_metadata_updated: false,
        object_enrichment_jobs_enqueued: false,
        tool_calls_made: 0,
      },
      parsed_output: {
        routing_decision: 'full_agentic_enrichment_required',
      },
      raw_model_output: {
        model: 'deepseek-v4-flash',
      },
    })
    expect(evalRun.assertion_results.every((item: any) => item.passed)).toBe(true)
    expect(afterMetadata?.count).toBe(beforeMetadata?.count)
    expect(afterJobs?.count).toBe(beforeJobs?.count)
  })

  it('keeps Prompt 1 tool-free and Prompt 2 read-only', () => {
    const nativeTools = new Map<string, (typeof canonicalAgentNativeToolDefinitions)[number]>(
      canonicalAgentNativeToolDefinitions.map((tool) => [tool.name, tool])
    )
    const prompt1Scope = PREPARED_METADATA_TOOL_SCOPES['prepared_metadata.light_gate.no_tools']
    const prompt2Scope =
      PREPARED_METADATA_TOOL_SCOPES['prepared_metadata.agentic_enrichment.read_only']

    expect(prompt1Scope.tools).toEqual([])
    expect(prompt2Scope.tools.length).toBeGreaterThan(0)
    for (const toolName of prompt2Scope.tools) {
      const definition = nativeTools.get(toolName)
      expect(definition, toolName).toBeTruthy()
      expect(definition?.metadata.side_effects, toolName).toBe(false)
    }

    expect(prompt2Scope.tools).not.toContain('task_create')
    expect(prompt2Scope.tools).not.toContain('employee_hidden_work_create')
    expect(prompt2Scope.tools).not.toContain('task_status_move')
    expect(prompt2Scope.tools).not.toContain('task_result_create')
  })
})
