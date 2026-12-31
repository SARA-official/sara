/**
 * PostBubble Component
 *
 * Displays a single forum post (reply)
 * Shows author info, content, timestamp, and actions
 */

'use client'

import { formatDistanceToNow } from 'date-fns'
import {
  Avatar,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Skeleton,
  cn,
} from '@/design-system'
import type { ForumPost } from '@/lib/forum-types'
import styles from './forum.module.css'

interface PostBubbleProps {
  post: ForumPost
  currentUserId?: string
  onEdit?: (post: ForumPost) => void
  onDelete?: (post: ForumPost) => void
  onReply?: (post: ForumPost) => void
  isNested?: boolean
  depth?: number
}

export function PostBubble({
  post,
  currentUserId,
  onEdit,
  onDelete,
  onReply,
  isNested = false,
  depth: _depth = 0,
}: PostBubbleProps) {
  const timeAgo = formatDistanceToNow(new Date(post.created_at), { addSuffix: true })
  const isAuthor = currentUserId === post.author_id
  const isAgent = post.author_type === 'agent'

  // Get initials for avatar fallback
  const initials = post.author_id
    .split('-')
    .map((part) => part[0])
    .slice(0, 2)
    .join(' ')

  return (
    <div className={cn(styles.post, isNested && styles.nested)}>
      <Avatar decorative name={isAgent ? 'A I' : initials} size="sm" />

      {/* Content */}
      <div className={styles.postBody}>
        {/* Header */}
        <div className={styles.postHeader}>
          <span className={styles.authorName}>
            {isAgent ? 'AI Assistant' : post.author_id.slice(0, 8)}
          </span>
          {isAgent && (
            <Badge size="xs" icon={false}>
              AI
            </Badge>
          )}
          <span className={styles.muted}>{timeAgo}</span>

          {/* Actions menu */}
          <div className={styles.postMenu}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  iconOnly
                  icon="action.more"
                  variant="ghost"
                  size="xs"
                  aria-label="Reply actions"
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {onReply && (
                  <DropdownMenuItem icon="action.reply" onClick={() => onReply(post)}>
                    Reply
                  </DropdownMenuItem>
                )}
                {isAuthor && onEdit && (
                  <DropdownMenuItem icon="action.edit" onClick={() => onEdit(post)}>
                    Edit
                  </DropdownMenuItem>
                )}
                {isAuthor && onDelete && (
                  <DropdownMenuItem
                    icon="action.delete"
                    variant="danger"
                    onClick={() => onDelete(post)}
                  >
                    Delete
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Content */}
        <div className={styles.content}>{post.content}</div>

        {/* Reply button */}
        {onReply && !isNested && (
          <Button
            variant="ghost"
            size="xs"
            leadingIcon="action.reply"
            onClick={() => onReply(post)}
          >
            Reply
          </Button>
        )}
      </div>
    </div>
  )
}

/**
 * PostBubbleSkeleton
 * Loading skeleton for post bubble
 */
export function PostBubbleSkeleton({ isNested = false }: { isNested?: boolean }) {
  return (
    <div className={cn(styles.post, isNested && styles.nested)}>
      <div className={styles.skeletonAvatar}>
        <Skeleton />
      </div>
      <div className={styles.postBody}>
        <div className={styles.w25}>
          <Skeleton size="xs" />
        </div>
        <Skeleton size="sm" />
        <div className={styles.w75}>
          <Skeleton size="sm" />
        </div>
      </div>
    </div>
  )
}
