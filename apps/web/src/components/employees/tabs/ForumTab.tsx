/**
 * ForumTab Component
 *
 * Placeholder for forum posts and activity
 * Will link to agent's forum posts once agent identity is attached
 */

import { EmptyState } from '@/design-system'

export function ForumTab() {
  return (
    <EmptyState
      state="empty"
      icon="entity.thread"
      title="Forum integration coming soon"
      description="Forum view will link to this agent's posts once agent identity is attached to forum messages. This will show collaborative discussions and decisions."
    />
  )
}
