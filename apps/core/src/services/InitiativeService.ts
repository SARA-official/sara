import { sql, type Transaction } from 'kysely'

import { getDatabase } from '../config/database'
import type { Database, InitiativeTable } from '../config/database'
import { ConflictError, OperationError } from '../utils/errors'
import { auditLogService } from './logging/AuditLogService'
import { telemetryService } from './logging/TelemetryService'
import { resolveMutationContext } from './logging/types'
import type { RequestActorContext } from './logging/types'
import { assertHatBelongsToTenant } from './hat-context'
import { getKnowledgeJobService } from './KnowledgeJobService'
import { preparedObjectRegistrationService } from './prepared-metadata'
import { assertOwnsProject } from './work/ownerDecides'

type InitiativeStatus = InitiativeTable['status']

type InitiativeInsert = Omit<
  InitiativeTable,
  'is_active' | 'id' | 'created_at' | 'updated_at' | 'archived_at' | 'mission_success_criteria'
> & {
  archived_at?: Date | null
  mission_success_criteria?: InitiativeTable['mission_success_criteria']
}

type InitiativeUpdate = Partial<
  Pick<
    InitiativeTable,
    | 'name'
    | 'code'
    | 'definition'
    | 'status'
    | 'type'
    | 'owner_person_id'
    | 'lead_agent_id'
    | 'strategic_theme_id'
    | 'start_date'
    | 'target_date'
    | 'estimated_weeks'
    | 'notes'
    | 'budget_planned'
    | 'resource_alloc_pct'
    | 'kpi_snapshot_json'
    | 'end_date'
    | 'budget_external'
    | 'budget_internal'
    | 'budget_tokens'
    | 'kpi_json'
    | 'risk_level'
    | 'priority'
  >
> & {
  hat_id?: string
}

const ALLOWED_STATUS_TRANSITIONS: Record<InitiativeStatus, InitiativeStatus[]> = {
  active: ['paused', 'completed'],
  paused: ['active'],
  completed: ['archived'],
  archived: ['active'],
}

function assertValidStatusTransition(from: InitiativeStatus, to: InitiativeStatus): void {
  if (from === to) {
    return
  }
  const allowed = ALLOWED_STATUS_TRANSITIONS[from] || []
  if (!allowed.includes(to)) {
    throw new OperationError(
      `Invalid initiative status transition: ${from} -> ${to}`,
      'VALIDATION_ERROR',
      400
    )
  }
}

export class InitiativeService {
  private db = getDatabase()

  async list(params: {
    tenantId: string
    hatId?: string
    status?: InitiativeStatus
    ownerContactId?: string
    strategicThemeId?: string
    limit?: number
    offset?: number
    tagId?: string
  }): Promise<InitiativeTable[]> {
    let query = this.db
      .selectFrom('initiative')
      .selectAll()
      .select([
        sql<string | null>`initiative.start_date::text`.as('start_date'),
        sql<string | null>`initiative.target_date::text`.as('target_date'),
      ])
      .where('tenant_id', '=', params.tenantId)
      .where('is_active', '=', true)

    if (params.hatId) {
      query = query.where('hat_id', '=', params.hatId)
    }

    if (params.status) {
      query = query.where('status', '=', params.status)
    } else {
      query = query.where('archived_at', 'is', null)
    }

    if (params.ownerContactId) {
      query = query.where('owner_person_id', '=', params.ownerContactId)
    }

    if (params.strategicThemeId) {
      query = query.where('strategic_theme_id', '=', params.strategicThemeId)
    }

    if (params.tagId) {
      query = query.where(
        'id',
        'in',
        this.db
          .selectFrom('initiative_tag')
          .select('initiative_id')
          .where('tag_id', '=', params.tagId)
      )
    }

    return query
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'asc')
      .offset(params.offset ?? 0)
      .limit(params.limit ?? 50)
      .execute()
  }

  async getByIdForTenant(id: string, tenantId: string): Promise<InitiativeTable | null> {
    const initiative = await this.db
      .selectFrom('initiative')
      .selectAll()
      .select([
        sql<string | null>`initiative.start_date::text`.as('start_date'),
        sql<string | null>`initiative.target_date::text`.as('target_date'),
      ])
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    return initiative || null
  }

  async create(
    data: InitiativeInsert,
    actorContext?: RequestActorContext,
    internalTransaction?: Transaction<Database>
  ): Promise<InitiativeTable> {
    const context = resolveMutationContext(data.tenant_id, actorContext)
    const insert = async (trx: Transaction<Database>) => {
      await assertHatBelongsToTenant(trx, data.hat_id, data.tenant_id)

      const initiative = await trx
        .insertInto('initiative')
        .values({
          ...data,
          ...(internalTransaction ? { is_active: false } : {}),
          id: crypto.randomUUID(),
          created_at: new Date(),
          updated_at: new Date(),
          target_date: data.target_date ?? data.end_date ?? null,
          archived_at: data.status === 'archived' ? new Date() : null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      await auditLogService.logMutation(trx, context, {
        action: 'create',
        entityType: 'initiative',
        entityId: initiative.id,
        revisions: [
          {
            tableName: 'initiative',
            recordPk: initiative.id,
            op: 'I',
            after: initiative as unknown as Record<string, unknown>,
          },
        ],
      })

      return initiative as InitiativeTable
    }
    if (internalTransaction) return insert(internalTransaction)
    const initiative = await this.db.transaction().execute(insert)
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: initiative.tenant_id,
        entityType: 'initiative',
        entityId: initiative.id,
        source: 'initiative_service.create',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue initiative create refresh', error)
      )
    void preparedObjectRegistrationService.registerInitiativeById(
      initiative.tenant_id,
      initiative.id
    )
    return initiative
  }

  async update(
    id: string,
    data: InitiativeUpdate,
    actorContext?: RequestActorContext
  ): Promise<InitiativeTable> {
    const initiative = await this.db.transaction().execute(async (trx) => {
      const existingWithVersion = await trx
        .selectFrom('initiative')
        .selectAll()
        // A Date keeps milliseconds, the column microseconds. Only the text compares exactly.
        .select(sql<string>`updated_at::text`.as('updated_at_version'))
        .where('id', '=', id)
        .executeTakeFirst()

      if (!existingWithVersion) {
        throw new OperationError('Initiative not found', 'NOT_FOUND', 404)
      }
      const { updated_at_version: existingUpdatedAtVersion, ...existing } = existingWithVersion

      if (actorContext?.tenantId && existing.tenant_id !== actorContext.tenantId) {
        throw new OperationError('Initiative not found', 'NOT_FOUND', 404)
      }

      const context = resolveMutationContext(existing.tenant_id, actorContext)
      if (data.hat_id) {
        await assertHatBelongsToTenant(trx, data.hat_id, existing.tenant_id)
      }

      if (data.status) {
        if (data.status === 'archived') {
          throw new OperationError(
            'Explicit archive confirmation is required.',
            'ARCHIVE_CONFIRMATION_REQUIRED',
            409
          )
        }
        assertValidStatusTransition(existing.status, data.status)
      }
      const renamed = data.name !== undefined && data.name !== existing.name
      const restored = data.status !== undefined && (existing.status === 'archived' || existing.archived_at !== null)
      if (renamed || restored) await assertOwnsProject(trx, existing.tenant_id, id, actorContext)

      const nextStatus = data.status ?? existing.status
      const archivedAt =
        nextStatus === 'archived'
          ? existing.archived_at || new Date()
          : nextStatus === 'active' && existing.status === 'archived'
            ? null
            : existing.archived_at

      const initiative = await trx
        .updateTable('initiative')
        .set({
          ...data,
          target_date:
            data.target_date !== undefined
              ? data.target_date
              : data.end_date !== undefined
                ? data.end_date
                : undefined,
          archived_at: archivedAt,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where(sql<boolean>`updated_at = ${existingUpdatedAtVersion}::timestamptz`)
        .returningAll()
        .executeTakeFirst()

      if (!initiative) {
        await telemetryService.logConflict(context, 'initiative', id)
        throw new ConflictError(
          'Initiative was modified by another request. Please refresh and retry.'
        )
      }

      await auditLogService.logMutation(trx, context, {
        action: 'update',
        entityType: 'initiative',
        entityId: initiative.id,
        revisions: [
          {
            tableName: 'initiative',
            recordPk: initiative.id,
            op: 'U',
            before: existing as unknown as Record<string, unknown>,
            after: initiative as unknown as Record<string, unknown>,
          },
        ],
      })

      return initiative as InitiativeTable
    })
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: initiative.tenant_id,
        entityType: 'initiative',
        entityId: initiative.id,
        source: 'initiative_service.update',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue initiative update refresh', error)
      )
    void preparedObjectRegistrationService.registerInitiativeById(
      initiative.tenant_id,
      initiative.id
    )
    return initiative
  }

  async archiveConfirmed(input: {
    id: string
    tenantId: string
    expectedUpdatedAt: Date
    actorContext: RequestActorContext
  }): Promise<{ initiative: InitiativeTable; mutationCount: 1 }> {
    const context = resolveMutationContext(input.tenantId, input.actorContext)
    const initiative = await this.db.transaction().execute(async (trx) => {
      const existingWithVersion = await trx
        .selectFrom('initiative')
        .selectAll()
        // As in update: the caller knows the milliseconds, only the text holds the microseconds.
        .select(sql<string>`updated_at::text`.as('updated_at_version'))
        .where('id', '=', input.id)
        .where('tenant_id', '=', input.tenantId)
        .executeTakeFirst()

      if (!existingWithVersion) {
        throw new OperationError('Initiative not found', 'NOT_FOUND', 404)
      }
      const { updated_at_version: existingUpdatedAtVersion, ...existing } = existingWithVersion
      await assertOwnsProject(trx, input.tenantId, input.id, input.actorContext)
      if (existing.updated_at.getTime() !== input.expectedUpdatedAt.getTime()) {
        throw new OperationError(
          'Initiative changed after it was loaded. Refresh and retry.',
          'STALE_INITIATIVE',
          409
        )
      }
      if (existing.status === 'archived' || existing.archived_at) {
        throw new OperationError('Initiative is already archived.', 'ARCHIVE_NOT_EXECUTED', 409)
      }

      const updatedAt = new Date(Math.max(Date.now(), input.expectedUpdatedAt.getTime() + 1))
      const archived = await trx
        .updateTable('initiative')
        .set({
          status: 'archived',
          archived_at: updatedAt,
          updated_at: updatedAt,
        })
        .where('id', '=', input.id)
        .where('tenant_id', '=', input.tenantId)
        .where(sql<boolean>`updated_at = ${existingUpdatedAtVersion}::timestamptz`)
        .where('status', 'in', ['active', 'paused', 'completed'])
        .where('archived_at', 'is', null)
        .returningAll()
        .executeTakeFirst()

      if (!archived) {
        throw new OperationError(
          'Initiative changed before the archive completed. Refresh and retry.',
          'STALE_INITIATIVE',
          409
        )
      }

      await auditLogService.logMutation(trx, context, {
        action: 'update',
        entityType: 'initiative',
        entityId: archived.id,
        revisions: [
          {
            tableName: 'initiative',
            recordPk: archived.id,
            op: 'U',
            before: existing as unknown as Record<string, unknown>,
            after: archived as unknown as Record<string, unknown>,
          },
        ],
      })

      return archived as InitiativeTable
    })

    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: initiative.tenant_id,
        entityType: 'initiative',
        entityId: initiative.id,
        source: 'initiative_service.archive_confirmed',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue initiative archive refresh', error)
      )
    void preparedObjectRegistrationService.registerInitiativeById(
      initiative.tenant_id,
      initiative.id
    )

    return { initiative, mutationCount: 1 }
  }

  async restore(id: string, actorContext?: RequestActorContext): Promise<InitiativeTable> {
    return this.update(id, { status: 'active' }, actorContext)
  }

  async complete(id: string, actorContext?: RequestActorContext): Promise<InitiativeTable> {
    return this.update(id, { status: 'completed' }, actorContext)
  }
}

export const initiativeService = new InitiativeService()
