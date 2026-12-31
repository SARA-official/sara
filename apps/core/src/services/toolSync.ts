import { createHash } from 'crypto'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { getOrCreateUnassignedHatId } from './hat-context'
import { loadToolDefinitions } from '../tools/catalog'
import type { ToolDef } from '../tools/types'

export interface ToolSyncResult {
  synced_count: number
  deprecated_count: number
  changed_keys: string[]
  dry_run: boolean
}

function hashSchema(schemaJson: unknown): string {
  return createHash('sha256').update(JSON.stringify(schemaJson)).digest('hex')
}

function validateToolDefinitions(toolDefs: ToolDef[]): void {
  const seen = new Set<string>()

  for (const tool of toolDefs) {
    if (!tool.tool_key || !tool.tool_key.trim()) {
      throw new Error('Tool definition missing tool_key')
    }

    if (seen.has(tool.tool_key)) {
      throw new Error(`Duplicate tool_key detected: ${tool.tool_key}`)
    }
    seen.add(tool.tool_key)

    if (!tool.display_name?.trim()) {
      throw new Error(`Tool ${tool.tool_key} missing display_name`)
    }
    if (!tool.description?.trim()) {
      throw new Error(`Tool ${tool.tool_key} missing description`)
    }
  }
}

async function emitCatalogSyncedTimelineEvent(input: {
  changed_keys: string[]
  synced_count: number
  deprecated_count: number
}): Promise<void> {
  const db = getDatabase()

  try {
    const tenants = await db.selectFrom('tenant').select(['id']).execute()
    for (const tenant of tenants) {
      const hatId = await getOrCreateUnassignedHatId(db, tenant.id)

      await db
        .insertInto('timeline_event')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenant.id,
          hat_id: hatId,
          occurred_at: new Date(),
          event_type: 'tools.catalog_synced',
          actor_contact_id: null,
          contact_id: null,
          company_id: null,
          project_id: null,
          task_id: null,
          interaction_id: null,
          calendar_event_id: null,
          payload: {
            changed_keys: input.changed_keys,
            synced_count: input.synced_count,
            deprecated_count: input.deprecated_count,
          },
          created_at: new Date(),
        })
        .execute()
    }
  } catch (error) {
    console.warn('[ToolSync] Failed to emit tools.catalog_synced timeline event', { error })
  }
}

export async function syncToolCatalog(options?: { dryRun?: boolean }): Promise<ToolSyncResult> {
  const db = getDatabase()
  const dryRun = options?.dryRun === true

  const toolDefs = loadToolDefinitions()
  validateToolDefinitions(toolDefs)

  const existingRows = await db
    .selectFrom('tool_catalog')
    .select(['tool_key', 'schema_hash', 'status', 'catalog_source'])
    .execute()
  const existingByKey = new Map(existingRows.map((row) => [row.tool_key, row]))

  const now = new Date()
  const changedKeys: string[] = []

  const rowsToUpsert = toolDefs.map((tool) => {
    const schemaJson = z.toJSONSchema(tool.schema)
    const schemaHash = hashSchema(schemaJson)
    const existing = existingByKey.get(tool.tool_key)
    if (!existing || existing.schema_hash !== schemaHash || existing.status !== 'active') {
      changedKeys.push(tool.tool_key)
    }

    return {
      tool_key: tool.tool_key,
      status: 'active' as const,
      tenant_id: null,
      catalog_source: 'code' as const,
      owner_scope: 'system_global' as const,
      created_from_capability_id: null,
      created_from_capability_version_id: null,
      display_name: tool.display_name,
      description: tool.description,
      category: tool.category,
      tier_default: tool.tier,
      risk_level: tool.risk,
      intent_family: tool.intent_family,
      schema_json: schemaJson,
      schema_hash: schemaHash,
      keywords: tool.keywords,
      negative_keywords: tool.negative_keywords,
      requires: tool.requires ?? {},
      updated_at: now,
      created_at: now,
    }
  })

  const toolKeys = new Set(rowsToUpsert.map((row) => row.tool_key))
  const keysToDeprecate = existingRows
    .filter(
      (row) =>
        row.catalog_source === 'code' && row.status !== 'deprecated' && !toolKeys.has(row.tool_key)
    )
    .map((row) => row.tool_key)

  if (dryRun) {
    return {
      synced_count: rowsToUpsert.length,
      deprecated_count: keysToDeprecate.length,
      changed_keys: changedKeys,
      dry_run: true,
    }
  }

  for (const row of rowsToUpsert) {
    await db
      .insertInto('tool_catalog')
      .values(row)
      .onConflict((oc) =>
        oc.column('tool_key').doUpdateSet({
          status: 'active',
          tenant_id: null,
          catalog_source: 'code',
          owner_scope: 'system_global',
          created_from_capability_id: null,
          created_from_capability_version_id: null,
          display_name: row.display_name,
          description: row.description,
          category: row.category,
          tier_default: row.tier_default,
          risk_level: row.risk_level,
          intent_family: row.intent_family,
          schema_json: row.schema_json,
          schema_hash: row.schema_hash,
          keywords: row.keywords,
          negative_keywords: row.negative_keywords,
          requires: row.requires,
          updated_at: row.updated_at,
        })
      )
      .execute()
  }

  if (keysToDeprecate.length > 0) {
    await db
      .updateTable('tool_catalog')
      .set({
        status: 'deprecated',
        updated_at: now,
      })
      .where('tool_key', 'in', keysToDeprecate)
      .execute()
  }

  await emitCatalogSyncedTimelineEvent({
    changed_keys: changedKeys,
    synced_count: rowsToUpsert.length,
    deprecated_count: keysToDeprecate.length,
  })

  return {
    synced_count: rowsToUpsert.length,
    deprecated_count: keysToDeprecate.length,
    changed_keys: changedKeys,
    dry_run: false,
  }
}
