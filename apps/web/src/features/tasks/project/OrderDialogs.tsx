'use client'

/** The three questions an order asks before it moves on: waiting for whom, sent back why, ended how. */

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Alert, Button, Combobox, Dialog, DialogContent, DialogFooter, Field, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Textarea } from '@/design-system'
import { ORDER_CLOSED_STATES, ORDER_OUTCOMES, workApi, type OrderOutcome, type OrderRow, type OrderState } from '@/lib/api/work-orders'

import { useProjectWrite } from '../data/use-project'
import { useTaskAssigneeOptions } from '../data/use-task-assignee-options'
import { ACTIVE_STATES } from './order-states'
import styles from './project.module.css'

const NOBODY = 'nobody'
/* Only what is in the plan: a proposal that nobody accepted yet is not an order to replace by or to wait for. */
const PLANNED_STATES: readonly OrderState[] = [...ACTIVE_STATES, ...ORDER_CLOSED_STATES]
export type OrderQuestion = { kind: 'waiting' | 'sendBack' | 'result'; order: Pick<OrderRow, 'id' | 'title' | 'state' | 'checks' | 'waitingOn'>; outcome?: OrderOutcome }

export function OrderPicker({ projectId, value, onChange, exclude, label }: { projectId: string; value: string | null; onChange: (id: string | null) => void; exclude: string; label: string }) {
  const t = useTranslations('tasks.project')
  return (
    <Combobox
      emptyMessage={t('noMatch')} errorMessage={t('order.loadError')} label={label} loadingMessage={t('search')} onValueChange={onChange} placeholder={t('form.pick')} retryLabel={t('retry')}
      loadOptions={async (search, signal) =>
        (await workApi.orders(projectId, { search, states: PLANNED_STATES }, null, signal)).items.filter((order) => order.id !== exclude).map((order) => ({ value: order.id, label: order.title, description: order.number, searchText: `${order.number} ${order.title}` }))}
      searchLabel={t('search')} searchPlaceholder={t('search')} value={value}
    />
  )
}

function Question({ question, projectId, onClose }: { question: OrderQuestion; projectId: string; onClose: () => void }) {
  const t = useTranslations('tasks.project')
  const { order } = question
  /* Named, so the drawer behind the dialog reads this order again. */
  const write = useProjectWrite(order.id)
  const [text, setText] = useState(question.kind === 'waiting' ? (order.waitingOn ?? '') : '')
  /* Whoever is chosen here sees the order under "needs you"; the text says what for. */
  const people = (useTaskAssigneeOptions().data ?? []).filter((option) => !option.isTest)
  const [picked, setPerson] = useState<string | null>(null)
  const person = picked ?? people.find((option) => option.label === order.waitingOn)?.id ?? NOBODY
  const fromRelease = question.kind === 'sendBack' && order.state === 'accepted'
  const chosen = people.find((option) => option.id === person)
  const [outcome, setOutcome] = useState<OrderOutcome>(question.outcome ?? 'accepted')
  const [other, setOther] = useState<string | null>(null)
  const [followUp, setFollowUp] = useState('')
  const gap = outcome === 'accepted' && order.checks.met < order.checks.total
  const run = (command: () => Promise<unknown>) => write.mutate(command, { onSuccess: onClose })
  const value = text.trim() || (chosen?.label ?? '')
  const needsText = question.kind !== 'result' || outcome !== 'accepted' || gap
  const blocked = write.isPending || (needsText && !value) || (question.kind === 'result' && outcome === 'replaced' && !other)
  const submit = () => {
    if (question.kind === 'waiting') return run(() => workApi.updateOrder(order.id, { state: 'waiting', waitingOn: value, waitingFor: chosen ? { kind: chosen.kind === 'user' ? 'person' : 'employee', id: chosen.id } : null }))
    if (question.kind === 'sendBack') return run(() => workApi.sendBack(order.id, value))
    run(() => workApi.result(order.id, {
      outcome,
      ...(outcome === 'accepted' ? (gap ? { gapNote: value } : {}) : { reason: value }),
      ...(outcome === 'replaced' && other ? { otherOrderId: other } : {}),
      ...(outcome === 'faulty' && followUp.trim() ? { followUp: { title: followUp.trim() } } : {}),
    }))
  }
  const title = question.kind === 'waiting' ? t('order.waitingAsk') : question.kind === 'sendBack' ? t(fromRelease ? 'approve.back' : 'order.sendBack') : t('order.finish')
  const label = question.kind === 'waiting' ? t('order.waitingOn') : question.kind === 'sendBack' ? t('order.sendBackReason') : gap ? t('order.gapNote') : t('order.reason')
  return (
    <DialogContent closeLabel={t('close')} description={order.title} title={title}>
      <div className={styles.form}>
        {question.kind === 'result' ? (
          <Field description={t(`order.outcomeHint.${outcome}`)} label={t('order.finish')}>
            <Select onValueChange={(next) => setOutcome(next as OrderOutcome)} value={outcome}>
              <SelectTrigger fill><SelectValue /></SelectTrigger>
              <SelectContent>{ORDER_OUTCOMES.map((entry) => <SelectItem key={entry} value={entry}>{t(entry === 'accepted' ? 'state.finished' : `state.${entry}`)}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
        ) : null}
        {question.kind === 'result' && gap ? <Alert density="compact" description={t('order.gap')} icon="status.warning" role="note" tone="warning" /> : null}
        {question.kind === 'result' && outcome === 'replaced' ? (
          <Field label={t('order.replacedBy')}><OrderPicker exclude={order.id} label={t('order.replacedBy')} onChange={setOther} projectId={projectId} value={other} /></Field>
        ) : null}
        {question.kind === 'waiting' ? (
          <Field label={t('order.waitingWho')}>
            <Select onValueChange={setPerson} value={person}>
              <SelectTrigger fill><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={NOBODY}>{t('order.waitingOther')}</SelectItem>
                {people.map((option) => <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
        ) : null}
        {needsText ? (
          <Field label={question.kind === 'waiting' && chosen ? t('order.waitingWhat') : label}>
            {question.kind === 'waiting' ? <Input onChange={(event) => setText(event.target.value)} value={text} /> : <Textarea onChange={(event) => setText(event.target.value)} rows={3} value={text} />}
          </Field>
        ) : null}
        {question.kind === 'result' && outcome === 'faulty' ? <Field label={t('order.followUp')}><Input onChange={(event) => setFollowUp(event.target.value)} value={followUp} /></Field> : null}
      </div>
      <DialogFooter>
        <Button onClick={onClose} variant="neutral">{t('cancel')}</Button>
        <Button disabled={blocked} onClick={submit}>{question.kind === 'sendBack' ? t(fromRelease ? 'approve.back' : 'order.sendBack') : question.kind === 'result' && outcome === 'accepted' ? t('order.setFinished') : t('save')}</Button>
      </DialogFooter>
    </DialogContent>
  )
}

export function OrderQuestionDialog({ question, projectId, onClose }: { question: OrderQuestion | null; projectId: string; onClose: () => void }) {
  return (
    <Dialog onOpenChange={(open) => (open ? undefined : onClose())} open={question !== null}>
      {question ? <Question key={`${question.kind}:${question.order.id}`} onClose={onClose} projectId={projectId} question={question} /> : null}
    </Dialog>
  )
}
