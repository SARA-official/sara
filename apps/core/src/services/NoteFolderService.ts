import { randomUUID } from 'crypto'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { NotFoundError, ValidationError } from '../utils/errors'

/** The tenant folder that holds notes SARA writes when the caller names no folder. */
export const SARA_TEAM_FOLDER_NAME = 'SARA & Team'
const MAX_FOLDER_NAME = 80

export interface NoteFolderView {
  id: string
  name: string
  note_count: number
  created_at: string
}

function normalizeName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, ' ')
  if (!name) throw new ValidationError('Folder name is required')
  if (name.length > MAX_FOLDER_NAME) {
    throw new ValidationError(`Folder name is limited to ${MAX_FOLDER_NAME} characters`)
  }
  return name
}

function newFolder(tenantId: string, createdBy: string, name: string) {
  const now = new Date()
  return {
    id: randomUUID(),
    tenant_id: tenantId,
    parent_id: null,
    name,
    created_by: createdBy,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505'
}

/**
 * Tenant-wide note folders (flat; `parent_id` stays null). Folders are shared by everyone in the
 * tenant, like the notes they hold, so "SARA & Team" can be one folder for SARA and teammates.
 */
export class NoteFolderService {
  constructor(private readonly db: ReturnType<typeof getDatabase> = getDatabase()) {}

  async list(tenantId: string): Promise<NoteFolderView[]> {
    const rows = await this.db
      .selectFrom('note_folder as f')
      .select([
        'f.id',
        'f.name',
        'f.created_at',
        sql<number>`(
          select count(*)::int from notes n
          where n.tenant_id = f.tenant_id and n.note_folder_id = f.id and n.status <> 'deleted'
        )`.as('note_count'),
      ])
      .where('f.tenant_id', '=', tenantId)
      .where('f.deleted_at', 'is', null)
      .where('f.parent_id', 'is', null)
      .orderBy('f.created_at', 'asc')
      .execute()
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      note_count: Number(row.note_count),
      created_at: String(row.created_at),
    }))
  }

  async create(tenantId: string, userId: string, rawName: string): Promise<NoteFolderView> {
    const name = normalizeName(rawName)
    try {
      const row = await this.db
        .insertInto('note_folder')
        .values(newFolder(tenantId, userId, name))
        .returning(['id', 'name', 'created_at'])
        .executeTakeFirstOrThrow()
      return { id: row.id, name: row.name, note_count: 0, created_at: String(row.created_at) }
    } catch (error) {
      if (isUniqueViolation(error)) throw new ValidationError('A folder with this name already exists')
      throw error
    }
  }

  async rename(tenantId: string, folderId: string, rawName: string): Promise<{ id: string; name: string }> {
    const name = normalizeName(rawName)
    try {
      const row = await this.db
        .updateTable('note_folder')
        .set({ name, updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', folderId)
        .where('deleted_at', 'is', null)
        .returning(['id', 'name'])
        .executeTakeFirst()
      if (!row) throw new NotFoundError('Note folder')
      return row
    } catch (error) {
      if (isUniqueViolation(error)) throw new ValidationError('A folder with this name already exists')
      throw error
    }
  }

  /** Soft delete; the folder's notes fall back to "all notes" (their folder link is cleared). */
  async remove(tenantId: string, folderId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('note_folder')
        .set({ deleted_at: new Date(), updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', folderId)
        .where('deleted_at', 'is', null)
        .returning(['id'])
        .executeTakeFirst()
      if (!row) throw new NotFoundError('Note folder')
      await trx
        .updateTable('notes')
        .set({ note_folder_id: null })
        .where('tenant_id', '=', tenantId)
        .where('note_folder_id', '=', folderId)
        .execute()
    })
  }

  /** Find or create the tenant's "SARA & Team" folder; safe under concurrent creates. */
  async ensureSaraTeamFolder(tenantId: string, createdBy: string): Promise<string> {
    const find = () =>
      this.db
        .selectFrom('note_folder')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('parent_id', 'is', null)
        .where('deleted_at', 'is', null)
        .where(sql<boolean>`lower(name) = lower(${SARA_TEAM_FOLDER_NAME})`)
        .executeTakeFirst()
    const existing = await find()
    if (existing) return existing.id
    try {
      const row = await this.db
        .insertInto('note_folder')
        .values(newFolder(tenantId, createdBy, SARA_TEAM_FOLDER_NAME))
        .returning(['id'])
        .executeTakeFirstOrThrow()
      return row.id
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const retry = await find()
      if (!retry) throw error
      return retry.id
    }
  }
}

export const noteFolderService = new NoteFolderService()
