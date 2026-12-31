/**
 * Reaction Service
 *
 * Business logic for forum reaction operations
 */

import { getDatabase } from '../../config/database'
import type { ForumReactionTable } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { sql } from 'kysely'

type ReactionInsert = Omit<ForumReactionTable, 'id' | 'created_at'>

export interface ReactionSummary {
  emoji: string
  count: number
  users: Array<{
    id: string
    name?: string
    avatar_url?: string
  }>
}

export interface TargetReactions {
  target_type: 'thread' | 'post'
  target_id: string
  reactions: ReactionSummary[]
  total_count: number
}

export class ReactionService {
  private db = getDatabase()

  /**
   * Toggle a reaction (add if not exists, remove if exists)
   */
  async toggle(data: ReactionInsert): Promise<ForumReactionTable | null> {
    // Check if reaction exists
    const existing = await this.db
      .selectFrom('forum_reaction')
      .selectAll()
      .where('tenant_id', '=', data.tenant_id)
      .where('user_id', '=', data.user_id)
      .where('target_type', '=', data.target_type)
      .where('target_id', '=', data.target_id)
      .where('emoji', '=', data.emoji)
      .executeTakeFirst()

    if (existing) {
      // Remove reaction
      await this.db.deleteFrom('forum_reaction').where('id', '=', existing.id).execute()

      // Decrement like count on target
      if (data.target_type === 'thread') {
        await this.db
          .updateTable('forum_thread')
          .set(() => ({
            like_count: this.db
              .selectFrom('forum_reaction')
              .where('tenant_id', '=', data.tenant_id)
              .where('target_type', '=', 'thread')
              .where('target_id', '=', data.target_id)
              .select((eb) => eb.fn.count<number>('id').as('count')),
          }))
          .where('tenant_id', '=', data.tenant_id)
          .where('id', '=', data.target_id)
          .execute()
      } else {
        await this.db
          .updateTable('forum_post')
          .set(() => ({
            like_count: this.db
              .selectFrom('forum_reaction')
              .where('tenant_id', '=', data.tenant_id)
              .where('target_type', '=', 'post')
              .where('target_id', '=', data.target_id)
              .select((eb) => eb.fn.count<number>('id').as('count')),
          }))
          .where('tenant_id', '=', data.tenant_id)
          .where('id', '=', data.target_id)
          .execute()
      }

      return null
    } else {
      // Add reaction
      const reaction = await this.db
        .insertInto('forum_reaction')
        .values({
          ...data,
          id: crypto.randomUUID(),
          created_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      // Increment like count on target
      if (data.target_type === 'thread') {
        await this.db
          .updateTable('forum_thread')
          .set(() => ({
            like_count: sql`like_count + 1`,
          }))
          .where('tenant_id', '=', data.tenant_id)
          .where('id', '=', data.target_id)
          .execute()
      } else {
        await this.db
          .updateTable('forum_post')
          .set(() => ({
            like_count: sql`like_count + 1`,
          }))
          .where('tenant_id', '=', data.tenant_id)
          .where('id', '=', data.target_id)
          .execute()
      }

      return reaction
    }
  }

  /**
   * Add a reaction
   */
  async create(data: ReactionInsert): Promise<ForumReactionTable> {
    // Check if reaction already exists
    const existing = await this.db
      .selectFrom('forum_reaction')
      .selectAll()
      .where('tenant_id', '=', data.tenant_id)
      .where('user_id', '=', data.user_id)
      .where('target_type', '=', data.target_type)
      .where('target_id', '=', data.target_id)
      .where('emoji', '=', data.emoji)
      .executeTakeFirst()

    if (existing) {
      throw new OperationError('Reaction already exists', 'REACTION_EXISTS', 409)
    }

    const reaction = await this.db
      .insertInto('forum_reaction')
      .values({
        ...data,
        id: crypto.randomUUID(),
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return reaction
  }

  /**
   * Remove a reaction
   */
  async delete(id: string, userId: string, tenantId: string): Promise<void> {
    // Check if reaction exists and belongs to user
    const existing = await this.db
      .selectFrom('forum_reaction')
      .selectAll()
      .where('id', '=', id)
      .where('user_id', '=', userId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!existing) {
      throw new OperationError('Reaction not found', 'NOT_FOUND', 404)
    }

    await this.db.deleteFrom('forum_reaction').where('id', '=', id).execute()
  }

  /**
   * Get all reactions for a target (thread or post)
   */
  async getByTarget(
    target_type: 'thread' | 'post',
    target_id: string,
    tenantId: string
  ): Promise<TargetReactions> {
    const reactions = await this.db
      .selectFrom('forum_reaction')
      .selectAll()
      .where('target_type', '=', target_type)
      .where('target_id', '=', target_id)
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .execute()

    // Group by emoji
    const emojiMap = new Map<string, ReactionSummary>()

    reactions.forEach((reaction) => {
      if (!emojiMap.has(reaction.emoji)) {
        emojiMap.set(reaction.emoji, {
          emoji: reaction.emoji,
          count: 0,
          users: [],
        })
      }

      const summary = emojiMap.get(reaction.emoji)!
      summary.count++
      summary.users.push({
        id: reaction.user_id,
        // TODO: Join with user/person table to get name and avatar
      })
    })

    return {
      target_type,
      target_id,
      reactions: Array.from(emojiMap.values()),
      total_count: reactions.length,
    }
  }

  /**
   * Get reactions by user
   */
  async getByUser(userId: string, tenantId: string): Promise<ForumReactionTable[]> {
    return this.db
      .selectFrom('forum_reaction')
      .selectAll()
      .where('user_id', '=', userId)
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .execute()
  }

  /**
   * Check if user has reacted to target with specific emoji
   */
  async hasUserReacted(
    userId: string,
    target_type: 'thread' | 'post',
    target_id: string,
    emoji: string,
    tenantId: string
  ): Promise<boolean> {
    const reaction = await this.db
      .selectFrom('forum_reaction')
      .selectAll()
      .where('user_id', '=', userId)
      .where('target_type', '=', target_type)
      .where('target_id', '=', target_id)
      .where('emoji', '=', emoji)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    return !!reaction
  }

  /**
   * Get user's reaction on a target
   */
  async getUserReaction(
    userId: string,
    target_type: 'thread' | 'post',
    target_id: string,
    tenantId: string
  ): Promise<ForumReactionTable | null> {
    const reaction = await this.db
      .selectFrom('forum_reaction')
      .selectAll()
      .where('user_id', '=', userId)
      .where('target_type', '=', target_type)
      .where('target_id', '=', target_id)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    return reaction || null
  }
}

export const reactionService = new ReactionService()
