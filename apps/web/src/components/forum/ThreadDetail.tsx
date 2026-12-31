/**
 * ThreadDetail Component
 *
 * Displays a forum thread with all posts and reply functionality
 */

'use client'

import { useState } from 'react'
import { useThreadWithPosts } from '@/lib/forum-queries'
import { useAuth } from '@/lib/supabase/auth-context'
import { PostList } from './PostList'
import { PostComposer } from './PostComposer'
import { ReactionBar } from './ReactionBar'
import { formatDistanceToNow } from 'date-fns'
import {
  Alert,
  Avatar,
  Badge,
  Button,
  Card,
  PageHeader,
  SaraIcon,
  SectionHeading,
  Skeleton,
  StateNotice,
} from '@/design-system'
import { PostBubbleSkeleton } from './PostBubble'
import type { ForumPost } from '@/lib/forum-types'
import styles from './forum.module.css'

interface ThreadDetailProps {
  threadId: string
  tenantId: string
  authorId: string
  authorType?: 'user' | 'agent'
}

export function ThreadDetail({
  threadId,
  tenantId,
  authorId: propAuthorId,
  authorType = 'user',
}: ThreadDetailProps) {
  const { user } = useAuth()
  const [showComposer, setShowComposer] = useState(false)
  const page = 1
  const limit = 50

  // Use actual user ID if available, otherwise fall back to prop
  const authorId = user?.id || propAuthorId
  const canInteract = Boolean(user?.id)

  const { data, isLoading, isError, error } = useThreadWithPosts(threadId, tenantId, page, limit)

  const handleReplySuccess = (_newPost: ForumPost) => {
    setShowComposer(false)
  }

  if (isLoading) {
    return (
      <div className={styles.stack} aria-busy="true">
        <Card>
          <div className={styles.stack}>
            <div className={styles.w75}>
              <Skeleton size="md" />
            </div>
            <Skeleton size="sm" />
            <div className={styles.w50}>
              <Skeleton size="sm" />
            </div>
          </div>
        </Card>
        <PostBubbleSkeleton />
        <PostBubbleSkeleton />
      </div>
    )
  }

  if (isError) {
    return <StateNotice kind="error" message={`Error loading thread: ${error.message}`} />
  }

  if (!data) {
    return <StateNotice kind="empty" message="Thread not found" />
  }

  const thread = data
  const timeAgo = formatDistanceToNow(new Date(thread.created_at), { addSuffix: true })

  const authorLabel =
    thread.author_type === 'agent' ? 'AI Employee' : `User ${thread.author_id.slice(0, 8)}`
  const initials =
    thread.author_type === 'agent' ? 'A I' : thread.author_id.slice(0, 2).split('').join(' ')

  return (
    <div className={styles.stack}>
      {/* Thread Header */}
      <Card>
        <div className={styles.stack}>
          <div className={styles.stackTight}>
            <PageHeader title={thread.title} />
            {thread.is_pinned || thread.is_locked || thread.scope_type !== 'global' ? (
              <div className={styles.row}>
                {thread.is_pinned && (
                  <Badge size="xs" icon="action.pin">
                    Pinned
                  </Badge>
                )}
                {thread.is_locked && (
                  <Badge size="xs" icon="action.lock">
                    Locked
                  </Badge>
                )}
                {thread.scope_type !== 'global' && (
                  <Badge size="xs" icon={false}>
                    <span className={styles.capitalize}>{thread.scope_type}</span>
                  </Badge>
                )}
              </div>
            ) : null}
          </div>

          {/* Author info */}
          <div className={styles.author}>
            <Avatar decorative name={initials} size="sm" />
            <div>
              <div className={styles.authorName}>{authorLabel}</div>
              <div className={styles.muted}>{timeAgo}</div>
            </div>
          </div>

          {/* Thread content */}
          <div className={styles.content}>{thread.content}</div>

          {/* Tags */}
          {thread.tags && thread.tags.length > 0 && (
            <div className={styles.row}>
              {thread.tags.map((tag) => (
                <Badge key={tag} size="xs" icon="entity.label">
                  {tag}
                </Badge>
              ))}
            </div>
          )}

          {/* Stats */}
          <div className={styles.meta}>
            <span className={styles.metaItem}>
              <SaraIcon name="navigation.chat" size="sm" decorative />
              {thread.reply_count} replies
            </span>
            <span className={styles.metaItem}>
              <SaraIcon name="action.show" size="sm" decorative />
              {thread.view_count} views
            </span>
            <span className={styles.metaItem}>
              <SaraIcon name="navigation.history" size="sm" decorative />
              Last activity{' '}
              {formatDistanceToNow(new Date(thread.last_activity_at), { addSuffix: true })}
            </span>
          </div>

          {/* Reactions */}
          {canInteract ? (
            <ReactionBar
              targetType="thread"
              targetId={thread.id}
              tenantId={tenantId}
              userId={authorId}
            />
          ) : null}
        </div>
      </Card>

      {/* Reply composer */}
      {canInteract && !thread.is_locked && !showComposer && (
        <div className={styles.center}>
          <Button leadingIcon="action.reply" onClick={() => setShowComposer(true)}>
            Reply to thread
          </Button>
        </div>
      )}

      {canInteract && showComposer && !thread.is_locked && (
        <PostComposer
          tenantId={tenantId}
          threadId={thread.id}
          authorId={authorId}
          authorType={authorType}
          onSuccess={handleReplySuccess}
          onCancel={() => setShowComposer(false)}
          placeholder="Write your reply..."
        />
      )}

      {!canInteract ? (
        <Alert density="compact" icon="field.user" description="Sign in to react and reply." />
      ) : null}

      {thread.is_locked && (
        <Alert
          density="compact"
          icon="action.lock"
          description="This thread is locked. No new replies can be added."
        />
      )}

      {/* Posts */}
      <section className={styles.stack}>
        <SectionHeading title="Replies" />
        <PostList
          threadId={thread.id}
          tenantId={tenantId}
          authorId={authorId}
          authorType={authorType}
          canReply={canInteract && !thread.is_locked}
        />
      </section>
    </div>
  )
}
