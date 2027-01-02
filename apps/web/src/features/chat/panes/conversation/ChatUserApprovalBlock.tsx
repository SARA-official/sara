'use client'

import Link from 'next/link'
import { Fragment, useId, useImperativeHandle, useRef, useState, type MouseEvent, type Ref, type RefObject } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useFormatter, useLocale, useTranslations } from 'next-intl'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button, Card, Checkbox } from '@/design-system'
import { WorkCaptureRoutineCadenceSchema, type CalendarSummary, type PreparedApproval, type PreparedApprovalDecision } from '@sara/contracts'
import { STATUS_TRANSLATION_KEY, type StatusKey } from '@sara/contracts/src/status-keys'
import type { UiLocale } from '@sara/contracts/src/locale'
import { formatDisplayDate, formatDisplayStamp, formatRoutineCadence } from '@/i18n/formats'
import { postChatUserApprovalDecision, postPreparedApprovalDecision, reconcileChatUserApproval } from '@/lib/chat-queries'
import { useToast } from '@/lib/toast'
import { useNotifications } from '@/lib/hooks/useNotifications'

import { toChatAppError } from '../../data/api-errors'
import { readChatUserApproval } from '../../data/chat-read-model'
import type { ChatUserApprovalDecision, ChatUserApprovalView } from '../../model/read-model'
import styles from './ChatUserApprovalBlock.module.css'

function approvalErrorKey(code: string) {
  switch (code) {
    case 'CHAT_APPROVAL_ALREADY_DECIDED': return 'errors.alreadyDecided'
    case 'CHAT_APPROVAL_STALE_REQUEST': return 'errors.staleRequest'
    case 'CHAT_APPROVAL_NOT_FOUND':
    case 'CHAT_RESOURCE_NOT_FOUND': return 'errors.notFound'
    case 'CHAT_APPROVAL_OWNER_CLICK_REQUIRED':
    case 'CHAT_UNAUTHORIZED':
    case 'CHAT_FORBIDDEN': return 'errors.ownerRequired'
    case 'CHAT_VALIDATION_FAILED': return 'errors.invalidDecision'
    default: return 'errors.failed'
  }
}

export function ChatUserApprovalBlock(props: {
  approval: ChatUserApprovalView | PreparedApproval
  threadId: string
  messageId: string
}) {
  const { approval, threadId, messageId } = props
  if (approval.kind === 'prepared') return (
    <Card variant="secondary" size="md">
      <PreparedApprovalContent key={approval.revision} approval={approval} threadId={threadId} messageId={messageId} />
    </Card>
  )
  return <RoutineApprovalBlock approval={approval} threadId={threadId} messageId={messageId} />
}

function RoutineApprovalBlock({
  approval,
  threadId,
  messageId,
}: {
  approval: ChatUserApprovalView
  threadId: string
  messageId: string
}) {
  const t = useTranslations('chat.userApproval')
  const statusRef = useRef<HTMLSpanElement>(null)
  const sendingRef = useRef(false)
  const [sending, setSending] = useState(false)
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const decided = approval.state !== 'pending'

  async function submit(selection: ChatUserApprovalDecision, event: MouseEvent<HTMLButtonElement>) {
    if (sendingRef.current || decided) return
    const action = event.currentTarget
    const keepFocus = () => {
      if (document.activeElement === action) statusRef.current?.focus({ preventScroll: true })
    }
    sendingRef.current = true
    setSending(true)
    try {
      const wire = await postChatUserApprovalDecision(threadId, approval.id, selection)
      const result = readChatUserApproval(wire)
      if (result?.id !== approval.id || result.state === 'pending') {
        throw new Error('Invalid chat approval response.')
      }
      keepFocus()
      await reconcileChatUserApproval(queryClient, threadId, messageId, { id: result.id, wire })
    } catch (error) {
      const { code, params } = toChatAppError(error)
      const staleEffect = code === 'CHAT_APPROVAL_STALE_REQUEST'
        ? approval.effects.find(effect => effect.routineId === params.routine_id)
        : undefined
      toast.error({
        title: staleEffect ? t('errors.staleRoutine', { name: staleEffect.name }) : t(approvalErrorKey(code)),
      })
      // A competing decision may close the box during reconciliation.
      if (code === 'CHAT_APPROVAL_ALREADY_DECIDED') keepFocus()
      try {
        await reconcileChatUserApproval(queryClient, threadId, messageId)
      } catch {
        toast.error({ title: t('errors.refreshFailed') })
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  return (
    <ChatRoutineApprovalContent
      approval={approval}
      sending={sending}
      statusRef={statusRef}
      onSubmit={(selection, event) => void submit(selection, event)}
    />
  )
}

/** Displays the selection and exact row outcomes independently of the HTTP projection. */
function ChatRoutineApprovalContent({
  approval,
  sending,
  statusRef,
  onSubmit,
}: {
  approval: ChatUserApprovalView
  sending: boolean
  statusRef: RefObject<HTMLSpanElement | null>
  onSubmit: (selection: ChatUserApprovalDecision, event: MouseEvent<HTMLButtonElement>) => void
}) {
  const t = useTranslations('chat.userApproval')
  const tCadence = useTranslations('work.box.routineDraft.cadence')
  const fmt = useFormatter()
  const headingId = useId()
  const [unselected, setUnselected] = useState<Set<string>>(() => new Set())
  const open = approval.state === 'pending'
  const pending = approval.effects.filter(effect => effect.state === 'pending')
  const routineIds = pending.filter(effect => !unselected.has(effect.routineId)).map(effect => effect.routineId)
  const moved = open ? routineIds.length : approval.effects.filter(effect => effect.state === 'accepted').length
  const paused = open ? pending.length - routineIds.length : approval.effects.filter(effect => effect.state === 'declined').length
  const restoration = approval.restoration
  const undo = !restoration.reversible ? t('undoUnavailable')
    : restoration.windowDays === null ? t('undoWhileInTrash') : t('undoWithinDays', { days: restoration.windowDays })

  return (
    <Card
      variant="secondary"
      size="md"
      role="group"
      aria-labelledby={headingId}
      data-chat-approval={approval.id}
      data-chat-approval-state={approval.state}
    >
      <div className={styles.content}>
        <h3 id={headingId} className={styles.heading}>{t('routineDelete')}</h3>
        <ul className={styles.routines} role="list">
          {approval.effects.map(effect => {
            const editable = open && effect.state === 'pending'
            const checked = editable ? !unselected.has(effect.routineId) : effect.state === 'accepted'
            const detailsId = `${headingId}-${effect.requestId}`
            return (
              <li
                key={effect.requestId}
                className={styles.routine}
                data-chat-approval-routine={effect.routineId}
                data-chat-approval-request={effect.requestId}
                data-chat-approval-routine-state={effect.state}
              >
                <Checkbox
                  aria-label={t('selectRoutine', { name: effect.name })}
                  aria-describedby={detailsId}
                  checked={checked}
                  disabled={sending || !editable}
                  onCheckedChange={value => {
                    setUnselected(current => {
                      const next = new Set(current)
                      if (value === true) next.delete(effect.routineId)
                      else next.add(effect.routineId)
                      return next
                    })
                  }}
                />
                <div id={detailsId} className={styles.routineDetails}>
                  <span>{effect.name}</span>
                  <span>{formatRoutineCadence(effect.cadence, fmt, (kind, values) => tCadence(kind, values))}</span>
                    <span className={styles.outcome} data-chat-approval-routine-outcome="">
                    {editable ? null : t(effect.state === 'pending' ? 'open' : effect.state)}
                  </span>
                </div>
              </li>
            )
          })}
        </ul>
        <div className={styles.impact}>
          <p data-chat-approval-impact="" aria-live="polite">
            {approval.state === 'withdrawn' ? t('withdrawnImpact')
              : t(open ? 'proposedImpact' : 'committedImpact', { moved, paused })}
          </p>
          <p>{undo}</p>
          <p>{t('declineMeaning')}</p>
        </div>
        <div
          className={styles.actions}
          aria-busy={sending || undefined}
          aria-disabled={sending || undefined}
          data-chat-approval-actions=""
        >
          <Button
            variant="secondary"
            size="sm"
            disabled={!open}
            onClick={event => onSubmit({ decision: 'accept', routineIds }, event)}
            type="button"
          >
            {t('accept')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={!open}
            onClick={event => onSubmit({ decision: 'decline' }, event)}
            type="button"
          >
            {t('decline')}
          </Button>
          <span ref={statusRef} role="status" aria-atomic="true" tabIndex={-1} data-chat-approval-status="">
            {t(approval.state === 'pending' ? 'open' : approval.state)}
          </span>
        </div>
      </div>
    </Card>
  )
}

type Effect = PreparedApproval['effects'][number]

/** Keep the same human-readable scope in the decision and the unsent discussion context. */
function usePreparedApprovalText() {
  const t = useTranslations('chat.userApproval.prepared')
  const tCadence = useTranslations('work.box.routineDraft.cadence')
  const labels = useTranslations()
  const locale = useLocale() as UiLocale
  const fmt = useFormatter()
  const date = (value: string | null, zone?: string | null) => {
    if (!value) return t('noDeadline')
    const stamp = value.replace(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/,
      (_, y, m, d, h, min, s, utc) => `${y}-${m}-${d}${h ? `T${h}:${min}:${s}${utc || ''}` : ''}`)
    if (!Number.isFinite(Date.parse(stamp))) return t('invalidDate')
    if (stamp.length === 10) return formatDisplayDate(locale, stamp, 'long', 'UTC')
    // Proposed times stay in the event's own zone, which is printed next to them.
    return formatDisplayStamp(locale, stamp, zone, { separator: ' · ' })
  }
  function recurrence(rule: string, zone: string | null) {
    const split = rule.indexOf(':')
    const type = rule.slice(0, split).split(';')[0]
    const value = rule.slice(split + 1)
    if (type === 'EXDATE' || type === 'RDATE')
      return t(type, { dates: value.split(',').map(d => date(d, zone)).join(', ') })
    if (type !== 'RRULE') return t('specialRule')
    const fields: Record<string, string> = Object.fromEntries(value.split(';').map(part => part.split('=')))
    const frequency = fields.FREQ
    const details = [t.has(`frequency.${frequency}`)
      ? t(`frequency.${frequency}`, { count: Number(fields.INTERVAL ?? 1) }) : t('specialRule')]
    for (const [key, values] of Object.entries(fields)) {
      if (key === 'FREQ' || key === 'INTERVAL') continue
      if (key === 'COUNT') details.push(t('occurrences', { count: Number(values) }))
      else if (key === 'UNTIL') details.push(t('through', { date: date(values, zone) }))
      else if (key === 'BYDAY' || key === 'WKST') {
        const days = values.split(',').map(value => {
          const index = ['SU','MO','TU','WE','TH','FR','SA'].indexOf(value.slice(-2))
          const day = fmt.dateTime(new Date(Date.UTC(2023, 0, index + 1)), { weekday: 'long', timeZone: 'UTC' })
          return [value.slice(0, -2), day].filter(Boolean).join(' ')
        })
        details.push(t(key, { days: String(fmt.list(days, { type: 'conjunction' })) }))
      } else details.push(t.has(`rule.${key}`) ? t(`rule.${key}`, { values }) : t('specialRule'))
    }
    return details.join(' · ')
  }
  const series = (item: CalendarSummary) => [
    [item.title || t('untitled'), item.calendar, item.account].filter(Boolean).join(' · '),
    [t('from', { date: date(item.date, item.timeZone) }), item.timeZone,
      ...item.recurrence.map(rule => recurrence(rule, item.timeZone))].filter(Boolean).join(' · '),
    ...item.exceptions.map(e => e.start
      ? t('exception', { original: date(e.original, item.timeZone), actual: date(e.start, item.timeZone),
        end: e.end ? date(e.end, item.timeZone) : t('invalidDate') })
      : t('cancelled', { original: date(e.original, item.timeZone) })),
  ]
  const googlePopups = (effect: Effect) => effect.kind === 'calendar_silence' && effect.decision?.provider === 'google'
  function detail(effect: Effect) {
    const { name, kind, before, after, calendar, draft, routine } = effect
    if (effect.removed_source) return [t(`action.${kind}`)]
    if (calendar && effect.decision) {
      const d = effect.decision
      const zone = calendar.target.timeZone
      const [name, ...dates] = series(calendar.target)
      const times = kind === 'calendar_move' ? after!.split('/').map(value => date(value, zone)) : []
      return [
        [googlePopups(effect) ? t('popupAction') : t(`action.${kind}`), t(`scope.${d.scope}`), name].join(' · '),
        [t(`provider.${d.provider}`), t(`role.${d.role}`), d.organizer && t('organizer', { name: d.organizer })].filter(Boolean).join(' · '),
        t('slot', { original: date(d.original, zone), start: date(d.actual, zone), end: date(d.ends, zone) }),
        ...(times.length ? [t('moveTo', { start: times[0]!, end: times[1]! })] : []),
        ...(d.changes ?? []).map(({ field, before, after }) => {
          const value = (raw: string | null) => {
            if (!raw) return t('unset')
            if (field === 'start_time' || field === 'end_time') return date(raw, zone)
            if (field === 'all_day') return t(raw === 'true' ? 'guestEdit.allDay' : 'guestEdit.timed')
            return raw
          }
          return [t(`guestEdit.${field}`), t('change', { previous: value(before), next: value(after) })].join(' · ')
        }),
        ...dates,
        ...calendar.retained.flatMap(item => {
          const [title, ...rest] = series(item)
          return [t('retained', { name: title! }), ...rest]
        }),
        ...(d.participants.length ? [t('audience', { names: d.participants.join(', ') })] : []),
        ...(d.response && t.has(`response.${d.response}`) ? [t(`response.${d.response}`)] : []),
        t(`notify.${d.notifications}`),
        ...(kind === 'calendar_decline' ? [t(d.sendResponse ? 'sendResponse' : 'noResponse')] : []),
        ...(kind === 'calendar_silence' || kind === 'calendar_stop_reminders' ? [
          t(googlePopups(effect) ? 'popupCount' : 'reminderCount', { count: d.reminders }),
          ...(googlePopups(effect) ? [t('preserveEmail')] : []),
          ...(d.reminderMinutes?.length ? [t('offsets', { minutes: d.reminderMinutes.join(', ') })] : []),
          ...(d.inheritsDefaults ? [t('inheritance')] : []),
          ...(kind === 'calendar_silence' && d.scope === 'occurrence' ? [t('newException')] : []),
        ] : []),
        ...(d.role !== 'local' && d.provider === 'microsoft' ? [t('graphRace')] : []),
      ]
    }
    if (kind === 'calendar_remove' && calendar)
      return [...series(calendar.target), ...calendar.retained.flatMap(s => {
        const [title, ...rest] = series(s)
        return [t('retained', { name: title! }), ...rest]
      })]
    if (kind === 'email_draft' && draft)
      return [name, t('draftSender', { sender: draft.sender }), t('draftRecipient', { recipient: draft.recipient }),
        t('draftSubject', { subject: draft.subject }), draft.body]
    if (kind === 'task_create') return [name, t('newTask', { title: after! })]
    if (kind === 'task_title') return [name, t('newTitle', { title: after! })]
    if (kind === 'task_due' || kind === 'task_start') {
      const value = (stamp: string | null) => stamp || kind === 'task_due' ? date(stamp) : t('noStart')
      return [name, t('before', { date: value(before) }), t(kind === 'task_due' ? 'after' : 'newStart', { date: value(after) })]
    }
    const change = (previous: string, next: string) => t('change', { previous, next })
    if (kind === 'task_priority' || kind === 'task_status') {
      const value = (key: string | null) => {
        if (!key) return t('unset')
        const path = kind === 'task_priority' ? `tasks.priority.${key}` : STATUS_TRANSLATION_KEY[key as StatusKey]
        return path && labels.has(path) ? labels(path) : t('unset')
      }
      return [name, change(value(before), value(after))]
    }
    if (routine) {
      const cadence = WorkCaptureRoutineCadenceSchema.safeParse(routine.cadence)
      const schedule = cadence.success ? formatRoutineCadence(cadence.data, fmt, (key, values) => tCadence(key, values))
        : t('cadenceUnknown')
      const state = (value: string | null) => t(value === 'true' ? 'enabled' : 'paused')
      return [name, [schedule, routine.zone].filter(Boolean).join(' · '),
        change(state(before), kind === 'routine_delete' ? t('inTrash') : state(after))]
    }
    return [name, t('unavailable')]
  }
  const explanation = (effect: Effect) => effect.removed_source ? t('receiptOnly') : effect.reason === 'google_guest' ? t('guestEdit.why') : effect.reason_code ? t(`explanation.${effect.reason_code}`) : effect.reason
  const cost = (effect: Effect) => t.has(`cost.${effect.cost}`) ? t(`cost.${effect.cost}`) : t('unpriced')
  function impact(effect: Effect, includeCost = true) {
    return [...effect.consequences.map(key => t.has(`consequence.${key}`) ? t(`consequence.${key}`) : t('unavailable')),
      includeCost ? cost(effect) : null].filter(Boolean).join(' ')
  }
  function reason(code: string | null) {
    return code && t.has(`reasons.${code}`) ? t(`reasons.${code}`) : t('unavailable')
  }
  return { t, detail, reason, impact, explanation, cost, googlePopups, date }
}

/** Removing a prerequisite removes its dependants transitively. Rechecking it never opts them back in. */
function changeSelection(effects: Effect[], selected: Set<string>, id: string, checked: boolean) {
  const next = new Set(selected)
  if (checked) {
    for (const conflict of effects.find(effect => effect.id === id)?.conflicts ?? []) next.delete(conflict)
    next.add(id)
  }
  else next.delete(id)
  let changed = true
  while (changed) {
    changed = false
    for (const effect of effects) {
      if (effect.depends_on.some(required => !next.has(required)) && next.delete(effect.id)) changed = true
    }
  }
  return next
}

export function PreparedApprovalContent({
  approval, threadId, messageId, actionSize = 'sm', discussionRef, declineRef, onBusy, blocked,
}: {
  approval: PreparedApproval
  threadId?: string
  messageId?: string
  actionSize?: 'sm' | 'lg'
  discussionRef?: Ref<() => string>
  declineRef?: Ref<() => void>
  onBusy?: (busy: boolean) => void
  blocked?: boolean
}) {
  const { t, detail, reason, impact, explanation, cost, googlePopups, date } = usePreparedApprovalText()
  const heading = useId()
  const client = useQueryClient()
  const { refreshNotifications } = useNotifications()
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState<{ prior: PreparedApproval; receipt: PreparedApproval }>()
  const [failure, setFailure] = useState<string>()
  const [selected, setSelected] = useState(() => {
    const defaults = new Set<string>()
    if (approval.calendar_choices || approval.effects.some(effect =>
      effect.kind === 'email_draft' && effect.target_ref.startsWith('calendar_event:'))) return defaults
    for (const effect of approval.effects) {
      if (!effect.conflicts?.length && effect.depends_on.every(id => defaults.has(id))) defaults.add(effect.id)
    }
    return defaults
  })
  const current = saved?.prior === approval ? saved.receipt : approval
  const open = current.state === 'pending'
  const costs = new Set(current.effects.map(cost))
  const sharedImpact = new Set(current.effects.map(effect => impact(effect)))
  const entries = current.result?.entries ?? []
  const selectedEffects = current.effects.filter(effect => open
    ? selected.has(effect.id) : entries.some(entry => entry.effect_id === effect.id && entry.state !== 'declined'))
  const kept = entries.some(entry => entry.reason === 'KEEP_AS_IS')
  const verified = entries.filter(entry => entry.state === 'verified').length
  const outstanding = selectedEffects.length - verified
  const canResume = current.state === 'accepted' && entries.some(entry => entry.state === 'uncertain' || entry.state === 'running' ||
    (entry.state === 'unattempted' && entry.reason === null))
  const count = selectedEffects.length
  const submitLabel = !count ? t('applySelection')
    : selectedEffects.every(effect => effect.kind === 'calendar_remove') ? t('remove', { count })
    : selectedEffects.every(googlePopups) ? t('silencePopups', {
      count: selectedEffects.reduce((total, effect) => total + effect.decision!.reminders, 0), targets: count,
    })
    : selectedEffects.every(effect => effect.kind === 'calendar_silence' || effect.kind === 'calendar_stop_reminders') ? t('silence', {
      count: selectedEffects.reduce((total, effect) => total + (effect.decision?.reminders ?? 0), 0), targets: count,
    })
    : selectedEffects.every(effect => effect.decision && effect.kind === selectedEffects[0]!.kind)
      ? t('calendarApply', { action: t(`action.${selectedEffects[0]!.kind}`), count })
    : selectedEffects.every(effect => effect.kind === 'email_draft') ? t('saveDraft', { count })
    : t('apply', { count })
  const choices = current.calendar_choices
  const originals = [...new Set([...current.effects, ...(choices?.unavailable ?? [])].map(effect => effect.target_ref))]
  const originalName = (ref: string) => t('originalNumber', { number: originals.indexOf(ref) + 1 })
  const grouped = open && choices
  const rows = grouped ? originals.flatMap(ref => current.effects.filter(effect => effect.target_ref === ref)) : current.effects
  const titleOf = (id: string) => {
    const effect = current.effects.find(item => item.id === id)
    return effect ? detail(effect)[0]! : t('unavailable')
  }

  async function submit(decision: PreparedApprovalDecision['decision']) {
    if (lock.current || blocked || (!open && !canResume)) return
    lock.current = true
    setBusy(true)
    onBusy?.(true)
    setFailure(undefined)
    try {
      const revision = current.revision
      const result = await postPreparedApprovalDecision(client, current.id, decision === 'accept'
        ? { decision, revision, effect_ids: selectedEffects.map(effect => effect.id) }
        : { decision, revision })
      setSaved({ prior: approval, receipt: result })
      if (result.state === 'accepted' && result.result?.entries.every(entry =>
          entry.state === 'verified' || entry.state === 'declined')) {
        void refreshNotifications()
        void client.invalidateQueries({ queryKey: ['decide'] })
        void client.invalidateQueries({ queryKey: ['start'] })
      }
    } catch (error) {
      const { code } = toChatAppError(error)
      setFailure(code)
      if (threadId && messageId) void reconcileChatUserApproval(client, threadId, messageId)
        .catch(() => setFailure('APPROVAL_RESULT_UNKNOWN'))
      void client.invalidateQueries({ queryKey: ['today'] })
    } finally {
      lock.current = false
      setBusy(false)
      onBusy?.(false)
    }
  }
  useImperativeHandle(discussionRef, () => () => current.effects.map(effect => {
    const entry = entries.find(e => e.effect_id === effect.id)
    const selection = current.state === 'withdrawn' ? t('withdrawn') : kept ? t('kept') : entry ? t(`state.${entry.state}`) : t(selected.has(effect.id) ? 'selected' : 'omitted')
    return [selection, ...detail(effect), explanation(effect), impact(effect), entry?.reason && !kept ? reason(entry.reason) : null].filter(Boolean).join(' · ')
  }).join('\n'))
  useImperativeHandle(declineRef, () => () => { void submit('decline') })
  return (
    <div className={styles.content} role="group" aria-labelledby={heading} data-chat-approval={current.id}
      data-chat-approval-state={current.state} aria-busy={busy}>
      <h3 id={heading} className={styles.heading}>{t(open ? 'choose' : 'result')}</h3>
      {open && choices ? <>
        <p>{t('calendarChoices')}</p>
        {!current.effects.some(e => e.kind === 'calendar_remove' || e.kind === 'calendar_remove_copy')
          ? <p>{t('removalUnavailable')}</p> : null}
        {choices.unavailable.map(({ kind, target_ref, after }, index) => (
          <p key={index}>{t('choiceUnavailable', { name: [originalName(target_ref),
            kind === 'email_draft' ? t('unsentDraft') : t(`action.${kind}`),
            after === 'series' || after === 'occurrence' || after === 'from' ? t(`scope.${after}`) : null,
          ].filter(Boolean).join(' · ') })}</p>
        ))}
      </> : null}
      <ul className={styles.routines} role="list">
        {rows.map((effect, index) => {
          const descriptionId = `${heading}-effect-${index}`
          const [label, ...lines] = detail(effect)
          const name = choices ? [originalName(effect.target_ref), effect.draft && t('unsentDraft'), label].filter(Boolean).join(' · ') : label
          const first = grouped && rows[index - 1]?.target_ref !== effect.target_ref
          const representative = first ? rows.find(e => e.target_ref === effect.target_ref && e.decision) : undefined
          const snapshot = representative?.decision
          const summary = representative?.calendar?.target
          const compact = grouped && !selected.has(effect.id) && effect.decision
          const missing = effect.depends_on.filter(id => !selected.has(id))
          const entry = entries.find(e => e.effect_id === effect.id)
          const target = entry?.state === 'verified' ? entry.target : undefined
          const unresolved = entry && entry.state !== 'verified' && entry.state !== 'declined' && !effect.removed_source
          const route = target?.kind === 'draft' ? '/emails?draft=' : target?.kind === 'routine' ? '/work?routine=' : '/tasks?task='
          return (
            <Fragment key={effect.id}>
            {first ? <li className={styles.effectDetails}>
              <strong>{[originalName(effect.target_ref), summary?.title || effect.name, summary?.calendar, summary?.account].filter(Boolean).join(' · ')}</strong>
              {snapshot ? <span>{[t(`provider.${snapshot.provider}`), t(`role.${snapshot.role}`),
                snapshot.organizer && t('organizer', { name: snapshot.organizer }),
                date(snapshot.actual, summary?.timeZone), date(snapshot.ends, summary?.timeZone)].filter(Boolean).join(' · ')}</span> : null}
              <Link href={'/calendar?event=' + encodeURIComponent(effect.target_ref.slice('calendar_event:'.length))}>{t('openOriginal')}</Link>
            </li> : null}
            <li className={styles.routine}>
              <Checkbox checked={open ? selected.has(effect.id) : Boolean(entry && entry.state !== 'declined')}
                aria-label={t('select', { name: name! })} aria-describedby={descriptionId}
                disabled={!open || blocked || busy || missing.length > 0}
                onCheckedChange={value => {
                  const next = changeSelection(current.effects, selected, effect.id, value === true)
                  setSelected(next)
                }} />
              <div id={descriptionId} className={styles.effectDetails}>
                <strong>{compact ? [googlePopups(effect) ? t('popupAction') : t(`action.${effect.kind}`),
                  t(`scope.${compact.scope}`)].join(' · ') : name}</strong>
                {unresolved && effect.target_ref.startsWith('task:') ? (
                  <Link href={'/tasks?task=' + encodeURIComponent(effect.target_ref.slice(5))}>{t('open.task')}</Link>
                ) : null}
                {unresolved && effect.target_ref.startsWith('routine:') ? (
                  <Link href={'/work?routine=' + encodeURIComponent(effect.target_ref.slice(8))}>{t('open.routine')}</Link>
                ) : null}
                {(open && !choices && effect.calendar || unresolved && effect.target_ref.startsWith('calendar_event:')) ? <Link href={'/calendar?event=' + encodeURIComponent(effect.target_ref.slice('calendar_event:'.length))}>
                  {t('openOriginal')}
                </Link> : null}
                {compact ? <span>{[
                  effect.kind === 'calendar_silence' || effect.kind === 'calendar_stop_reminders'
                    ? t(googlePopups(effect) ? 'popupCount' : 'reminderCount', { count: compact.reminders }) : null,
                  t(`notify.${compact.notifications}`),
                ].filter(Boolean).join(' · ')}</span> : null}
                {!compact && effect.kind === 'calendar_hide' ? <Link href="/settings/calendars">{t('hiddenSettings')}</Link> : null}
                {open && !choices && effect.conflicts?.length ? <span>{t('exclusive', { names: effect.conflicts.map(titleOf).join(', ') })}</span> : null}
                {!compact && lines.map((line, n) => (
                  <span key={n} className={effect.draft && n === lines.length - 1 ? styles.reason : undefined}>{line}</span>
                ))}
                {!compact && sharedImpact.size > 1 ? <span>{impact(effect, costs.size > 1)}</span> : null}
                {open && effect.depends_on.length > 0 ? <span className={styles.reason}>
                  {t(missing.length ? 'disabled' : 'requires', {
                    names: (missing.length ? missing : effect.depends_on).map(titleOf).join(', '),
                  })}
                </span> : null}
                {entry ? <strong>{kept ? t('unchanged') : t(`state.${entry.state}`)}</strong> : null}
                {target ? <Link href={route + encodeURIComponent(target.id)}>{t(`open.${target.kind}`)}</Link> : null}
                {entry?.reason && !kept ? <span className={styles.reason}>{reason(entry.reason)}</span> : null}
              </div>
            </li>
            </Fragment>
          )
        })}
      </ul>
      {grouped ? <Accordion type="single" collapsible variant="plain">
        <AccordionItem value="scopes">
          <AccordionTrigger>{t('scopeDetails')}</AccordionTrigger>
          <AccordionContent>{rows.filter(e => e.calendar).map(e => (
            <p key={e.id}><strong>{originalName(e.target_ref)}</strong> {[...detail(e), impact(e)].join(' · ')}</p>
          ))}</AccordionContent>
        </AccordionItem>
      </Accordion> : null}
      {threadId ? (
        <Accordion type="single" collapsible variant="plain">
          <AccordionItem value="reasons">
            <AccordionTrigger>{t('reasonsTitle')}</AccordionTrigger>
            <AccordionContent>
              {current.effects.map(effect => (
                <p key={effect.id}><strong>{titleOf(effect.id)}</strong> {explanation(effect)}</p>
              ))}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
      <div className={styles.impact} role="status" aria-live="polite">
        {sharedImpact.size === 1 ? <p>{[...sharedImpact][0]}</p> : costs.size === 1 ? <p>{[...costs][0]}</p> : null}
        {failure ? <p>{reason(failure)}</p> : null}
        {canResume && !busy ? <p>{t('resumeScope')}</p> : null}
        {busy ? <p>{t('working')}</p> : open ? <p>{t('selection', { count, total: current.effects.length })}</p>
          : <p>{current.state === 'withdrawn' ? t('withdrawn') : kept ? t('kept') : current.state === 'declined' ? t('declined') : t('progress', { verified, outstanding })}</p>}
      </div>
      {open || canResume ? <div className={styles.preparedActions}>
        <Button type="button" size={actionSize} compactPadding variant="primary" loading={busy}
          disabled={!count || blocked || busy} onClick={() => void submit('accept')}>
          {open ? submitLabel : t('resume')}
        </Button>
        {open && !declineRef ? <Button type="button" size={actionSize} compactPadding variant="secondary"
          disabled={blocked || busy} onClick={() => void submit('decline')}>{t('decline')}</Button> : null}
      </div> : null}
    </div>
  )
}
