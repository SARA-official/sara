/**
 * Tenant Service
 *
 * Business logic for tenant CRUD operations
 */

import { getDatabase } from '../config/database'
import type { TenantTable } from '../config/database'
import type { Insertable, Selectable, Updateable } from 'kysely'
import { OperationError } from '../utils/errors'
import { policyService } from './PolicyService'

type TenantRow = Selectable<TenantTable>
type TenantInsert = Omit<Insertable<TenantTable>, 'id' | 'created_at' | 'updated_at'>
type TenantUpdate = Pick<Updateable<TenantTable>, 'name' | 'settings'>

export type TenantSummary = Pick<TenantRow, 'id' | 'name' | 'status' | 'created_at' | 'updated_at'>

export function toTenantSummary(tenant: TenantRow): TenantSummary {
  return {
    id: tenant.id,
    name: tenant.name,
    status: tenant.status,
    created_at: tenant.created_at,
    updated_at: tenant.updated_at,
  }
}

export class TenantService {
  private db = getDatabase()

  /**
   * List all tenants
   */
  async list(): Promise<TenantRow[]> {
    return this.db.selectFrom('tenant').selectAll().orderBy('created_at', 'desc').execute()
  }

  async listSummaries(): Promise<TenantSummary[]> {
    return this.db
      .selectFrom('tenant')
      .select(['id', 'name', 'status', 'created_at', 'updated_at'])
      .orderBy('created_at', 'desc')
      .execute()
  }

  /**
   * List tenants available to a user through DB-backed memberships.
   */
  async listForUser(userId: string): Promise<TenantRow[]> {
    const db = this.db as any

    try {
      const rows = await db
        .selectFrom('user_roles as ur')
        .innerJoin('tenant as t', 't.id', 'ur.tenant_id')
        .selectAll('t')
        .where('ur.user_id', '=', userId)
        .orderBy('t.created_at', 'asc')
        .execute()

      if (rows.length > 0) {
        return rows
      }
    } catch (error: any) {
      if (error?.code !== '42P01' && !String(error?.message || '').includes('does not exist')) {
        throw error
      }
    }

    return db
      .selectFrom('user_profiles as up')
      .innerJoin('tenant as t', 't.id', 'up.tenant_id')
      .selectAll('t')
      .where('up.user_id', '=', userId)
      .where('up.tenant_id', 'is not', null)
      .orderBy('t.created_at', 'asc')
      .execute()
  }

  async listSummariesForUser(userId: string): Promise<TenantSummary[]> {
    const db = this.db as any

    try {
      const rows = await db
        .selectFrom('user_roles as ur')
        .innerJoin('tenant as t', 't.id', 'ur.tenant_id')
        .select([
          't.id as id',
          't.name as name',
          't.status as status',
          't.created_at as created_at',
          't.updated_at as updated_at',
        ])
        .where('ur.user_id', '=', userId)
        .orderBy('t.created_at', 'asc')
        .execute()

      if (rows.length > 0) {
        return rows
      }
    } catch (error: any) {
      if (error?.code !== '42P01' && !String(error?.message || '').includes('does not exist')) {
        throw error
      }
    }

    return db
      .selectFrom('user_profiles as up')
      .innerJoin('tenant as t', 't.id', 'up.tenant_id')
      .select([
        't.id as id',
        't.name as name',
        't.status as status',
        't.created_at as created_at',
        't.updated_at as updated_at',
      ])
      .where('up.user_id', '=', userId)
      .where('up.tenant_id', 'is not', null)
      .orderBy('t.created_at', 'asc')
      .execute()
  }

  /**
   * Get tenant by ID
   */
  async getById(id: string): Promise<TenantRow | null> {
    const tenant = await this.db
      .selectFrom('tenant')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()

    return tenant || null
  }

  async getSummaryById(id: string): Promise<TenantSummary | null> {
    const tenant = await this.db
      .selectFrom('tenant')
      .select(['id', 'name', 'status', 'created_at', 'updated_at'])
      .where('id', '=', id)
      .executeTakeFirst()

    return tenant || null
  }

  /**
   * Create a new tenant
   */
  async create(data: TenantInsert): Promise<TenantRow> {
    const tenant = await this.db
      .insertInto('tenant')
      .values({
        ...data,
        id: crypto.randomUUID(),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    await policyService.ensureDefaultPolicy(tenant.id)

    return tenant
  }

  /**
   * Update tenant
   */
  async update(id: string, data: TenantUpdate): Promise<TenantRow> {
    // Check if tenant exists
    const existing = await this.getById(id)
    if (!existing) {
      throw new OperationError('Tenant not found', 'NOT_FOUND', 404)
    }

    const tenant = await this.db
      .updateTable('tenant')
      .set({
        ...data,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()

    return tenant
  }

  /**
   * Delete tenant
   */
  async delete(id: string): Promise<void> {
    // Check if tenant exists
    const existing = await this.getById(id)
    if (!existing) {
      throw new OperationError('Tenant not found', 'NOT_FOUND', 404)
    }

    await this.db.deleteFrom('tenant').where('id', '=', id).execute()
  }
}

// Export singleton instance
export const tenantService = new TenantService()
