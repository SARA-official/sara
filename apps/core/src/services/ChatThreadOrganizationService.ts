/**
 * Per-reader pin and folder state for chat threads (SPEC §2 window sidebar, lane U2).
 *
 * A conversation that is visible to the whole tenant can still be pinned or filed differently by
 * EACH member, so this state is keyed (tenant_id, user_id, thread_id) in
 * public.chat_thread_reader_state, with per-member folders in public.chat_thread_folder
 * (migration V20261010082913__chat_thread_pins_and_folders.sql). Every query below carries an
 * explicit tenant + member predicate in addition to the tables' RLS policies, the same
 * belt-and-braces shape ChatService.listThreads uses.
 *
 * ABSENT-TABLES TOLERANCE (the chosen probe): until the migration train applies the two tables,
 * every read catches the Postgres "relation does not exist" error (SQLSTATE 42P01) and answers
 * with `supported: false` / empty collections, and every write throws
 * ChatOrganizationUnavailableError (the route maps it to 409). The sidebar therefore renders no
 * PINNED/FOLDERS sections and no error surface on databases that predate the train. The probe is
 * a typed error-code test, not a string match on the message.
 *
 * ACCESS GATES THE DATABASE CANNOT ENFORCE: the composite folder reference keeps a member out of
 * ANOTHER member's folder, but nothing in the schema keeps a reader_state row from naming a thread
 * the reader cannot see, so setReaderState runs the canonical chat thread read check first
 * (ChatThreadNotVisibleError). Folders answer ChatFolderNotOwnedError instead of being silently
 * downgraded to "no folder", because a silent downgrade tells the reader the conversation was
 * filed when it was not.
 *
 * DELETION LIFECYCLE (docs/product/deletion-lifecycle-2026-10-08.md): delete is a soft delete
 * (rule 1), the folder is restorable for CHAT_FOLDER_RESTORE_WINDOW_DAYS (rule 2), reads hide
 * deleted folders (rule 3), and dependents STAY (rule 4) — a deleted folder's placements are
 * hidden by getOrganization rather than cleared, so restoring the folder brings its conversations
 * back. `purge_at` cannot be written: chat_thread_folder has no such column, and nothing is purged
 * inline until the shared purge job exists.
 */

import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { ChatService } from './ChatService'

export const CHAT_ORGANIZATION_UNAVAILABLE = 'chat_organization_unavailable'
export const CHAT_THREAD_NOT_VISIBLE = 'chat_thread_not_visible'
export const CHAT_FOLDER_NOT_OWNED = 'chat_folder_not_owned'
export const CHAT_FOLDER_RESTORE_WINDOW_EXPIRED = 'chat_folder_restore_window_expired'

/**
 * Deletion lifecycle rule 2: a soft-deleted object is restorable for 30 days. Computed from
 * `deleted_at` because the table has no `purge_at` column yet.
 */
export const CHAT_FOLDER_RESTORE_WINDOW_DAYS = 30

export class ChatOrganizationUnavailableError extends Error {
  readonly code = CHAT_ORGANIZATION_UNAVAILABLE

  constructor(message = 'Chat thread organization tables are not applied on this database yet') {
    super(message)
    this.name = 'ChatOrganizationUnavailableError'
  }
}

/**
 * The acting reader may not see this conversation, so no pin or folder state is written for it.
 * Answered as 404, not 403: the canonical read check cannot distinguish "another member's private
 * conversation" from "no such conversation", and the answer must not leak which one it was.
 */
export class ChatThreadNotVisibleError extends Error {
  readonly code = CHAT_THREAD_NOT_VISIBLE

  constructor(message = 'Diese Unterhaltung ist für dich nicht sichtbar.') {
    super(message)
    this.name = 'ChatThreadNotVisibleError'
  }
}

/**
 * The requested folder is not the acting reader's own, or is deleted. Answered as 403 — the same
 * answer the composite foreign key gives when the folder disappears between check and write.
 */
export class ChatFolderNotOwnedError extends Error {
  readonly code = CHAT_FOLDER_NOT_OWNED

  constructor(message = 'Dieser Ordner gehört einer anderen Person.') {
    super(message)
    this.name = 'ChatFolderNotOwnedError'
  }
}

/** The restore window has passed; the folder stays in the trash. Answered as 409. */
export class ChatFolderRestoreWindowExpiredError extends Error {
  readonly code = CHAT_FOLDER_RESTORE_WINDOW_EXPIRED

  constructor(
    message = `Dieser Ordner liegt mehr als ${CHAT_FOLDER_RESTORE_WINDOW_DAYS} Tage im Papierkorb und kann nicht zurückgeholt werden.`
  ) {
    super(message)
    this.name = 'ChatFolderRestoreWindowExpiredError'
  }
}

/** Postgres SQLSTATE 42P01 — undefined_table, i.e. "relation does not exist". */
function isUndefinedTableError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  return code === '42P01'
}

/**
 * The two foreign keys on chat_thread_reader_state that can raise SQLSTATE 23503
 * (foreign_key_violation), named as the migration V20261010082913 created them. They are told
 * apart by `constraint` so a folder race is never reported as a missing conversation or the other
 * way round; a 23503 from any other constraint is left to the caller as the anomaly it is.
 */
const READER_STATE_FOLDER_FKEY = 'chat_thread_reader_state_folder_id_fkey'
const READER_STATE_THREAD_FKEY = 'chat_thread_reader_state_thread_id_fkey'

function isForeignKeyViolation(error: unknown, constraint: string): boolean {
  const candidate = error as { code?: unknown; constraint?: unknown } | null
  return candidate?.code === '23503' && candidate?.constraint === constraint
}

/** Postgres returns timestamptz as a Date; a fake driver or a JSON round-trip gives a string. */
function toDate(value: Date | string | null): Date | null {
  if (value === null) return null
  return value instanceof Date ? value : new Date(value)
}

export interface ChatThreadFolderView {
  id: string
  name: string
  position: number
  deleted_at: string | null
}

export interface ChatThreadOrganizationView {
  supported: boolean
  pins: Array<{ thread_id: string; pinned_at: string }>
  folders: ChatThreadFolderView[]
  placements: Array<{ thread_id: string; folder_id: string }>
  files_from_chats: { folder_id: string; count: number } | null
}

export interface ChatThreadReaderStateView {
  thread_id: string
  pinned_at: string | null
  folder_id: string | null
}

export type ChatThreadListKind = 'audio' | 'document' | 'chat'

export interface ChatThreadListExtras {
  kind: ChatThreadListKind
  running_presentation: boolean
}

const DOCUMENT_MIME_PREFIXES = ['text/'] as const
const DOCUMENT_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
])
const DOCUMENT_EXTENSIONS = ['.pdf', '.doc', '.docx', '.txt', '.md'] as const

/** Audio-presentation job statuses that mean "still running" for the sidebar dot. */
const ACTIVE_PRESENTATION_STATUSES = ['queued', 'transcribing', 'outlining', 'rendering'] as const

function kindFromAttachment(
  mime: string | null,
  filename: string | null
): ChatThreadListKind | null {
  const normalizedMime = (mime ?? '').toLowerCase()
  if (normalizedMime.startsWith('audio/')) return 'audio'
  const normalized_name = (filename ?? '').toLowerCase()
  if (
    DOCUMENT_MIMES.has(normalizedMime) ||
    DOCUMENT_MIME_PREFIXES.some((prefix) => normalizedMime.startsWith(prefix)) ||
    DOCUMENT_EXTENSIONS.some((extension) => normalized_name.endsWith(extension))
  ) {
    return 'document'
  }
  return null
}

export class ChatThreadOrganizationService {
  private readonly injected: Kysely<Database> | null

  /**
   * The database is resolved lazily so the module-level singleton can be imported (and the route
   * plugin registered) before any connection exists, and tests can inject a fake directly.
   */
  constructor(db: Kysely<Database> | null = null) {
    this.injected = db
  }

  private get db(): Kysely<Database> {
    return this.injected ?? getDatabase()
  }

  /**
   * The canonical chat thread read check, bound to the SAME database handle this service uses.
   * Constructed per call instead of taken from the `chatService` singleton because that singleton
   * captures `getDatabase()` at module load — before an injected (test) database exists.
   */
  private threadReads(): ChatService {
    return new ChatService(this.db)
  }

  /**
   * The whole reader-scoped organization state in three reads (folders, reader state, and the
   * DAM "files from chats" folder count). Tolerates the tables being absent. Placements into a
   * folder that is in the trash are hidden here and revive on restore (deletion lifecycle rule 4).
   */
  async getOrganization(tenantId: string, userId: string): Promise<ChatThreadOrganizationView> {
    try {
      const [folders, state, filesFromChats] = await Promise.all([
        this.db
          .selectFrom('chat_thread_folder')
          .select(['id', 'name', 'position', 'deleted_at'])
          .where('tenant_id', '=', tenantId)
          .where('owner_user_id', '=', userId)
          .where('deleted_at', 'is', null)
          .orderBy('position', 'asc')
          .execute(),
        this.db
          .selectFrom('chat_thread_reader_state')
          .select(['thread_id', 'pinned_at', 'folder_id'])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .execute(),
        this.getFilesFromChats(tenantId),
      ])
      // Deletion lifecycle rule 3/4: a placement whose folder is in the trash is HIDDEN, not
      // deleted — the row keeps pointing at the folder so restore brings the conversation back.
      // The active-folder set is the one this method already loaded, so the hiding is a JS filter
      // here rather than a second query or a join.
      const activeFolderIds = new Set(folders.map((folder) => folder.id))
      return {
        supported: true,
        pins: state
          .filter((row) => row.pinned_at !== null)
          .map((row) => ({ thread_id: row.thread_id, pinned_at: String(row.pinned_at) })),
        folders: folders.map((folder) => ({
          id: folder.id,
          name: folder.name,
          position: folder.position,
          deleted_at: folder.deleted_at === null ? null : String(folder.deleted_at),
        })),
        placements: state
          .filter((row) => row.folder_id !== null && activeFolderIds.has(String(row.folder_id)))
          .map((row) => ({ thread_id: row.thread_id, folder_id: String(row.folder_id) })),
        files_from_chats: filesFromChats,
      }
    } catch (error) {
      if (isUndefinedTableError(error)) {
        return { supported: false, pins: [], folders: [], placements: [], files_from_chats: null }
      }
      throw error
    }
  }

  /**
   * The tenant's root DAM folder that AssetService.placeChatUpload puts every chat upload into
   * (literally named `chat-uploads`, apps/core/src/services/AssetService.ts), plus how many
   * assets sit in it. Read-only; null when the tenant has no chat uploads yet, so the sidebar
   * footer never implies a completeness that is not there.
   */
  private async getFilesFromChats(
    tenantId: string
  ): Promise<{ folder_id: string; count: number } | null> {
    try {
      const folder = await this.db
        .selectFrom('asset_folders')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('parent_id', 'is', null)
        .where('deleted_at', 'is', null)
        .where(sql<boolean>`lower(name) = lower(${'chat-uploads'})`)
        .executeTakeFirst()
      if (!folder) return null
      const counted = await this.db
        .selectFrom('asset_folder_map')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('folder_id', '=', folder.id)
        .executeTakeFirst()
      return { folder_id: folder.id, count: Number(counted?.count ?? 0) }
    } catch (error) {
      if (isUndefinedTableError(error)) return null
      throw error
    }
  }

  async createFolder(
    tenantId: string,
    userId: string,
    name: string
  ): Promise<ChatThreadFolderView> {
    const trimmed = name.trim()
    try {
      const next = await this.db
        .selectFrom('chat_thread_folder')
        .select((eb) => eb.fn.coalesce(eb.fn.max<number>('position'), sql<number>`0`).as('top'))
        .where('tenant_id', '=', tenantId)
        .where('owner_user_id', '=', userId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      const position = Number(next?.top ?? 0) + 1
      const created = await this.db
        .insertInto('chat_thread_folder')
        .values({
          tenant_id: tenantId,
          owner_user_id: userId,
          name: trimmed,
          position,
        })
        .returning(['id', 'name', 'position', 'deleted_at'])
        .executeTakeFirstOrThrow()
      return {
        ...created,
        deleted_at: created.deleted_at === null ? null : String(created.deleted_at),
      }
    } catch (error) {
      if (isUndefinedTableError(error)) throw new ChatOrganizationUnavailableError()
      throw error
    }
  }

  async renameFolder(
    tenantId: string,
    userId: string,
    folderId: string,
    name: string
  ): Promise<ChatThreadFolderView | null> {
    return this.updateFolder(tenantId, userId, folderId, { name: name.trim() })
  }

  async setFolderPosition(
    tenantId: string,
    userId: string,
    folderId: string,
    position: number
  ): Promise<ChatThreadFolderView | null> {
    return this.updateFolder(tenantId, userId, folderId, { position })
  }

  private async updateFolder(
    tenantId: string,
    userId: string,
    folderId: string,
    patch: { name?: string; position?: number }
  ): Promise<ChatThreadFolderView | null> {
    try {
      const updated = await this.db
        .updateTable('chat_thread_folder')
        .set({ ...patch, updated_at: new Date() })
        .where('id', '=', folderId)
        .where('tenant_id', '=', tenantId)
        .where('owner_user_id', '=', userId)
        .where('deleted_at', 'is', null)
        .returning(['id', 'name', 'position', 'deleted_at'])
        .executeTakeFirst()
      if (!updated) return null
      return {
        ...updated,
        deleted_at: updated.deleted_at === null ? null : String(updated.deleted_at),
      }
    } catch (error) {
      if (isUndefinedTableError(error)) throw new ChatOrganizationUnavailableError()
      throw error
    }
  }

  /** Assign positions 1..n in the given order; folders outside the caller's own set are ignored. */
  async reorderFolders(
    tenantId: string,
    userId: string,
    orderedIds: readonly string[]
  ): Promise<ChatThreadFolderView[]> {
    try {
      return await this.db.transaction().execute(async (trx) => {
        const views: ChatThreadFolderView[] = []
        for (const [index, folderId] of orderedIds.entries()) {
          const updated = await trx
            .updateTable('chat_thread_folder')
            .set({ position: index + 1, updated_at: new Date() })
            .where('id', '=', folderId)
            .where('tenant_id', '=', tenantId)
            .where('owner_user_id', '=', userId)
            .where('deleted_at', 'is', null)
            .returning(['id', 'name', 'position', 'deleted_at'])
            .executeTakeFirst()
          if (updated) {
            views.push({
              ...updated,
              deleted_at: updated.deleted_at === null ? null : String(updated.deleted_at),
            })
          }
        }
        return views
      })
    } catch (error) {
      if (isUndefinedTableError(error)) throw new ChatOrganizationUnavailableError()
      throw error
    }
  }

  /**
   * Soft delete (deletion lifecycle rule 1): `deleted_at` plus `deleted_by`, and nothing else about
   * the folder or its placements changes. Rule 4 keeps the dependents — the placements are NOT
   * cleared, they are only hidden by getOrganization, so restoring the folder brings its
   * conversations back with it. `purge_at` cannot be written: chat_thread_folder has no such column,
   * and rule 2 forbids purging inline before the shared purge job exists.
   */
  async softDeleteFolder(
    tenantId: string,
    userId: string,
    folderId: string
  ): Promise<{ id: string; deleted_at: string } | null> {
    try {
      const deleted = await this.db
        .updateTable('chat_thread_folder')
        .set({ deleted_at: new Date(), deleted_by: userId, updated_at: new Date() })
        .where('id', '=', folderId)
        .where('tenant_id', '=', tenantId)
        .where('owner_user_id', '=', userId)
        .where('deleted_at', 'is', null)
        .returning(['id', 'deleted_at'])
        .executeTakeFirst()
      if (!deleted) return null
      return { id: deleted.id, deleted_at: String(deleted.deleted_at) }
    } catch (error) {
      if (isUndefinedTableError(error)) throw new ChatOrganizationUnavailableError()
      throw error
    }
  }

  /**
   * Undo of a soft delete — the single restore mechanism (deletion lifecycle rule 7), and the only
   * way a trashed folder's conversations come back, because the placements were never cleared.
   * Rule 2 bounds it: past `deleted_at` + CHAT_FOLDER_RESTORE_WINDOW_DAYS the folder stays in the
   * trash and the caller gets an honest sentence instead of a silent no-op.
   */
  async restoreFolder(
    tenantId: string,
    userId: string,
    folderId: string
  ): Promise<ChatThreadFolderView | null> {
    try {
      const trashed = await this.db
        .selectFrom('chat_thread_folder')
        .select(['id', 'deleted_at'])
        .where('id', '=', folderId)
        .where('tenant_id', '=', tenantId)
        .where('owner_user_id', '=', userId)
        .where('deleted_at', 'is not', null)
        .executeTakeFirst()
      // No trashed folder of this reader: 404, exactly as before the window check existed.
      if (!trashed) return null
      // The `deleted_at is not null` predicate above is not something the column type narrows, so
      // the read is handled as nullable; an unreadable value leaves the window end NaN, and NaN
      // compares false — the folder stays restorable rather than being declared gone on a driver
      // difference.
      const windowEndsAt =
        (toDate(trashed.deleted_at)?.getTime() ?? Number.NaN) +
        CHAT_FOLDER_RESTORE_WINDOW_DAYS * 86_400_000
      if (windowEndsAt <= Date.now()) throw new ChatFolderRestoreWindowExpiredError()
      const restored = await this.db
        .updateTable('chat_thread_folder')
        .set({ deleted_at: null, deleted_by: null, updated_at: new Date() })
        .where('id', '=', folderId)
        .where('tenant_id', '=', tenantId)
        .where('owner_user_id', '=', userId)
        .where('deleted_at', 'is not', null)
        .returning(['id', 'name', 'position', 'deleted_at'])
        .executeTakeFirst()
      if (!restored) return null
      return {
        ...restored,
        deleted_at: restored.deleted_at === null ? null : String(restored.deleted_at),
      }
    } catch (error) {
      if (isUndefinedTableError(error)) throw new ChatOrganizationUnavailableError()
      throw error
    }
  }

  /**
   * Pin toggle and folder placement for ONE reader; upsert on the composite key.
   *
   * Both access gates run BEFORE anything is written, so a forbidden call leaves no row behind:
   *
   * 1. THREAD. `chat_thread_reader_state.thread_id` references `chat_threads.id` with no reader
   *    predicate, so the database alone would accept state for a conversation this reader cannot
   *    see. The canonical read check answers that: ChatService.getThreadById (ChatService.ts:1058 —
   *    same tenant AND (owner_user_id = reader OR visibility = 'tenant')). It is reached through
   *    ChatService rather than restated here, so the visibility rule keeps one owner.
   * 2. FOLDER. `folder_id` is the composite (tenant_id, user_id, folder_id) reference to
   *    chat_thread_folder(tenant_id, owner_user_id, id), which the database enforces; the ownership
   *    read answers ChatFolderNotOwnedError first, and SQLSTATE 23503 from the upsert — the race
   *    where the folder is deleted or transferred between the read and the write — maps to the same
   *    typed error instead of a 500. A folder that is not the reader's own is never silently
   *    downgraded to "no folder"; only an explicit `folder_id: null` moves a conversation out.
   */
  async setReaderState(
    tenantId: string,
    userId: string,
    threadId: string,
    patch: { pinned?: boolean; folder_id?: string | null }
  ): Promise<ChatThreadReaderStateView> {
    try {
      const visible = await this.threadReads().getThreadById(threadId, tenantId, userId)
      if (!visible) throw new ChatThreadNotVisibleError()

      let folderId: string | null | undefined
      if (patch.folder_id !== undefined) {
        folderId = patch.folder_id
        if (folderId !== null) {
          const owned = await this.db
            .selectFrom('chat_thread_folder')
            .select(['id'])
            .where('id', '=', folderId)
            .where('tenant_id', '=', tenantId)
            .where('owner_user_id', '=', userId)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
          if (!owned) throw new ChatFolderNotOwnedError()
        }
      }
      const existing = await this.db
        .selectFrom('chat_thread_reader_state')
        .select(['thread_id', 'pinned_at', 'folder_id'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('thread_id', '=', threadId)
        .executeTakeFirst()
      const pinnedAt =
        patch.pinned === undefined
          ? (existing?.pinned_at ?? null)
          : patch.pinned
            ? (existing?.pinned_at ?? new Date())
            : null
      const nextFolderId = folderId === undefined ? (existing?.folder_id ?? null) : folderId
      const row = await this.db
        .insertInto('chat_thread_reader_state')
        .values({
          tenant_id: tenantId,
          user_id: userId,
          thread_id: threadId,
          pinned_at: pinnedAt,
          folder_id: nextFolderId,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'user_id', 'thread_id']).doUpdateSet({
            pinned_at: pinnedAt,
            folder_id: nextFolderId,
            updated_at: new Date(),
          })
        )
        .returning(['thread_id', 'pinned_at', 'folder_id'])
        .executeTakeFirstOrThrow()
      return {
        thread_id: row.thread_id,
        pinned_at: row.pinned_at === null ? null : String(row.pinned_at),
        folder_id: row.folder_id,
      }
    } catch (error) {
      if (isUndefinedTableError(error)) throw new ChatOrganizationUnavailableError()
      // The race the gates above cannot close: the folder (or the conversation) went away between
      // the check and the upsert. Both answer as the same typed error the check would have, so the
      // reader gets one honest sentence and never a 500.
      if (isForeignKeyViolation(error, READER_STATE_FOLDER_FKEY))
        throw new ChatFolderNotOwnedError()
      if (isForeignKeyViolation(error, READER_STATE_THREAD_FKEY))
        throw new ChatThreadNotVisibleError()
      throw error
    }
  }

  /**
   * Computed list-read fields for the sidebar (no stored column, no migration): the row kind from
   * the FIRST user message's attachments, and whether an audio-presentation job for the
   * conversation is still running. Both are single batched reads over the given thread ids.
   */
  async listThreadListExtras(
    tenantId: string,
    threadIds: readonly string[]
  ): Promise<Map<string, ChatThreadListExtras>> {
    const extras = new Map<string, ChatThreadListExtras>()
    for (const id of threadIds) extras.set(id, { kind: 'chat', running_presentation: false })
    if (threadIds.length === 0) return extras

    const { rows: firstUserMessages } = await sql<{ id: string; thread_id: string }>`
      SELECT first_message.id, page_thread.thread_id
      FROM unnest(${[...extras.keys()]}::uuid[]) AS page_thread(thread_id)
      CROSS JOIN LATERAL (
        SELECT message.id
        FROM chat_messages AS message
        WHERE message.thread_id = page_thread.thread_id AND message.role = 'user'
        ORDER BY message.created_at ASC, message.id ASC
        LIMIT 1
      ) AS first_message
      ORDER BY page_thread.thread_id
    `.execute(this.db)
    const messageIds = firstUserMessages.map((message) => message.id)
    if (messageIds.length > 0) {
      const attachments = await this.db
        .selectFrom('chat_message_attachments')
        .select(['message_id', 'mime_snapshot', 'filename_snapshot'])
        .where('message_id', 'in', messageIds)
        .where('type', '=', 'asset')
        .orderBy('display_order', 'asc')
        .execute()
      const messageIdToThreadId = new Map(firstUserMessages.map((m) => [m.id, m.thread_id]))
      const kindByThread = new Map<string, ChatThreadListKind>()
      for (const attachment of attachments) {
        const threadId = messageIdToThreadId.get(attachment.message_id)
        if (!threadId || kindByThread.has(threadId)) continue
        const kind = kindFromAttachment(attachment.mime_snapshot, attachment.filename_snapshot)
        if (kind) kindByThread.set(threadId, kind)
      }
      for (const [threadId, kind] of kindByThread) {
        const entry = extras.get(threadId)
        if (entry) entry.kind = kind
      }
    }

    const running = await this.db
      .selectFrom('ai_knowledge_job')
      .select(sql<string>`metadata_json->'origin'->>'conversation_id'`.as('conversation_id'))
      .where('tenant_id', '=', tenantId)
      .where('job_type', '=', 'audio_presentation')
      .where('status', 'in', [...ACTIVE_PRESENTATION_STATUSES])
      .where(sql<string>`metadata_json->'origin'->>'conversation_id'`, 'in', [...threadIds])
      .execute()
    for (const row of running) {
      const entry = extras.get(row.conversation_id)
      if (entry) entry.running_presentation = true
    }
    return extras
  }
}

export const chatThreadOrganizationService = new ChatThreadOrganizationService()
