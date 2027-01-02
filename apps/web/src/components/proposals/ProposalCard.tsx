'use client'

import { useState } from 'react'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PanelCard,
  type IconName,
  type PrimitiveTone,
} from '@/design-system'
import {
  acceptProposal,
  rejectProposal,
  executeProposal,
  cancelProposal,
  type Proposal,
  ProposalStatus,
  ProposalType,
} from '@/lib/api/proposals'
import styles from './proposals.module.css'
import { formatDateTime } from '@/lib/utils-date'

/** One tone per proposal state; the label always names the state as well. */
export const PROPOSAL_STATUS_TONE: Record<ProposalStatus, PrimitiveTone> = {
  draft: 'neutral',
  proposed: 'warning',
  accepted: 'success',
  rejected: 'danger',
  executed: 'info',
  cancelled: 'neutral',
}

const statusLabel: Record<ProposalStatus, string> = {
  draft: 'Draft',
  proposed: 'Proposed',
  accepted: 'Accepted',
  rejected: 'Rejected',
  executed: 'Executed',
  cancelled: 'Cancelled',
}

const typeConfig: Record<ProposalType, { label: string; icon: IconName }> = {
  draft_reply: { label: 'Draft reply', icon: 'entity.email' },
  summary: { label: 'Summary', icon: 'entity.article' },
  next_action: { label: 'Next action', icon: 'entity.task' },
  email_draft: { label: 'Email draft', icon: 'entity.email' },
  action_plan: { label: 'Action plan', icon: 'entity.checklist' },
  response_strategy: { label: 'Response strategy', icon: 'entity.file' },
}

interface ProposalCardProps {
  proposal: Proposal
  onClick?: () => void
  onRefresh?: () => void
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function isFlorenceEmailFollowupProposal(proposal: Proposal): boolean {
  const metrics = asRecord(proposal.performance_metrics)
  const source = asRecord(asRecord(proposal.plan).source)
  const sourceId = metrics.source_entity_id
  if (
    proposal.type !== 'next_action' ||
    proposal.auto_execute ||
    metrics.source_feature !== 'mails' ||
    metrics.source_route !== '/feed' ||
    metrics.source_entity_type !== 'email_message' ||
    typeof sourceId !== 'string' ||
    !sourceId ||
    source.source_feature !== 'mails' ||
    source.source_route !== '/feed' ||
    source.source_entity_type !== 'email_message' ||
    source.source_type !== 'email_message' ||
    source.source_entity_id !== sourceId ||
    source.source_id !== sourceId ||
    source.tenant_id !== proposal.tenant_id ||
    typeof source.user_id !== 'string' ||
    !source.user_id ||
    typeof source.hat_id !== 'string' ||
    !source.hat_id ||
    !Array.isArray(proposal.actions) ||
    proposal.actions.length !== 1
  ) {
    return false
  }

  const action = asRecord(proposal.actions[0])
  const preview = asRecord(action.payload_preview)
  return (
    action.tool === 'task.create' &&
    action.intent === 'tasks.create' &&
    action.requires_approval === true &&
    typeof preview.title === 'string' &&
    Boolean(preview.title.trim()) &&
    (preview.description === undefined || typeof preview.description === 'string') &&
    (preview.due_date === undefined ||
      preview.due_date === null ||
      typeof preview.due_date === 'string')
  )
}

export function ProposalCard({ proposal, onClick, onRefresh }: ProposalCardProps) {
  const [actionLoading, setActionLoading] = useState<string | null>(null)
  const isFlorenceEmailFollowup = isFlorenceEmailFollowupProposal(proposal)
  const displayText = proposal.final_text || proposal.original_text
  const preview = displayText?.substring(0, 200) + (displayText?.length > 200 ? '...' : '')

  const handleAccept = async (e: React.MouseEvent) => {
    e.stopPropagation()
    setActionLoading('accept')
    try {
      await acceptProposal(proposal.id)
      onRefresh?.()
    } catch (err) {
      console.error('Error accepting proposal:', err)
    } finally {
      setActionLoading(null)
    }
  }

  const handleReject = async (e: React.MouseEvent) => {
    e.stopPropagation()
    setActionLoading('reject')
    try {
      await rejectProposal(proposal.id, 'Rejected from card')
      onRefresh?.()
    } catch (err) {
      console.error('Error rejecting proposal:', err)
    } finally {
      setActionLoading(null)
    }
  }

  const handleExecute = async (e: React.MouseEvent) => {
    e.stopPropagation()
    setActionLoading('execute')
    try {
      await executeProposal(proposal.id)
      onRefresh?.()
    } catch (err) {
      console.error('Error executing proposal:', err)
    } finally {
      setActionLoading(null)
    }
  }

  const handleCancel = async (e: React.MouseEvent) => {
    e.stopPropagation()
    setActionLoading('cancel')
    try {
      await cancelProposal(proposal.id, 'Cancelled from card')
      onRefresh?.()
    } catch (err) {
      console.error('Error cancelling proposal:', err)
    } finally {
      setActionLoading(null)
    }
  }

  const busy = actionLoading !== null
  const cancelItem = (
    <DropdownMenuItem icon="action.cancel" onClick={handleCancel}>
      Cancel
    </DropdownMenuItem>
  )

  return (
    <PanelCard
      as="h3"
      icon={typeConfig[proposal.type]?.icon ?? 'entity.file'}
      title={typeConfig[proposal.type]?.label || proposal.type}
      description={
        proposal.contact_id
          ? `${formatDateTime(proposal.created_at)} · Contact: ${proposal.contact_id}`
          : formatDateTime(proposal.created_at)
      }
      onClick={onClick}
      actions={
        <>
          <Badge tone={PROPOSAL_STATUS_TONE[proposal.status] ?? 'neutral'}>
            {statusLabel[proposal.status]}
          </Badge>
          <DropdownMenu>
            <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                icon="action.more"
                aria-label="More proposal actions"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem icon="action.show" onClick={onClick}>
                View details
              </DropdownMenuItem>
              {proposal.status === 'proposed' ? (
                <>
                  <DropdownMenuItem icon="action.approve" onClick={handleAccept}>
                    Accept
                  </DropdownMenuItem>
                  <DropdownMenuItem icon="action.reject" onClick={handleReject}>
                    Reject
                  </DropdownMenuItem>
                  {cancelItem}
                </>
              ) : null}
              {proposal.status === 'accepted' ? (
                <>
                  {!isFlorenceEmailFollowup ? (
                    <DropdownMenuItem icon="action.run" onClick={handleExecute}>
                      Execute
                    </DropdownMenuItem>
                  ) : null}
                  {cancelItem}
                </>
              ) : null}
              {proposal.status === 'rejected' ? cancelItem : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
      footer={
        proposal.status === 'proposed' ? (
          <div className={styles.actions}>
            <Button
              size="sm"
              leadingIcon="action.approve"
              onClick={handleAccept}
              loading={actionLoading === 'accept'}
              disabled={busy}
            >
              Accept
            </Button>
            <Button
              size="sm"
              variant="neutral"
              leadingIcon="action.reject"
              onClick={handleReject}
              loading={actionLoading === 'reject'}
              disabled={busy}
            >
              Reject
            </Button>
          </div>
        ) : proposal.status === 'accepted' ? (
          isFlorenceEmailFollowup ? (
            <p role="status" className={styles.quiet}>
              Accepted — no second Execute needed.
            </p>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              leadingIcon="action.run"
              onClick={handleExecute}
              loading={actionLoading === 'execute'}
              disabled={busy}
            >
              Execute
            </Button>
          )
        ) : null
      }
    >
      <p className={styles.text}>{preview || 'No content'}</p>
    </PanelCard>
  )
}
