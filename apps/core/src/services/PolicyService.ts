/**
 * Policy Service
 *
 * Manages AI policy configurations for agent permissions
 * Following spec Chapter 18.2.3: Policy (Capabilities & Guardrails)
 */

import { sql, type Kysely, type RawBuilder } from 'kysely'
import { getDatabase } from '../config/database'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'

type PolicyTable = Database['ai_policy']
type PolicyInsert = Omit<PolicyTable, 'id' | 'created_at' | 'updated_at'>
type PolicyUpdate = Partial<
  Pick<
    PolicyTable,
    'name' | 'description' | 'allowed_tools' | 'data_scope' | 'approval_rules' | 'rate_limits'
  >
>

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item)).filter((item) => item.length > 0)
}

function normalizePolicyRow(row: any): any {
  return {
    ...row,
    allowed_tools: asStringArray(row?.allowed_tools),
    data_scope: asObject(row?.data_scope),
    approval_rules: asObject(row?.approval_rules),
    rate_limits: asObject(row?.rate_limits),
    type: row?.type || 'custom',
    is_default: Boolean(row?.is_default),
    is_system: Boolean(row?.is_system),
  }
}

export class PolicyService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async ensureDefaultPolicy(tenantId: string): Promise<PolicyTable> {
    const existing = await this.db
      .selectFrom('ai_policy')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('is_default', '=', true)
      .orderBy('created_at', 'asc')
      .executeTakeFirst()

    if (existing) {
      return existing
    }

    return this.db
      .insertInto('ai_policy')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        name: 'Default Policy',
        description:
          'System default policy used when no scoped or agent-specific policy is assigned.',
        allowed_tools: {},
        data_scope: {},
        approval_rules: {},
        rate_limits: {},
        type: 'default',
        is_default: true,
        is_system: true,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  /**
   * List all policies for a tenant
   */
  async list(tenantId: string): Promise<any[]> {
    // Use raw SQL to ensure we get all columns including new ones
    const query = sql<Record<string, unknown>>`
      SELECT * FROM ai_policy WHERE tenant_id = ${tenantId} ORDER BY created_at DESC
    `
    const result = await this.db.executeQuery(query.compile(this.db))

    return result.rows.map((row: any) => normalizePolicyRow(row))
  }

  /**
   * Get policy by ID
   */
  async getById(id: string): Promise<any | null> {
    const query = sql<Record<string, unknown>>`SELECT * FROM ai_policy WHERE id = ${id}`
    const result = await this.db.executeQuery(query.compile(this.db))

    if (!result.rows[0]) return null

    return normalizePolicyRow(result.rows[0])
  }

  async getByIdForTenant(id: string, tenantId: string): Promise<any | null> {
    const query = sql<Record<string, unknown>>`
      SELECT * FROM ai_policy WHERE id = ${id} AND tenant_id = ${tenantId}
    `
    const result = await this.db.executeQuery(query.compile(this.db))

    if (!result.rows[0]) return null

    return normalizePolicyRow(result.rows[0])
  }

  /**
   * Create new policy
   */
  async create(input: PolicyInsert): Promise<PolicyTable> {
    const policy = await this.db
      .insertInto('ai_policy')
      .values({
        ...input,
        allowed_tools: sql`${JSON.stringify(input.allowed_tools)}::jsonb`,
        data_scope: sql`${JSON.stringify(input.data_scope)}::jsonb`,
        approval_rules: sql`${JSON.stringify(input.approval_rules)}::jsonb`,
        rate_limits: sql`${JSON.stringify(input.rate_limits)}::jsonb`,
        id: crypto.randomUUID(),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return policy
  }

  /**
   * Update policy
   */
  async update(id: string, tenantId: string, data: PolicyUpdate): Promise<PolicyTable> {
    // Check if policy exists
    const existing = await this.getByIdForTenant(id, tenantId)
    if (!existing) {
      throw new OperationError('Policy not found', 'NOT_FOUND', 404)
    }

    const assignments: RawBuilder<unknown>[] = []
    if (data.name !== undefined) assignments.push(sql`"name" = ${data.name}`)
    if (data.description !== undefined) assignments.push(sql`"description" = ${data.description}`)
    if (data.allowed_tools !== undefined)
      assignments.push(sql`"allowed_tools" = ${JSON.stringify(data.allowed_tools)}::jsonb`)
    if (data.data_scope !== undefined)
      assignments.push(sql`"data_scope" = ${JSON.stringify(data.data_scope)}::jsonb`)
    if (data.approval_rules !== undefined)
      assignments.push(sql`"approval_rules" = ${JSON.stringify(data.approval_rules)}::jsonb`)
    if (data.rate_limits !== undefined)
      assignments.push(sql`"rate_limits" = ${JSON.stringify(data.rate_limits)}::jsonb`)
    assignments.push(sql`"updated_at" = ${new Date()}`)

    const query = sql<Record<string, unknown>>`
      UPDATE ai_policy
      SET ${sql.join(assignments, sql`, `)}
      WHERE "id" = ${id} AND "tenant_id" = ${tenantId}
      RETURNING *
    `
    const result = await this.db.executeQuery(query.compile(this.db))

    if (!result.rows[0]) {
      throw new OperationError('Failed to update policy', 'INTERNAL_ERROR', 500)
    }

    return normalizePolicyRow(result.rows[0]) as PolicyTable
  }

  /**
   * Delete policy
   */
  async delete(id: string, tenantId: string): Promise<void> {
    // Check if policy exists
    const existing = await this.getByIdForTenant(id, tenantId)
    if (!existing) {
      throw new OperationError('Policy not found', 'NOT_FOUND', 404)
    }

    // Prevent deletion of system policies
    if (existing.is_system) {
      throw new OperationError(
        'Cannot delete system policies. System policies are required for the application to function properly.',
        'FORBIDDEN',
        403
      )
    }

    await this.db
      .deleteFrom('ai_policy')
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .execute()
  }
}

// Export singleton instance
export const policyService = new PolicyService()
