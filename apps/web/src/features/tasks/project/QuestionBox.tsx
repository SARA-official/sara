'use client'

/**
 * A question to the owner and its answer. "Take the recommendation" is one tap, an answer of his
 * own a text field. An answer accepts nothing: the order stays where it is.
 */

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Alert, Button, Textarea } from '@/design-system'
import { workApi, type OrderDetail, type OrderRow } from '@/lib/api/work-orders'

import { useProjectWrite } from '../data/use-project'
import { isQuestion, noteLines, repeatsTitle, splitRecommendation } from './brief-text'
import styles from './brief.module.css'
import { PINNED_TAGS } from './pinned-tags'
import { useWorkDates } from './ProjectContext'
import { useActionSize } from './use-phone'

/** What the box reads of an order; a card of the Eingang has it from its list. */
export type QuestionOrder = Pick<OrderRow, 'id' | 'title' | 'tags' | 'state' | 'waitingOn'>
  & { origin: { note: string | null }; answer: OrderDetail['order']['answer'] }

export function QuestionBox({ order, onAnswered }: { order: QuestionOrder; onAnswered?: (orderId: string) => void }) {
  const t = useTranslations('tasks.project.question')
  const cancel = useTranslations('tasks.project')('cancel')
  const { ago } = useWorkDates()
  const write = useProjectWrite(order.id)
  const size = useActionSize()
  const [draft, setDraft] = useState<string | null>(null)
  const questions = order.origin.note ? noteLines(order.origin.note).filter((line) => line.question).map((line) => splitRecommendation(line.text)) : []
  const tagged = order.tags.some((tag) => tag.name === PINNED_TAGS.questions)
  const given = order.answer
  if (questions.length === 0 && !tagged && !given) return null
  const recommendation = (tagged && order.state === 'waiting' && order.waitingOn ? splitRecommendation(order.waitingOn) : questions.find((part) => part.recommendation))?.recommendation ?? null
  /* A title that is the question already says it. */
  const planned = questions.filter((part) => !repeatsTitle(order.title, part.question))
  /* What an employee asked while building or accepting is what the order waits for, not a note of the plan. */
  const now = tagged && order.state === 'waiting' && order.waitingOn ? splitRecommendation(order.waitingOn) : null
  const asked = now ? [now] : planned
  /* Told inside the command: the lists are read again before a callback of `mutate` would run, and by
     then this card has left the list of questions and nobody would hear it. */
  const send = (answer: string, acceptedRecommendation: boolean) =>
    write.mutate(async () => {
      await workApi.answer(order.id, { answer: answer.trim(), acceptedRecommendation })
      setDraft(null)
      onAnswered?.(order.id)
    })
  return (
    <Alert icon="navigation.help" role="note" title={asked.length > 0 ? t('title') : undefined} tone={given ? 'neutral' : 'warning'}>
      <div className={styles.question}>
        {asked.map((part) => <p className={styles.asked} key={part.question}>{part.question}</p>)}
        {asked.length === 0 && questions.length === 0 && !given && !isQuestion(order.title) ? <p className={styles.line}>{t('noText')}</p> : null}
        {recommendation && !(given?.acceptedRecommendation) ? <p className={styles.asked}><span className={styles.label}>{t('recommendation')}</span>{recommendation}</p> : null}
        {given && draft === null ? (
          <p className={styles.answer}>
            <span className={styles.label}>{t(given.acceptedRecommendation ? 'agreed' : 'yours')} · {ago(given.at)}</span>
            {given.text}
          </p>
        ) : null}
        {draft !== null ? (
          <>
            <Textarea aria-label={t('yours')} autoFocus onChange={(event) => setDraft(event.target.value)} placeholder={t('yours')} rows={3} value={draft} />
            <div className={styles.answerActions}>
              <Button disabled={!draft.trim()} loading={write.isPending} onClick={() => send(draft, false)} size={size}>{t('send')}</Button>
              <Button onClick={() => setDraft(null)} size={size} variant="neutral">{cancel}</Button>
            </div>
          </>
        ) : given ? (
          <div className={styles.answerActions}><Button onClick={() => setDraft(given.text)} size={size} variant="secondary">{t('change')}</Button></div>
        ) : (
          <div className={styles.answerActions}>
            {recommendation ? <Button loading={write.isPending} onClick={() => send(recommendation, true)} size={size}>{t('take')}</Button> : null}
            <Button disabled={write.isPending} onClick={() => setDraft('')} size={size} variant={recommendation ? 'secondary' : 'primary'}>{t('own')}</Button>
          </div>
        )}
      </div>
    </Alert>
  )
}
