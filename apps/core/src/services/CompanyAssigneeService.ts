import { randomUUID } from 'node:crypto'
import type { Kysely, Transaction } from 'kysely'
import { sql } from 'kysely'

import { getDatabase, type CompanyAssigneeTable, type Database } from '../config/database'
import { NotFoundError, OperationError } from '../utils/errors'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from './logging/types'

export type CompanyAssigneeKind = 'user' | 'agent'
export type CompanyAssigneeStatus = 'active' | 'inactive' | 'disabled' | 'archived'

export interface CompanyAssigneeIdentity {
  kind: CompanyAssigneeKind
  id: string
  display_name: string | null
  avatar_url: string | null
  status: CompanyAssigneeStatus
}

export interface CompanyAssignmentCreator {
  kind: CompanyAssigneeKind
  id: string
  display_name: string | null
}

export interface CompanyAssignment {
  id: string
  company_id: string
  assignee: CompanyAssigneeIdentity
  role: string | null
  is_primary: boolean
  takes_new_tasks: boolean
  created_by: CompanyAssignmentCreator | null
  created_at: string
}

export interface CompanyAssignmentPage {
  items: CompanyAssignment[]
  total: number
}

export interface CompanyAssignmentTarget {
  kind: CompanyAssigneeKind
  id: string
}

interface AssignmentReadRow {
  id: string
  company_id: string
  assignee_kind: CompanyAssigneeKind
  assignee_id: string
  assignee_display_name: string | null
  assignee_avatar_url: string | null
  assignee_status: CompanyAssigneeStatus
  role: string | null
  is_primary: boolean
  takes_new_tasks: boolean
  creator_kind: CompanyAssigneeKind | null
  creator_id: string | null
  creator_display_name: string | null
  created_at: Date
}

type CompanyAssignmentExecutor = Kysely<Database> | Transaction<Database>

function normalizeRole(role: string | null | undefined): string | null | undefined {
  if (role === undefined) return undefined
  const normalized = role?.trim() ?? ''
  return normalized || null
}

function toAssignment(row: AssignmentReadRow): CompanyAssignment {
  return {
    id: row.id,
    company_id: row.company_id,
    assignee: {
      kind: row.assignee_kind,
      id: row.assignee_id,
      display_name: row.assignee_display_name,
      avatar_url: row.assignee_avatar_url,
      status: row.assignee_status,
    },
    role: row.role,
    is_primary: row.is_primary,
    // Expose the stored value exactly. This slice never sets it true and performs no routing.
    takes_new_tasks: row.takes_new_tasks,
    created_by:
      row.creator_kind && row.creator_id
        ? {
            kind: row.creator_kind,
            id: row.creator_id,
            display_name: row.creator_display_name,
          }
        : null,
    created_at: row.created_at.toISOString(),
  }
}

function targetPredicate(target: CompanyAssignmentTarget) {
  return target.kind === 'user'
    ? sql`ca.assignee_user_profile_id = ${target.id}::uuid`
    : sql`ca.assigned_agent_id = ${target.id}::uuid`
}

export class CompanyAssigneeService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async readRows(
    executor: CompanyAssignmentExecutor,
    tenantId: string,
    companyId: string,
    assignmentId?: string
  ): Promise<AssignmentReadRow[]> {
    const result = await sql<AssignmentReadRow>`
      select
        ca.id,
        ca.company_id,
        case when ca.assignee_user_profile_id is not null then 'user' else 'agent' end as assignee_kind,
        coalesce(ca.assignee_user_profile_id, ca.assigned_agent_id) as assignee_id,
        case
          when ca.assignee_user_profile_id is not null
            then coalesce(assigned_user.display_name, assigned_user.full_name, assigned_user.email)
          else coalesce(assigned_agent.display_name, assigned_agent.name, assigned_agent.role_name)
        end as assignee_display_name,
        case
          when ca.assignee_user_profile_id is not null then assigned_user.avatar_url
          else assigned_agent.avatar_url
        end as assignee_avatar_url,
        case
          when ca.assignee_user_profile_id is not null
            then case when assigned_user.is_active then 'active' else 'inactive' end
          else assigned_agent.status
        end as assignee_status,
        ca.role,
        ca.is_primary,
        ca.takes_new_tasks,
        case
          when ca.created_by_user_profile_id is not null then 'user'
          when ca.created_by_agent_id is not null then 'agent'
          else null
        end as creator_kind,
        coalesce(ca.created_by_user_profile_id, ca.created_by_agent_id) as creator_id,
        case
          when ca.created_by_user_profile_id is not null
            then coalesce(creator_user.display_name, creator_user.full_name, creator_user.email)
          when ca.created_by_agent_id is not null
            then coalesce(creator_agent.display_name, creator_agent.name, creator_agent.role_name)
          else null
        end as creator_display_name,
        ca.created_at
      from public.company_assignee ca
      left join public.user_profiles assigned_user
        on assigned_user.tenant_id = ca.tenant_id
       and assigned_user.id = ca.assignee_user_profile_id
      left join public.agent assigned_agent
        on assigned_agent.tenant_id = ca.tenant_id
       and assigned_agent.id = ca.assigned_agent_id
      left join public.user_profiles creator_user
        on creator_user.tenant_id = ca.tenant_id
       and creator_user.id = ca.created_by_user_profile_id
      left join public.agent creator_agent
        on creator_agent.tenant_id = ca.tenant_id
       and creator_agent.id = ca.created_by_agent_id
      where ca.tenant_id = ${tenantId}::uuid
        and ca.company_id = ${companyId}::uuid
        ${assignmentId ? sql`and ca.id = ${assignmentId}::uuid` : sql``}
      order by ca.is_primary desc, ca.created_at asc, ca.id asc
    `.execute(executor)
    return result.rows
  }

  private async requireActiveCompany(
    executor: CompanyAssignmentExecutor,
    tenantId: string,
    companyId: string,
    forUpdate = false
  ): Promise<void> {
    let query = executor
      .selectFrom('company')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', companyId)
      .where('deleted_at', 'is', null)
    if (forUpdate) query = query.forUpdate()
    if (!(await query.executeTakeFirst())) throw new NotFoundError('Company')
  }

  private async requireActiveTarget(
    executor: CompanyAssignmentExecutor,
    tenantId: string,
    target: CompanyAssignmentTarget
  ): Promise<void> {
    if (target.kind === 'user') {
      const user = await (executor as any)
        .selectFrom('user_profiles')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', target.id)
        .executeTakeFirst()
      if (!user) {
        throw new OperationError(
          'Company assignee user not found',
          'COMPANY_ASSIGNEE_TARGET_NOT_FOUND',
          404
        )
      }
      return
    }
    const agent = await executor
      .selectFrom('agent')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', target.id)
      .where('status', '=', 'active')
      .executeTakeFirst()
    if (!agent) {
      throw new OperationError(
        'Active company assignee agent not found',
        'COMPANY_ASSIGNEE_TARGET_NOT_FOUND',
        404
      )
    }
  }

  private async resolveCreator(
    executor: CompanyAssignmentExecutor,
    tenantId: string,
    actorContext?: RequestActorContext
  ): Promise<Pick<CompanyAssigneeTable, 'created_by_user_profile_id' | 'created_by_agent_id'>> {
    const context = resolveMutationContext(tenantId, actorContext)
    if (context.actorType === 'system') {
      return { created_by_user_profile_id: null, created_by_agent_id: null }
    }
    if (context.actorType === 'user') {
      const profile = await (executor as any)
        .selectFrom('user_profiles')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', context.actorId)
        .executeTakeFirst()
      if (!profile) {
        throw new OperationError(
          'Authenticated company assignment actor not found',
          'COMPANY_ASSIGNEE_ACTOR_NOT_FOUND',
          403
        )
      }
      return { created_by_user_profile_id: profile.id, created_by_agent_id: null }
    }
    const agent = await executor
      .selectFrom('agent')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', context.actorId)
      .executeTakeFirst()
    if (!agent) {
      throw new OperationError(
        'Authenticated company assignment actor not found',
        'COMPANY_ASSIGNEE_ACTOR_NOT_FOUND',
        403
      )
    }
    return { created_by_user_profile_id: null, created_by_agent_id: agent.id }
  }

  async listForCompany(tenantId: string, companyId: string): Promise<CompanyAssignmentPage> {
    return this.db.transaction().execute(async (trx) => {
      // The lock keeps assignment reads from racing a move to Trash.
      await this.requireActiveCompany(trx, tenantId, companyId, true)
      const items = (await this.readRows(trx, tenantId, companyId)).map(toAssignment)
      return { items, total: items.length }
    })
  }

  async assign(
    tenantId: string,
    companyId: string,
    input: {
      assignee: CompanyAssignmentTarget
      role?: string | null
      is_primary?: boolean
    },
    actorContext?: RequestActorContext
  ): Promise<{
    assignment: CompanyAssignment
    created: boolean
    code: 'COMPANY_ASSIGNEE_CREATED' | 'COMPANY_ASSIGNEE_EXISTS'
  }> {
    return this.db.transaction().execute(async (trx) => {
      await this.requireActiveCompany(trx, tenantId, companyId, true)
      const existing = await sql<{ id: string }>`
        select ca.id
        from public.company_assignee ca
        where ca.tenant_id = ${tenantId}::uuid
          and ca.company_id = ${companyId}::uuid
          and ${targetPredicate(input.assignee)}
        for update
      `.execute(trx)
      if (existing.rows[0]) {
        const row = (await this.readRows(trx, tenantId, companyId, existing.rows[0].id))[0]
        if (!row) throw new NotFoundError('Company assignment')
        return {
          assignment: toAssignment(row),
          created: false,
          code: 'COMPANY_ASSIGNEE_EXISTS' as const,
        }
      }

      // Existing assignments remain readable and idempotent after an agent becomes inactive.
      // Only a new relationship must pass the canonical selectable-target check.
      await this.requireActiveTarget(trx, tenantId, input.assignee)

      const creator = await this.resolveCreator(trx, tenantId, actorContext)
      const isPrimary = input.is_primary ?? false
      const revisions: Array<{
        tableName: string
        recordPk: string
        op: 'I' | 'U'
        before?: Record<string, unknown>
        after?: Record<string, unknown>
      }> = []
      if (isPrimary) {
        const formerPrimary = await trx
          .selectFrom('company_assignee')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('company_id', '=', companyId)
          .where('is_primary', '=', true)
          .executeTakeFirst()
        if (formerPrimary) {
          const updated = await trx
            .updateTable('company_assignee')
            .set({ is_primary: false })
            .where('tenant_id', '=', tenantId)
            .where('id', '=', formerPrimary.id)
            .returningAll()
            .executeTakeFirstOrThrow()
          revisions.push({
            tableName: 'company_assignee',
            recordPk: updated.id,
            op: 'U',
            before: formerPrimary as unknown as Record<string, unknown>,
            after: updated as unknown as Record<string, unknown>,
          })
        }
      }

      const inserted = await trx
        .insertInto('company_assignee')
        .values({
          id: randomUUID(),
          tenant_id: tenantId,
          company_id: companyId,
          assignee_user_profile_id: input.assignee.kind === 'user' ? input.assignee.id : null,
          assigned_agent_id: input.assignee.kind === 'agent' ? input.assignee.id : null,
          role: normalizeRole(input.role) ?? null,
          is_primary: isPrimary,
          takes_new_tasks: false,
          ...creator,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      revisions.push({
        tableName: 'company_assignee',
        recordPk: inserted.id,
        op: 'I',
        after: inserted as unknown as Record<string, unknown>,
      })
      await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actorContext), {
        action: 'update',
        entityType: 'company',
        entityId: companyId,
        revisions,
      })
      const row = (await this.readRows(trx, tenantId, companyId, inserted.id))[0]
      if (!row) throw new NotFoundError('Company assignment')
      return {
        assignment: toAssignment(row),
        created: true,
        code: 'COMPANY_ASSIGNEE_CREATED' as const,
      }
    })
  }

  async update(
    tenantId: string,
    companyId: string,
    assignmentId: string,
    input: { role?: string | null; is_primary?: boolean },
    actorContext?: RequestActorContext
  ): Promise<CompanyAssignment> {
    return this.db.transaction().execute(async (trx) => {
      await this.requireActiveCompany(trx, tenantId, companyId, true)
      const before = await trx
        .selectFrom('company_assignee')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('company_id', '=', companyId)
        .where('id', '=', assignmentId)
        .forUpdate()
        .executeTakeFirst()
      if (!before) throw new NotFoundError('Company assignment')

      const nextRole = normalizeRole(input.role)
      const nextPrimary = input.is_primary ?? before.is_primary
      const revisions: Array<{
        tableName: string
        recordPk: string
        op: 'U'
        before: Record<string, unknown>
        after: Record<string, unknown>
      }> = []
      if (nextPrimary && !before.is_primary) {
        const formerPrimary = await trx
          .selectFrom('company_assignee')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('company_id', '=', companyId)
          .where('is_primary', '=', true)
          .where('id', '!=', assignmentId)
          .executeTakeFirst()
        if (formerPrimary) {
          const demoted = await trx
            .updateTable('company_assignee')
            .set({ is_primary: false })
            .where('tenant_id', '=', tenantId)
            .where('id', '=', formerPrimary.id)
            .returningAll()
            .executeTakeFirstOrThrow()
          revisions.push({
            tableName: 'company_assignee',
            recordPk: demoted.id,
            op: 'U',
            before: formerPrimary as unknown as Record<string, unknown>,
            after: demoted as unknown as Record<string, unknown>,
          })
        }
      }

      const updated = await trx
        .updateTable('company_assignee')
        .set({
          ...(nextRole === undefined ? {} : { role: nextRole }),
          is_primary: nextPrimary,
        })
        .where('tenant_id', '=', tenantId)
        .where('company_id', '=', companyId)
        .where('id', '=', assignmentId)
        .returningAll()
        .executeTakeFirstOrThrow()
      if (updated.role !== before.role || updated.is_primary !== before.is_primary) {
        revisions.push({
          tableName: 'company_assignee',
          recordPk: updated.id,
          op: 'U',
          before: before as unknown as Record<string, unknown>,
          after: updated as unknown as Record<string, unknown>,
        })
      }
      if (revisions.length) {
        await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actorContext), {
          action: 'update',
          entityType: 'company',
          entityId: companyId,
          revisions,
        })
      }
      const row = (await this.readRows(trx, tenantId, companyId, assignmentId))[0]
      if (!row) throw new NotFoundError('Company assignment')
      return toAssignment(row)
    })
  }

  async remove(
    tenantId: string,
    companyId: string,
    assignmentId: string,
    actorContext?: RequestActorContext
  ): Promise<{ removed: boolean }> {
    return this.db.transaction().execute(async (trx) => {
      await this.requireActiveCompany(trx, tenantId, companyId, true)
      const removed = await trx
        .deleteFrom('company_assignee')
        .where('tenant_id', '=', tenantId)
        .where('company_id', '=', companyId)
        .where('id', '=', assignmentId)
        .returningAll()
        .executeTakeFirst()
      if (!removed) return { removed: false }
      await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actorContext), {
        action: 'update',
        entityType: 'company',
        entityId: companyId,
        revisions: [
          {
            tableName: 'company_assignee',
            recordPk: removed.id,
            op: 'D',
            before: removed as unknown as Record<string, unknown>,
          },
        ],
      })
      return { removed: true }
    })
  }
}

export const companyAssigneeService = new CompanyAssigneeService()
