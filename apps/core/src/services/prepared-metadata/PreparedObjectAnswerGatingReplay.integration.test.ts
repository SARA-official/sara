import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { env } from '../../config/env'
import { executeCanonicalAgentTool } from '../../ai-employees/canonical/tools/executor'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'

const tenantId = id()
const taskId = id()
let db: Kysely<Database>

async function ensureAgenticRecipe() {
  await db
    .insertInto('object_enrichment_recipe')
    .values({
      recipe_key: 'agentic.deep_object_review_v1',
      label: 'Agentic deep object review',
      prompt_layer: 'agentic',
      object_types: ['task'],
      default_enabled: false,
      feature_flag: 'PREPARED_OBJECTS_AGENTIC_ENABLED',
      model_profile_key: 'deep',
      version: 1,
      description: 'Replay-test agentic recipe',
      config: {},
      is_active: true,
    } as any)
    .onConflict((oc) =>
      oc.column('recipe_key').doUpdateSet({
        object_types: ['task'],
        prompt_layer: 'agentic',
        is_active: true,
      } as any)
    )
    .execute()
}

async function cleanupPreparedRows() {
  await db.deleteFrom('object_enrichment_job').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_projection').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_metadata').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
}

describe('prepared object answer-gating replay', () => {
  const originalAgenticEnabled = env.PREPARED_OBJECTS_AGENTIC_ENABLED

  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureAgenticRecipe()
  })

  beforeEach(async () => {
    env.PREPARED_OBJECTS_AGENTIC_ENABLED = false
    await cleanupPreparedRows()
  })

  afterEach(() => {
    env.PREPARED_OBJECTS_AGENTIC_ENABLED = originalAgenticEnabled
  })

  afterAll(async () => {
    await cleanupPreparedRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('keeps skipped Prompt 2 objects unsafe until detail/full enrichment is available', async () => {
    const metadataService = new PreparedObjectMetadataService(db)
    const objectRef = await metadataService.registerObjectRef({
      tenantId,
      objectType: 'task',
      objectId: taskId,
      sourceKind: 'user_created',
      sourcePayload: {
        title: 'Replay gating task',
        description: 'RAW_PRIVATE_TASK_DETAIL_SHOULD_NOT_APPEAR',
        status: 'todo',
        priority: 'high',
      },
    })

    await metadataService.enqueueObjectEnrichment({
      tenantId,
      objectRefId: objectRef.id,
      recipeKey: 'agentic.deep_object_review_v1',
      jobKind: 'backfill',
      fullEnrichmentEligible: true,
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: id(),
        toolName: 'known_item_bundle_read',
        payload: {
          selectors: [{ object_ref_id: objectRef.id }],
          include_questions: true,
          include_items: true,
          include_evidence: true,
        },
      },
      db
    )
    const bundle = JSON.parse(raw)

    expect(bundle.source_policy).toMatchObject({
      raw_source_inspected: false,
      raw_bodies_included: false,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })
    expect(bundle.answerability).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
      metadata_status: 'incomplete',
    })
    expect(bundle.answerability.blocking_unknowns).toEqual(
      expect.arrayContaining([
        'full_enrichment_skipped',
        'full_agentic_enrichment_not_run',
        'raw_source_required',
      ])
    )
    expect(bundle.objects[0].metadata).toMatchObject({
      processing_status: 'partial',
      enrichment_level: 'deterministic',
      full_enrichment_eligible: true,
    })
    expect(bundle.objects[0].projection.projection_payload).toMatchObject({
      source_policy: {
        raw_source_inspected: false,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
      },
      answerability: {
        safe_to_answer_from_metadata: false,
        detail_required: true,
        raw_source_required: true,
      },
    })
    expect(JSON.stringify(bundle)).not.toContain('RAW_PRIVATE_TASK_DETAIL_SHOULD_NOT_APPEAR')
    expect(JSON.stringify(bundle)).not.toContain('body_text')
    expect(JSON.stringify(bundle)).not.toContain('body_html')

    const jobs = await db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
      .select(['recipe.recipe_key', 'recipe.prompt_layer', 'job.status'])
      .where('job.tenant_id', '=', tenantId)
      .where('job.object_ref_id', '=', objectRef.id)
      .execute()

    expect(jobs).toEqual([
      expect.objectContaining({
        recipe_key: 'agentic.deep_object_review_v1',
        prompt_layer: 'agentic',
        status: 'skipped',
      }),
    ])
  })
})
