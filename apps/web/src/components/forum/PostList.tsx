/**
 * PostList Component
 *
 * Displays all posts in a thread with nested replies
 */

'use client'

import { useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { usePosts } from '@/lib/forum-queries'
import { PostBubble, PostBubbleSkeleton } from './PostBubble'
import { PostComposer } from './PostComposer'
import { Button, EmptyState, StateNotice } from '@/design-system'
import type { ForumPost } from '@/lib/forum-types'
import styles from './forum.module.css'

interface PostListProps {
  threadId: string
  tenantId: string
  authorId: string
  authorType?: 'user' | 'agent'
  initialPage?: number
  pageSize?: number
  canReply?: boolean
}

export function PostList({
  threadId,
  tenantId,
  authorId,
  authorType = 'user',
  initialPage = 1,
  pageSize = 20,
  canReply = true,
}: PostListProps) {
  const [page, setPage] = useState(initialPage)
  const [replyingTo, setReplyingTo] = useState<ForumPost | null>(null)
  const [expandedReplies, setExpandedReplies] = useState<Set<string>>(new Set())

  const { data, isLoading, isError, error } = usePosts({
    thread_id: threadId,
    tenant_id: tenantId,
    page,
    limit: pageSize,
  })

  const handleReply = (post: ForumPost) => {
    if (!canReply) return
    setReplyingTo(post)
  }

  const handleReplySuccess = (_newPost: ForumPost) => {
    setReplyingTo(null)
  }

  const toggleReplies = (postId: string) => {
    setExpandedReplies((prev) => {
      const next = new Set(prev)
      if (next.has(postId)) {
        next.delete(postId)
      } else {
        next.add(postId)
      }
      return next
    })
  }

  const repliesByParentId = useMemo(() => {
    const map = new Map<string, ForumPost[]>()
    ;(data?.posts || []).forEach((post) => {
      if (!post.parent_id) return
      const current = map.get(post.parent_id) || []
      current.push(post)
      map.set(post.parent_id, current)
    })
    return map
  }, [data?.posts])

  const renderPost = (post: ForumPost, depth = 0): ReactElement => {
    const replies = repliesByParentId.get(post.id) || []
    const hasReplies = replies.length > 0
    const isExpanded = expandedReplies.has(post.id)

    return (
      <div key={post.id} className={styles.stack}>
        <PostBubble
          post={post}
          currentUserId={authorId}
          onReply={canReply ? handleReply : undefined}
          isNested={depth > 0}
          depth={depth}
        />

        {/* Reply composer */}
        {replyingTo?.id === post.id && (
          <PostComposer
            tenantId={tenantId}
            threadId={threadId}
            authorId={authorId}
            authorType={authorType}
            parentId={post.id}
            onSuccess={handleReplySuccess}
            onCancel={() => setReplyingTo(null)}
            placeholder="Write your reply..."
          />
        )}

        {/* Nested replies */}
        {hasReplies && replies.length > 0 && (
          <div className={styles.stack}>
            <div>
              <Button
                variant="ghost"
                size="sm"
                leadingIcon={isExpanded ? 'navigation.chevronUp' : 'action.expand'}
                aria-expanded={isExpanded}
                onClick={() => toggleReplies(post.id)}
              >
                {isExpanded
                  ? 'Hide replies'
                  : `Show ${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}`}
              </Button>
            </div>

            {isExpanded && replies.map((reply) => renderPost(reply, depth + 1))}
          </div>
        )}
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className={styles.stack} aria-busy="true">
        <PostBubbleSkeleton />
        <PostBubbleSkeleton />
        <PostBubbleSkeleton />
      </div>
    )
  }

  if (isError) {
    return <StateNotice kind="error" message={`Error loading posts: ${error.message}`} />
  }

  if (!data || data.posts.length === 0) {
    return (
      <EmptyState
        state="empty"
        icon="navigation.chat"
        title="No replies yet"
        description="Be the first to reply!"
      />
    )
  }

  // Get top-level posts (no parent)
  const topLevelPosts = data.posts.filter((p) => !p.parent_id)

  return (
    <div className={styles.stack}>
      {/* Posts */}
      {topLevelPosts.map((post) => renderPost(post))}

      {/* Load more */}
      {data.totalPages > 1 && page < data.totalPages && (
        <div className={styles.center}>
          <Button variant="neutral" onClick={() => setPage(page + 1)}>
            Load more replies
          </Button>
        </div>
      )}
    </div>
  )
}
