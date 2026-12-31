/**
 * WorkItemsTab Component
 *
 * Displays work items for an AI agent
 * Shows active work items and allows assigning new work
 */

'use client'

import { useState } from 'react'
import { WorkItemList } from '../WorkItemList'
import { AssignWorkItemDialog } from '../AssignWorkItemDialog'
import { Button } from '@/design-system'

interface WorkItemsTabProps {
  agentId: string
}

export function WorkItemsTab({ agentId }: WorkItemsTabProps) {
  const [assignDialogOpen, setAssignDialogOpen] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)

  const handleRefresh = () => {
    setRefreshKey((prev) => prev + 1)
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Work items</h2>
        <Button size="sm" leadingIcon="action.create" onClick={() => setAssignDialogOpen(true)}>
          Assign Work
        </Button>
      </div>

      <WorkItemList key={refreshKey} agentId={agentId} />

      <AssignWorkItemDialog
        open={assignDialogOpen}
        onOpenChange={setAssignDialogOpen}
        agentId={agentId}
        onRefresh={handleRefresh}
      />
    </div>
  )
}
