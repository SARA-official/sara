/**
 * Interaction Service
 *
 * The public API keeps the legacy contact_id/content/timestamp contract while
 * the canonical storage schema uses person_id/subject/timestamp_start.
 */

import { getDatabase } from '../config/database'
import type { InteractionTable } from '../config/database'
import { OperationError } from '../utils/errors'
import {
  assertHatBelongsToTenant,
  getOrCreateUnassignedHatId,
  getProjectHatId,
} from './hat-context'

export interface PublicInteraction {
  id: string
  tenant_id: string
  contact_id: string | null
  project_id: string | null
  hat_id: string
  channel: string
  direction: string
  content: string | null
  metadata: Record<string, unknown>
  timestamp: Date
  created_at: Date
  updated_at: Date
}

export interface CreateInteractionInput {
  tenant_id: string
  contact_id: string | null
  project_id: string | null
  hat_id?: string | null
  channel: string
  direction: string
  content: string | null
  metadata: Record<string, unknown>
  timestamp: Date
}

export type UpdateInteractionInput = Partial<Omit<CreateInteractionInput, 'tenant_id'>>

export function mapInteractionToPublic(row: InteractionTable): PublicInteraction {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    contact_id: row.person_id ?? null,
    project_id: row.project_id ?? null,
    hat_id: row.hat_id,
    channel: row.channel,
    direction: row.direction,
    content: row.subject ?? null,
    metadata:
      row.metadata && typeof row.metadata === 'object'
        ? (row.metadata as Record<string, unknown>)
        : {},
    timestamp: row.timestamp_start ?? row.created_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export class InteractionService {
  private db = getDatabase()

  private async assertContactBelongsToTenant(
    executor: Pick<ReturnType<typeof getDatabase>, 'selectFrom'>,
    contactId: string | null | undefined,
    tenantId: string
  ): Promise<void> {
    if (!contactId) return
    const contact = await executor
      .selectFrom('contact')
      .select('id')
      .where('id', '=', contactId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    if (!contact) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
  }

  async list(filters: {
    tenantId: string
    contactId?: string
    projectId?: string
    hatId?: string
    channel?: string
    limit?: number
    offset?: number
  }): Promise<PublicInteraction[]> {
    let query = this.db
      .selectFrom('interaction')
      .selectAll()
      .where('tenant_id', '=', filters.tenantId)

    if (filters.contactId) query = query.where('person_id', '=', filters.contactId)
    if (filters.projectId) query = query.where('project_id', '=', filters.projectId)
    if (filters.hatId) query = query.where('hat_id', '=', filters.hatId)
    if (filters.channel) query = query.where('channel', '=', filters.channel)

    const rows = await query
      .orderBy('timestamp_start', 'desc')
      .limit(filters.limit ?? 50)
      .offset(filters.offset ?? 0)
      .execute()
    return rows.map(mapInteractionToPublic)
  }

  async getById(id: string, tenantId: string): Promise<PublicInteraction | null> {
    const row = await this.db
      .selectFrom('interaction')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    return row ? mapInteractionToPublic(row) : null
  }

  async create(data: CreateInteractionInput): Promise<PublicInteraction> {
    return this.db.transaction().execute(async (trx) => {
      await this.assertContactBelongsToTenant(trx, data.contact_id, data.tenant_id)

      let hatId: string
      if (data.project_id) {
        const projectHatId = await getProjectHatId(trx, data.project_id, data.tenant_id)
        if (!projectHatId)
          throw new OperationError('Project not found for tenant', 'NOT_FOUND', 404)
        hatId = projectHatId
      } else if (data.hat_id) {
        await assertHatBelongsToTenant(trx, data.hat_id, data.tenant_id)
        hatId = data.hat_id
      } else {
        hatId = await getOrCreateUnassignedHatId(trx, data.tenant_id)
      }

      const row = await trx
        .insertInto('interaction')
        .values({
          id: crypto.randomUUID(),
          tenant_id: data.tenant_id,
          person_id: data.contact_id,
          project_id: data.project_id,
          hat_id: hatId,
          channel: data.channel,
          direction: data.direction,
          subject: data.content,
          metadata: data.metadata,
          timestamp_start: data.timestamp,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      return mapInteractionToPublic(row)
    })
  }

  async update(
    id: string,
    tenantId: string,
    data: UpdateInteractionInput
  ): Promise<PublicInteraction> {
    return this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('interaction')
        .selectAll()
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst()
      if (!existing) throw new OperationError('Interaction not found', 'NOT_FOUND', 404)

      // `null` explicitly clears the contact. `undefined` leaves it unchanged.
      if (data.contact_id !== undefined) {
        await this.assertContactBelongsToTenant(trx, data.contact_id, tenantId)
      }
      let hatId: string | undefined = data.hat_id ?? undefined
      if (data.project_id !== undefined) {
        if (data.project_id) {
          const projectHatId = await getProjectHatId(trx, data.project_id, tenantId)
          if (!projectHatId)
            throw new OperationError('Project not found for tenant', 'NOT_FOUND', 404)
          hatId = projectHatId
        } else if (data.hat_id === undefined) {
          hatId = await getOrCreateUnassignedHatId(trx, tenantId)
        }
      } else if (data.hat_id !== undefined) {
        if (data.hat_id) await assertHatBelongsToTenant(trx, data.hat_id, tenantId)
        else hatId = await getOrCreateUnassignedHatId(trx, tenantId)
      }

      const row = await trx
        .updateTable('interaction')
        .set({
          ...(data.contact_id !== undefined ? { person_id: data.contact_id } : {}),
          ...(data.project_id !== undefined ? { project_id: data.project_id } : {}),
          ...(hatId !== undefined ? { hat_id: hatId } : {}),
          ...(data.channel !== undefined ? { channel: data.channel } : {}),
          ...(data.direction !== undefined ? { direction: data.direction } : {}),
          ...(data.content !== undefined ? { subject: data.content } : {}),
          ...(data.metadata !== undefined ? { metadata: data.metadata } : {}),
          ...(data.timestamp !== undefined ? { timestamp_start: data.timestamp } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .returningAll()
        .executeTakeFirst()
      if (!row) throw new OperationError('Interaction not found', 'NOT_FOUND', 404)
      return mapInteractionToPublic(row)
    })
  }

  async delete(id: string, tenantId: string): Promise<void> {
    const deleted = await this.db
      .deleteFrom('interaction')
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .returning('id')
      .executeTakeFirst()
    if (!deleted) throw new OperationError('Interaction not found', 'NOT_FOUND', 404)
  }

  async getByContact(contactId: string, tenantId: string, limit = 50) {
    return this.list({ tenantId, contactId, limit })
  }

  async getByProject(projectId: string, tenantId: string, limit = 50) {
    return this.list({ tenantId, projectId, limit })
  }
}

export const interactionService = new InteractionService()
