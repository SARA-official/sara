/**
 * PostComposer Component
 *
 * Form for creating or editing a post (reply)
 */

'use client'

import { useState } from 'react'
import { Alert, Avatar, Button, Card, Textarea } from '@/design-system'
import type { CreatePostInput, ForumPost } from '@/lib/forum-types'
import { useCreatePost, useUpdatePost } from '@/lib/forum-queries'

import styles from './forum.module.css'

interface PostComposerProps {
  tenantId: string
  threadId: string
  authorId: string
  authorType?: 'user' | 'agent'
  onSuccess?: (post: ForumPost) => void
  onCancel?: () => void
  placeholder?: string
  parentId?: string | null
  editPost?: ForumPost | null
}

export function PostComposer({
  tenantId,
  threadId,
  authorId,
  authorType = 'user',
  onSuccess,
  onCancel,
  placeholder = 'Write your reply...',
  parentId = null,
  editPost,
}: PostComposerProps) {
  const [content, setContent] = useState(editPost?.content || '')
  const [submitError, setSubmitError] = useState<string | null>(null)
  const createPostMutation = useCreatePost()
  const updatePostMutation = useUpdatePost()

  const submitReply = async () => {
    setSubmitError(null)

    if (!content.trim()) return

    if (editPost) {
      try {
        const result = await updatePostMutation.mutateAsync({
          id: editPost.id,
          tenantId,
          data: { content: content.trim() },
        })
        onSuccess?.(result)
        setContent('')
      } catch (error) {
        console.error('Error updating post:', error)
        setSubmitError(error instanceof Error ? error.message : 'Failed to update reply')
      }
      return
    }

    // Create new post
    const data: CreatePostInput = {
      tenant_id: tenantId,
      thread_id: threadId,
      parent_id: parentId,
      author_id: authorId,
      author_type: authorType,
      content: content.trim(),
    }

    try {
      const result = await createPostMutation.mutateAsync(data)
      onSuccess?.(result)
      setContent('')
    } catch (error) {
      console.error('Error creating post:', error)
      setSubmitError(error instanceof Error ? error.message : 'Failed to send reply')
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    await submitReply()
  }

  const initials = authorId
    .split('-')
    .map((part) => part[0])
    .slice(0, 2)
    .join(' ')

  const isMacPlatform =
    typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac')
  const isSubmitting = createPostMutation.isPending || updatePostMutation.isPending

  return (
    <Card>
      <form onSubmit={handleSubmit} className={styles.stack}>
        {/* Header */}
        <div className={styles.between}>
          <div className={styles.row}>
            <Avatar decorative name={initials} size="xs" />
            <span className={styles.muted}>
              {editPost ? 'Editing your reply' : 'Reply as ' + authorId.slice(0, 8)}
            </span>
          </div>

          {onCancel && (
            <Button
              iconOnly
              icon="action.close"
              variant="ghost"
              size="sm"
              aria-label="Close reply"
              onClick={onCancel}
            />
          )}
        </div>

        {/* Textarea */}
        <Textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              void submitReply()
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          rows={4}
          autoFocus={!editPost}
        />

        {/* Footer */}
        <div className={styles.between}>
          <span className={styles.muted}>
            {content.length} characters • Press {isMacPlatform ? 'Cmd' : 'Ctrl'}+Enter to send
          </span>
          <div className={styles.end}>
            {onCancel && (
              <Button variant="neutral" size="sm" onClick={onCancel}>
                Cancel
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              leadingIcon="action.send"
              loading={isSubmitting}
              disabled={!content.trim()}
            >
              {editPost ? 'Update' : 'Reply'}
            </Button>
          </div>
        </div>

        {submitError ? <Alert tone="danger" density="compact" description={submitError} /> : null}
      </form>
    </Card>
  )
}
