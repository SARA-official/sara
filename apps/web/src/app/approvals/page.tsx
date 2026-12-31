'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  AutonomyJson,
  AutonomyQueue,
  AutonomyQueueSection,
  autonomyQueueStyles as styles,
} from '@/components/decide/AutonomyQueue'
import {
  Badge,
  Button,
  Card,
  Field,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  cn,
  useToast,
} from '@/design-system'
import { useActivityDestination } from '@/lib/activity/destination'
import {
  approvePendingAction,
  getApprovals,
  rejectPendingAction,
  type ApprovalItem,
} from '@/lib/api/autonomy'

function approvalDestinationTitle(approval: ApprovalItem): string {
  const intent = approval.intent_json ?? {}
  const payload =
    intent.payload && typeof intent.payload === 'object' && !Array.isArray(intent.payload)
      ? (intent.payload as Record<string, unknown>)
      : {}

  for (const candidate of [payload.title, payload.name, payload.subject, payload.goal]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }

  const intentName = typeof intent.intent === 'string' ? intent.intent.trim() : ''
  return intentName
    ? `Approve ${intentName
        .replace(/[._-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()}`
    : 'Pending approval'
}

type ApprovalStatus = 'pending' | 'approved' | 'rejected'

const STATUSES: readonly ApprovalStatus[] = ['pending', 'approved', 'rejected']
const STATUS_TONE = { pending: 'warning', approved: 'success', rejected: 'neutral' } as const

function approvalStatusFromQuery(value: string | null): ApprovalStatus | null {
  return value === 'pending' || value === 'approved' || value === 'rejected' ? value : null
}

export default function ApprovalsPage() {
  const t = useTranslations('common.autonomy.approvals')
  const tActions = useTranslations('common.autonomy.actions')
  const { toast } = useToast()
  const router = useRouter()
  const searchParams = useSearchParams()
  const selectedApprovalId = searchParams.get('approval')?.trim() || null
  const requestedStatus = approvalStatusFromQuery(searchParams.get('status'))
  const [approvals, setApprovals] = useState<ApprovalItem[]>([])
  const [loading, setLoading] = useState(false)
  /** True once a read has answered; before that an empty list means loading, not nothing. */
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)
  const [payloadEditorOpen, setPayloadEditorOpen] = useState<Record<string, boolean>>({})
  const [payloadDrafts, setPayloadDrafts] = useState<Record<string, string>>({})
  const [executionModes, setExecutionModes] = useState<
    Record<string, 'execute_now' | 'resume_only'>
  >({})
  const [statusSelection, setStatusSelection] = useState({
    requestedStatus,
    value: requestedStatus ?? ('pending' as ApprovalStatus),
  })
  const selectedStatus =
    statusSelection.requestedStatus === requestedStatus
      ? statusSelection.value
      : (requestedStatus ?? 'pending')
  const [deepLinkedApproval, setDeepLinkedApproval] = useState<ApprovalItem | null>(null)
  const [closedApprovalId, setClosedApprovalId] = useState<string | null>(null)
  const selectedApprovalRef = useRef<HTMLDivElement | null>(null)
  const loadSequence = useRef(0)
  const currentView = useRef({ selectedApprovalId, selectedStatus })
  currentView.current = { selectedApprovalId, selectedStatus }

  useEffect(() => {
    setStatusSelection({ requestedStatus, value: requestedStatus ?? 'pending' })
  }, [requestedStatus])

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current
    const isCurrent = () =>
      sequence === loadSequence.current &&
      currentView.current.selectedApprovalId === selectedApprovalId &&
      currentView.current.selectedStatus === selectedStatus
    setLoading(true)
    setFailure(null)
    setApprovals([])
    setDeepLinkedApproval(null)
    try {
      const response = await getApprovals({ status: selectedStatus, limit: 100 })
      if (!isCurrent()) return
      let queueApprovals = response.approvals.filter(
        (approval) => approval.approval_state === selectedStatus
      )

      const listSelection = selectedApprovalId
        ? queueApprovals.find((approval) => approval.id === selectedApprovalId)
        : undefined
      let deepLinkedSelection: ApprovalItem | null = null
      if (selectedApprovalId && selectedStatus === 'pending') {
        const targetedResponse = await getApprovals({
          approval_id: selectedApprovalId,
          status: 'pending',
          limit: 1,
        })
        if (!isCurrent()) return
        const targetedSelection =
          targetedResponse.approvals.find(
            (approval) =>
              approval.id === selectedApprovalId && approval.approval_state === 'pending'
          ) ?? null
        if (targetedSelection) {
          queueApprovals = queueApprovals.map((approval) =>
            approval.id === selectedApprovalId ? targetedSelection : approval
          )
          if (!listSelection) deepLinkedSelection = targetedSelection
        } else {
          queueApprovals = queueApprovals.filter((approval) => approval.id !== selectedApprovalId)
        }
      } else if (selectedApprovalId && !listSelection) {
        const targetedResponse = await getApprovals({
          approval_id: selectedApprovalId,
          status: selectedStatus,
          limit: 1,
        })
        if (!isCurrent()) return
        deepLinkedSelection =
          targetedResponse.approvals.find(
            (approval) =>
              approval.id === selectedApprovalId && approval.approval_state === selectedStatus
          ) ?? null
      }
      const editableIds = new Set(
        queueApprovals
          .filter((approval) => approval.approval_state === 'pending')
          .map((approval) => approval.id)
      )
      if (deepLinkedSelection?.approval_state === 'pending') {
        editableIds.add(deepLinkedSelection.id)
      }
      setPayloadDrafts((current) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => editableIds.has(id)))
      )
      setPayloadEditorOpen((current) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => editableIds.has(id)))
      )
      setExecutionModes((current) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => editableIds.has(id)))
      )
      setApprovals(queueApprovals)
      setDeepLinkedApproval(deepLinkedSelection)
    } catch (loadError) {
      if (!isCurrent()) return
      setFailure(loadError instanceof Error ? loadError.message : t('loadFailed'))
      setApprovals([])
      setDeepLinkedApproval(null)
      setPayloadDrafts({})
      setPayloadEditorOpen({})
      setExecutionModes({})
    } finally {
      if (isCurrent()) {
        setLoading(false)
        setLoadedOnce(true)
      }
    }
    // The copy of a failure is read when it happens; a language change is not a reason to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedApprovalId, selectedStatus])

  useEffect(() => {
    void load()
    return () => {
      loadSequence.current += 1
    }
  }, [load])

  const currentApprovals = approvals.filter(
    (approval) => approval.approval_state === selectedStatus
  )
  const selectedApproval =
    selectedApprovalId && selectedApprovalId !== closedApprovalId
      ? (currentApprovals.find(
          (approval) =>
            approval.id === selectedApprovalId && approval.approval_state === selectedStatus
        ) ??
        (deepLinkedApproval?.id === selectedApprovalId &&
        deepLinkedApproval.approval_state === selectedStatus
          ? deepLinkedApproval
          : null))
      : null
  const visibleApprovals =
    selectedApproval && !currentApprovals.some((approval) => approval.id === selectedApproval.id)
      ? [selectedApproval, ...currentApprovals]
      : currentApprovals

  useEffect(() => {
    if (closedApprovalId && closedApprovalId !== selectedApprovalId) {
      setClosedApprovalId(null)
    }
  }, [closedApprovalId, selectedApprovalId])

  useEffect(() => {
    if (selectedApproval) selectedApprovalRef.current?.focus()
  }, [selectedApproval?.id])

  const forgetApprovalEditState = useCallback((approvalId: string) => {
    setPayloadDrafts((current) => {
      const next = { ...current }
      delete next[approvalId]
      return next
    })
    setPayloadEditorOpen((current) => {
      const next = { ...current }
      delete next[approvalId]
      return next
    })
    setExecutionModes((current) => {
      const next = { ...current }
      delete next[approvalId]
      return next
    })
  }, [])

  const clearApprovalSelection = useCallback(() => {
    if (!selectedApprovalId) return
    setClosedApprovalId(selectedApprovalId)
    forgetApprovalEditState(selectedApprovalId)
    const nextParams = new URLSearchParams(searchParams.toString())
    nextParams.delete('approval')
    const query = nextParams.toString()
    router.replace(`/approvals${query ? `?${query}` : ''}`, { scroll: false })
  }, [forgetApprovalEditState, router, searchParams, selectedApprovalId])

  /* The server-authorized list is the only source of approval metadata. Status-qualified outcome
     links may focus completed approvals, but only a still-pending row is a live destination; this
     mirrors Core's resolver and prevents a stale deep link from opening a visit after completion. */
  useActivityDestination(
    selectedApproval?.approval_state === 'pending'
      ? {
          objectType: 'approval',
          objectId: selectedApproval.id,
          objectTitle: approvalDestinationTitle(selectedApproval),
          canonicalHref: `/approvals?approval=${encodeURIComponent(selectedApproval.id)}`,
          surface: 'approvals',
        }
      : null
  )

  const getPayloadDraft = (approval: ApprovalItem) => {
    const existing = payloadDrafts[approval.id]
    if (existing !== undefined) return existing
    const payload = (approval.intent_json?.payload as Record<string, unknown> | undefined) ?? {}
    return JSON.stringify(payload, null, 2)
  }

  const onApprove = async (approval: ApprovalItem) => {
    try {
      setBusyApprovalId(approval.id)
      setFailure(null)
      if (!approval.approval_revision_token || !approval.approval_source_hash) {
        throw new Error(t('missingRevision'))
      }
      const executionMode = executionModes[approval.id] || 'execute_now'
      let modifiedPayload: Record<string, unknown> | undefined
      if (payloadEditorOpen[approval.id]) {
        const text = getPayloadDraft(approval).trim()
        if (text.length > 0) {
          const parsed = JSON.parse(text)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(t('payloadObject'))
          }
          modifiedPayload = parsed as Record<string, unknown>
        }
      }

      const response = await approvePendingAction({
        id: approval.id,
        approval_revision_token: approval.approval_revision_token,
        approval_source_hash: approval.approval_source_hash,
        modified_payload: modifiedPayload,
        execution_mode: executionMode,
      })
      const workflowResume = (response as Record<string, any>).workflow_resume
      const agenticResume = (response as Record<string, any>).agentic_resume
      if ((response as Record<string, any>).execution_status === 'error') {
        toast({
          title: t('toast.failedTitle'),
          description: t('toast.failedText'),
          variant: 'destructive',
        })
      } else if (executionMode === 'record_only') {
        toast({ title: t('toast.recorded') })
      } else if (
        executionMode === 'execute_now' &&
        (response as Record<string, any>).executed !== true
      ) {
        toast({ title: t('toast.notReported') })
      } else if (executionMode === 'resume_only') {
        if (workflowResume?.resumed || agenticResume?.resumed) {
          toast({ title: t('toast.resumed') })
        } else {
          toast({ title: t('toast.resumeOnly'), description: t('toast.resumeNone') })
        }
      } else if (workflowResume?.resumed) {
        toast({
          title: t('toast.workflow'),
          description: workflowResume.run_id
            ? t('toast.workflowRun', {
                id: workflowResume.run_id,
                status: workflowResume.run_status || 'running',
              })
            : undefined,
        })
      } else if (agenticResume?.resumed) {
        toast({
          title: t('toast.agent'),
          description: agenticResume.run_id
            ? t('toast.agentRun', { id: agenticResume.run_id })
            : undefined,
        })
      } else {
        toast({ title: t('toast.executed') })
      }
      forgetApprovalEditState(approval.id)
      clearApprovalSelection()
      await load()
    } catch (approveError) {
      setFailure(approveError instanceof Error ? approveError.message : t('approveFailed'))
    } finally {
      setBusyApprovalId(null)
    }
  }

  const onReject = async (approval: ApprovalItem) => {
    try {
      setBusyApprovalId(approval.id)
      setFailure(null)
      if (!approval.approval_revision_token || !approval.approval_source_hash) {
        throw new Error(t('missingRevision'))
      }
      await rejectPendingAction({
        id: approval.id,
        approval_revision_token: approval.approval_revision_token,
        approval_source_hash: approval.approval_source_hash,
      })
      forgetApprovalEditState(approval.id)
      clearApprovalSelection()
      await load()
    } catch (rejectError) {
      setFailure(rejectError instanceof Error ? rejectError.message : t('rejectFailed'))
    } finally {
      setBusyApprovalId(null)
    }
  }

  return (
    <AutonomyQueue
      title={t('title')}
      description={t('description')}
      status={selectedStatus}
      statuses={STATUSES.map((value) => ({ value, label: t(`status.${value}`) }))}
      onStatusChange={(value) => setStatusSelection({ requestedStatus, value })}
      loading={loading}
      onRefresh={() => void load()}
      failure={failure}
    >
      <AutonomyQueueSection
        title={t(`listTitle.${selectedStatus}`)}
        state={
          visibleApprovals.length > 0
            ? 'ready'
            : loading || !loadedOnce
              ? 'waiting'
              : failure
                ? 'failed'
                : 'empty'
        }
        emptyText={t('empty')}
      >
        {visibleApprovals.map((approval) => {
          const selected = approval.id === selectedApproval?.id
          const busy = busyApprovalId === approval.id
          return (
            <div
              key={approval.id}
              data-testid={`approval-card-${approval.id}`}
              ref={selected ? selectedApprovalRef : undefined}
              tabIndex={selected ? -1 : undefined}
              aria-current={selected ? 'true' : undefined}
              className={cn(selected && styles.selected)}
            >
              <Card>
                <div className={styles.entry}>
                  <div className={styles.badges}>
                    <Badge icon={false}>
                      {String(approval.intent_json?.intent || 'unknown.intent')}
                    </Badge>
                    <Badge tone={STATUS_TONE[approval.approval_state as ApprovalStatus] ?? 'neutral'}>
                      {STATUSES.includes(approval.approval_state as ApprovalStatus)
                        ? t(`status.${approval.approval_state as ApprovalStatus}`)
                        : approval.approval_state}
                    </Badge>
                    <Badge icon={false}>{approval.status}</Badge>
                  </div>
                  <p className={styles.meta}>{approval.id}</p>
                  <AutonomyJson label={t('payloadLabel')} value={approval.intent_json} full />
                  {selectedStatus === 'pending' ? (
                    <>
                      <p className={styles.text}>
                        {t.rich('modeHelp', { strong: (chunks) => <strong>{chunks}</strong> })}
                      </p>
                      <div className={styles.actions}>
                        <div className={styles.filter}>
                        <Select
                          value={executionModes[approval.id] || 'execute_now'}
                          onValueChange={(value) =>
                            setExecutionModes((prev) => ({
                              ...prev,
                              [approval.id]: value as 'execute_now' | 'resume_only',
                            }))
                          }
                        >
                          <SelectTrigger size="sm" aria-label={t('mode')}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="execute_now">{t('modes.execute_now')}</SelectItem>
                            <SelectItem value="resume_only">{t('modes.resume_only')}</SelectItem>
                          </SelectContent>
                        </Select>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          besideField
                          aria-expanded={Boolean(payloadEditorOpen[approval.id])}
                          onClick={() => {
                            setPayloadEditorOpen((prev) => ({
                              ...prev,
                              [approval.id]: !prev[approval.id],
                            }))
                            setPayloadDrafts((prev) =>
                              prev[approval.id] !== undefined
                                ? prev
                                : { ...prev, [approval.id]: getPayloadDraft(approval) }
                            )
                          }}
                        >
                          {payloadEditorOpen[approval.id] ? t('hidePayload') : t('editPayload')}
                        </Button>
                        <Button
                          size="sm"
                          besideField
                          leadingIcon="action.approve"
                          onClick={() => onApprove(approval)}
                          loading={busy}
                        >
                          {tActions('approve')}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          besideField
                          leadingIcon="action.reject"
                          onClick={() => onReject(approval)}
                          disabled={busy}
                        >
                          {tActions('reject')}
                        </Button>
                      </div>
                      {payloadEditorOpen[approval.id] ? (
                        <Field label={t('payloadLabel')} description={t('payloadHelp')}>
                          <Textarea
                            typography="code"
                            rows={8}
                            value={getPayloadDraft(approval)}
                            onChange={(event) =>
                              setPayloadDrafts((prev) => ({
                                ...prev,
                                [approval.id]: event.target.value,
                              }))
                            }
                          />
                        </Field>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </Card>
            </div>
          )
        })}
      </AutonomyQueueSection>
    </AutonomyQueue>
  )
}
