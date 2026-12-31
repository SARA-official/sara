/**
 * ThreadCard Component
 *
 * Displays a single forum thread in a card format
 * Inspired by the Question card from ankurshashwat/forum
 */

'use client'

import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import { formatDistanceToNow } from 'date-fns'

import { Badge, Card, SaraIcon } from '@/design-system'
import type { ForumThread } from '@/lib/forum-types'

import styles from './forum.module.css'

interface ThreadCardProps {
  thread: ForumThread
  showScope?: boolean
}

export function ThreadCard({ thread, showScope = false }: ThreadCardProps) {
  const timeAgo = formatDistanceToNow(new Date(thread.last_activity_at), { addSuffix: true })
  const createdAgo = formatDistanceToNow(new Date(thread.created_at), { addSuffix: true })
  const hasBadges = showScope || thread.status !== 'active' || thread.is_pinned || thread.is_locked

  return (
    <Link href={`/forum/thread/${thread.id}`} className={styles.threadLink}>
      <Card>
        <div className={styles.stackTight}>
          <h3 className={styles.threadTitle}>{thread.title}</h3>

          {/* Scope/status badges */}
          {hasBadges ? (
            <div className={styles.row}>
              {showScope && (
                <Badge size="xs" icon={false}>
                  <span className={styles.capitalize}>{thread.scope_type}</span>
                </Badge>
              )}
              {thread.status !== 'active' ? (
                <Badge size="xs" icon={false}>
                  <span className={styles.capitalize}>{thread.status}</span>
                </Badge>
              ) : null}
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
            </div>
          ) : null}

          {/* Content preview */}
          <p className={styles.threadPreview}>{thread.content}</p>

          {/* Tags */}
          {thread.tags && thread.tags.length > 0 && (
            <div className={styles.row}>
              {thread.tags.slice(0, 4).map((tag) => (
                <Badge key={tag} size="xs" icon="entity.label">
                  {tag}
                </Badge>
              ))}
              {thread.tags.length > 4 && (
                <Badge size="xs" icon={false}>
                  +{thread.tags.length - 4}
                </Badge>
              )}
            </div>
          )}

          <div className={`${styles.meta} ${styles.footer}`}>
            <span className={styles.metaItem}>
              <SaraIcon name="navigation.chat" size="sm" decorative />
              {thread.reply_count}
            </span>
            <span className={styles.metaItem}>
              <SaraIcon name="action.show" size="sm" decorative />
              {thread.view_count}
            </span>
            <span className={styles.metaItem}>
              <SaraIcon name="action.thumbsUp" size="sm" decorative />
              {thread.like_count}
            </span>
            <span className={styles.dates}>
              <span>Created {createdAgo}</span>
              <span>Active {timeAgo}</span>
            </span>
          </div>
        </div>
      </Card>
      <LinkOpeningMark />
    </Link>
  )
}
