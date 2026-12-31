import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import {
  cleanupTenant,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { PreparedDeterministicProjectionRefreshService } from './PreparedDeterministicProjectionRefreshService'
import { PreparedMetadataDeterministicService } from './PreparedMetadataDeterministicService'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'

const tenantId = id()
const userId = id()
const accountId = id()
const hatId = id()
let db: Kysely<Database>

const RAW_TASK_BODY = 'RAW_PRIVATE_TASK_BODY_SHOULD_NOT_APPEAR'
const RAW_NOTE_BODY = 'RAW_PRIVATE_NOTE_BODY_SHOULD_NOT_APPEAR'
const RAW_CALENDAR_DESCRIPTION = 'RAW_PRIVATE_CALENDAR_DESCRIPTION_SHOULD_NOT_APPEAR'
const RAW_CALENDAR_LOCATION = 'RAW_PRIVATE_CALENDAR_LOCATION_SHOULD_NOT_APPEAR'
const RAW_ASSET_TEXT = 'RAW_PRIVATE_ASSET_TEXT_SHOULD_NOT_APPEAR'
const RAW_ASSET_DESCRIPTION = 'RAW_PRIVATE_ASSET_DESCRIPTION_SHOULD_NOT_APPEAR'

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function createHat() {
  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: 'Deterministic Projection Tests',
      description: 'Prepared metadata deterministic projection tests',
      links: {},
      icon: 'test',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()
}

async function ensureDeterministicRecipe() {
  await db
    .insertInto('object_enrichment_recipe')
    .values({
      recipe_key: 'deterministic.object_ref_v1',
      label: 'Deterministic object reference registration',
      prompt_layer: 'deterministic',
      object_types: ['task', 'note', 'calendar_event', 'asset'],
      default_enabled: true,
      feature_flag: 'PREPARED_OBJECTS_DETERMINISTIC_ENABLED',
      model_profile_key: null,
      version: 1,
      description: 'Deterministic projection refresh test recipe',
      config: {},
      is_active: true,
    } as any)
    .onConflict((oc) =>
      oc.column('recipe_key').doUpdateSet({
        object_types: ['task', 'note', 'calendar_event', 'asset'],
        prompt_layer: 'deterministic',
        is_active: true,
      } as any)
    )
    .execute()
}

async function cleanupPreparedRows() {
  await db.deleteFrom('prepared_memory_candidate').where('tenant_id', '=', tenantId).execute()
  await db
    .deleteFrom('prepared_object_relation_candidate')
    .where('tenant_id', '=', tenantId)
    .execute()
  await db.deleteFrom('prepared_object_evidence').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_item').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_question').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_projection').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_metadata').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('object_enrichment_job').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
}

async function cleanupSourceRows() {
  await db.deleteFrom('calendar_attendee').where('email', '=', 'guest@example.com').execute()
  await db.deleteFrom('calendar_event').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('note_links').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('notes').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('assets').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('integration_account').where('tenant_id', '=', tenantId).execute()
  await db
    .deleteFrom('hats')
    .where('tenant_id', '=', tenantId)
    .where('is_system', '=', false)
    .execute()
}

async function resetTenant() {
  await cleanupPreparedRows()
  await cleanupSourceRows()
  await ensureTenant(db, tenantId)
  await createIntegrationAccount(db, {
    tenantId,
    userId,
    accountId,
    provider: 'google',
  })
  await createHat()
  await ensureDeterministicRecipe()
}

async function registerAndProject(input: {
  objectType: string
  objectId: string
  sourceKind: 'user_created' | 'provider_synced'
  sourceProvider?: string | null
  sourceAccountId?: string | null
  sourcePayload: Record<string, unknown>
}) {
  const metadataService = new PreparedObjectMetadataService(db)
  const ref = await metadataService.registerObjectRef({
    tenantId,
    objectType: input.objectType,
    objectId: input.objectId,
    sourceKind: input.sourceKind,
    sourceProvider: input.sourceProvider ?? null,
    sourceAccountId: input.sourceAccountId ?? null,
    ownerUserId: userId,
    activeHatId: hatId,
    sourcePayload: input.sourcePayload,
  })

  const deterministicService = new PreparedMetadataDeterministicService(db)
  await deterministicService.upsertDeterministicMetadata({
    tenant_id: tenantId,
    workspace_id: null,
    object_ref_id: ref.id,
    object_type: input.objectType,
    object_id: input.objectId,
    source_hash: ref.source_hash,
    source_kind: input.sourceKind,
  })

  const projection = await db
    .selectFrom('prepared_object_projection')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('object_ref_id', '=', ref.id)
    .where('projection_key', '=', 'agent_context_v1')
    .executeTakeFirstOrThrow()

  return projection.projection_payload as Record<string, any>
}

function expectMetadataOnlyProjection(payload: Record<string, any>) {
  expect(payload.source_policy).toEqual({
    raw_source_inspected: false,
    raw_bodies_included: false,
    prompt_1_executed: false,
    prompt_2_executed: false,
  })
  expect(payload.answerability).toMatchObject({
    safe_to_answer_from_metadata: false,
    detail_required: true,
    raw_source_required: true,
  })
  expect(payload.safe_to_answer_from_metadata).toBe(false)
  expect(payload.detail_required).toBe(true)
  expect(payload.raw_source_required).toBe(true)
  expect(JSON.stringify(payload)).not.toContain(RAW_TASK_BODY)
  expect(JSON.stringify(payload)).not.toContain(RAW_NOTE_BODY)
  expect(JSON.stringify(payload)).not.toContain(RAW_CALENDAR_DESCRIPTION)
  expect(JSON.stringify(payload)).not.toContain(RAW_CALENDAR_LOCATION)
  expect(JSON.stringify(payload)).not.toContain(RAW_ASSET_TEXT)
  expect(JSON.stringify(payload)).not.toContain(RAW_ASSET_DESCRIPTION)
}

describe('PreparedMetadataDeterministicService source projections', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await resetTenant()
  })

  afterAll(async () => {
    await cleanupPreparedRows()
    await cleanupSourceRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('generates task agent_context_v1 without task description leakage', async () => {
    const taskId = id()
    await db
      .insertInto('task')
      .values({
        id: taskId,
        tenant_id: tenantId,
        title: 'Prepare deterministic task',
        description: RAW_TASK_BODY,
        status: 'todo',
        priority: 'high',
        due_date: new Date(Date.now() + 86_400_000),
        person_id: null,
        company_id: null,
        project_id: null,
        initiative_id: null,
        hat_id: hatId,
        assignee_user_profile_id: null,
        assigned_agent_id: null,
        created_by_user_profile_id: null,
        created_by_agent_id: null,
        agent_loop_version: 'test',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()

    const payload = await registerAndProject({
      objectType: 'task',
      objectId: taskId,
      sourceKind: 'user_created',
      sourcePayload: {
        title: 'Prepare deterministic task',
        description: RAW_TASK_BODY,
        status: 'todo',
      },
    })

    expectMetadataOnlyProjection(payload)
    expect(payload.projection_key).toBeUndefined()
    expect(payload.deterministic_result).toMatchObject({
      object_type: 'task',
      title: 'Prepare deterministic task',
      status: 'todo',
      priority: 'high',
      description_present: true,
      assignee_user_profile_id: null,
      hat_id: hatId,
    })
    expect(payload.recommended_next_tool_calls).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ tool: 'object_enrichment' })])
    )
    expect(payload.recommended_next_tool_calls.length).toBeGreaterThan(0)
    expect(payload.agentic_reasoning_hints).toContain('prompt_2_feature_flag_disabled')
  })

  it('force-refresh executes existing completed deterministic jobs', async () => {
    const taskId = id()
    await db
      .insertInto('task')
      .values({
        id: taskId,
        tenant_id: tenantId,
        title: 'Force refresh deterministic task',
        description: RAW_TASK_BODY,
        status: 'todo',
        priority: 'medium',
        due_date: null,
        person_id: null,
        company_id: null,
        project_id: null,
        initiative_id: null,
        hat_id: hatId,
        assignee_user_profile_id: null,
        assigned_agent_id: null,
        created_by_user_profile_id: null,
        created_by_agent_id: null,
        agent_loop_version: 'test',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()

    const metadataService = new PreparedObjectMetadataService(db)
    const ref = await metadataService.registerObjectRef({
      tenantId,
      objectType: 'task',
      objectId: taskId,
      sourceKind: 'user_created',
      ownerUserId: userId,
      activeHatId: hatId,
      sourcePayload: {
        title: 'Force refresh deterministic task',
        description: RAW_TASK_BODY,
        status: 'todo',
      },
    })

    const service = new PreparedDeterministicProjectionRefreshService(db)
    const firstRefresh = await service.refresh({
      tenantId,
      objectType: 'task',
      dryRun: false,
      execute: true,
      forceRefresh: true,
      refreshKey: 'deterministic_force_refresh_test',
      missingOnly: false,
      limit: 10,
      allowAllTenants: false,
    })

    expect(firstRefresh).toMatchObject({
      scanned: 1,
      created_jobs: 1,
      existing_jobs: 0,
      completed: 1,
      failed: 0,
    })

    await db
      .updateTable('prepared_object_projection')
      .set({
        projection_payload: jsonb({
          schema_version: 'agent_context_v1',
          object_type: 'task',
          object_id: taskId,
          title: 'Stale deterministic projection',
          recommended_next_tool_calls: [
            {
              tool: 'object_enrichment',
              reason: 'stale disabled runtime recommendation',
              payload_preview: { object_ref_id: ref.id },
            },
          ],
        }),
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', ref.id)
      .where('projection_key', '=', 'agent_context_v1')
      .execute()

    const secondRefresh = await service.refresh({
      tenantId,
      objectType: 'task',
      dryRun: false,
      execute: true,
      forceRefresh: true,
      refreshKey: 'deterministic_force_refresh_test',
      missingOnly: false,
      limit: 10,
      allowAllTenants: false,
    })

    expect(secondRefresh).toMatchObject({
      scanned: 1,
      created_jobs: 0,
      existing_jobs: 1,
      completed: 1,
      failed: 0,
    })

    const projection = await db
      .selectFrom('prepared_object_projection')
      .select('projection_payload')
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', ref.id)
      .where('projection_key', '=', 'agent_context_v1')
      .executeTakeFirstOrThrow()
    const payload = projection.projection_payload as Record<string, any>

    expect(payload.title).toBe('Force refresh deterministic task')
    expect(payload.recommended_next_tool_calls).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ tool: 'object_enrichment' })])
    )
    expect(JSON.stringify(payload)).not.toContain(RAW_TASK_BODY)
  })

  it('force-refresh cleans existing projections when the source row was deleted', async () => {
    const eventId = id()
    await db
      .insertInto('calendar_event')
      .values({
        id: eventId,
        tenant_id: tenantId,
        user_id: userId,
        source_provider: 'google',
        source_account_id: accountId,
        source_object_id: `deleted-evt-${eventId}`,
        title: 'Deleted calendar event',
        description: RAW_CALENDAR_DESCRIPTION,
        location: RAW_CALENDAR_LOCATION,
        is_all_day: false,
        start_time: new Date(Date.now() + 172_800_000),
        end_time: new Date(Date.now() + 176_400_000),
        status: 'cancelled',
        visibility: 'default',
        conference: jsonb({}),
        raw: jsonb({}),
        deleted_at: new Date(),
      } as any)
      .execute()

    const metadataService = new PreparedObjectMetadataService(db)
    const ref = await metadataService.registerObjectRef({
      tenantId,
      objectType: 'calendar_event',
      objectId: eventId,
      sourceKind: 'provider_synced',
      sourceProvider: 'google',
      sourceAccountId: accountId,
      ownerUserId: userId,
      activeHatId: hatId,
      sourcePayload: {
        title: 'Deleted calendar event',
        description_present: true,
        location_present: true,
      },
    })

    await db
      .insertInto('prepared_object_projection')
      .values({
        tenant_id: tenantId,
        workspace_id: null,
        object_ref_id: ref.id,
        projection_key: 'agent_context_v1',
        projection_payload: jsonb({
          schema_version: 'agent_context_v1',
          object_type: 'calendar_event',
          object_id: eventId,
          title: 'Stale deleted calendar projection',
          recommended_next_tool_calls: [
            {
              tool: 'object_enrichment',
              reason: 'stale disabled runtime recommendation',
              payload_preview: { object_ref_id: ref.id },
            },
          ],
        }),
        source_hash: ref.source_hash,
        status: 'active',
      } as any)
      .execute()

    const refresh = await new PreparedDeterministicProjectionRefreshService(db).refresh({
      tenantId,
      objectType: 'calendar_event',
      dryRun: false,
      execute: true,
      forceRefresh: true,
      refreshKey: 'deterministic_deleted_source_cleanup_test',
      missingOnly: false,
      limit: 10,
      allowAllTenants: false,
    })

    expect(refresh).toMatchObject({
      scanned: 1,
      created_jobs: 1,
      completed: 1,
      failed: 0,
    })

    const projection = await db
      .selectFrom('prepared_object_projection')
      .select('projection_payload')
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', ref.id)
      .where('projection_key', '=', 'agent_context_v1')
      .executeTakeFirstOrThrow()
    const payload = projection.projection_payload as Record<string, any>

    expect(payload.recommended_next_tool_calls).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ tool: 'object_enrichment' })])
    )
    expect(payload.source_policy).toEqual({
      raw_source_inspected: false,
      raw_bodies_included: false,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })
    expect(JSON.stringify(payload)).not.toContain(RAW_CALENDAR_DESCRIPTION)
    expect(JSON.stringify(payload)).not.toContain(RAW_CALENDAR_LOCATION)
  })

  it('generates note agent_context_v1 without preview/body leakage', async () => {
    const noteId = id()
    const noteAssetId = id()
    const noteVersionId = id()
    await db
      .insertInto('assets')
      .values({
        id: noteAssetId,
        tenant_id: tenantId,
        owner_id: userId,
        title: 'Note backing asset',
        description: null,
        original_filename: 'note.md',
        mime: 'text/markdown',
        size_bytes: 50,
        read_only: false,
        no_ai_usage: false,
        current_version: 1,
        status: 'ready',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    await db
      .insertInto('asset_versions')
      .values({
        id: noteVersionId,
        asset_id: noteAssetId,
        version_number: 1,
        storage_bucket: 'assets',
        storage_path: 'test/note.md',
        filename: 'note.md',
        mime: 'text/markdown',
        size_bytes: 50,
        checksum: null,
        metadata: jsonb({}),
        status: 'ready',
        created_by: userId,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()

    await db
      .insertInto('notes')
      .values({
        id: noteId,
        tenant_id: tenantId,
        owner_id: userId,
        title: 'Deterministic note',
        status: 'active',
        pinned: true,
        note_folder_id: null,
        current_asset_id: noteAssetId,
        current_asset_version_id: noteVersionId,
        preview_text: RAW_NOTE_BODY,
        word_count: 123,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()

    await db
      .insertInto('note_links')
      .values({
        id: id(),
        tenant_id: tenantId,
        note_id: noteId,
        entity_type: 'task',
        entity_id: id(),
        link_type: 'related',
        created_by: 'user',
        confidence_score: 1,
        created_at: new Date(),
      } as any)
      .execute()

    const payload = await registerAndProject({
      objectType: 'note',
      objectId: noteId,
      sourceKind: 'user_created',
      sourcePayload: {
        title: 'Deterministic note',
        preview_text: RAW_NOTE_BODY,
        status: 'active',
      },
    })

    expectMetadataOnlyProjection(payload)
    expect(payload.deterministic_result).toMatchObject({
      object_type: 'note',
      title: 'Deterministic note',
      status: 'active',
      owner_id: userId,
      pinned: true,
      preview_text_present: true,
      link_count: 1,
    })
    expect(payload.deterministic_result.link_hints).toEqual([
      { entity_type: 'task', link_type: 'related' },
    ])
  })

  it('generates calendar_event agent_context_v1 without description/location leakage', async () => {
    const eventId = id()
    await db
      .insertInto('calendar_event')
      .values({
        id: eventId,
        tenant_id: tenantId,
        user_id: userId,
        source_provider: 'google',
        source_account_id: accountId,
        source_object_id: `evt-${eventId}`,
        title: 'Customer meeting',
        description: RAW_CALENDAR_DESCRIPTION,
        location: RAW_CALENDAR_LOCATION,
        is_all_day: false,
        start_time: new Date(Date.now() + 172_800_000),
        end_time: new Date(Date.now() + 176_400_000),
        status: 'confirmed',
        visibility: 'default',
        conference: jsonb({ type: 'meet' }),
        raw: jsonb({}),
      } as any)
      .execute()

    await db
      .insertInto('calendar_attendee')
      .values({
        id: id(),
        calendar_event_id: eventId,
        name: 'Customer',
        email: 'guest@example.com',
        role: 'required',
        response_status: 'accepted',
        is_organizer: false,
        is_self: false,
      } as any)
      .execute()

    const payload = await registerAndProject({
      objectType: 'calendar_event',
      objectId: eventId,
      sourceKind: 'provider_synced',
      sourceProvider: 'google',
      sourceAccountId: accountId,
      sourcePayload: {
        title: 'Customer meeting',
        description_present: true,
        location_present: true,
      },
    })

    expectMetadataOnlyProjection(payload)
    expect(payload.deterministic_result).toMatchObject({
      object_type: 'calendar_event',
      title: 'Customer meeting',
      status: 'confirmed',
      attendee_count: 1,
      location_present: true,
      description_present: true,
      conference_present: true,
    })
  })

  it('generates asset agent_context_v1 without file text or description leakage', async () => {
    const assetId = id()
    const versionId = id()
    await db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: tenantId,
        owner_id: userId,
        title: 'Deterministic asset',
        description: RAW_ASSET_DESCRIPTION,
        original_filename: 'deterministic.pdf',
        mime: 'application/pdf',
        size_bytes: 12345,
        read_only: false,
        no_ai_usage: false,
        current_version: 1,
        status: 'ready',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    await db
      .insertInto('asset_versions')
      .values({
        id: versionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'assets',
        storage_path: 'test/deterministic.pdf',
        filename: 'deterministic.pdf',
        mime: 'application/pdf',
        size_bytes: 12345,
        checksum: null,
        metadata: jsonb({}),
        status: 'ready',
        created_by: userId,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    await db
      .insertInto('asset_text')
      .values({
        asset_version_id: versionId,
        text_plain: RAW_ASSET_TEXT,
        text_source: 'pdf_native',
        confidence: 0.9,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()

    const payload = await registerAndProject({
      objectType: 'asset',
      objectId: assetId,
      sourceKind: 'provider_synced',
      sourceProvider: 'google',
      sourceAccountId: accountId,
      sourcePayload: {
        title: 'Deterministic asset',
        original_filename: 'deterministic.pdf',
        description: RAW_ASSET_DESCRIPTION,
      },
    })

    expectMetadataOnlyProjection(payload)
    expect(payload.deterministic_result).toMatchObject({
      object_type: 'asset',
      title: 'Deterministic asset',
      filename: 'deterministic.pdf',
      mime: 'application/pdf',
      size_bytes: 12345,
      status: 'ready',
      current_version: 1,
      current_asset_version_id: versionId,
      text_exists: true,
      document_like: true,
    })
  })

  it('does not mark an empty asset_text row as readable', async () => {
    const assetId = id()
    const versionId = id()
    await db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: tenantId,
        owner_id: userId,
        title: 'Empty OCR asset',
        description: null,
        original_filename: 'empty-ocr.pdf',
        mime: 'application/pdf',
        size_bytes: 12345,
        read_only: false,
        no_ai_usage: false,
        current_version: 1,
        status: 'ready',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    await db
      .insertInto('asset_versions')
      .values({
        id: versionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'assets',
        storage_path: 'test/empty-ocr.pdf',
        filename: 'empty-ocr.pdf',
        mime: 'application/pdf',
        size_bytes: 12345,
        checksum: null,
        metadata: jsonb({}),
        status: 'ready',
        created_by: userId,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    await db
      .insertInto('asset_text')
      .values({
        asset_version_id: versionId,
        text_plain: '',
        text_source: 'ocr',
        confidence: null,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    await db
      .insertInto('asset_text_extraction_attempt')
      .values({
        tenant_id: tenantId,
        asset_id: assetId,
        asset_version_id: versionId,
        asset_processing_job_id: null,
        source: 'ocr',
        status: 'completed_empty',
        quality_state: 'completed_empty',
        char_count: 0,
        normalized_char_count: 0,
        page_count: 1,
        confidence: null,
        warnings_json: jsonb(['extraction_completed_empty']),
        errors_json: jsonb([]),
        metadata: jsonb({ engine: 'poppler+tesseract' }),
        started_at: new Date(),
        finished_at: new Date(),
        created_at: new Date(),
      } as any)
      .execute()

    const payload = await registerAndProject({
      objectType: 'asset',
      objectId: assetId,
      sourceKind: 'provider_synced',
      sourceProvider: 'google',
      sourceAccountId: accountId,
      sourcePayload: {
        title: 'Empty OCR asset',
        original_filename: 'empty-ocr.pdf',
      },
    })

    expectMetadataOnlyProjection(payload)
    expect(payload.deterministic_result).toMatchObject({
      object_type: 'asset',
      title: 'Empty OCR asset',
      text_exists: false,
      text_empty: true,
      readable_for_ai: false,
      extraction_quality: 'completed_empty',
      extraction_warnings: ['extraction_completed_empty'],
      normalized_char_count: 0,
      document_like: true,
    })
  })
})
