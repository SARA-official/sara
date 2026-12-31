import type { Insertable } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import {
  buildSeedPromptFragment,
  StandardEmployeeRow,
  STANDARD_EMPLOYEES,
  toRuntimeRole,
} from './standardEmployees'

type SeedSummary = {
  total: number
  created: number
  updated: number
  skipped: number
  agent_ids: string[]
}

type SeedPreviewEntry = { agent_key: string; name: string }

type SeedPreviewUpdateEntry = SeedPreviewEntry & { changed_fields: string[] }

type SeedPreview = {
  total: number
  create: { count: number; items: SeedPreviewEntry[] }
  update: { count: number; items: SeedPreviewUpdateEntry[] }
  skip: { count: number; items: SeedPreviewEntry[] }
  will_not_touch_custom_agents: true
}

type SeedCreateEntry = { row: StandardEmployeeRow }
type SeedUpdateEntry = { agent_id: string; row: StandardEmployeeRow; changed_fields: string[] }
type SeedSkipEntry = { agent_id: string }

type SeedPlan = {
  preview: SeedPreview
  createEntries: SeedCreateEntry[]
  updateEntries: SeedUpdateEntry[]
  skipEntries: SeedSkipEntry[]
}

type AgentInsert = Insertable<Database['agent']>

export class StandardEmployeeSeedService {
  private buildCapabilities(row: StandardEmployeeRow) {
    return {
      allowed: row.allowed,
      not_allowed: row.not_allowed,
      presence: row.presence,
    } as Record<string, unknown>
  }

  private async loadExistingAgents(tenantId: string) {
    const db = getDatabase()
    const rows = await db
      .selectFrom('agent')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where(
        'agent_key',
        'in',
        STANDARD_EMPLOYEES.map((row) => row.agent_key)
      )
      .execute()
    return rows.reduce<Map<string, (typeof rows)[number]>>((map, row) => {
      map.set(row.agent_key, row)
      return map
    }, new Map())
  }

  private runtimeRoleFor(row: StandardEmployeeRow) {
    return row.runtime_role ?? toRuntimeRole(row.role_name)
  }

  private computeChangedFields(row: StandardEmployeeRow, existing: { [key: string]: any }) {
    const runtimeRole = this.runtimeRoleFor(row)
    const promptFragment = buildSeedPromptFragment(row)
    const capabilities = this.buildCapabilities(row)
    const fields: string[] = []

    if (existing.name !== row.name) fields.push('name')
    if (existing.display_name !== row.name) fields.push('display_name')
    if (existing.role !== runtimeRole) fields.push('role')
    if (existing.role_name !== row.role_name) fields.push('role_name')
    if (existing.department !== row.department) fields.push('department')
    if (existing.reports_to_role_name !== row.reports_to_role_name)
      fields.push('reports_to_role_name')
    if (existing.presence !== row.presence) fields.push('presence')
    if ((existing.created_by ?? 'sara') !== (row.created_by ?? 'sara')) fields.push('created_by')
    if (existing.prompt_fragment !== promptFragment) fields.push('prompt_fragment')

    const existingCapabilities = existing.capabilities ?? {}
    if (JSON.stringify(existingCapabilities) !== JSON.stringify(capabilities)) {
      fields.push('capabilities')
    }

    return fields
  }

  private buildInsertValues(row: StandardEmployeeRow, tenantId: string): AgentInsert {
    const runtimeRole = this.runtimeRoleFor(row)
    const promptFragment = buildSeedPromptFragment(row)
    const capabilities = this.buildCapabilities(row)

    return {
      id: crypto.randomUUID(),
      tenant_id: tenantId,
      name: row.name,
      agent_key: row.agent_key,
      display_name: row.name,
      role: runtimeRole,
      role_name: row.role_name,
      department: row.department,
      reports_to_role_name: row.reports_to_role_name,
      presence: row.presence,
      status: 'active',
      created_by: row.created_by ?? 'sara',
      default_role_id: null,
      policy_id: null,
      personality_profile_id: null,
      llm_profile_id: null,
      hat_id: null,
      avatar_url: null,
      avatar_storage_bucket: null,
      avatar_storage_path: null,
      avatar_content_type: null,
      avatar_uploaded_at: null,
      prompt_fragment: promptFragment,
      capabilities,
      active_projects: [],
      created_at: new Date(),
      updated_at: new Date(),
    }
  }

  private buildUpdateValues(row: StandardEmployeeRow) {
    const runtimeRole = this.runtimeRoleFor(row)
    const promptFragment = buildSeedPromptFragment(row)
    const capabilities = this.buildCapabilities(row)
    return {
      name: row.name,
      display_name: row.name,
      role: runtimeRole,
      role_name: row.role_name,
      department: row.department,
      reports_to_role_name: row.reports_to_role_name,
      presence: row.presence,
      created_by: row.created_by ?? 'sara',
      prompt_fragment: promptFragment,
      capabilities,
      updated_at: new Date(),
    }
  }

  private async buildPlanEntries(tenantId: string): Promise<SeedPlan> {
    const existingMap = await this.loadExistingAgents(tenantId)
    const createEntries: SeedCreateEntry[] = []
    const updateEntries: SeedUpdateEntry[] = []
    const skipEntries: SeedSkipEntry[] = []

    const createItems: SeedPreviewEntry[] = []
    const updateItems: SeedPreviewUpdateEntry[] = []
    const skipItems: SeedPreviewEntry[] = []

    for (const row of STANDARD_EMPLOYEES) {
      const existing = existingMap.get(row.agent_key)
      if (!existing) {
        createEntries.push({ row })
        createItems.push({ agent_key: row.agent_key, name: row.name })
        continue
      }

      const changedFields = this.computeChangedFields(row, existing)
      if (changedFields.length === 0) {
        skipEntries.push({ agent_id: existing.id })
        skipItems.push({ agent_key: row.agent_key, name: row.name })
        continue
      }

      updateEntries.push({ agent_id: existing.id, row, changed_fields: changedFields })
      updateItems.push({
        agent_key: row.agent_key,
        name: row.name,
        changed_fields: changedFields,
      })
    }

    return {
      preview: {
        total: STANDARD_EMPLOYEES.length,
        create: { count: createItems.length, items: createItems },
        update: { count: updateItems.length, items: updateItems },
        skip: { count: skipItems.length, items: skipItems },
        will_not_touch_custom_agents: true,
      },
      createEntries,
      updateEntries,
      skipEntries,
    }
  }

  async planSeedForTenant(tenantId: string): Promise<SeedPlan> {
    return await this.buildPlanEntries(tenantId)
  }

  async seedForTenant(tenantId: string, plan?: SeedPlan): Promise<SeedSummary> {
    const db = getDatabase()
    const resolvedPlan = plan ?? (await this.buildPlanEntries(tenantId))
    let created = 0
    let updated = 0
    const agentIds: string[] = []

    for (const entry of resolvedPlan.createEntries) {
      const inserted = await db
        .insertInto('agent')
        .values(this.buildInsertValues(entry.row, tenantId))
        .returning(['id'])
        .executeTakeFirstOrThrow()
      created += 1
      agentIds.push(inserted.id)
    }

    for (const entry of resolvedPlan.updateEntries) {
      await db
        .updateTable('agent')
        .set(this.buildUpdateValues(entry.row))
        .where('id', '=', entry.agent_id)
        .execute()
      updated += 1
      agentIds.push(entry.agent_id)
    }

    const skipped = resolvedPlan.skipEntries.length
    agentIds.push(...resolvedPlan.skipEntries.map((entry) => entry.agent_id))

    return {
      total: resolvedPlan.preview.total,
      created,
      updated,
      skipped,
      agent_ids: agentIds,
    }
  }
}

export const standardEmployeeSeedService = new StandardEmployeeSeedService()
