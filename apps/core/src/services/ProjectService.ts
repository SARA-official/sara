/**
 * Project Service
 *
 * Business logic for project CRUD operations
 */

import { getDatabase } from '../config/database'
import type { ProjectTable } from '../config/database'
import { sql } from 'kysely'
import { ConflictError, OperationError } from '../utils/errors'
import { auditLogService } from './logging/AuditLogService'
import { telemetryService } from './logging/TelemetryService'
import { resolveMutationContext } from './logging/types'
import type { RequestActorContext } from './logging/types'
import { assertHatBelongsToTenant, getOrCreateUnassignedHatId } from './hat-context'

type ProjectInsert = Omit<ProjectTable, 'id' | 'created_at' | 'updated_at' | 'hat_id'> & {
  hat_id?: string | null
}
type ProjectUpdate = Partial<
  Pick<
    ProjectTable,
    | 'name'
    | 'description'
    | 'status'
    | 'hat_id'
    | 'start_date'
    | 'target_end_date'
    | 'actual_end_date'
    | 'deleted_at'
  >
>

export type ProjectReadStatus = 'active' | 'paused' | 'completed' | 'cancelled'

export interface ProjectWorkPageQuery {
  page: number
  page_size: number
  status?: ProjectReadStatus
}

export interface ProjectWorkPage {
  items: Array<{
    id: string
    name: string
    company: { id: string; label: string } | null
    status: ProjectReadStatus
    created_at: Date
    updated_at: Date
  }>
  page_info: {
    page: number
    page_size: number
    total: number
    has_next_page: boolean
  }
}

export class ProjectService {
  private db = getDatabase()

  /**
   * List all projects (excluding soft-deleted)
   */
  async list(tenantId: string): Promise<ProjectTable[]> {
    return this.db
      .selectFrom('project')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`not exists (
        select 1 from initiative i where i.tenant_id = project.tenant_id
          and i.id = project.id and not i.is_active
      )`)
      .orderBy('created_at', 'desc')
      .execute()
  }

  /** Read the persisted Project facts needed by Work without the initiative compatibility shape. */
  async listWorkPage(tenantId: string, query: ProjectWorkPageQuery): Promise<ProjectWorkPage> {
    const offset = (query.page - 1) * query.page_size
    let countQuery = this.db
      .selectFrom('project')
      .select((expression) => expression.fn.countAll<number>().as('total'))
      .where('project.tenant_id', '=', tenantId)
    let rowsQuery = this.db
      .selectFrom('project')
      .leftJoin('company', (join) =>
        join
          .onRef('company.id', '=', 'project.company_id')
          .onRef('company.tenant_id', '=', 'project.tenant_id')
          .on(sql<boolean>`company.deleted_at is null`)
      )
      .select([
        'project.id',
        'project.name',
        'project.company_id',
        'company.name as company_name',
        'project.status',
        'project.created_at',
        'project.updated_at',
      ])
      .where('project.tenant_id', '=', tenantId)

    if (query.status) {
      countQuery = countQuery.where('project.status', '=', query.status)
      rowsQuery = rowsQuery.where('project.status', '=', query.status)
    }

    const [count, rows] = await Promise.all([
      countQuery.executeTakeFirstOrThrow(),
      rowsQuery
        .orderBy('project.created_at', 'desc')
        .orderBy('project.id', 'desc')
        .limit(query.page_size)
        .offset(offset)
        .execute(),
    ])
    const total = Number(count.total)

    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        company:
          row.company_id && row.company_name
            ? { id: row.company_id, label: row.company_name }
            : null,
        status: row.status as ProjectReadStatus,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })),
      page_info: {
        page: query.page,
        page_size: query.page_size,
        total,
        has_next_page: offset + rows.length < total,
      },
    }
  }

  /**
   * Get project by ID
   */
  async getById(id: string): Promise<ProjectTable | null> {
    const project = await this.db
      .selectFrom('project')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()

    return project || null
  }

  async getByIdForTenant(id: string, tenantId: string): Promise<ProjectTable | null> {
    const project = await this.db
      .selectFrom('project')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    return project || null
  }

  /**
   * Create a new project
   */
  async create(data: ProjectInsert, actorContext?: RequestActorContext): Promise<ProjectTable> {
    const context = resolveMutationContext(data.tenant_id, actorContext)

    return this.db.transaction().execute(async (trx) => {
      const resolvedHatId = data.hat_id
        ? data.hat_id
        : await getOrCreateUnassignedHatId(trx, data.tenant_id)

      await assertHatBelongsToTenant(trx, resolvedHatId, data.tenant_id)

      const project = await trx
        .insertInto('project')
        .values({
          ...data,
          hat_id: resolvedHatId,
          id: crypto.randomUUID(),
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      await auditLogService.logMutation(trx, context, {
        action: 'create',
        entityType: 'project',
        entityId: project.id,
        revisions: [
          {
            tableName: 'project',
            recordPk: project.id,
            op: 'I',
            after: project as unknown as Record<string, unknown>,
          },
        ],
      })

      return project as ProjectTable
    })
  }

  /**
   * Update project
   */
  async update(
    id: string,
    data: ProjectUpdate,
    actorContext?: RequestActorContext
  ): Promise<ProjectTable> {
    return this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('project')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst()

      if (!existing) {
        throw new OperationError('Project not found', 'NOT_FOUND', 404)
      }

      const context = resolveMutationContext(existing.tenant_id, actorContext)
      if (data.hat_id) {
        await assertHatBelongsToTenant(trx, data.hat_id, existing.tenant_id)
      }

      const project = await trx
        .updateTable('project')
        .set({
          ...data,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('updated_at', '=', existing.updated_at)
        .returningAll()
        .executeTakeFirst()

      if (!project) {
        await telemetryService.logConflict(context, 'project', id)
        throw new ConflictError(
          'Project was modified by another request. Please refresh and retry.'
        )
      }

      await auditLogService.logMutation(trx, context, {
        action: 'update',
        entityType: 'project',
        entityId: project.id,
        revisions: [
          {
            tableName: 'project',
            recordPk: project.id,
            op: 'U',
            before: existing as unknown as Record<string, unknown>,
            after: project as unknown as Record<string, unknown>,
          },
        ],
      })

      return project as ProjectTable
    })
  }

  /**
   * Soft delete project
   */
  async delete(id: string, actorContext?: RequestActorContext): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('project')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst()

      if (!existing) {
        throw new OperationError('Project not found', 'NOT_FOUND', 404)
      }

      const context = resolveMutationContext(existing.tenant_id, actorContext)
      const deleted = await trx
        .updateTable('project')
        .set({
          deleted_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('updated_at', '=', existing.updated_at)
        .returningAll()
        .executeTakeFirst()

      if (!deleted) {
        await telemetryService.logConflict(context, 'project', id)
        throw new ConflictError(
          'Project was modified by another request. Please refresh and retry.'
        )
      }

      await auditLogService.logMutation(trx, context, {
        action: 'soft_delete',
        entityType: 'project',
        entityId: deleted.id,
        revisions: [
          {
            tableName: 'project',
            recordPk: deleted.id,
            op: 'U',
            before: existing as unknown as Record<string, unknown>,
            after: deleted as unknown as Record<string, unknown>,
          },
        ],
      })
    })
  }

  /**
   * Get projects by status
   */
  async getByStatus(status: string, tenantId: string): Promise<ProjectTable[]> {
    return this.db
      .selectFrom('project')
      .selectAll()
      .where('status', '=', status)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .execute()
  }
}

// Export singleton instance
export const projectService = new ProjectService()
