/**
 * ReactionBar Component
 *
 * Displays emoji reactions and allows toggling them
 */

'use client'

import { useState } from 'react'
import { useReactions, useToggleReaction } from '@/lib/forum-queries'
import { Button, Card, Skeleton } from '@/design-system'

import styles from './forum.module.css'

// Common emojis to suggest
const COMMON_EMOJIS = ['👍', '❤️', '😂', '🎉', '🔥', '👏', '🙌', '💯']

interface ReactionBarProps {
  targetType: 'thread' | 'post'
  targetId: string
  tenantId: string
  userId: string
}

export function ReactionBar({ targetType, targetId, tenantId, userId }: ReactionBarProps) {
  const [showPicker, setShowPicker] = useState(false)
  const { data, isLoading } = useReactions(targetType, targetId, tenantId)
  const toggleReaction = useToggleReaction()

  const handleToggle = (emoji: string) => {
    if (!userId || toggleReaction.isPending) return
    toggleReaction.mutate({
      tenant_id: tenantId,
      user_id: userId,
      target_type: targetType,
      target_id: targetId,
      emoji,
    })
  }

  // Get user's current reactions
  const userReactions =
    data?.reactions.filter((r) => r.users.some((u) => u.id === userId)).map((r) => r.emoji) || []

  if (isLoading) {
    return (
      <div className={styles.row} aria-busy="true">
        <div className={styles.skeletonPill}>
          <Skeleton />
        </div>
        <div className={styles.skeletonAvatar}>
          <Skeleton />
        </div>
      </div>
    )
  }

  return (
    <div className={styles.row}>
      {/* Existing reactions */}
      {data?.reactions.map((reaction) => {
        const hasReacted = userReactions.includes(reaction.emoji)

        return (
          <Button
            key={reaction.emoji}
            variant="neutral"
            shape="pill"
            size="sm"
            aria-pressed={hasReacted}
            onClick={() => handleToggle(reaction.emoji)}
            disabled={!userId || toggleReaction.isPending}
            aria-label={`Toggle reaction ${reaction.emoji}`}
          >
            {reaction.emoji} {reaction.count}
          </Button>
        )
      })}

      {/* Reaction picker */}
      {showPicker ? (
        <Card size="xs">
          <div className={styles.row}>
            {COMMON_EMOJIS.map((emoji) => (
              <Button
                key={emoji}
                variant="ghost"
                size="sm"
                onClick={() => {
                  handleToggle(emoji)
                  setShowPicker(false)
                }}
                disabled={!userId || toggleReaction.isPending}
              >
                {emoji}
              </Button>
            ))}
            <Button
              iconOnly
              icon="action.close"
              variant="ghost"
              size="sm"
              aria-label="Close reactions"
              onClick={() => setShowPicker(false)}
            />
          </div>
        </Card>
      ) : (
        <Button variant="neutral" size="sm" onClick={() => setShowPicker(true)} disabled={!userId}>
          + React
        </Button>
      )}

      {/* Total count */}
      {data && data.total_count > 0 && (
        <span className={styles.muted}>
          {data.total_count} {data.total_count === 1 ? 'reaction' : 'reactions'}
        </span>
      )}
    </div>
  )
}

/**
 * CompactReactionBar
 * Minimal version for use in cards
 */
interface CompactReactionBarProps {
  targetType: 'thread' | 'post'
  targetId: string
  tenantId: string
  userId: string
}

export function CompactReactionBar({
  targetType,
  targetId,
  tenantId,
  userId,
}: CompactReactionBarProps) {
  const { data, isLoading } = useReactions(targetType, targetId, tenantId)
  const toggleReaction = useToggleReaction()

  const handleToggle = (emoji: string) => {
    if (!userId || toggleReaction.isPending) return
    toggleReaction.mutate({
      tenant_id: tenantId,
      user_id: userId,
      target_type: targetType,
      target_id: targetId,
      emoji,
    })
  }

  // Get user's current reactions
  const userReactions =
    data?.reactions.filter((r) => r.users.some((u) => u.id === userId)).map((r) => r.emoji) || []

  if (isLoading) {
    return (
      <div className={styles.skeletonPill}>
        <Skeleton size="sm" />
      </div>
    )
  }

  if (!data || data.reactions.length === 0) {
    return null
  }

  return (
    <div className={styles.row}>
      {data.reactions.slice(0, 3).map((reaction) => {
        const hasReacted = userReactions.includes(reaction.emoji)
        return (
          <Button
            key={reaction.emoji}
            variant="neutral"
            shape="pill"
            size="xs"
            aria-pressed={hasReacted}
            onClick={() => handleToggle(reaction.emoji)}
            disabled={!userId || toggleReaction.isPending}
          >
            {reaction.emoji} {reaction.count}
          </Button>
        )
      })}
      {data.total_count > 3 && <span className={styles.muted}>+{data.total_count - 3}</span>}
    </div>
  )
}
