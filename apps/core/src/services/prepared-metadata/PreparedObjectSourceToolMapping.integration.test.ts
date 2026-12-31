import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedMetadataDeterministicService } from './PreparedMetadataDeterministicService'
import {
  listPreparedObjectDetailToolMappings,
  PreparedObjectSourceToolMappingService,
  canonicalAgentHasPreparedObjectDetailTool,
} from './PreparedObjectSourceToolMapping'
import { PreparedObjectReadService } from './PreparedObjectReadService'

const tenantId = id()
let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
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
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('assets').where('tenant_id', '=', tenantId).execute()
}

async function insertObjectRef(input: {
  objectRefId: string
  objectType: string
  objectId: string
}) {
  await db
    .insertInto('object_ref')
    .values({
      id: input.objectRefId,
      tenant_id: tenantId,
      workspace_id: null,
      object_type: input.objectType,
      object_id: input.objectId,
      source_kind: 'user_created',
      source_provider: null,
      source_external_id: null,
      source_account_id: null,
      owner_user_id: null,
      creator_user_id: null,
      active_hat_id: null,
      source_hash: `hash-${input.objectType}-${input.objectId}`,
      source_version: 1,
      visibility_scope: 'tenant',
      privacy_flags: jsonb({}),
      no_ai_usage: false,
      ai_enrichment_state: 'partial',
      enrichment_error: null,
    } as any)
    .execute()
}

async function insertAssetWithText(
  assetId: string,
  textPlain = 'PRIVATE_TEXT_SHOULD_NOT_APPEAR_IN_MAPPING'
) {
  const versionId = id()
  await db
    .insertInto('assets')
    .values({
      id: assetId,
      tenant_id: tenantId,
      owner_id: id(),
      title: 'Prepared asset',
      description: null,
      original_filename: 'prepared-asset.pdf',
      mime: 'application/pdf',
      size_bytes: 100,
      read_only: false,
      no_ai_usage: false,
      current_version: 1,
      status: 'ready',
      deleted_at: null,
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
      storage_path: `test/${assetId}.pdf`,
      filename: 'prepared-asset.pdf',
      mime: 'application/pdf',
      size_bytes: 100,
      checksum: null,
      metadata: jsonb({}),
      status: 'ready',
      created_by: id(),
      deleted_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()
  await db
    .insertInto('asset_text')
    .values({
      asset_version_id: versionId,
      text_plain: textPlain,
      text_source: 'pdf_native',
      confidence: textPlain ? 0.9 : null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()
}

describe('prepared object source/detail tool mapping', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupPreparedRows()
  })

  afterAll(async () => {
    await cleanupPreparedRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('returns either an exact available Canonical agent runtime detail tool or a typed missing_tool entry', async () => {
    const service = new PreparedObjectSourceToolMappingService(db)
    const objectTypes = [
      'email_message',
      'email_thread',
      'calendar_event',
      'task',
      'note',
      'asset',
      'contact',
      'company',
      'initiative',
      'initiative_goal',
      'initiative_deliverable',
      'ai_proposal',
      'agent_todo',
    ]

    for (const objectType of objectTypes) {
      const call = await service.buildDetailToolCall({
        tenant_id: tenantId,
        object_ref_id: id(),
        object_type: objectType,
        object_id: id(),
      })

      if (call.tool === 'missing_tool') {
        expect(call.payload_preview).toMatchObject({
          reason_code: 'canonical_agent_tool_missing',
          object_type: objectType,
          missing_tool: expect.any(String),
        })
      } else {
        expect(canonicalAgentHasPreparedObjectDetailTool(call.tool)).toBe(true)
      }
    }
  })

  it('uses exact email and task detail tools without faking availability', async () => {
    const service = new PreparedObjectSourceToolMappingService(db)
    const messageCall = await service.buildDetailToolCall({
      tenant_id: tenantId,
      object_ref_id: id(),
      object_type: 'email_message',
      object_id: id(),
    })
    const threadCall = await service.buildDetailToolCall({
      tenant_id: tenantId,
      object_ref_id: id(),
      object_type: 'email_thread',
      object_id: id(),
    })
    const taskCall = await service.buildDetailToolCall({
      tenant_id: tenantId,
      object_ref_id: id(),
      object_type: 'task',
      object_id: id(),
    })

    expect(messageCall.tool).toBe('email_message_lookup_one')
    expect(threadCall).toMatchObject({
      tool: 'missing_tool',
      payload_preview: {
        missing_tool: 'email_thread_lookup_one',
        reason_code: 'canonical_agent_tool_missing',
      },
    })
    expect(taskCall).toMatchObject({
      tool: 'task_lookup_one',
      payload_preview: { task_id: expect.any(String) },
    })
  })

  it('prefers document_text_read for assets with extracted text and leaks no text content', async () => {
    const assetId = id()
    await insertAssetWithText(assetId)

    const call = await new PreparedObjectSourceToolMappingService(db).buildDetailToolCall({
      tenant_id: tenantId,
      object_ref_id: id(),
      object_type: 'asset',
      object_id: assetId,
    })

    expect(call).toMatchObject({
      tool: 'document_text_read',
      payload_preview: { asset_id: assetId, include_text: true },
    })
    expect(JSON.stringify(call)).not.toContain('PRIVATE_TEXT_SHOULD_NOT_APPEAR_IN_MAPPING')
  })

  it('does not prefer document_text_read for empty extracted text rows', async () => {
    const assetId = id()
    await insertAssetWithText(assetId, '')

    const call = await new PreparedObjectSourceToolMappingService(db).buildDetailToolCall({
      tenant_id: tenantId,
      object_ref_id: id(),
      object_type: 'asset',
      object_id: assetId,
    })

    expect(call).toMatchObject({
      tool: 'document_lookup_one',
      payload_preview: { asset_id: assetId },
    })
  })

  it('writes exact detail-tool entries into unsafe deterministic projections', async () => {
    const objectRefId = id()
    const taskId = id()
    await insertObjectRef({ objectRefId, objectType: 'task', objectId: taskId })

    await new PreparedMetadataDeterministicService(db).upsertSkippedFullEnrichmentMetadata(
      {
        tenant_id: tenantId,
        workspace_id: null,
        object_ref_id: objectRefId,
        object_type: 'task',
        object_id: taskId,
        source_hash: `hash-task-${taskId}`,
        source_kind: 'user_created',
        full_enrichment_eligible: true,
      },
      'Prompt 2 disabled in test.'
    )

    const prepared = await new PreparedObjectReadService(db).lookupOne(tenantId, { objectRefId })
    const payload = prepared?.projection?.projection_payload as Record<string, any>

    expect(prepared?.answerability).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
    })
    expect(payload.recommended_next_tool_calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: 'task_lookup_one',
          payload_preview: expect.objectContaining({ task_id: taskId }),
        }),
      ])
    )
    expect(JSON.stringify(payload)).not.toContain('source_detail_lookup')

    const bundle = await new PreparedObjectReadService(db).contextBundle(tenantId, [
      { objectRefId },
    ])
    expect(bundle.recommended_next_tool_calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: 'task_lookup_one',
          payload_preview: expect.objectContaining({ task_id: taskId }),
        }),
      ])
    )
    expect(bundle.missing_tool_mappings).toEqual([])
  })

  it('keeps the mapper table aligned with the Canonical agent runtime tool surface', () => {
    for (const mapping of listPreparedObjectDetailToolMappings()) {
      expect(mapping.available).toBe(
        canonicalAgentHasPreparedObjectDetailTool(mapping.requested_tool)
      )
    }

    expect(
      listPreparedObjectDetailToolMappings().find(
        (mapping) => mapping.object_type === 'email_thread'
      )
    ).toMatchObject({ requested_tool: 'email_thread_lookup_one', available: false })
  })
})
