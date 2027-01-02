/**
 * WorkItemDetailDialog Component
 *
 * Dialog for viewing and managing work item details
 */

'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Badge, Button, Dialog, DialogContent, DialogFooter, type IconName } from '@/design-system'
import styles from './employees.module.css'
import { WorkItem, WorkItemStatus, approveRequest, rejectRequest } from '@/lib/api/work-items'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface WorkItemDetailDialogProps {
  workItem: WorkItem | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onRefresh?: () => void
}

const statusConfig: Record<
  WorkItemStatus,
  { label: string; tone: 'neutral' | 'info' | 'danger' | 'success'; icon?: IconName }
> = {
  open: { label: 'Open', tone: 'neutral', icon: 'status.notStarted' },
  in_progress: { label: 'In Progress', tone: 'info', icon: 'status.running' },
  blocked: { label: 'Blocked', tone: 'danger', icon: 'status.blocked' },
  done: { label: 'Done', tone: 'success' },
}

export function WorkItemDetailDialog({
  workItem,
  open,
  onOpenChange,
  onRefresh,
}: WorkItemDetailDialogProps) {
  const ta = useTranslations('common.actions')
  const [actionLoading, setActionLoading] = useState(false)

  if (!workItem) {
    return null
  }

  const config = statusConfig[workItem.status]

  const handleApprove = async () => {
    // This would be for approval requests related to the work item
    setActionLoading(true)
    try {
      // Placeholder - approval workflow would go here
      onRefresh?.()
      onOpenChange(false)
    } catch (error) {
      console.error('Error approving:', error)
    } finally {
      setActionLoading(false)
    }
  }

  const handleReject = async () => {
    setActionLoading(true)
    try {
      // Placeholder - rejection workflow would go here
      onRefresh?.()
      onOpenChange(false)
    } catch (error) {
      console.error('Error rejecting:', error)
    } finally {
      setActionLoading(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        width="wide"
        title="Work item details"
        description={`ID: ${workItem.id}`}
        closeLabel={ta('close')}
      >
        <div>
          <Badge size="xs" tone={config.tone} icon={config.icon}>
            {config.label}
          </Badge>
        </div>
        <dl className={styles.facts}>
          <div className={styles.fact}>
            <dt>Project ID</dt>
            <dd>{workItem.project_id}</dd>
          </div>
          <div className={styles.fact}>
            <dt>Assigned Agent ID</dt>
            <dd>{workItem.assigned_agent_id}</dd>
          </div>
          {workItem.source_thread_id && (
            <div className={styles.fact}>
              <dt>Source Thread ID</dt>
              <dd>{workItem.source_thread_id}</dd>
            </div>
          )}
          {workItem.required_skills.length > 0 && (
            <div className={styles.fact}>
              <dt>Required skills</dt>
              <dd className="flex flex-wrap justify-end gap-1">
                {workItem.required_skills.map((skill) => (
                  <Badge key={skill} size="xs" icon={false}>
                    {skill}
                  </Badge>
                ))}
              </dd>
            </div>
          )}
          {workItem.required_tools.length > 0 && (
            <div className={styles.fact}>
              <dt>Required tools</dt>
              <dd className="flex flex-wrap justify-end gap-1">
                {workItem.required_tools.map((tool) => (
                  <Badge key={tool} size="xs" icon={false}>
                    {tool}
                  </Badge>
                ))}
              </dd>
            </div>
          )}
          <div className={styles.fact}>
            <dt>Created at</dt>
            <dd>{formatDisplayStamp(null, workItem.created_at, undefined, { style: STAMP.full })}</dd>
          </div>
          {workItem.started_at && (
            <div className={styles.fact}>
              <dt>Started at</dt>
              <dd>{formatDisplayStamp(null, workItem.started_at, undefined, { style: STAMP.full })}</dd>
            </div>
          )}
          {workItem.completed_at && (
            <div className={styles.fact}>
              <dt>Completed at</dt>
              <dd>{formatDisplayStamp(null, workItem.completed_at, undefined, { style: STAMP.full })}</dd>
            </div>
          )}
          {workItem.final_post_id && (
            <div className={styles.fact}>
              <dt>Final Forum Post ID</dt>
              <dd>{workItem.final_post_id}</dd>
            </div>
          )}
        </dl>

        <DialogFooter>
          {workItem.status === 'open' && (
            <>
              <Button
                variant="neutral"
                size="sm"
                leadingIcon="action.reject"
                onClick={handleReject}
                loading={actionLoading}
              >
                Reject
              </Button>
              <Button
                size="sm"
                leadingIcon="action.approve"
                onClick={handleApprove}
                loading={actionLoading}
              >
                Approve
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={actionLoading}
          >
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
