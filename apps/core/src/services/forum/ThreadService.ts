/**
 * Thread Service
 *
 * Business logic for forum thread operations
 */

import { getDatabase } from '../../config/database'
import type { ForumThreadTable } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { sql } from 'kysely'

export interface ThreadInsert {
  tenant_id: string
  scope_type: ForumThreadTable['scope_type']
  scope_id?: string | null
  category_id?: string | null
  author_id: string
  author_type: ForumThreadTable['author_type']
  title: string
  content: string
  tags?: string[]
  metadata?: Record<string, any>
}

type ThreadUpdate = Partial<
  Pick<
    ForumThreadTable,
    'title' | 'content' | 'tags' | 'is_pinned' | 'is_locked' | 'status' | 'category_id' | 'metadata'
  >
>

export interface ThreadListParams {
  tenantId: string
  scopeType?: 'global' | 'project' | 'company' | 'contact' | 'task'
  scopeId?: string | null
  categoryId?: string
  authorId?: string
  search?: string
  status?: 'active' | 'archived' | 'deleted'
  page?: number
  limit?: number
  sortBy?: 'created_at' | 'last_activity_at' | 'reply_count' | 'like_count'
  sortOrder?: 'asc' | 'desc'
}

export interface PaginatedThreads {
  threads: ForumThreadTable[]
  total: number
  page: number
  limit: number
  totalPages: number
}

export class ThreadService {
  private db = getDatabase()

  /**
   * List threads with pagination, filtering, and sorting
   */
  async list(params: ThreadListParams): Promise<PaginatedThreads> {
    const {
      tenantId,
      scopeType,
      scopeId,
      categoryId,
      authorId,
      search,
      status = 'active',
      page = 1,
      limit = 20,
      sortBy = 'last_activity_at',
      sortOrder = 'desc',
    } = params

    // Build the base query
    let query = this.db.selectFrom('forum_thread').selectAll()

    // Always filter by tenant
    query = query.where('tenant_id', '=', tenantId)

    // Filter by scope
    if (scopeType) {
      query = query.where('scope_type', '=', scopeType)
      if (scopeType !== 'global' && scopeId) {
        query = query.where('scope_id', '=', scopeId)
      } else if (scopeType === 'global') {
        query = query.where('scope_id', 'is', null)
      }
    }

    // Filter by category
    if (categoryId) {
      query = query.where('category_id', '=', categoryId)
    }

    // Filter by author
    if (authorId) {
      query = query.where('author_id', '=', authorId)
    }

    // Filter by status
    if (status) {
      query = query.where('status', '=', status)
    }

    // Search in title and content
    if (search) {
      query = query.where((eb) =>
        eb.or([
          eb('forum_thread.title', 'ilike', `%${search}%`),
          eb('forum_thread.content', 'ilike', `%${search}%`),
        ])
      )
    }

    // Get total count before pagination
    const countQuery = query.clearSelect().select(sql<number>`count(*)`.as('count'))
    const countResult = await countQuery.executeTakeFirst()
    const total = Number(countResult?.count || 0)

    // Apply sorting
    const sortColumn =
      sortBy === 'last_activity_at'
        ? 'last_activity_at'
        : sortBy === 'reply_count'
          ? 'reply_count'
          : sortBy === 'like_count'
            ? 'like_count'
            : 'created_at'
    query = query.orderBy(sortColumn, sortOrder)

    // Pinned threads always come first
    query = query.orderBy('is_pinned', 'desc')

    // Apply pagination
    const offset = (page - 1) * limit
    query = query.limit(limit).offset(offset)

    const threads = await query.execute()

    return {
      threads,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    }
  }

  /**
   * Get thread by ID
   */
  async getById(id: string): Promise<ForumThreadTable | null> {
    const thread = await this.db
      .selectFrom('forum_thread')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()

    return thread || null
  }

  /**
   * Get thread by ID with tenant check
   */
  async getByIdAndTenant(id: string, tenantId: string): Promise<ForumThreadTable | null> {
    const thread = await this.db
      .selectFrom('forum_thread')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    return thread || null
  }

  /**
   * Create a new thread
   */
  async create(data: ThreadInsert): Promise<ForumThreadTable> {
    const scopeId = data.scope_id ?? null
    // Validate global scope
    if (data.scope_type === 'global' && scopeId !== null) {
      throw new OperationError('Global threads cannot have a scope_id', 'INVALID_SCOPE', 400)
    }

    // Validate scoped thread has scope_id
    if (data.scope_type !== 'global' && !scopeId) {
      throw new OperationError('Scoped threads must have a scope_id', 'INVALID_SCOPE', 400)
    }

    const thread = await this.db
      .insertInto('forum_thread')
      .values({
        ...data,
        id: crypto.randomUUID(),
        scope_id: scopeId,
        category_id: data.category_id ?? null,
        view_count: 0,
        reply_count: 0,
        like_count: 0,
        is_pinned: false,
        is_locked: false,
        status: 'active',
        metadata: data.metadata || {},
        tags: data.tags || [],
        created_at: new Date(),
        updated_at: new Date(),
        last_activity_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return thread
  }

  /**
   * Update thread
   */
  async update(id: string, data: ThreadUpdate): Promise<ForumThreadTable> {
    // Check if thread exists
    const existing = await this.getById(id)
    if (!existing) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    const thread = await this.db
      .updateTable('forum_thread')
      .set({
        ...data,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()

    return thread
  }

  /**
   * Delete thread (hard delete)
   */
  async delete(id: string): Promise<void> {
    // Check if thread exists
    const existing = await this.getById(id)
    if (!existing) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    await this.db.deleteFrom('forum_thread').where('id', '=', id).execute()
  }

  /**
   * Soft delete thread (set status to deleted)
   */
  async softDelete(id: string): Promise<ForumThreadTable> {
    return this.update(id, { status: 'deleted' })
  }

  /**
   * Increment view count
   */
  async incrementViewCount(id: string): Promise<void> {
    await this.db
      .updateTable('forum_thread')
      .set({
        view_count: sql`view_count + 1`,
      })
      .where('id', '=', id)
      .execute()
  }

  /**
   * Increment like count
   */
  async incrementLikeCount(id: string): Promise<void> {
    await this.db
      .updateTable('forum_thread')
      .set({
        like_count: sql`like_count + 1`,
      })
      .where('id', '=', id)
      .execute()
  }

  /**
   * Decrement like count
   */
  async decrementLikeCount(id: string): Promise<void> {
    await this.db
      .updateTable('forum_thread')
      .set({
        like_count: sql`GREATEST(like_count - 1, 0)`,
      })
      .where('id', '=', id)
      .execute()
  }

  /**
   * Toggle pinned status
   */
  async togglePinned(id: string): Promise<ForumThreadTable> {
    const thread = await this.getById(id)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    return this.update(id, { is_pinned: !thread.is_pinned })
  }

  /**
   * Toggle locked status
   */
  async toggleLocked(id: string): Promise<ForumThreadTable> {
    const thread = await this.getById(id)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    return this.update(id, { is_locked: !thread.is_locked })
  }

  /**
   * Get threads by entity scope
   * Convenience method for entity pages
   */
  async getByScope(
    tenantId: string,
    scopeType: 'project' | 'company' | 'contact' | 'task',
    scopeId: string,
    params?: Omit<ThreadListParams, 'tenantId' | 'scopeType' | 'scopeId'>
  ): Promise<PaginatedThreads> {
    return this.list({
      tenantId,
      scopeType,
      scopeId,
      ...params,
    })
  }

  /**
   * Get global threads
   */
  async getGlobalThreads(
    tenantId: string,
    params?: Omit<ThreadListParams, 'tenantId' | 'scopeType' | 'scopeId'>
  ): Promise<PaginatedThreads> {
    return this.list({
      tenantId,
      scopeType: 'global',
      scopeId: null,
      ...params,
    })
  }

  /**
   * Get threads by author
   */
  async getByAuthor(
    tenantId: string,
    authorId: string,
    params?: Omit<ThreadListParams, 'tenantId' | 'authorId'>
  ): Promise<PaginatedThreads> {
    return this.list({
      tenantId,
      authorId,
      ...params,
    })
  }
}

export const threadService = new ThreadService()
