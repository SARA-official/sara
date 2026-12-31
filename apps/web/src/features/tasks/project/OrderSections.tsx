'use client'

/**
 * What the task drawer shows for an order, in the order of the v7 drawer: proposal box, signal,
 * properties, then why / what / how, checks, result, links, attempts and origin.
 */

import { useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger, AlertDialog, AlertDialogContent, Badge, Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Field, Input, SaraIcon, Select, SelectContent,
  SelectItem, SelectTrigger, SelectValue, StackedBarSwatch, Switch, Textarea, type IconName,
} from '@/design-system'
import { ORDER_CLOSED_STATES, ORDER_OPEN_STATES, workApi, type CheckPatch, type OrderCheck, type OrderDetail, type OrderLinkKind, type OrderProject, type OrderVerdict, type SessionMode } from '@/lib/api/work-orders'

import { useOrder, useOrderBasis, useProjectTopics, useProjectWrite, useTopic } from '../data/use-project'
import { useTaskAssigneeOptions } from '../data/use-task-assignee-options'
import { PropertyRow } from '../panes/detail/PropertyRow'
import { TaskMobileProperty } from '../panes/detail/TaskMobileProperty'
import { TaskPropertyChoiceList, type TaskPropertyChoiceOption } from '../panes/detail/TaskPropertyChoiceList'
import propertyStyles from '../panes/detail/PropertyRow.module.css'
import detailStyles from '../panes/detail/TaskDetail.module.css'
import { BriefNote, BriefText } from './Brief'
import { PINNED_TAGS } from './pinned-tag-names'
import { isQuestion } from './brief-text'
import { OrderPicker, OrderQuestionDialog, type OrderQuestion } from './OrderDialogs'
import { toneOf } from './order-states'
import { OrderStateMark, ReadFailure, RowsSkeleton, useStateLine, useWaitingLine } from './parts'
import { useIsOwner, useWorkDates } from './ProjectContext'
import { RELEASE_CHOICES, releaseOf, releaseRuleValue } from './release-rule'
import { projectHref } from './project-url'
import { topicOptions } from './topic-options'
import { RuleText } from './TopicRules'
import styles from './order.module.css'
import { ProjectLink } from './ProjectLink'
import { QuestionBox } from './QuestionBox'
import { useActionSize } from './use-phone'

interface SectionsProps {
  orderId: string
  project: OrderProject
  mobile: boolean
  onNavigate: (orderId: string) => void
}
const NONE = 'none'
const SESSION_MODES: readonly SessionMode[] = ['automatic', 'continue', 'new']
const isClosed = (detail: OrderDetail) => (ORDER_CLOSED_STATES as readonly string[]).includes(detail.order.state)
/** Has a result, whether the owner has looked at it or not. */
const hasResult = (detail: OrderDetail) => isClosed(detail) || detail.order.state === 'accepted'
/** Working states a person sets by hand; "In Abnahme" is where the acceptor puts it. */
const SETTABLE = ORDER_OPEN_STATES.filter((state) => state !== 'in_acceptance')

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className={detailStyles.descriptionSection}>
      <div className={detailStyles.sectionHeading}>
        <h2 className={detailStyles.sectionTitle}>{title}</h2>
        {aside}
      </div>
      <div className={styles.sectionBody}>{children}</div>
    </section>
  )
}

interface EditorProps {
  assigneeEditor: ReactNode
  onEditorOpen: (open: boolean) => void
}

/**
 * The order in the drawer. A proposal is read first (question, why, what, checks) and its mostly
 * empty properties are folded at the end; an accepted order starts with its state and properties.
 */
export function OrderDetailView(props: SectionsProps & EditorProps) {
  const t = useTranslations('tasks.project')
  const query = useOrder(props.orderId)
  const [open, setOpen] = useState('')
  if (query.isError) return <ReadFailure error={query.error} onRetry={() => void query.refetch()} />
  if (!query.data) return <div className={styles.top}><RowsSkeleton rows={6} /></div>
  const properties = <OrderProperties {...props} />
  if (query.data.order.state !== 'inbox') return <><OrderSignals {...props} />{properties}<OrderBody {...props} /></>
  return (
    <>
      <OrderSignals {...props} />
      <OrderBody {...props} proposal />
      <Accordion collapsible onValueChange={setOpen} type="single" value={open} variant="plain">
        <AccordionItem value="properties">
          <AccordionTrigger>{t('order.properties')}</AccordionTrigger>
          <AccordionContent>{properties}</AccordionContent>
        </AccordionItem>
      </Accordion>
    </>
  )
}

function OrderSignals({ orderId, project, onNavigate }: SectionsProps) {
  const size = useActionSize()
  const t = useTranslations('tasks.project')
  const detail = useOrder(orderId).data
  const write = useProjectWrite(orderId)
  const [question, setQuestion] = useState<OrderQuestion | null>(null)
  const own = useIsOwner()
  const stateLine = useStateLine()
  const waitingLine = useWaitingLine()
  if (!detail) return null
  const { order } = detail
  const closed = isClosed(detail)
  const busy = write.isPending
  const line = stateLine(order)
  /* The box above asks the question already; here it is enough to say whose answer is missing. */
  const asked = order.tags.some((tag) => tag.name === PINNED_TAGS.questions)
  const accepting = order.state === 'in_review' || order.state === 'in_acceptance'
  const forOwner = order.acceptor?.kind !== 'employee'
  const asking = isQuestion(order.title)
  /* What sent it back is what the next run is about: it stands on top until the order is handed over again. */
  const before = detail.runs.find((run) => run.number === order.run - 1)
  const returned = order.state === 'open' || order.state === 'in_progress' ? [before?.release, before?.verdict].find((verdict) => verdict?.result === 'returned') ?? null : null
  const update = (patch: Parameters<typeof workApi.updateOrder>[1]) => write.mutate(() => workApi.updateOrder(orderId, patch))
  return (
    <div className={styles.top}>
      <QuestionBox order={order} />
      {order.state === 'inbox' && asking ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button disabled={busy} size={size} trailingIcon="action.expand" variant="ghost">{t('inboxPage.asProposal')}</Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start" density="compact">
            <DropdownMenuItem icon="action.approve" onSelect={() => write.mutate(() => workApi.inbox(orderId, { action: 'accept' }))}>{t('inboxPage.accept')}</DropdownMenuItem>
            <DropdownMenuItem icon="action.close" onSelect={() => write.mutate(() => workApi.inbox(orderId, { action: 'dismiss' }))}>{t('inboxPage.drop')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : order.state === 'inbox' ? (
        <div className={styles.box} data-tone="attention">
          <p className={styles.boxTitle}>{t('order.inboxTitle')}</p>
          <p className={styles.boxText}>{t('order.inboxBody', { name: order.createdBy?.name ?? t('nobody') })}</p>
          <div className={styles.actions}>
            <Button disabled={busy} onClick={() => write.mutate(() => workApi.inbox(orderId, { action: 'accept' }))} size={size}>{t('inboxPage.accept')}</Button>
            <Button disabled={busy} onClick={() => write.mutate(() => workApi.inbox(orderId, { action: 'dismiss' }))} size={size} variant="secondary">{t('inboxPage.drop')}</Button>
          </div>
        </div>
      ) : null}
      {order.assignee?.kind === 'employee' && order.assignee.harness !== 'sara' && !order.held && detail.attempts.length === 0 && ['open', 'in_progress'].includes(order.state) ? (
        <p className={styles.hint} role="note">{t('order.notStarted', { name: order.assignee.name })}</p>
      ) : null}
      {order.held && order.state === 'open' ? (
        <div className={styles.box} data-tone={own ? 'attention' : undefined}>
          <p className={styles.boxTitle}>{t('held.title')}</p>
          {own ? (
            <>
              <p className={styles.boxText}>{t('held.body', { name: order.assignee?.name ?? t('nobody') })}</p>
              <div className={styles.actions}><Button disabled={busy} loading={busy} onClick={() => write.mutate(() => workApi.letGoOn(orderId))} size={size}>{t('held.release')}</Button></div>
            </>
          ) : null}
        </div>
      ) : null}
      {order.state === 'waiting' ? (
        <div className={styles.box}>
          <p className={styles.boxTitle}>{(asked && order.waitingFor ? t('list_.waitingOn', { name: order.waitingFor.name }) : waitingLine(order)) ?? t('state.waiting')}</p>
          {/* The answer above takes the order back to where it was asked, building or acceptance. */}
          {asked && order.waitingFor ? null : <div className={styles.actions}>
            <Button disabled={busy} onClick={() => update({ state: 'in_progress' })} size={size} variant="secondary">{t('state.in_progress')}</Button>
            <Button onClick={() => setQuestion({ kind: 'waiting', order })} size={size} variant="ghost">{t('edit')}</Button>
          </div>}
        </div>
      ) : null}
      {returned ? (
        <div className={styles.box} data-tone="attention">
          <p className={styles.boxTitle}>{t('line.rework', { run: order.run })}</p>
          <Verdict verdict={returned} />
        </div>
      ) : null}
      {accepting ? (
        <div className={styles.box}>
          <p className={styles.boxTitle}>{order.state === 'in_acceptance' ? line : forOwner ? own ? t('needs.accept') : t('line.readyFor', { name: order.acceptor?.name ?? t('nobody') }) : t('line.readyFor', { name: order.acceptor?.name ?? '' })}</p>
          <p className={styles.boxText}>{t('list_.checks', { met: order.checks.met, total: order.checks.total })}</p>
          <div className={styles.actions}>
            <Button onClick={() => setQuestion({ kind: 'result', order })} size={size} variant={forOwner ? 'primary' : 'secondary'}>{t('order.setFinished')}</Button>
            <Button onClick={() => setQuestion({ kind: 'sendBack', order })} size={size} variant="secondary">{t('order.sendBack')}</Button>
          </div>
        </div>
      ) : null}
      {order.state === 'accepted' ? (
        <div className={styles.box} data-tone={own ? 'attention' : undefined}>
          <p className={styles.boxTitle}>{line}</p>
          <p className={styles.boxText}>{own ? t('approve.waits') : t('approve.waitsOf', { name: project.owner.name })}</p>
          {own ? (
            <div className={styles.actions}>
              <Button disabled={busy} loading={busy} onClick={() => write.mutate(() => workApi.release(project.id, [orderId]))} size={size}>{t('approve.release')}</Button>
              <Button disabled={busy} onClick={() => setQuestion({ kind: 'sendBack', order })} size={size} variant="secondary">{t('approve.back')}</Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {closed ? (
        <div className={styles.box}>
          <OrderStateMark state={order.state} />
          {line ? <p className={styles.boxText}>{order.acceptedBy && order.releasedBy ? `${t('line.acceptedBy', { name: order.acceptedBy.name })}. ` : ''}{line}</p> : null}
          {order.closedReason ? <p className={styles.boxText}>{t('order.reason')}: {order.closedReason}</p> : null}
          {detail.links.filter((link) => (link.kind === 'follow_up_of' && link.direction === 'in') || (link.kind === 'replaced_by' && link.direction === 'out')).map((link) => (
            <p className={styles.boxText} key={link.id}>
              {t(`order.link.${link.kind}_${link.direction === 'in' ? 'in' : 'out'}`)}: <Button appearance="link" onClick={() => onNavigate(link.order.id)} size={size} variant="ghost">{`${link.order.number} ${link.order.title}`}</Button>
            </p>
          ))}
          <div className={styles.actions}><Button disabled={busy} onClick={() => write.mutate(() => workApi.reopen(orderId))} size={size} variant="secondary">{t('order.reopenClosed')}</Button></div>
        </div>
      ) : null}
      <OrderQuestionDialog onClose={() => setQuestion(null)} projectId={project.id} question={question} />
    </div>
  )
}

function OrderProperties({ orderId, project, mobile, assigneeEditor, onEditorOpen }: SectionsProps & EditorProps) {
  const t = useTranslations('tasks.project')
  const tasks = useTranslations('tasks')
  const query = useOrder(orderId)
  const topics = useProjectTopics(project.id)
  const topic = useTopic(query.data?.order.topic?.id ?? '')
  const people = useTaskAssigneeOptions()
  const own = useIsOwner()
  const write = useProjectWrite(orderId)
  const [question, setQuestion] = useState<OrderQuestion | null>(null)
  const detail = query.data
  if (!detail) return null
  const { order } = detail
  const busy = write.isPending
  const update = (patch: Parameters<typeof workApi.updateOrder>[1]) => write.mutate(() => workApi.updateOrder(orderId, patch))
  const choice = (label: string, options: TaskPropertyChoiceOption[], selected: string, onChange: (value: string) => void) => (
    <TaskPropertyChoiceList disabled={busy} emptyMessage={t('noMatch')} label={label} onValueChange={onChange} options={options} searchLabel={tasks('detail.valueSearch.label', { property: label })} searchPlaceholder={tasks('detail.valueSearch.placeholder')} selectedValue={selected} />
  )
  const row = (id: string, label: string, icon: IconName, value: ReactNode, editor: ReactNode, extra: { leading?: ReactNode; empty?: boolean } = {}) => (
    <PropertyRow icon={<SaraIcon decorative name={icon} size="xs" />} label={label} propertyId={`order:${id}`}>
      <TaskMobileProperty disabled={busy} label={label} mobile={mobile} onEditorOpen={onEditorOpen} value={value} valueClassName={styles.whole} {...extra}>{editor}</TaskMobileProperty>
    </PropertyRow>
  )
  const fact = (id: string, label: string, icon: IconName, value: string) => (
    <PropertyRow icon={<SaraIcon decorative name={icon} size="xs" />} label={label} propertyId={`order:${id}`}><span className={styles.checkText}>{value}</span></PropertyRow>
  )
  const topicChoices: TaskPropertyChoiceOption[] = [{ value: NONE, label: t('none'), searchText: '', leading: null }, ...topicOptions(topics.data ?? []).map((option) => ({ value: option.value, label: option.label, searchText: option.searchText ?? option.label, leading: null, ...(option.description ? { description: String(option.description) } : {}) }))]
  const milestones = topic.data?.milestones ?? []
  const plain = (value: string, label: string): TaskPropertyChoiceOption => ({ value, label, searchText: label, leading: null })
  /* Who accepts and whether the owner still releases it are his to say; the others read it. */
  const topicAcceptor = topic.data?.topic.acceptor?.name ?? project.owner.name
  const acceptors = [plain('inherit', t('acceptor.inherit', { name: topicAcceptor })), plain('owner', project.owner.name),
    ...(people.data ?? []).filter((option) => option.kind === 'agent' && !option.isTest).map((option) => plain(option.id, option.label))]
  const acceptedBy = order.acceptanceBy === 'employee' ? order.acceptorAgentId ?? 'owner' : order.acceptanceBy
  const releaseText = releaseRuleValue(t, order.releaseRule, 'short')
  return (
    <div className={styles.top}>
      <dl className={propertyStyles.rows}>
        {hasResult(detail) || order.state === 'inbox' ? null : row('state', t('order.state'), 'status.pending', t(`state.${order.state}`), choice(t('order.state'),
          SETTABLE.map((state) => ({ value: state, label: t(`state.${state}`), searchText: state, leading: <StackedBarSwatch tone={toneOf(state)} /> })), order.state === 'in_acceptance' ? 'in_review' : order.state,
          (next) => next === 'waiting' ? setQuestion({ kind: 'waiting', order }) : update({ state: next as 'open' })), { leading: <StackedBarSwatch tone={toneOf(order.state)} /> })}
        {assigneeEditor}
        {row('topic', t('topic'), 'action.structureGrouped', order.topic?.name ?? t('none'), choice(t('topic'), topicChoices, order.topic?.id ?? NONE, (next) => update({ topicId: next === NONE ? null : next, milestoneId: null })), { empty: !order.topic })}
        {milestones.length > 0 || order.milestone ? row('milestone', t('milestone'), 'entity.initiative', order.milestone?.name ?? t('none'), choice(t('milestone'),
          [{ value: NONE, label: t('none'), searchText: '', leading: null }, ...milestones.map((milestone) => ({ value: milestone.id, label: milestone.title, searchText: milestone.title, leading: null }))], order.milestone?.id ?? NONE, (next) => update({ milestoneId: next === NONE ? null : next })), { empty: !order.milestone }) : null}
        {own
          ? row('acceptor', t('topicPage.acceptor'), 'action.approve', order.acceptor?.name ?? t('nobody'), choice(t('topicPage.acceptor'), acceptors, acceptedBy, (next) =>
            update(next === 'inherit' || next === 'owner' ? { acceptanceBy: next } : { acceptanceBy: 'employee', acceptorAgentId: next })))
          : fact('acceptor', t('topicPage.acceptor'), 'action.approve', order.acceptor?.name ?? t('nobody'))}
        {order.acceptor?.kind !== 'employee' ? null : own
          ? row('release', t('releaseRule.short'), 'action.send', releaseText, choice(t('releaseRule.label'), RELEASE_CHOICES.map((entry) => plain(entry, t(`releaseRule.short_${entry}`))), releaseOf(order.releaseRule.own), (next) =>
            update({ ownerRelease: next === 'inherit' ? null : next === 'yes' })))
          : fact('release', t('releaseRule.short'), 'action.send', releaseText)}
        {row('session', t('order.session'), 'navigation.runtime', t(`order.sessionMode.${order.sessionMode}`), choice(t('order.session'), SESSION_MODES.map((mode) => ({ value: mode, label: t(`order.sessionMode.${mode}`), searchText: mode, leading: null })), order.sessionMode, (next) => update({ sessionMode: next as SessionMode })))}
      </dl>
      <p className={styles.hint}>{t(`order.sessionHint.${order.sessionMode}`)}</p>
      {order.topic ? <ProjectLink className={styles.link} href={projectHref(project.boardId, { view: 'topic', topicId: order.topic.id })}>{order.topic.name}<SaraIcon decorative name="navigation.chevronRight" size="xs" /></ProjectLink> : null}
      <OrderQuestionDialog onClose={() => setQuestion(null)} projectId={project.id} question={question} />
    </div>
  )
}

function TextPart({ label, value, locked, busy, onSave }: { label: string; value: string | null; locked: boolean; busy: boolean; onSave: (value: string | null) => void }) {
  const size = useActionSize()
  const t = useTranslations('tasks.project')
  const [draft, setDraft] = useState<string | null>(null)
  const edit = locked ? null : <Button aria-label={`${t('edit')}: ${label}`} icon="action.edit" iconOnly onClick={() => setDraft(value ?? '')} size={size} variant="ghost" />
  return (
    <Section aside={draft === null ? edit : null} title={label}>
      {draft !== null ? (
        <>
          <Textarea aria-label={label} autoFocus onChange={(event) => setDraft(event.target.value)} rows={5} value={draft} />
          <div className={styles.actions}>
            <Button disabled={busy} onClick={() => { onSave(draft.trim() || null); setDraft(null) }} size={size}>{t('save')}</Button>
            <Button onClick={() => setDraft(null)} size={size} variant="neutral">{t('cancel')}</Button>
          </div>
        </>
      ) : value ? <BriefText text={value} /> : <p className={styles.hint}>{t('order.emptyPart')}</p>}
    </Section>
  )
}

const checkState = (check: OrderCheck) => (check.met ? 'met' : (check.unmetState ?? 'unchecked'))
const CHECK_ICON: Record<ReturnType<typeof checkState>, IconName> = { met: 'status.completed', failed: 'status.failed', not_measurable_yet: 'status.paused', unchecked: 'status.pending' }

function CheckRow({ check, locked, busy, onPatch, onRemove }: { check: OrderCheck; locked: boolean; busy: boolean; onPatch: (patch: CheckPatch) => void; onRemove: () => void }) {
  const size = useActionSize()
  const t = useTranslations('tasks.project')
  const { date } = useWorkDates()
  const [editing, setEditing] = useState<'text' | 'evidence' | null>(null)
  const [text, setText] = useState('')
  const [url, setUrl] = useState('')
  const [note, setNote] = useState('')
  const state = checkState(check)
  const urlValid = !url.trim() || /^https?:\/\/\S+$/u.test(url.trim())
  const open = (kind: 'text' | 'evidence') => {
    setText(kind === 'text' ? check.text : (check.evidence?.text ?? ''))
    setUrl(check.evidence?.url ?? '')
    setNote(check.note ?? '')
    setEditing(kind)
  }
  if (editing) return (
    <li className={styles.checkEdit}>
      {editing === 'evidence' ? <p className={styles.checkText}>{check.text}</p> : null}
      <Field label={editing === 'text' ? t('order.checkText') : t('order.evidence')}><Textarea autoFocus onChange={(event) => setText(event.target.value)} rows={2} value={text} /></Field>
      {editing === 'evidence' ? (
        <>
          <Field label={t('order.evidenceLink')}><Input inputMode="url" invalid={!urlValid} onChange={(event) => setUrl(event.target.value)} value={url} /></Field>
          <Field label={t('order.note')}><Input onChange={(event) => setNote(event.target.value)} value={note} /></Field>
        </>
      ) : null}
      <div className={styles.actions}>
        <Button disabled={busy || !urlValid || (editing === 'text' && !text.trim()) || (Boolean(url.trim()) && !text.trim())} onClick={() => {
          onPatch(editing === 'text' ? { text: text.trim() } : { evidence_text: text.trim() || null, evidence_url: url.trim() || null, note: note.trim() || null })
          setEditing(null)
        }} size={size}>{t('save')}</Button>
        <Button onClick={() => setEditing(null)} size={size} variant="neutral">{t('cancel')}</Button>
      </div>
    </li>
  )
  return (
    <li className={styles.check}>
      <span className={styles.checkIcon} data-state={state}><SaraIcon decorative name={CHECK_ICON[state]} size={size} /></span>
      <div className={styles.checkMain}>
        <p className={styles.checkText}>{check.text}</p>
        <p className={styles.checkLine} data-state={state}>{t(`order.${state}`)}{check.note ? `: ${check.note}` : ''}</p>
        {check.evidence?.text || check.evidence?.url ? (
          <p className={styles.checkLine}>
            {t('order.evidence')}: {check.evidence.text}{' '}
            {check.evidence.url ? <a className={styles.link} href={check.evidence.url} rel="noreferrer" target="_blank">{t('order.openEvidence')}<SaraIcon decorative name="navigation.external" size="xs" /></a> : null}
            {check.evidence.by && check.evidence.at ? <span className={styles.byline}>{t('order.by', { name: check.evidence.by.name, date: date(check.evidence.at) })}</span> : null}
          </p>
        ) : <p className={styles.checkLine}>{t('order.noEvidence')}</p>}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button aria-label={`${t('more')}: ${check.text}`} disabled={busy} icon="action.more" iconOnly size={size} variant="ghost" /></DropdownMenuTrigger>
        <DropdownMenuContent align="end" density="compact">
          <DropdownMenuItem icon="status.completed" onSelect={() => onPatch({ met: true })}>{t('order.met')}</DropdownMenuItem>
          <DropdownMenuItem icon="status.failed" onSelect={() => onPatch({ met: false, unmet_state: 'failed' })}>{t('order.failed')}</DropdownMenuItem>
          <DropdownMenuItem icon="status.paused" onSelect={() => onPatch({ met: false, unmet_state: 'not_measurable_yet' })}>{t('order.not_measurable_yet')}</DropdownMenuItem>
          <DropdownMenuItem icon="status.pending" onSelect={() => onPatch({ met: false, unmet_state: null })}>{t('order.unchecked')}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem icon="field.url" onSelect={() => open('evidence')}>{t('order.evidence')}</DropdownMenuItem>
          {locked ? null : <DropdownMenuItem icon="action.edit" onSelect={() => open('text')}>{t('order.editCheck')}</DropdownMenuItem>}
          {locked ? null : <DropdownMenuItem icon="action.delete" onSelect={onRemove} variant="danger">{t('order.acceptedCheck')}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

const LINK_KINDS: readonly OrderLinkKind[] = ['after', 'follow_up_of', 'replaced_by']

/** What this order waits for and what comes after it: number, title and state, a tap opens the order. */
function Dependencies({ detail, project, busy, onNavigate, onSwitch, onRemove }: {
  detail: OrderDetail; project: OrderProject; busy: boolean; onNavigate: (orderId: string) => void
  onSwitch: (otherId: string, afterRelease: boolean) => void; onRemove: (linkId: string) => void
}) {
  const t = useTranslations('tasks.project')
  const size = useActionSize()
  const own = useIsOwner()
  const after = detail.links.filter((link) => link.kind === 'after')
  const blocking = new Set(detail.order.blockedBy.map((blocker) => blocker.id))
  return (['out', 'in'] as const).map((direction) => {
    const links = after.filter((link) => link.direction === direction)
    if (links.length === 0) return null
    return (
      <Section key={direction} title={t(direction === 'out' ? 'order.link.after_out' : 'order.link.after_in')}>
        <ul className={styles.list}>
          {links.map((link) => (
            <li className={styles.linkRow} key={link.id}>
              <span className={styles.checkMain}>
                <Button align="start" appearance="link" onClick={() => onNavigate(link.order.id)} size={size} variant="ghost">{`${link.order.number} ${link.order.title}`}</Button>
                <span className={styles.attemptHead}>
                  <OrderStateMark state={link.order.state} />
                  {direction === 'out' ? <span className={styles.hint}>{t(blocking.has(link.order.id) ? 'order.stillWaits' : 'order.waitsNoMore')}</span> : link.afterRelease ? <span className={styles.hint}>{t(own ? 'order.afterRelease' : 'order.afterReleaseOf', { name: project.owner.name })}</span> : null}
                </span>
                {direction === 'out' && !hasResult(detail) ? (
                  <label className={styles.attemptHead}>
                    <Switch checked={link.afterRelease} disabled={busy} onCheckedChange={(next) => onSwitch(link.order.id, next)} />
                    <span className={styles.boxText}>{t(own ? 'order.afterRelease' : 'order.afterReleaseOf', { name: project.owner.name })}</span>
                  </label>
                ) : null}
              </span>
              <Button aria-label={`${t('remove')}: ${link.order.title}`} disabled={busy} icon="action.close" iconOnly onClick={() => onRemove(link.id)} size={size} variant="ghost" />
            </li>
          ))}
        </ul>
      </Section>
    )
  })
}

function Verdict({ verdict }: { verdict: OrderVerdict }) {
  const t = useTranslations('tasks.project')
  const { stamp } = useWorkDates()
  /* A return is read for what was missing; an acceptance says that everything was met. */
  const points = verdict.checks.filter((check) => !check.met && verdict.result !== 'reopened')
  return (
    <div className={styles.attempt}>
      <span className={styles.checkText}>{t(`runs.${verdict.result}`, { name: verdict.by?.name ?? t('nobody') })} <span className={styles.hint}>{stamp(verdict.at)}</span></span>
      {verdict.reason ? <span className={styles.boxText}>{verdict.reason}</span> : null}
      {verdict.checks.length > 0 && verdict.result !== 'reopened' ? <span className={styles.hint}>{t('list_.checks', { met: verdict.checks.length - points.length, total: verdict.checks.length })}</span> : null}
      {points.map((check) => <span className={styles.checkLine} data-state={check.unmetState ?? undefined} key={check.text}>{check.note ? `${check.text.replace(/\.$/u, '')}: ${check.note}` : check.text}</span>)}
    </div>
  )
}

/** Every run: who built, who checked, the verdict with its points, and when. */
function Runs({ detail }: { detail: OrderDetail }) {
  const t = useTranslations('tasks.project')
  const { stamp } = useWorkDates()
  return (
    <Section title={t('runs.title')}>
      {detail.runs.length === 0 ? <p className={styles.hint}>{t('order.noAttempts')}</p> : (
        <ol className={styles.list}>
          {detail.runs.map((run) => (
            <li className={styles.attempt} key={run.number}>
              <span className={styles.attemptHead}><Badge icon={false} size="xs">{t('runs.run', { run: run.number })}</Badge></span>
              {run.builtBy ? <span className={styles.checkText}>{t(run.handedOverAt ? 'runs.built' : 'runs.building', { name: run.builtBy.name })} {run.handedOverAt ? <span className={styles.hint}>{stamp(run.handedOverAt)}</span> : null}</span> : null}
              {run.verdict ? <Verdict verdict={run.verdict} /> : detail.order.checkedBy && run.number === detail.order.run ? <span className={styles.checkText}>{t('line.checkedBy', { name: detail.order.checkedBy.name })}</span> : null}
              {run.release ? <Verdict verdict={run.release} /> : null}
            </li>
          ))}
        </ol>
      )}
    </Section>
  )
}

function Basis({ orderId, project }: { orderId: string; project: OrderProject }) {
  const t = useTranslations('tasks.project')
  const [open, setOpen] = useState('')
  const query = useOrderBasis(orderId, open !== '')
  const basis = query.data
  const nothing = basis && !basis.stand && basis.rules.items.length + basis.rules.missing === 0 && basis.decisions.length === 0 && basis.links.length === 0
  return (
    <Accordion collapsible onValueChange={setOpen} type="single" value={open} variant="plain">
      <AccordionItem value="basis">
        <AccordionTrigger>{t('basis.title')}</AccordionTrigger>
        <AccordionContent>
          {query.isError ? <ReadFailure error={query.error} onRetry={() => void query.refetch()} /> : !basis ? <RowsSkeleton rows={2} /> : nothing ? <p className={styles.hint}>{t('basis.empty')}</p> : (
            <div className={styles.sectionBody}>
              {basis.rules.items.length > 0 ? (
                <ul className={styles.list}>
                  {basis.rules.items.map((rule) => (
                    <li className={styles.attempt} key={rule.id}>
                      <span className={styles.hint}>{t(`rules.kind.${rule.kind}`)}, <ProjectLink href={projectHref(project.boardId, { view: 'topic', topicId: rule.topic.id })}>{rule.topic.name}</ProjectLink></span>
                      <RuleText text={rule.text} />
                    </li>
                  ))}
                </ul>
              ) : null}
              {basis.rules.missing > 0 ? <p className={styles.hint}>{t('rules.missing', { count: basis.rules.missing })}</p> : null}
              {basis.stand ? <BriefText text={basis.stand.body} /> : null}
              <ul className={styles.list}>
                {basis.decisions.map((entry) => <li className={styles.attempt} key={`${entry.about}:${entry.text}`}><span className={styles.hint}>{entry.about}</span><span className={styles.checkText}>{entry.text}</span></li>)}
                {basis.links.map((link) => <li className={styles.attempt} key={`${link.about}:${link.object.id}`}><span className={styles.hint}>{link.about}</span><span className={styles.checkText}>{link.object.title ?? link.object.type}</span></li>)}
              </ul>
            </div>
          )}
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

function OrderBody({ orderId, project, onNavigate, proposal = false }: SectionsProps & { proposal?: boolean }) {
  const size = useActionSize()
  const t = useTranslations('tasks.project')
  const { ago } = useWorkDates()
  const detail = useOrder(orderId).data
  const write = useProjectWrite(orderId)
  const [newCheck, setNewCheck] = useState<string | null>(null)
  const [linkKind, setLinkKind] = useState<OrderLinkKind | null>(null)
  const [reopening, setReopening] = useState(false)
  const [question, setQuestion] = useState<OrderQuestion | null>(null)
  if (!detail) return null
  const { order, checks } = detail
  const locked = order.fieldsLocked
  const busy = write.isPending
  const run = (command: () => Promise<unknown>) => write.mutate(command)
  const met = checks.filter((check) => check.met).length
  return (
    <div className={styles.body}>
      {proposal ? null : <hr className={detailStyles.divider} />}
      <Dependencies busy={busy} detail={detail} onNavigate={onNavigate} onRemove={(linkId) => run(() => workApi.removeLink(orderId, linkId))} onSwitch={(otherId, afterRelease) => run(() => workApi.addLink(orderId, 'after', otherId, afterRelease))} project={project} />
      {locked && !hasResult(detail) ? (
        <div className={styles.box}>
          <p className={styles.boxText}>{t('order.locked')}</p>
          <div className={styles.actions}><Button onClick={() => setReopening(true)} size={size} variant="secondary">{t('order.reopen')}</Button></div>
        </div>
      ) : null}
      {(['why', 'what', 'how'] as const).map((part) => (
        <TextPart busy={busy} key={`${orderId}:${part}`} label={t(`order.${part}`)} locked={locked} onSave={(value) => run(() => workApi.updateOrder(orderId, { [part]: value }))} value={order[part]} />
      ))}

      <Section aside={checks.length > 0 ? <span className={styles.hint}>{t('order.checksCount', { met, total: checks.length })}</span> : null} title={t('order.checks')}>
        {checks.length === 0 ? <p className={styles.hint}>{t('order.noChecks')}</p> : (
          <ul className={styles.list}>
            {checks.map((check) => <CheckRow busy={busy} check={check} key={check.id} locked={locked} onPatch={(patch) => run(() => workApi.updateCheck(orderId, check.id, patch))} onRemove={() => run(() => workApi.removeCheck(orderId, check.id))} />)}
          </ul>
        )}
        {locked ? null : newCheck === null ? (
          <div><Button leadingIcon="action.create" onClick={() => setNewCheck('')} size={size} variant="ghost">{t('order.addCheck')}</Button></div>
        ) : (
          <div className={styles.checkEdit}>
            <Input aria-label={t('order.checkText')} autoFocus onChange={(event) => setNewCheck(event.target.value)} placeholder={t('order.checkText')} value={newCheck} />
            <div className={styles.actions}>
              <Button disabled={busy || !newCheck.trim()} onClick={() => { run(() => workApi.addCheck(orderId, newCheck.trim())); setNewCheck(null) }} size={size}>{t('add')}</Button>
              <Button onClick={() => setNewCheck(null)} size={size} variant="neutral">{t('cancel')}</Button>
            </div>
          </div>
        )}
      </Section>

      {proposal ? null : <Basis orderId={orderId} project={project} />}

      {hasResult(detail) || order.state === 'inbox' ? null : (
        <Section title={t('order.finish')}>
          <div className={styles.actions}>
            <Button onClick={() => setQuestion({ kind: 'result', order })} size={size} variant="secondary">{t('order.setFinished')}</Button>
            <Button onClick={() => setQuestion({ kind: 'result', order, outcome: 'cancelled' })} size={size} variant="ghost">{t('order.other')}</Button>
          </div>
        </Section>
      )}

      <Section title={t('order.links')}>
        {detail.links.length === 0 ? <p className={styles.hint}>{t('order.noLinks')}</p> : (
          <ul className={styles.list}>
            {detail.links.filter((link) => link.kind !== 'after').map((link) => (
              <li className={styles.linkRow} key={`${link.id}:${link.direction}`}>
                <span className={styles.checkMain}>
                  <span className={styles.hint}>{t(`order.link.${link.kind}_${link.direction === 'in' ? 'in' : 'out'}`)}</span>
                  <Button align="start" onClick={() => onNavigate(link.order.id)} size={size} variant="ghost">{`${link.order.number} ${link.order.title}`}</Button>
                </span>
                <Button aria-label={`${t('remove')}: ${link.order.title}`} disabled={busy} icon="action.close" iconOnly onClick={() => run(() => workApi.removeLink(orderId, link.id))} size={size} variant="ghost" />
              </li>
            ))}
          </ul>
        )}
        {linkKind === null ? (
          <div><Button leadingIcon="action.create" onClick={() => setLinkKind('after')} size={size} variant="ghost">{t('order.addLink')}</Button></div>
        ) : (
          <div className={styles.checkEdit}>
            <Select onValueChange={(next) => setLinkKind(next as OrderLinkKind)} value={linkKind}>
              <SelectTrigger aria-label={t('order.linkKind')}><SelectValue /></SelectTrigger>
              <SelectContent>{LINK_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{t(`order.link.${kind}_out`)}</SelectItem>)}</SelectContent>
            </Select>
            <OrderPicker exclude={orderId} label={t('order.linkOther')} onChange={(other) => { if (other) run(() => workApi.addLink(orderId, linkKind, other)); setLinkKind(null) }} projectId={project.id} value={null} />
          </div>
        )}
      </Section>

      {proposal ? null : <Runs detail={detail} />}

      {detail.attempts.length === 0 ? null : (
        <Section title={t('order.attempts')}>
          <ol className={styles.list}>
            {detail.attempts.map((attempt, index) => (
              <li className={styles.attempt} key={attempt.id}>
                <span className={styles.attemptHead}>
                  <span className={styles.checkText}>{t('order.attempt', { number: index + 1 })}</span>
                  <Badge icon={false} size="xs">{attempt.purpose === 'acceptance' ? t('order.purpose.acceptance') : t('order.purpose.work')}</Badge>
                  {attempt.employee ? <span className={styles.hint}>{attempt.employee.name}</span> : null}
                </span>
                {attempt.decision ? <span className={styles.hint}>{attempt.decision === 'continued' ? t('order.decision.continued') : t('order.decision.new')}{attempt.reason ? `: ${attempt.reason}` : ''}</span> : null}
                {attempt.startedAt ? <span className={styles.hint}>{attempt.finishedAt ? t('order.attemptDone', { start: ago(attempt.startedAt), end: ago(attempt.finishedAt) }) : t('order.attemptOpen', { start: ago(attempt.startedAt) })}</span> : null}
              </li>
            ))}
          </ol>
        </Section>
      )}

      <Section title={t('order.origin')}>
        <p className={styles.hint}>{t('order.originBy', { name: order.createdBy?.name ?? t('nobody') })}</p>
        <BriefNote note={order.origin.note} />
        {order.origin.chat ? (
          <p className={styles.checkText}>
            {order.origin.chat.words ? t('order.fromChat', { words: order.origin.chat.words }) : t('order.fromChatIdea')} <ProjectLink href={`/chat?conversation=${order.origin.chat.id}`}>{t('order.openChat')}</ProjectLink>
          </p>
        ) : null}
        {order.origin.cards.length === 0 && order.origin.chat ? null : order.origin.cards.length === 0 ? <p className={styles.hint}>{t('order.noCards')}</p> : (
          <ul className={styles.list}>{order.origin.cards.map((card) => <li className={styles.checkText} key={card.id}><span className={styles.hint}>{card.id}</span> {card.title ?? ''}</li>)}</ul>
        )}
      </Section>

      <OrderQuestionDialog onClose={() => setQuestion(null)} projectId={project.id} question={question} />
      <AlertDialog onOpenChange={setReopening} open={reopening}>
        <AlertDialogContent cancelLabel={t('cancel')} confirmLabel={t('order.reopen')} consequence={t('order.reopenBody')} onConfirm={() => { setReopening(false); run(() => workApi.updateOrder(orderId, { state: 'open' })) }} target={order.title} title={t('order.reopen')} verb={t('order.reopen')} />
      </AlertDialog>
    </div>
  )
}
