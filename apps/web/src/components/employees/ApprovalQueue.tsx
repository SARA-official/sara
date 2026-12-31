/**
 * ApprovalQueue Component
 *
 * Displays pending approval requests for AI agent work items
 * Allows managers to approve or reject agent actions
 */

'use client'

import { useState, useEffect } from 'react'
import {
  getPendingApprovalRequests,
  approveRequest,
  rejectRequest,
  ApprovalRequest,
} from '@/lib/api/work-items'
import { useTranslations } from 'next-intl'
import {
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  Field,
  PanelCard,
  Skeleton,
  StateNotice,
  Textarea,
} from '@/design-system'
import styles from './employees.module.css'

interface ApprovalQueueProps {
  approverId: string
}

export function ApprovalQueue({ approverId }: ApprovalQueueProps) {
  const ta = useTranslations('common.actions')
  const [requests, setRequests] = useState<ApprovalRequest[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [actionLoading, setActionLoading] = useState<string | null>(null)
  const [rejectDialogOpen, setRejectDialogOpen] = useState(false)
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null)
  const [rejectionReason, setRejectionReason] = useState('')

  const fetchRequests = async () => {
    setLoading(true)
    setError(null)

    try {
      const data = await getPendingApprovalRequests(approverId)
      setRequests(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch approval requests')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchRequests()
  }, [approverId])

  const handleApprove = async (requestId: string) => {
    setActionLoading(requestId)
    try {
      await approveRequest(requestId, approverId)
      // Remove the approved request from the list
      setRequests((prev) => prev.filter((r) => r.id !== requestId))
    } catch (err) {
      console.error('Error approving request:', err)
      setError(err instanceof Error ? err.message : 'Failed to approve request')
    } finally {
      setActionLoading(null)
    }
  }

  const openRejectDialog = (requestId: string) => {
    setSelectedRequestId(requestId)
    setRejectionReason('')
    setRejectDialogOpen(true)
  }

  const handleReject = async () => {
    if (!selectedRequestId) return

    setActionLoading(selectedRequestId)
    try {
      await rejectRequest(selectedRequestId, approverId, rejectionReason)
      // Remove the rejected request from the list
      setRequests((prev) => prev.filter((r) => r.id !== selectedRequestId))
      setRejectDialogOpen(false)
      setSelectedRequestId(null)
      setRejectionReason('')
    } catch (err) {
      console.error('Error rejecting request:', err)
      setError(err instanceof Error ? err.message : 'Failed to reject request')
    } finally {
      setActionLoading(null)
    }
  }

  if (loading) {
    return (
      <div className="space-y-3" aria-busy="true">
        {[0, 1].map((row) => (
          <Card key={row} size="md" className="space-y-3">
            <Skeleton size="md" className="w-1/3" />
            <Skeleton size="xs" className="w-1/2" />
          </Card>
        ))}
      </div>
    )
  }

  if (error) {
    return (
      <Card size="md">
        <StateNotice
          kind="error"
          message={error}
          action={{ label: 'Retry', onAction: () => void fetchRequests() }}
        />
      </Card>
    )
  }

  if (requests.length === 0) {
    return (
      <Card size="md">
        <StateNotice kind="empty" message="Nothing needs your approval." />
      </Card>
    )
  }

  return (
    <>
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-semibold">Approval Queue ({requests.length})</h3>
          <Badge size="xs" tone="warning" icon="status.pending">
            Pending
          </Badge>
        </div>

        {requests.map((request) => (
          <PanelCard
            key={request.id}
            as="h4"
            title={<>Approval Request {request.id.slice(0, 8)}</>}
            description={
              <>
                <div>Work Item ID: {request.work_item_id}</div>
                <div>Requested by: {request.requested_by_agent_id}</div>
              </>
            }
            actions={
              <Badge size="xs" icon="status.pending">
                {new Date(request.created_at).toLocaleDateString()}
              </Badge>
            }
          >
            {request.reason ? (
              <>
                <div>
                  <p className="text-sm font-medium">Reason</p>
                  <p className={styles.quiet}>{request.reason}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.reject"
                    onClick={() => openRejectDialog(request.id)}
                    loading={actionLoading === request.id}
                  >
                    Reject
                  </Button>
                  <Button
                    size="sm"
                    leadingIcon="action.approve"
                    onClick={() => handleApprove(request.id)}
                    loading={actionLoading === request.id}
                  >
                    Approve
                  </Button>
                </div>
              </>
            ) : null}
          </PanelCard>
        ))}
      </div>

      <AlertDialog open={rejectDialogOpen} onOpenChange={setRejectDialogOpen}>
        <AlertDialogContent
          title="Reject approval request"
          description="Please provide a reason for rejecting this request. This will help the agent understand what needs to be changed."
          cancelLabel="Cancel"
          confirmLabel="Reject Request"
          confirmDisabled={!rejectionReason.trim() || actionLoading !== null}
          confirmLoading={actionLoading !== null}
          onConfirm={handleReject}
        >
          <Field label="Rejection Reason" required requiredText={ta('required')}>
            <Textarea
              id="reason"
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
              placeholder="Explain why this request is being rejected..."
              rows={4}
            />
          </Field>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
