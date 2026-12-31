/**
 * Forum Service
 *
 * High-level forum operations that combine thread, post, and reaction services
 */

import { threadService, ThreadListParams, PaginatedThreads } from './ThreadService'
import { postService, PostListParams, PaginatedPosts } from './PostService'
import { reactionService, TargetReactions } from './ReactionService'
import type { ForumThreadTable, ForumPostTable, ForumReactionTable } from '../../config/database'
import { OperationError } from '../../utils/errors'

export interface ForumThreadWithPosts extends ForumThreadTable {
  posts: ForumPostTable[]
  reactions: TargetReactions
}

export interface ForumStats {
  total_threads: number
  total_posts: number
  total_reactions: number
  active_threads: number
  threads_by_scope: {
    global: number
    project: number
    company: number
    contact: number
    task: number
  }
}

export class ForumService {
  /**
   * Get thread with posts and reactions
   */
  async getThreadWithPosts(
    threadId: string,
    tenantId: string,
    page = 1,
    limit = 20
  ): Promise<ForumThreadWithPosts> {
    const thread = await threadService.getByIdAndTenant(threadId, tenantId)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    // Increment view count
    await threadService.incrementViewCount(threadId)

    // Get posts
    const { posts } = await postService.list({
      threadId,
      tenantId,
      page,
      limit,
    })

    // Get reactions for thread
    const reactions = await reactionService.getByTarget('thread', threadId, tenantId)

    return {
      ...thread,
      posts,
      reactions,
    }
  }

  /**
   * Create a new thread
   */
  async createThread(data: {
    tenant_id: string
    scope_type: 'global' | 'project' | 'company' | 'contact' | 'task'
    scope_id?: string | null
    category_id?: string | null
    author_id: string
    author_type: 'user' | 'agent'
    title: string
    content: string
    tags?: string[]
    metadata?: Record<string, any>
  }): Promise<ForumThreadTable> {
    return threadService.create(data)
  }

  /**
   * Reply to a thread
   */
  async replyToThread(data: {
    tenant_id: string
    thread_id: string
    author_id: string
    author_type: 'user' | 'agent'
    content: string
    parent_id?: string | null
    metadata?: Record<string, any>
  }): Promise<ForumPostTable> {
    return postService.create(data)
  }

  /**
   * List threads with full context
   */
  async listThreads(params: ThreadListParams): Promise<PaginatedThreads> {
    return threadService.list(params)
  }

  /**
   * Get threads by entity scope
   */
  async getEntityThreads(
    tenantId: string,
    scopeType: 'project' | 'company' | 'contact' | 'task',
    scopeId: string,
    page = 1,
    limit = 20
  ): Promise<PaginatedThreads> {
    return threadService.getByScope(tenantId, scopeType, scopeId, { page, limit })
  }

  /**
   * Get global threads
   */
  async getGlobalThreads(tenantId: string, page = 1, limit = 20): Promise<PaginatedThreads> {
    return threadService.getGlobalThreads(tenantId, { page, limit })
  }

  /**
   * Toggle reaction on thread or post
   */
  async toggleReaction(data: {
    tenant_id: string
    user_id: string
    target_type: 'thread' | 'post'
    target_id: string
    emoji: string
  }): Promise<ForumReactionTable | null> {
    return reactionService.toggle(data)
  }

  /**
   * Get reactions for a target
   */
  async getReactions(
    target_type: 'thread' | 'post',
    target_id: string,
    tenantId: string
  ): Promise<TargetReactions> {
    return reactionService.getByTarget(target_type, target_id, tenantId)
  }

  /**
   * Update a thread
   */
  async updateThread(
    threadId: string,
    tenantId: string,
    data: {
      title?: string
      content?: string
      tags?: string[]
      is_pinned?: boolean
      is_locked?: boolean
      status?: 'active' | 'archived' | 'deleted'
      metadata?: Record<string, any>
    }
  ): Promise<ForumThreadTable> {
    const thread = await threadService.getByIdAndTenant(threadId, tenantId)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    return threadService.update(threadId, data)
  }

  /**
   * Update a post
   */
  async updatePost(
    postId: string,
    tenantId: string,
    data: {
      content?: string
      metadata?: Record<string, any>
    }
  ): Promise<ForumPostTable> {
    const post = await postService.getByIdAndTenant(postId, tenantId)
    if (!post) {
      throw new OperationError('Post not found', 'NOT_FOUND', 404)
    }

    return postService.update(postId, data)
  }

  /**
   * Delete a thread
   */
  async deleteThread(threadId: string, tenantId: string): Promise<void> {
    const thread = await threadService.getByIdAndTenant(threadId, tenantId)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    await threadService.delete(threadId)
  }

  /**
   * Soft delete a thread
   */
  async softDeleteThread(threadId: string, tenantId: string): Promise<ForumThreadTable> {
    const thread = await threadService.getByIdAndTenant(threadId, tenantId)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    return threadService.softDelete(threadId)
  }

  /**
   * Delete a post
   */
  async deletePost(postId: string, tenantId: string): Promise<void> {
    const post = await postService.getByIdAndTenant(postId, tenantId)
    if (!post) {
      throw new OperationError('Post not found', 'NOT_FOUND', 404)
    }

    await postService.delete(postId)
  }

  /**
   * Soft delete a post
   */
  async softDeletePost(postId: string, tenantId: string): Promise<ForumPostTable> {
    const post = await postService.getByIdAndTenant(postId, tenantId)
    if (!post) {
      throw new OperationError('Post not found', 'NOT_FOUND', 404)
    }

    return postService.softDelete(postId)
  }

  /**
   * Toggle thread pinned status
   */
  async toggleThreadPinned(threadId: string, tenantId: string): Promise<ForumThreadTable> {
    const thread = await threadService.getByIdAndTenant(threadId, tenantId)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    return threadService.togglePinned(threadId)
  }

  /**
   * Toggle thread locked status
   */
  async toggleThreadLocked(threadId: string, tenantId: string): Promise<ForumThreadTable> {
    const thread = await threadService.getByIdAndTenant(threadId, tenantId)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    return threadService.toggleLocked(threadId)
  }

  /**
   * Get forum statistics
   */
  async getStats(tenantId: string): Promise<ForumStats> {
    const db = threadService['db'] // Access private db instance

    // Get total counts
    const [totalThreads, totalPosts, totalReactions, activeThreads] = await Promise.all([
      db
        .selectFrom('forum_thread')
        .select((eb) => eb.fn.count('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
      db
        .selectFrom('forum_post')
        .select((eb) => eb.fn.count('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
      db
        .selectFrom('forum_reaction')
        .select((eb) => eb.fn.count('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
      db
        .selectFrom('forum_thread')
        .select((eb) => eb.fn.count('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .executeTakeFirst(),
    ])

    // Get threads by scope
    const scopeCounts = await db
      .selectFrom('forum_thread')
      .select('scope_type')
      .select((eb) => eb.fn.count('id').as('count'))
      .where('tenant_id', '=', tenantId)
      .groupBy('scope_type')
      .execute()

    const threadsByScope = {
      global: 0,
      project: 0,
      company: 0,
      contact: 0,
      task: 0,
    }

    scopeCounts.forEach((row: any) => {
      if (row.scope_type in threadsByScope) {
        threadsByScope[row.scope_type as keyof typeof threadsByScope] = Number(row.count)
      }
    })

    return {
      total_threads: Number(totalThreads?.count || 0),
      total_posts: Number(totalPosts?.count || 0),
      total_reactions: Number(totalReactions?.count || 0),
      active_threads: Number(activeThreads?.count || 0),
      threads_by_scope: threadsByScope,
    }
  }

  /**
   * Search threads
   */
  async searchThreads(
    tenantId: string,
    query: string,
    page = 1,
    limit = 20
  ): Promise<PaginatedThreads> {
    return threadService.list({
      tenantId,
      search: query,
      page,
      limit,
      sortBy: 'created_at',
      sortOrder: 'desc',
    })
  }
}

export const forumService = new ForumService()

// Re-export services for convenience
export { threadService, postService, reactionService }
