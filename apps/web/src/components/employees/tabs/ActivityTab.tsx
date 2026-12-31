/**
 * ActivityTab Component
 *
 * Placeholder for activity timeline
 * Will show agent actions, executions, and history
 */

import { EmptyState } from '@/design-system'

export function ActivityTab() {
  return (
    <EmptyState
      state="empty"
      icon="navigation.activity"
      title="Activity coming soon"
      description="Activity will appear here once this agent executes actions. This timeline will show task history, decisions, and outcomes."
    />
  )
}
