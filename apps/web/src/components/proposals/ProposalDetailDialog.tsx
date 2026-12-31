'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  SectionHeading,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from '@/design-system'
import { formatDateTime } from '@/lib/utils-date'
import {
  editProposal,
  addProposalFeedback,
  type Proposal,
} from '@/lib/api/proposals'
import { isFlorenceEmailFollowupProposal, PROPOSAL_STATUS_TONE } from './ProposalCard'
import styles from './proposals.module.css'

interface ProposalDetailDialogProps {
  proposal: Proposal
  open: boolean
  onOpenChange: (open: boolean) => void
  onAccept: (id: string) => Promise<void> | void
  onReject: (id: string, reason: string) => Promise<void> | void
  onSend: (id: string) => Promise<void> | void
  onUpdate: () => Promise<void> | void
}

export class ProposalDetailDialogError extends Error {}

export function ProposalDetailDialog({
  proposal,
  open,
  onOpenChange,
  onAccept,
  onReject,
  onSend,
  onUpdate,
}: ProposalDetailDialogProps) {
  const t = useTranslations('crm.proposals.detail')
  const tCommon = useTranslations('common.actions')
  const [isEditing, setIsEditing] = useState(false)
  const [editedContent, setEditedContent] = useState(proposal.final_text || proposal.original_text)
  const [feedback, setFeedback] = useState('')
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const isFlorenceEmailFollowup = isFlorenceEmailFollowupProposal(proposal)

  useEffect(() => {
    setIsEditing(false)
    setEditedContent(proposal.final_text || proposal.original_text)
    setFeedback('')
    setActionError(null)
  }, [proposal.id, proposal.final_text, proposal.original_text])

  const runMutation = async (mutation: () => Promise<void> | void, failureMessage: string) => {
    setSaving(true)
    setActionError(null)
    try {
      await mutation()
      await onUpdate()
      return true
    } catch (error) {
      setActionError(
        error instanceof ProposalDetailDialogError && error.message ? error.message : failureMessage
      )
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleSaveEdit = async () => {
    const succeeded = await runMutation(
      () => editProposal(proposal.id, editedContent).then(() => undefined),
      t('failure.edit')
    )
    if (succeeded) setIsEditing(false)
  }

  const handleAddFeedback = async () => {
    if (!feedback.trim()) return
    const succeeded = await runMutation(
      () => addProposalFeedback(proposal.id, feedback).then(() => undefined),
      t('failure.feedback')
    )
    if (succeeded) setFeedback('')
  }

  const handleApprove = async () => {
    const succeeded = await runMutation(() => onAccept(proposal.id), t('failure.action'))
    if (succeeded) onOpenChange(false)
  }

  const handleReject = async () => {
    const reason = feedback || t('rejectionDefaultReason')
    const succeeded = await runMutation(() => onReject(proposal.id, reason), t('failure.action'))
    if (succeeded) onOpenChange(false)
  }

  const handleSendProposal = async () => {
    const succeeded = await runMutation(() => onSend(proposal.id), t('failure.action'))
    if (succeeded) onOpenChange(false)
  }

  const resultTitle = t(`results.${proposal.status}.title`)
  const resultDescription =
    proposal.status === 'accepted' && isFlorenceEmailFollowup
      ? t('results.accepted.florenceDescription')
      : t(`results.${proposal.status}.description`)

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!saving || nextOpen) onOpenChange(nextOpen)
      }}
    >
      <DialogContent
        width="wide"
        closeLabel={tCommon('close')}
        title={t(`types.${proposal.type}`)}
        description={[
          formatDateTime(proposal.created_at),
          proposal.contact_id ? t('metadata.contact', { id: proposal.contact_id }) : null,
          proposal.agent_id ? t('metadata.agent', { id: proposal.agent_id }) : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <div className={styles.stack}>
          <div>
            <Badge tone={PROPOSAL_STATUS_TONE[proposal.status]}>
              {t(`statuses.${proposal.status}`)}
            </Badge>
          </div>

          {actionError ? (
            <Alert density="compact" tone="danger" icon="status.error" description={actionError} />
          ) : null}

          <Tabs defaultValue="content">
            <TabsList>
              <TabsTrigger value="content">{t('tabs.content')}</TabsTrigger>
              <TabsTrigger value="feedback">{t('tabs.feedback')}</TabsTrigger>
            </TabsList>

            <TabsContent value="content">
              {isEditing ? (
                <div className={styles.stack}>
                  <Field label={t('content.editTitle')}>
                    <Textarea
                      value={editedContent}
                      onChange={(event) => setEditedContent(event.target.value)}
                      rows={14}
                      placeholder={t('content.placeholder')}
                      disabled={saving}
                    />
                  </Field>
                  <div className={styles.actions}>
                    <Button size="sm" onClick={handleSaveEdit} loading={saving}>
                      {t('actions.save')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={saving}
                      onClick={() => {
                        setIsEditing(false)
                        setEditedContent(proposal.final_text || proposal.original_text)
                        setActionError(null)
                      }}
                    >
                      {t('actions.cancel')}
                    </Button>
                  </div>
                  <SectionHeading as="h3" title={t('content.preview')} />
                  <Card>
                    <div className={styles.reading}>{editedContent || t('content.noContent')}</div>
                  </Card>
                </div>
              ) : (
                <div className={styles.stack}>
                  <div className={styles.head}>
                    <SectionHeading as="h3" title={t('content.title')} />
                    {proposal.status === 'proposed' ? (
                      <Button
                        variant="neutral"
                        size="sm"
                        leadingIcon="action.edit"
                        disabled={saving}
                        onClick={() => {
                          setActionError(null)
                          setIsEditing(true)
                        }}
                      >
                        {t('actions.edit')}
                      </Button>
                    ) : null}
                  </div>
                  <Card>
                    <div className={styles.reading}>
                      {proposal.final_text || proposal.original_text || t('content.noContent')}
                    </div>
                  </Card>
                  {proposal.was_edited ? (
                    <Alert
                      tone="info"
                      icon="action.edit"
                      title={t('content.editedTitle')}
                      description={t('content.editedHint')}
                    />
                  ) : null}
                </div>
              )}
            </TabsContent>

            <TabsContent value="feedback">
              <div className={styles.stack}>
                <Field label={t('feedback.title')}>
                  <Textarea
                    value={feedback}
                    onChange={(event) => setFeedback(event.target.value)}
                    placeholder={t('feedback.placeholder')}
                    rows={4}
                    disabled={saving}
                  />
                </Field>
                <div className={styles.actions}>
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon="action.send"
                    onClick={handleAddFeedback}
                    loading={saving}
                    disabled={!feedback.trim()}
                  >
                    {t('actions.submitFeedback')}
                  </Button>
                </div>
                {proposal.feedback_notes ? (
                  <>
                    <SectionHeading as="h3" title={t('feedback.previous')} />
                    <Card>
                      <div className={styles.reading}>{proposal.feedback_notes}</div>
                    </Card>
                  </>
                ) : null}
              </div>
            </TabsContent>
          </Tabs>

          {proposal.status !== 'proposed' ? (
            <Alert
              role="status"
              tone={
                proposal.status === 'accepted'
                  ? 'success'
                  : proposal.status === 'rejected'
                    ? 'danger'
                    : proposal.status === 'executed'
                      ? 'info'
                      : 'neutral'
              }
              icon={
                proposal.status === 'accepted'
                  ? 'action.approve'
                  : proposal.status === 'rejected'
                    ? 'action.reject'
                    : proposal.status === 'executed'
                      ? 'action.run'
                      : 'status.info'
              }
              title={resultTitle}
              description={resultDescription}
            />
          ) : null}
        </div>

        {proposal.status === 'proposed' && !isEditing ? (
          <DialogFooter role="group" aria-label={t('review.title')}>
            {!isFlorenceEmailFollowup ? (
              <Button
                variant="neutral"
                leadingIcon="action.run"
                onClick={handleSendProposal}
                disabled={saving}
              >
                {t('actions.execute')}
              </Button>
            ) : null}
            <Button
              variant="danger"
              leadingIcon="action.reject"
              onClick={handleReject}
              disabled={saving}
            >
              {t('actions.reject')}
            </Button>
            <Button leadingIcon="action.approve" onClick={handleApprove} disabled={saving}>
              {t('actions.accept')}
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
