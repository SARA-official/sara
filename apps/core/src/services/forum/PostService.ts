/**
 * Post Service
 *
 * Business logic for forum post operations
 */

import { getDatabase } from '../../config/database'
import type { ForumPostTable, ForumThreadTable } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { sql } from 'kysely'

export interface PostInsert {
  tenant_id: string
  thread_id: string
  parent_id?: string | null
  author_id: string
  author_type: ForumPostTable['author_type']
  content: string
  metadata?: Record<string, any>
}

type PostUpdate = Partial<Pick<ForumPostTable, 'content' | 'is_deleted' | 'metadata'>>

export interface PostListParams {
  threadId: string
  tenantId?: string
  page?: number
  limit?: number
  sortBy?: 'created_at' | 'like_count'
  sortOrder?: 'asc' | 'desc'
}

export interface PaginatedPosts {
  posts: ForumPostTable[]
  total: number
  page: number
  limit: number
  totalPages: number
}

export interface PostWithThread extends ForumPostTable {
  thread: ForumThreadTable
}

export class PostService {
  private db = getDatabase()

  /**
   * List posts in a thread with pagination
   */
  async list(params: PostListParams): Promise<PaginatedPosts> {
    const {
      threadId,
      tenantId,
      page = 1,
      limit = 20,
      sortBy = 'created_at',
      sortOrder = 'asc',
    } = params

    // Build the base query
    let query = this.db.selectFrom('forum_post').selectAll().where('thread_id', '=', threadId)

    // Filter by tenant if provided
    if (tenantId) {
      query = query.where('tenant_id', '=', tenantId)
    }

    // Only show non-deleted posts
    query = query.where('is_deleted', '=', false)

    // Get total count before pagination
    const countQuery = query.clearSelect().select(sql<number>`count(*)`.as('count'))
    const countResult = await countQuery.executeTakeFirst()
    const total = Number(countResult?.count || 0)

    // Apply sorting
    const sortColumn = sortBy === 'like_count' ? 'like_count' : 'created_at'
    query = query.orderBy(sortColumn, sortOrder)

    // Apply pagination
    const offset = (page - 1) * limit
    query = query.limit(limit).offset(offset)

    const posts = await query.execute()

    return {
      posts,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    }
  }

  /**
   * Get post by ID
   */
  async getById(id: string): Promise<ForumPostTable | null> {
    const post = await this.db
      .selectFrom('forum_post')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()

    return post || null
  }

  /**
   * Get post by ID with tenant check
   */
  async getByIdAndTenant(id: string, tenantId: string): Promise<ForumPostTable | null> {
    const post = await this.db
      .selectFrom('forum_post')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    return post || null
  }

  /**
   * Get post by ID with thread info
   */
  async getByIdWithThread(id: string, tenantId: string): Promise<PostWithThread | null> {
    const result = await this.db
      .selectFrom('forum_post')
      .innerJoin('forum_thread', 'forum_thread.id', 'forum_post.thread_id')
      .selectAll('forum_post')
      .select((eb) => [
        eb.ref('forum_thread.id').as('thread_id'),
        eb.ref('forum_thread.tenant_id').as('thread_tenant_id'),
        eb.ref('forum_thread.scope_type').as('thread_scope_type'),
        eb.ref('forum_thread.scope_id').as('thread_scope_id'),
        eb.ref('forum_thread.title').as('thread_title'),
        eb.ref('forum_thread.status').as('thread_status'),
        eb.ref('forum_thread.is_locked').as('thread_is_locked'),
      ])
      .where('forum_post.id', '=', id)
      .where('forum_post.tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!result) {
      return null
    }

    // Get the full thread
    const thread = await this.db
      .selectFrom('forum_thread')
      .selectAll()
      .where('id', '=', result.thread_id as string)
      .executeTakeFirst()

    if (!thread) {
      return null
    }

    // Cast the result to proper types
    const post: ForumPostTable = {
      id: result.id,
      tenant_id: result.tenant_id,
      thread_id: result.thread_id,
      parent_id: result.parent_id,
      author_id: result.author_id,
      author_type: result.author_type,
      content: result.content,
      like_count: result.like_count,
      is_deleted: result.is_deleted,
      metadata: result.metadata,
      created_at: result.created_at,
      updated_at: result.updated_at,
    }

    return {
      ...post,
      thread,
    }
  }

  /**
   * Create a new post (reply to thread)
   */
  async create(data: PostInsert): Promise<ForumPostTable> {
    // Verify thread exists and is not locked
    const thread = await this.db
      .selectFrom('forum_thread')
      .selectAll()
      .where('id', '=', data.thread_id)
      .executeTakeFirst()

    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    if (thread.is_locked) {
      throw new OperationError('Thread is locked', 'THREAD_LOCKED', 403)
    }

    // If parent_id is provided, verify it exists and belongs to the same thread
    if (data.parent_id) {
      const parent = await this.getById(data.parent_id)
      if (!parent || parent.thread_id !== data.thread_id) {
        throw new OperationError('Invalid parent post', 'INVALID_PARENT', 400)
      }
    }

    const post = await this.db
      .insertInto('forum_post')
      .values({
        ...data,
        id: crypto.randomUUID(),
        parent_id: data.parent_id ?? null,
        like_count: 0,
        is_deleted: false,
        metadata: data.metadata || {},
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return post
  }

  /**
   * Update post
   */
  async update(id: string, data: PostUpdate): Promise<ForumPostTable> {
    // Check if post exists
    const existing = await this.getById(id)
    if (!existing) {
      throw new OperationError('Post not found', 'NOT_FOUND', 404)
    }

    // Don't allow updates to deleted posts
    if (existing.is_deleted && data.is_deleted === false) {
      throw new OperationError('Cannot update deleted posts', 'POST_DELETED', 400)
    }

    const post = await this.db
      .updateTable('forum_post')
      .set({
        ...data,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()

    return post
  }

  /**
   * Delete post (hard delete)
   */
  async delete(id: string): Promise<void> {
    // Check if post exists
    const existing = await this.getById(id)
    if (!existing) {
      throw new OperationError('Post not found', 'NOT_FOUND', 404)
    }

    await this.db.deleteFrom('forum_post').where('id', '=', id).execute()
  }

  /**
   * Soft delete post (set is_deleted flag)
   */
  async softDelete(id: string): Promise<ForumPostTable> {
    return this.update(id, { is_deleted: true, content: '[Deleted]' })
  }

  /**
   * Increment like count
   */
  async incrementLikeCount(id: string): Promise<void> {
    await this.db
      .updateTable('forum_post')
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
      .updateTable('forum_post')
      .set({
        like_count: sql`GREATEST(like_count - 1, 0)`,
      })
      .where('id', '=', id)
      .execute()
  }

  /**
   * Get nested replies for a post
   * Returns posts in hierarchical structure
   */
  async getNestedReplies(postId: string, tenantId: string): Promise<ForumPostTable[]> {
    // Get all posts in the same thread
    const allPosts = await this.db
      .selectFrom('forum_post')
      .selectAll()
      .where(
        'thread_id',
        '=',
        this.db.selectFrom('forum_post').select('thread_id').where('id', '=', postId)
      )
      .where('tenant_id', '=', tenantId)
      .where('is_deleted', '=', false)
      .orderBy('created_at', 'asc')
      .execute()

    // Build hierarchy
    const postMap = new Map<string, ForumPostTable & { replies: ForumPostTable[] }>()
    allPosts.forEach((post) => {
      postMap.set(post.id, { ...post, replies: [] })
    })

    const rootPosts: ForumPostTable[] = []

    postMap.forEach((post) => {
      if (post.parent_id && postMap.has(post.parent_id)) {
        const parent = postMap.get(post.parent_id)!
        parent.replies.push(post)
      } else if (post.id === postId) {
        rootPosts.push(post)
      }
    })

    return rootPosts as any
  }

  /**
   * Get top-level posts for a thread (no parent)
   */
  async getTopLevelPosts(threadId: string, tenantId: string): Promise<ForumPostTable[]> {
    return this.db
      .selectFrom('forum_post')
      .selectAll()
      .where('thread_id', '=', threadId)
      .where('tenant_id', '=', tenantId)
      .where('parent_id', 'is', null)
      .where('is_deleted', '=', false)
      .orderBy('created_at', 'asc')
      .execute()
  }

  /**
   * Get replies to a specific post
   */
  async getReplies(parentId: string, tenantId: string): Promise<ForumPostTable[]> {
    return this.db
      .selectFrom('forum_post')
      .selectAll()
      .where('parent_id', '=', parentId)
      .where('tenant_id', '=', tenantId)
      .where('is_deleted', '=', false)
      .orderBy('created_at', 'asc')
      .execute()
  }
}

export const postService = new PostService()
