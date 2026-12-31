'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { notifyManager, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger, Alert, Button, Card, CodeBlock, PageHeader, SegmentedControl, Skeleton,
  StateNotice, Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow, TableSortButton, Tabs, TabsList, TabsTrigger,
} from '@/design-system'
import type { DecisionChoice, DecisionReasonChip } from '@sara/contracts'
import { toast } from '@/lib/toast'
import styles from './decision-options.module.css'
import { outboundApi, type OutboundDraft } from '@/lib/api/outbound'
import { acceptProposal, getProposals, rejectProposal, updateProposal, type Proposal } from '@/lib/api/proposals'
import { dismissNotification } from '@/lib/api/notifications'
import { approvePendingAction, getApprovals, rejectPendingAction, type ApprovalItem } from '@/lib/api/autonomy'
import { useNotifications } from '@/components/notifications/NotificationProvider'
import { getStartOverview } from '@/lib/api/start'
import type { StartAttentionItem } from '@/lib/start/types'
import { useWorkReadScope } from '@/features/work/work-read-data'
import { DecisionCard } from './DecisionCard'
import { DecisionDetails, DraftAgeLine } from './DecisionDetails'
import { DecisionComment } from './DecisionComment'
import { Composer } from '@/features/communication/compose/Composer'

type Decision =
  | { key: string; kind: 'draft'; value: OutboundDraft }
  | { key: string; kind: 'proposal'; value: Proposal }
  | { key: string; kind: 'question'; value: StartAttentionItem }
  | { key: string; kind: 'info'; value: StartAttentionItem }
  | { key: string; kind: 'approval'; value: ApprovalItem }
type Command = 'approve' | 'discard' | 'done'
type CompletedDecision = { scopeKey: string; key: string; title: string; chosen: string }
const mailProposal = (proposal: Proposal) => ['draft_reply', 'email_draft', 'response_strategy'].includes(proposal.type)
const reviewProposal = (proposal: Proposal) => mailProposal(proposal) || proposal.auto_execute
const approvalCall = (item: ApprovalItem) => item.plan_json.proactive_tool_call as {
  tool_name: string; arguments: Record<string, unknown>
}
const approvalClass = (item: ApprovalItem) => {
  const value = (item.plan_json.autonomy as { action_class?: string } | undefined)?.action_class
  return value && /^H(?:[1-9]|1[0-3])$/.test(value) ? value : 'unknown'
}
const title = (item: Decision, noSubject: string) => item.kind === 'draft' ? item.value.subject || noSubject
  : item.kind === 'approval' ? String(approvalCall(item.value).arguments.title ?? approvalCall(item.value).arguments.subject ?? approvalCall(item.value).tool_name)
    : item.value.title
const feedbackId = (item: Decision) => item.kind === 'info' ? String(item.value.metadata.notification_id)
  : item.kind === 'question' ? String(item.value.metadata.ask_id) : item.value.id
async function saveComment(item: Decision, text: string, requestId: string, decision?: 'discard') {
  if (!text.trim() || item.kind === 'approval') return
  await outboundApi.decisionFeedback({ kind: item.kind, target_id: feedbackId(item), request_id: requestId, text,
    ...(item.kind === 'draft' ? { version: item.value.version } : {}), ...(decision ? { decision } : {}) })
}
const retryRead = (_count: number, cause: unknown) => !(cause instanceof Error && cause.name === 'AbortError')

// Shared API helpers do not all accept signals. Reject retired responses before TanStack caches them.
async function readInScope<T>(signal: AbortSignal, isCurrent: () => boolean, read: () => Promise<T>): Promise<T> {
  const check = () => {
    if (signal.aborted || !isCurrent()) throw new DOMException('Decide scope retired', 'AbortError')
  }
  check()
  try {
    const result = await read()
    check()
    return result
  } catch (cause) {
    check()
    throw cause
  }
}

type Snapshot = { scopeKey: string; revision: number; items: Decision[]; draftTotal: number; cursor: string | null }

/** Render the entire stored call without clipping its content or omitting unfamiliar fields. */
function ApprovalFields({ fields }: { fields: Record<string, unknown> }) {
  const t = useTranslations('common.decideApproval.fields')
  return <dl className={styles.fields}>{Object.entries(fields).map(([key, value]) => <div key={key}>
    <dt>{t.has(key) ? t(key) : key.replace(/_/g, ' ')}</dt>
    <dd>{value !== null && typeof value === 'object'
      ? Array.isArray(value) ? value.map((entry, index) => <div key={index}>{entry !== null && typeof entry === 'object'
        ? <ApprovalFields fields={entry as Record<string, unknown>} /> : String(entry)}</div>)
        : <ApprovalFields fields={value as Record<string, unknown>} />
      : typeof value === 'boolean' ? t(value ? 'yes' : 'no') : value == null ? t('unset') : String(value)}</dd>
  </div>)}</dl>
}

function DecisionItem({ item, table, disabled, act, scopeKey, isCurrent, onDraftSaved }: {
  item: Decision; table: boolean; disabled: boolean; scopeKey: string; isCurrent: () => boolean
  act: (item: Decision, command: Command, comment?: string, alternativeIndex?: number | null) => void
  onDraftSaved: (draft: OutboundDraft) => void
}) {
  const tInfo = useTranslations('notifications.saraInfo')
  const tOptions = useTranslations('common.decideOptions')
  const tApproval = useTranslations('common.decideApproval')
  const [editing, setEditing] = useState(false)
  const [comment, setComment] = useState('')
  const commentRequest = useRef<{ text: string; id: string } | null>(null)
  const saveCurrentComment = async () => {
    if (commentRequest.current?.text !== comment) commentRequest.current = { text: comment, id: crypto.randomUUID() }
    await saveComment(item, comment, commentRequest.current.id)
    setComment('')
  }
  const itemLabel = item.kind === 'info' ? tInfo('label') : item.kind === 'approval' ? tApproval('label')
    : item.kind === 'draft' ? tOptions('replyDraft') : item.kind === 'question' ? tOptions('question') : tOptions('proposal')
  const draft = item.kind === 'draft' ? item.value : null
  const optionSet = draft?.decision_options?.target_version === draft?.version ? draft?.decision_options : null
  const alternatives = optionSet?.alternatives ?? []
  const [selectedAlternative, setSelectedAlternative] = useState<number | null>(null)
  const selected = selectedAlternative === null ? null : alternatives[selectedAlternative] ?? null
  useEffect(() => { setSelectedAlternative(null) }, [draft?.version, optionSet?.id])
  const optionId = useId()
  const itemTitle = item.kind === 'approval' ? tApproval('request', { action: tApproval(`actions.${approvalClass(item.value)}`) }) : title(item, tOptions('noSubject'))
  const subjects = [itemTitle, ...alternatives.map(alternative => alternative.subject)]
  const displayedTitle = alternatives.length ? <span className={styles.stack}>{subjects.map((subject, index) =>
    <span key={index} className={index === (selectedAlternative === null ? 0 : selectedAlternative + 1) ? undefined : styles.hidden}
      aria-hidden={index !== (selectedAlternative === null ? 0 : selectedAlternative + 1)}>{subject}</span>)}</span> : itemTitle
  const alternativeSwitch = alternatives.length ? <Tabs className={styles.options} variant="enclosed"
    value={selectedAlternative === null ? 'draft' : String(selectedAlternative)}
    onValueChange={value => setSelectedAlternative(value === 'draft' ? null : Number(value))}>
    <TabsList aria-label={tOptions('alternatives')}>
      <TabsTrigger value="draft" id={`${optionId}-tab-0`} aria-controls={`${optionId}-panel-0`} disabled={disabled || editing}>{tOptions('draft')}</TabsTrigger>
      {alternatives.map((alternative, index) => <TabsTrigger value={String(index)} key={index}
        id={`${optionId}-tab-${index + 1}`} aria-controls={`${optionId}-panel-${index + 1}`}
        disabled={disabled || editing}>{alternative.label}</TabsTrigger>)}
    </TabsList>
  </Tabs> : null
  const capabilities = useQuery({
    queryKey: ['decide', scopeKey, 'capabilities', draft?.id, draft?.version],
    queryFn: ({ signal }) => readInScope(signal, isCurrent, () => outboundApi.capabilities({ draftId: draft!.id })),
    enabled: Boolean(draft),
    retry: retryRead,
  })
  // A cached answer for another draft or revision cannot authorize this displayed card.
  const bound = draft && capabilities.data?.draft?.id === draft.id
    && capabilities.data.draft.version === draft.version && !capabilities.isPlaceholderData
  const sender = bound ? capabilities.data?.senders.find(sender => sender.account_id === draft?.source_account_id) : null
  const canSend = Boolean(bound && capabilities.data?.can_send && sender?.address?.email
    && draft?.state === 'draft' && !draft.body_html)
  const boundApproval = item.kind === 'approval' && Boolean(item.value.approval_revision_token && item.value.approval_source_hash)
  const canApprove = !editing && (draft ? canSend : boundApproval || item.kind === 'proposal' && !reviewProposal(item.value))
  const canDiscard = item.kind === 'draft' || item.kind === 'proposal' || boundApproval
  const content = draft ? <>
    <div className={styles.addresses}>
      <p className={styles.quiet}>{tOptions('version')} {draft.version}</p>
      {sender?.address?.email ? <p>{tOptions('from')}: {sender.address.email}</p> : null}
      <p>{tOptions('to')}: {draft.to_addrs.map(address => address.email).join(', ') || tOptions('noRecipients')}</p>
      {draft.cc_addrs.length ? <p>Cc: {draft.cc_addrs.map(address => address.email).join(', ')}</p> : null}
      {draft.bcc_addrs.length ? <p>Bcc: {draft.bcc_addrs.map(address => address.email).join(', ')}</p> : null}
    </div>
    <div className={styles.stack}>
      {[draft.body_text, ...alternatives.map(alternative => alternative.body_text)].map((body, index) =>
        <div key={index} id={alternatives.length ? `${optionId}-panel-${index}` : undefined}
          role={alternatives.length ? 'tabpanel' : undefined} aria-labelledby={alternatives.length ? `${optionId}-tab-${index}` : undefined}
          className={index === (selectedAlternative === null ? 0 : selectedAlternative + 1) ? undefined : styles.hidden}
          aria-hidden={index !== (selectedAlternative === null ? 0 : selectedAlternative + 1)}>{body}</div>)}
    </div>
    {alternativeSwitch}
    {draft.body_html ? <>
      <Alert density="compact" icon="status.info" description={tOptions('formattedDraft')} />
      <Accordion type="single" collapsible data-decision-source="">
        <AccordionItem value="source"><AccordionTrigger>{tOptions('htmlSource')}</AccordionTrigger>
          <AccordionContent><CodeBlock label={tOptions('htmlSource')} maxHeight="lg" wrap>{draft.body_html}</CodeBlock></AccordionContent>
        </AccordionItem>
      </Accordion>
    </> : null}
    {draft.attachments.length ? <ul className={styles.files}>{draft.attachments.map(attachment => <li key={attachment.asset_id}>{attachment.filename || tOptions('attachment')} · {tOptions('version')} {attachment.version}</li>)}</ul> : null}
  </> : item.kind === 'approval' ? <>
    <p>{tApproval('origin')}</p>
    <p>{tApproval(item.value.plan_json.policy_reason === 'matrix_not_saved_requires_approval' ? 'unsavedReason' : 'reason')}</p>
    <ApprovalFields fields={approvalCall(item.value).arguments} />
  </> : item.kind === 'info' ? <>
    {typeof item.value.metadata.decision_question === 'string' ? <p className={styles.question}>{item.value.metadata.decision_question}</p> : null}
    <p>{item.value.reason}</p>
    {item.value.metadata.urgency === 'time_critical' ? <p className={styles.quiet}>{tInfo('timeCritical')}</p> : null}
  </> : item.kind === 'question' ? <>
    {item.value.subtitle ? <p className={styles.quiet}>{item.value.subtitle}</p> : null}
    <p>{item.value.reason}</p>
  </> : item.kind === 'proposal' ? <>
    {item.value.summary ? <p className={styles.quiet}>{item.value.summary}</p> : null}
    <p>{item.value.final_text || item.value.original_text}</p>
    {item.value.auto_execute ? <p className={styles.quiet}>{tOptions('autoExecute')}</p> : null}
    {mailProposal(item.value) ? <p className={styles.quiet}>{tOptions('reviewMail')}</p> : null}
  </> : null
  const details = item.kind === 'approval' ? null : <DecisionDetails
    createdAt={draft?.created_at ?? (item.kind === 'proposal' ? item.value.created_at : item.kind === 'info' || item.kind === 'question' ? String(item.value.metadata.created_at ?? '') : null)}
    origin={item.kind === 'proposal' ? 'proposal' : 'unknown'}
    reason={item.kind === 'proposal' ? item.value.summary : item.kind === 'info' || item.kind === 'question' ? item.value.reason : null}
    context={draft ? draft.decision_context ?? { origin: 'unknown', chat_href: null, reply: null } : undefined} />
  const body = <>
    {draft && editing ? <Composer inline open draftId={draft.id} contactId={draft.contact_id}
      onOpenChange={setEditing} onSaved={onDraftSaved} /> : <div className={styles.content}>{content}</div>}
    {item.kind !== 'approval' ? <div className={styles.extras}>
    {details}
    <DecisionComment text={comment} onTextChange={setComment} onSave={saveCurrentComment} disabled={disabled} maxLength={draft ? 2000 : undefined} />
    </div> : null}
  </>
  const size = table ? 'sm' : 'md'
  const actions = <>
    {draft ? <Button size={size} variant="secondary" disabled={disabled || editing} onClick={() => setEditing(true)}>{tOptions('edit')}</Button> : null}
    {item.kind === 'info' ? <>
      <Button size={size} variant="secondary" asChild><Link href={item.value.href}>{tInfo('open')}</Link></Button>
      <Button size={size} disabled={disabled} onClick={() => act(item, 'done', comment)}>{tInfo('done')}</Button>
    </> : null}
    {canDiscard ? <Button size={size} variant="secondary" disabled={disabled || editing} onClick={() => act(item, 'discard', comment)}>{tApproval('reject')}</Button> : null}
    {item.kind === 'approval' ? <>
      <Button size={size} disabled={disabled || !boundApproval} onClick={() => act(item, 'approve')}>{tApproval('approve')}</Button>
      <Button size={size} variant="ghost" asChild><Link href="/settings/sara/proactive">{tApproval('settings')}</Link></Button>
    </> : null}
    {draft ? <Button size={size} disabled={disabled || editing || !canSend} onClick={() => act(item, 'approve', comment, selected ? selectedAlternative : null)}>{tOptions('send')}</Button> : null}
    {item.kind === 'proposal' ? reviewProposal(item.value)
      ? <Button size={size} variant="secondary" asChild><Link href="/proposals">{tOptions('openProposals')}</Link></Button>
      : <Button size={size} disabled={disabled} onClick={() => act(item, 'approve', comment, selected ? selectedAlternative : null)}>{tOptions('approveProposal')}</Button> : null}
    {item.kind === 'question' ? <Button size={size} asChild><Link href={item.value.href}>{tOptions('answer')}</Link></Button> : null}
  </>
  const swipe = item.kind === 'info' && !disabled ? () => act(item, 'done', comment) : canApprove && canDiscard && !disabled
    ? (direction: 'left' | 'right') => act(item, direction === 'right' ? 'approve' : 'discard', comment, direction === 'right' && selected ? selectedAlternative : null) : undefined
  if (table) return <TableRow>
    <TableCell className={styles.kindCell}>{itemLabel}</TableCell>
    <TableCell className={styles.contentCell}><div className={styles.cardParts}><div className={styles.cardHead}><h2 className={styles.rowTitle}>{displayedTitle}</h2>{draft ? <DraftAgeLine draft={draft} /> : null}</div><div>{body}</div></div></TableCell>
    <TableCell className={styles.actionCell}><div className={styles.buttons}>{actions}</div></TableCell>
    <TableCell />
  </TableRow>
  return <DecisionCard key={item.key} title={displayedTitle} label={itemLabel} disabled={disabled}
    swipeApproveLabel={item.kind === 'approval' ? tApproval('approve') : undefined}
    swipeDoneLabel={item.kind === 'info' ? tInfo('done') : undefined}
    subheading={draft ? <DraftAgeLine draft={draft} /> : null} onSwipe={swipe} swipeLabel={item.kind === 'info' ? tInfo('swipeDone') : item.kind === 'approval' ? tApproval('swipe') : undefined} actions={actions}>{body}</DecisionCard>
}

export function DecideView() {
  const tOptions = useTranslations('common.decideOptions')
  const tApproval = useTranslations('common.decideApproval')
  const router = useRouter()
  const pathname = usePathname()
  const search = useSearchParams()
  const table = search.get('view') === 'table'
  const { scope } = useWorkReadScope()
  const scopeKey = JSON.stringify(scope)
  const currentScope = useRef(scopeKey)
  currentScope.current = scopeKey
  const queryClient = useQueryClient()
  const { refreshNotifications } = useNotifications()
  const [skeletonScope, setSkeletonScope] = useState<string | null>(null)
  const [edgeScope, setEdgeScope] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const [currentKey, setCurrentKey] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [afterDiscard, setAfterDiscard] = useState<{ scopeKey: string; item: Decision; text: string } | null>(null)
  const feedbackRequest = useRef<{ text: string; target: string; id: string } | null>(null)
  const [completed, setCompleted] = useState<CompletedDecision[]>([])
  const stagedAlternative = useRef(new Map<string, { source: Decision & { kind: 'draft' }; draft: OutboundDraft; index: number }>())
  const [mailSort, setMailSort] = useState<'asc' | 'desc' | null>(null)
  const inFlight = useRef(false)
  const requests = useRef(new Map<string, string>())
  const hasScope = Boolean(scope)
  const isCurrent = useCallback(() => hasScope && currentScope.current === scopeKey, [scopeKey, hasScope])
  const reads = useQuery({
    queryKey: ['decide', scopeKey, 'snapshot'],
    enabled: Boolean(scope),
    retry: retryRead,
    queryFn: async ({ signal }) => {
      const [drafts, proposals, questions, approvals] = await Promise.all([
        readInScope(signal, isCurrent, () => outboundApi.drafts({ limit: 100 })),
        readInScope(signal, isCurrent, () => getProposals({ status: 'proposed', tenant_id: scope!.tenantId })),
        readInScope(signal, isCurrent, () => getStartOverview({ scope: scope!, signal })),
        readInScope(signal, isCurrent, () => getApprovals({ status: 'pending', background_only: true })),
      ])
      if (drafts.total > drafts.items.length && !drafts.next_cursor) throw new Error('Draft continuation unavailable')
      const items: Decision[] = [
        ...approvals.approvals.map(value => ({ key: `approval:${value.id}`, kind: 'approval' as const, value })),
        ...drafts.items.map(value => ({ key: `draft:${value.id}`, kind: 'draft' as const, value })),
        ...proposals.map(value => ({ key: `proposal:${value.id}`, kind: 'proposal' as const, value })),
        ...questions.blocks.attention_queue.items.filter(value => typeof value.metadata.ask_id === 'string')
          .map(value => ({ key: `question:${value.metadata.ask_id}`, kind: 'question' as const, value })),
        ...questions.blocks.attention_queue.items.filter(value => value.kind === 'info' && value.metadata.needs_decision === true)
          .map(value => ({ key: `info:${value.metadata.notification_id}`, kind: 'info' as const, value })),
      ]
      if (signal.aborted || !isCurrent()) throw new DOMException('Decide scope retired', 'AbortError')
      return { scopeKey, items, draftTotal: drafts.total, cursor: drafts.next_cursor ?? null }
    },
  })

  useEffect(() => {
    if (!reads.data || reads.data.scopeKey !== scopeKey || !isCurrent()) return
    // Failed refreshes never replace the last successful same-scope snapshot or its pages.
    setSnapshot({ ...reads.data, revision: reads.dataUpdatedAt })
  }, [reads.data, reads.dataUpdatedAt, scopeKey, isCurrent])

  useEffect(() => {
    requests.current.clear()
    stagedAlternative.current.clear()
    return () => { void queryClient.cancelQueries({ queryKey: ['decide', scopeKey] }) }
  }, [scopeKey, queryClient])

  const activeSnapshot = snapshot?.scopeKey === scopeKey ? snapshot
    : reads.data?.scopeKey === scopeKey ? { ...reads.data, revision: reads.dataUpdatedAt } : null
  snapshotRef.current = activeSnapshot
  const ready = Boolean(scope) && activeSnapshot !== null
  const visible = ready ? [...activeSnapshot!.items] : []
  if (mailSort) visible.sort((a, b) => {
    const ad = a.kind === 'draft' ? a.value.decision_context?.reply?.date : null
    const bd = b.kind === 'draft' ? b.value.decision_context?.reply?.date : null
    if (!ad) return bd ? 1 : 0
    if (!bd) return -1
    return (Date.parse(ad) - Date.parse(bd)) * (mailSort === 'asc' ? 1 : -1)
  })
  const onDraftSaved = useCallback((draft: OutboundDraft) => {
    if (!isCurrent()) return
    setSnapshot(previous => previous?.scopeKey === scopeKey ? { ...previous, items: previous.items.map(item =>
      item.kind === 'draft' && item.value.id === draft.id ? { ...item, value: { ...item.value, ...draft } } : item) } : previous)
  }, [scopeKey, isCurrent])
  const draftTotal = ready ? activeSnapshot!.draftTotal : 0
  const cursor = ready ? activeSnapshot!.cursor : null

  useEffect(() => {
    setSkeletonScope(null)
    if (!hasScope || ready) return
    const timer = window.setTimeout(() => { if (isCurrent()) setSkeletonScope(scopeKey) }, 300)
    return () => window.clearTimeout(timer)
  }, [hasScope, ready, scopeKey, isCurrent])

  useEffect(() => {
    setEdgeScope(null)
    let active = true
    let timer: number | undefined
    const pending = () => isCurrent() && queryClient.getQueryCache()
      .findAll({ queryKey: ['decide', scopeKey] })
      .some(query => query.state.fetchStatus === 'fetching' || query.state.fetchStatus === 'paused')
    const update = () => {
      if (!active) return
      if (pending()) {
        if (timer === undefined) timer = window.setTimeout(() => {
          if (pending()) setEdgeScope(scopeKey)
        }, 5000)
      } else {
        window.clearTimeout(timer)
        timer = undefined
        setEdgeScope(null)
      }
    }
    // Query creation can notify synchronously while DecisionItem is rendering.
    const notify = notifyManager.batchCalls(update)
    const stop = queryClient.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey[0] === 'decide' && query.queryKey[1] === scopeKey) notify()
    })
    update()
    return () => { active = false; stop(); window.clearTimeout(timer) }
  }, [queryClient, scopeKey, isCurrent])
  const index = Math.max(0, visible.findIndex(item => item.key === currentKey))
  const current = visible[index]
  const loadedDrafts = visible.filter(item => item.kind === 'draft').length
  const disabled = busy || reads.isFetching || afterDiscard?.scopeKey === scopeKey

  const loadMore = async () => {
    const before = snapshotRef.current
    if (!ready || !before || !cursor || inFlight.current || reads.isFetching) return
    inFlight.current = true
    setBusy(true)
    try {
      const page = await queryClient.fetchQuery({
        queryKey: ['decide', scopeKey, 'draft-page', before.revision, cursor],
        retry: retryRead,
        queryFn: ({ signal }) => readInScope(signal, () => isCurrent()
          && snapshotRef.current === before, () => outboundApi.drafts({ limit: 100, cursor })),
      })
      if (!isCurrent() || snapshotRef.current !== before) return
      const known = new Set(before.items.filter(item => item.kind === 'draft').map(item => item.value.id))
      for (const draft of page.items) known.add(draft.id)
      if (page.next_cursor === cursor || (!page.next_cursor && known.size !== page.total)) {
        // A changing collection is reread atomically; never publish a falsely complete last page.
        void reads.refetch()
        return
      }
      setSnapshot(previous => {
        if (!previous || previous.scopeKey !== scopeKey || previous !== before) return previous
        const keys = new Set(previous.items.map(item => item.key))
        return { ...previous, draftTotal: page.total, cursor: page.next_cursor ?? null,
          items: [...previous.items, ...page.items.filter(value => !keys.has(`draft:${value.id}`))
            .map(value => ({ key: `draft:${value.id}`, kind: 'draft' as const, value }))] }
      })
    } catch { /* Query retries read failures; retired reads never change the visible snapshot. */ }
    finally { inFlight.current = false; setBusy(false) }
  }

  const requestFor = (key: string) => {
    let id = requests.current.get(key)
    if (!id) { id = crypto.randomUUID(); requests.current.set(key, id) }
    return id
  }
  const saveAcceptedChoice = async (input: Parameters<typeof outboundApi.decisionFeedback>[0]) => {
    try { await outboundApi.decisionFeedback(input) }
    catch {
      const retry = () => { if (isCurrent()) void outboundApi.decisionFeedback(input).catch(showFailure) }
      const showFailure = () => { toast({ title: tOptions('feedbackFailed'), variant: 'destructive',
        action: <Button variant="secondary" onClick={retry}>{tOptions('retryFeedback')}</Button> }) }
      if (isCurrent()) showFailure()
    }
  }
  const choiceReasons = (item: Decision): DecisionReasonChip[] => [
    { source: 'standard', key: 'not_needed', text: tOptions('not_needed') },
    { source: 'standard', key: 'redundant', text: tOptions('redundant') },
    ...(item.kind === 'draft' ? item.value.decision_options?.rejection_reasons ?? [] : [])
      .map((text, index) => ({ source: 'sara' as const, key: `sara:${index}`, text })),
  ]
  const saveDiscardChoice = async (chips: DecisionReasonChip[], text?: string) => {
    const value = afterDiscard
    if (!value || !isCurrent() || value.item.kind === 'approval') return
    const payloadKey = JSON.stringify([value.item.key, chips, text ?? null])
    if (feedbackRequest.current?.text !== payloadKey || feedbackRequest.current.target !== value.item.key)
      feedbackRequest.current = { text: payloadKey, target: value.item.key, id: crypto.randomUUID() }
    try {
      await outboundApi.decisionFeedback({ kind: value.item.kind, target_id: feedbackId(value.item),
        request_id: feedbackRequest.current.id, choice: 'rejected', reason_chips: chips,
        ...(text?.trim() ? { text } : {}), decision: 'discard',
        ...(value.item.kind === 'draft' ? { version: value.item.value.version,
          option_set_id: value.item.value.decision_options?.id ?? null } : {}) })
    } catch (cause) {
      if (isCurrent()) toast({ title: tOptions('feedbackFailed'), variant: 'destructive' })
      throw cause
    }
    if (value.item.kind === 'proposal' && text?.trim()) await updateProposal(value.item.value.id, { feedback_notes: text })
    if (!isCurrent()) return
    setCompleted(previous => [...previous, { scopeKey, key: value.item.key, title: title(value.item, tOptions('noSubject')),
      chosen: [tOptions('rejected'), ...chips.map(chip => chip.text), ...(text?.trim() ? [text] : [])].join(' · ') }])
    setAfterDiscard(null)
  }
  const act = async (item: Decision, command: Command, comment = '', alternativeIndex: number | null = null) => {
    if (!isCurrent() || !ready || disabled || inFlight.current || item.kind === 'question') return
    if (command === 'approve' && item.kind === 'proposal' && reviewProposal(item.value)) return
    if ((item.kind === 'info') !== (command === 'done')) return
    inFlight.current = true
    setBusy(true)

    const staged = stagedAlternative.current.get(item.key)
    const choiceSource = staged && item.kind === 'draft' && staged.draft.version === item.value.version ? staged.source : item
    const chosenIndex = choiceSource !== item && staged ? staged.index : alternativeIndex
    const optionSet = choiceSource.kind === 'draft' ? choiceSource.value.decision_options : null
    const alternative = chosenIndex === null ? null : optionSet?.alternatives[chosenIndex]
    const requestKey = `${command}:${choiceSource.key}:${choiceSource.kind === 'draft' ? choiceSource.value.version : choiceSource.kind === 'proposal' ? choiceSource.value.updated_at : ''}:${command === 'approve' ? chosenIndex ?? 'draft' : ''}`
    const requestId = requestFor(requestKey)
    try {
      if (comment.trim() && item.kind === 'info') {
        const target = item.key
        if (feedbackRequest.current?.text !== comment || feedbackRequest.current.target !== target)
          feedbackRequest.current = { text: comment, target, id: crypto.randomUUID() }
        await saveComment(item, comment, feedbackRequest.current.id)
      }
      if (item.kind === 'info') {
        const id = item.value.metadata.notification_id
        if (typeof id !== 'string') return
        await dismissNotification(id, { action: 'done' })
        queryClient.setQueryData<Snapshot>(['decide', scopeKey, 'snapshot'], previous => previous ? { ...previous, items: previous.items.filter(value => value.key !== item.key) } : previous)

        void Promise.all([
          queryClient.invalidateQueries({ queryKey: ['start'] }),
          queryClient.invalidateQueries({ queryKey: ['work', 'sara-info'] }),
          refreshNotifications(),
        ])
      } else if (item.kind === 'approval') {
        const binding = { id: item.value.id, approval_revision_token: item.value.approval_revision_token!,
          approval_source_hash: item.value.approval_source_hash! }
        if (!binding.approval_revision_token || !binding.approval_source_hash) return
        if (command === 'approve') {
          const result = await approvePendingAction({ ...binding, execution_mode: 'execute_now' })
          if (isCurrent()) {
            if (result.executed !== true) toast({ title: tApproval('notExecuted'), variant: 'destructive' })
            setCompleted(previous => [...previous, { scopeKey, key: item.key, title: title(item, tOptions('noSubject')),
              chosen: tApproval(result.executed === true ? 'executed' : 'notExecuted') }])
          }
        } else {
          await rejectPendingAction(binding)
          if (isCurrent()) setCompleted(previous => [...previous, { scopeKey, key: item.key,
            title: title(item, tOptions('noSubject')), chosen: tApproval('rejected') }])
        }
        if (isCurrent()) {
          queryClient.setQueryData<Snapshot>(['decide', scopeKey, 'snapshot'], previous => previous
            ? { ...previous, items: previous.items.filter(value => value.key !== item.key) } : previous)
          void Promise.all([queryClient.invalidateQueries({ queryKey: ['start'] }), refreshNotifications()])
        }
      } else if (item.kind === 'draft') {
        if (command === 'approve') {
          // Only this owner gesture approves this rendered DTO. Read retries never replay a write.
          let approved = item.value
          if (alternative && optionSet) {
            approved = staged && staged.source === choiceSource ? staged.draft
              : await outboundApi.chooseDraftAlternative(item.value.id, item.value.version,
                requestFor(`alternative:${requestKey}`),
                optionSet.id, chosenIndex!)
            stagedAlternative.current.set(item.key, { source: choiceSource as Decision & { kind: 'draft' }, draft: approved, index: chosenIndex! })
            onDraftSaved({ ...approved, decision_options: null })
          }
          if (!isCurrent()) return
          await outboundApi.sendDraft({ draft_id: approved.id, draft_version: approved.version, request_id: requestId })
          if (!isCurrent()) return
          const choice: DecisionChoice = { choice: alternative ? 'alternative' : 'accepted_as_is',
            option_set_id: optionSet?.id ?? null, alternative_index: alternative ? chosenIndex : null,
            alternative_label: alternative?.label ?? null, reason_chips: [] }
          const feedbackInput = { kind: 'draft' as const, target_id: approved.id, version: approved.version,
            request_id: requestFor(`choice:${requestKey}`),
            ...choice, ...(comment.trim() ? { text: comment } : {}) }
          await saveAcceptedChoice(feedbackInput)
          stagedAlternative.current.delete(item.key)
          if (isCurrent()) setCompleted(previous => [...previous, { scopeKey, key: item.key,
            title: alternative?.subject ?? title(item, tOptions('noSubject')), chosen: alternative?.label ?? tOptions('accepted') }])

        } else {
          await outboundApi.discardDraft(item.value.id, item.value.version, requestId, ...(comment.trim() ? [comment] : []))

        }
      } else {
        if (command === 'approve') {
          await acceptProposal(item.value.id)
          await saveAcceptedChoice({ kind: 'proposal', target_id: item.value.id,
            request_id: requestFor(`choice:${requestKey}`),
            choice: 'accepted_as_is', reason_chips: [], ...(comment.trim() ? { text: comment } : {}) })
          if (isCurrent()) setCompleted(previous => [...previous, { scopeKey, key: item.key, title: title(item, tOptions('noSubject')), chosen: tOptions('accepted') }])
        }
        else await rejectProposal(item.value.id, comment)

      }
      if (!isCurrent()) return
      if (command === 'discard' && item.kind !== 'approval') setAfterDiscard({ scopeKey, item, text: comment })
      setSnapshot(previous => previous?.scopeKey === scopeKey ? { ...previous,
        draftTotal: item.kind === 'draft' ? Math.max(0, previous.draftTotal - 1) : previous.draftTotal,
        items: previous.items.filter(value => value.key !== item.key) } : previous)
    } catch {
      if (isCurrent() && item.kind === 'approval') toast({ title: tApproval('choiceFailed'), variant: 'destructive' })
      if (isCurrent()) void reads.refetch()
      // Reconcile 409 and uncertain outcomes by reading only; no automatic write replay or approval.
    } finally { inFlight.current = false; setBusy(false) }
  }

  const showView = (view: string) => {
    const params = new URLSearchParams(search.toString())
    params.set('view', view)
    router.replace(`${pathname}?${params}`, { scroll: false })
  }
  const head = (sortable: boolean) => <TableHeader><TableRow>
    <TableHead>{tOptions('type')}</TableHead>
    {sortable ? <TableHead sortDirection={mailSort === 'asc' ? 'ascending' : mailSort === 'desc' ? 'descending' : 'none'}>
      <TableSortButton aria-label={tOptions('sortDate')} sortDirection={mailSort === 'asc' ? 'ascending' : mailSort === 'desc' ? 'descending' : 'none'}
        onClick={() => setMailSort(value => value === 'asc' ? 'desc' : 'asc')}>{tOptions('mailHeading')}{mailSort === 'asc' ? ' ' + tOptions('ascending') : mailSort === 'desc' ? ' ' + tOptions('descending') : ''}</TableSortButton>
    </TableHead>
      : <TableHead>{tOptions('content')}</TableHead>}
    <TableHead>{tOptions('choice')}</TableHead><TableHead>{tOptions('chosen')}</TableHead>
  </TableRow></TableHeader>
  // Everything that waits; what is not loaded yet are further drafts.
  const total = draftTotal + visible.length - loadedDrafts
  const loaded = visible.length
  const count = !table && current
    ? tOptions(loaded < total ? 'positionLoaded' : 'position', { position: index + 1, total, loaded })
    : tOptions(loaded < total ? 'countLoaded' : 'count', { total, loaded })
  const drafts = ready ? <div className={styles.drafts}>
    <p>{count}{mailSort && cursor ? ` · ${tOptions('sortedLoaded')}` : ''}</p>
    {cursor ? <Button variant="neutral" disabled={disabled} onClick={() => void loadMore()}>{tOptions('loadMore')}</Button> : null}
  </div> : null

  return <main className={styles.page}>
    {hasScope && edgeScope === scopeKey ? <div aria-hidden="true" className={styles.edge} /> : null}
    <div className={styles.column}>
      <div className={styles.narrow}>
      <PageHeader title={tOptions('pageTitle')}
        actions={<>
          <Button variant="neutral" leadingIcon="action.refresh" disabled={disabled} onClick={() => void reads.refetch()}>{tOptions('refresh')}</Button>
          <SegmentedControl label={tOptions('view')} semantics="group" value={table ? 'table' : 'cards'} onValueChange={showView}
            options={[{ value: 'cards', label: tOptions('cards') }, { value: 'table', label: tOptions('table') }]} />
        </>} />
      {!table && !ready && hasScope && skeletonScope === scopeKey ? <div aria-hidden="true"><Card size="lg"><div className={styles.cardParts}>
          <div className={styles.cardHead}><span className={styles.lineShort}><Skeleton size="xs" /></span><span className={styles.lineLong}><Skeleton size="md" /></span></div>
          <div className={`${styles.cardBody} ${styles.cardHead}`}>{[0, 1, 2, 3].map(row => <Skeleton key={row} size="sm" />)}<span className={styles.lineLong}><Skeleton size="sm" /></span></div>
          <div className={styles.cardFoot}><span className={styles.lineLong}><Skeleton size="lg" /></span></div>
        </div></Card></div> : null}
      {afterDiscard?.scopeKey === scopeKey ? <Card key={afterDiscard.item.key}>
        <h2 className={styles.rowTitle}>{title(afterDiscard.item, tOptions('noSubject'))}</h2>
        <DecisionComment afterDiscard text={afterDiscard.text} onTextChange={text => setAfterDiscard(value => value ? { ...value, text } : null)}
          reasons={choiceReasons(afterDiscard.item)} onChooseReasons={saveDiscardChoice}
          onSkip={() => saveDiscardChoice([])} onSave={() => saveDiscardChoice([], afterDiscard.text)} />
      </Card> : null}
      {ready && !visible.length && draftTotal === 0 && !cursor ? <StateNotice kind="empty" message={tOptions('empty')} /> : null}
      {ready && !table && current ? <div className={styles.bar}>
        <nav className={styles.stepper} aria-label={tOptions('stepper')}>
          <Button variant="neutral" leadingIcon="navigation.chevronLeft" disabled={index === 0 || busy} onClick={() => setCurrentKey(visible[index - 1].key)}>{tOptions('previous')}</Button>
          <Button variant="neutral" trailingIcon="navigation.chevronRight" disabled={index >= visible.length - 1 || busy} onClick={() => setCurrentKey(visible[index + 1].key)}>{tOptions('next')}</Button>
        </nav>
        {drafts}
      </div> : drafts}
      {ready && !table && current ? <DecisionItem key={current.key} item={current} table={false} disabled={disabled} scopeKey={scopeKey} isCurrent={isCurrent} onDraftSaved={onDraftSaved} act={(value, command, comment, alternativeIndex) => void act(value, command, comment, alternativeIndex)} /> : null}
      </div>
      {table && !ready && hasScope && skeletonScope === scopeKey ? <div aria-hidden="true"><Table>{head(false)}<TableBody>{[0, 1, 2].map(row => <TableRow key={row}>
          <TableCell className={styles.kindCell}><Skeleton size="sm" /></TableCell>
          <TableCell className={styles.contentCell}><div className={styles.cardHead}><span className={styles.lineLong}><Skeleton size="sm" /></span><Skeleton size="lg" /></div></TableCell>
          <TableCell><Skeleton size="lg" /></TableCell><TableCell />
        </TableRow>)}</TableBody></Table></div> : null}
      {ready && table && (visible.length || completed.some(item => item.scopeKey === scopeKey)) ? <Table>
        <TableCaption visuallyHidden>{tOptions('tableTitle')}</TableCaption>{head(true)}<TableBody>
        {visible.map(item => <DecisionItem key={item.key} item={item} table disabled={disabled} scopeKey={scopeKey} isCurrent={isCurrent} onDraftSaved={onDraftSaved} act={(value, command, comment, alternativeIndex) => void act(value, command, comment, alternativeIndex)} />)}
        {completed.filter(item => item.scopeKey === scopeKey).map(item => <TableRow key={`completed:${item.key}`}>
          <TableCell /><TableCell className={styles.contentCell}><h2 className={styles.rowTitle}>{item.title}</h2></TableCell>
          <TableCell /><TableCell>{item.chosen}</TableCell>
        </TableRow>)}
      </TableBody></Table> : null}
    </div>
  </main>
}
