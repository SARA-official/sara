'use client'

import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Button,
  Card,
  Checkbox,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
} from '@/design-system'
import styles from './EmailClassificationFeedback.module.css'
import { formatDateTime } from '@/components/settings/inbound-email/messages'
import {
  EmailClassificationRequestError,
  answerEmailClassificationRule,
  changeEmailClassification,
  getEmailClassification,
  type EmailClassificationBand,
  type EmailClassificationChange,
  type EmailClassificationFeedback as Feedback,
  type EmailClassificationField,
  type EmailClassificationMutationResponse,
  type EmailWorkspaceDetail,
  type EmailWorkspaceRow,
} from '@/lib/api/email-gate-emails'

export function EmailClassificationFeedback({
  mail,
  onChanged,
  children,
}: {
  mail: EmailWorkspaceRow
  children?: ReactNode
  onChanged: (mail: EmailWorkspaceDetail) => void | Promise<void>
}) {
  const t = useTranslations('email.classification')
  const formatter = useFormatter()
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [reasonIds, setReasonIds] = useState<string[]>([])
  const [freeText, setFreeText] = useState('')
  const [domain, setDomain] = useState(false)
  const [retry, setRetry] = useState(0)
  const inFlight = useRef(false)
  const currentMail = useRef(mail.id)
  currentMail.current = mail.id
  useEffect(() => {
    let alive = true
    setFeedback(null)
    setError(false)
    setReasonIds([])
    setFreeText('')
    setDomain(false)
    void getEmailClassification(mail.id)
      .then((value) => {
        if (alive) setFeedback(value)
      })
      .catch(() => {
        if (alive) setError(true)
      })
    return () => {
      alive = false
    }
  }, [mail.id, retry])
  const label = (field: EmailClassificationField, band: string | null | undefined) =>
    band
      ? t(
          field === 'urgency'
            ? { high: 'urgent', normal: 'ordinary', low: 'notUrgent' }[band] || 'unknown'
            : band
        )
      : t('unknown')
  async function mutate(run: () => Promise<EmailClassificationMutationResponse>) {
    if (inFlight.current || !feedback?.can_write) return
    inFlight.current = true
    setBusy(true)
    setError(false)
    const id = mail.id
    try {
      const result = await run()
      if (currentMail.current === id) {
        setFeedback(result.classification)
        await onChanged(result.mail)
      }
    } catch (err) {
      if (currentMail.current === id) {
        setError(true)
        if (
          err instanceof EmailClassificationRequestError &&
          [401, 403, 404].includes(err.status)
        ) {
          setFeedback((current) => (current ? { ...current, can_write: false } : current))
        }
      }
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }
  function change(change: EmailClassificationChange) {
    void mutate(() =>
      changeEmailClassification(mail.id, {
        ...change,
        reason_ids: reasonIds,
        free_text: freeText.trim() || null,
      })
    )
  }
  async function more() {
    if (!feedback || busy) return
    setBusy(true)
    try {
      const next = await getEmailClassification(
        mail.id,
        feedback.history.offset + feedback.history.rows.length
      )
      if (currentMail.current === mail.id)
        setFeedback({
          ...next,
          history: {
            ...next.history,
            offset: 0,
            rows: [...feedback.history.rows, ...next.history.rows],
          },
        })
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  if (!feedback)
    return (
      <div
        className={styles.loading}
        role="status"
        aria-busy={!error || undefined}
        aria-label={error ? undefined : t('loading')}
      >
        {children ? <div className={styles.row}>{children}</div> : null}
        {(['importance', 'urgency'] as const).map((field) => {
          const effective =
            field === 'importance' ? mail.effective_importance : mail.effective_urgency
          return (
            <p key={field}>
              {t(field)}: {label(field, effective?.band ?? mail.lane_d?.[`${field}_band`])}
              {effective?.source === 'user_correction' || effective?.source === 'user_rule'
                ? ` · ${t(effective.source)}`
                : ''}
            </p>
          )
        })}
        {error ? (
          <div className={styles.row}>
            {t('unavailable')}
            <Button size="sm" variant="neutral" onClick={() => setRetry((value) => value + 1)}>
              {t('retry')}
            </Button>
          </div>
        ) : (
          <Skeleton size="md" />
        )}
      </div>
    )
  const pending = feedback.pending_question
  const activeReasons = feedback.reasons.filter((reason) => !reason.archived_at)
  return (
    <div className={styles.feedback}>
      <div className={styles.classificationRow}>
        {children}
        {(['importance', 'urgency'] as const).map((field) => {
          const effective =
            field === 'importance' ? mail.effective_importance : mail.effective_urgency
          const band = effective?.band ?? mail.lane_d?.[`${field}_band`] ?? ''
          return (
            <div key={field} className={styles.row}>
              <span className={styles.meta}>{t(field)}</span>
              <span className={styles.select}>
                <Select
                  disabled={busy || !feedback.can_write}
                  value={band}
                  onValueChange={(value) => {
                    if (value !== band)
                      change({ action: 'correct', field, value: value as EmailClassificationBand })
                  }}
                >
                  <SelectTrigger size="sm" aria-label={t(field)}>
                    <SelectValue placeholder={t('unknown')} />
                  </SelectTrigger>
                  <SelectContent>
                    {(['high', 'normal', 'low'] as const).map((value) => (
                      <SelectItem key={value} value={value}>
                        {label(field, value)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </span>
              {effective?.source === 'user_correction' || effective?.source === 'user_rule' ? (
                <span className={styles.meta}>{t(effective.source)}</span>
              ) : null}
            </div>
          )
        })}
        {feedback.can_write ? (
          <Button
            size="sm"
            variant="neutral"
            disabled={busy}
            onClick={() => change({ action: 'confirm' })}
          >
            {t('confirm')}
          </Button>
        ) : null}
      </div>
      {!feedback.can_write ? (
        <p className={styles.meta}>{t('readOnly')}</p>
      ) : null}
      {feedback.can_write ? (
        <Accordion type="single" collapsible variant="plain">
          <AccordionItem value="reasons">
            <AccordionTrigger>{t('reasons')}</AccordionTrigger>
            <AccordionContent contentClassName={styles.stack}>
            <div className={styles.options}>
              {activeReasons.map((reason) => (
                <label key={reason.id} className={styles.option}>
                  <Checkbox
                    flush
                    checked={reasonIds.includes(reason.id)}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      setReasonIds((ids) =>
                        checked === true
                          ? [...ids, reason.id]
                          : ids.filter((id) => id !== reason.id)
                      )
                    }
                  />
                  {reason.label}
                </label>
              ))}
            </div>
            {!activeReasons.length ? (
              <p className={styles.meta}>{t('noReasons')}</p>
            ) : null}
            <Input
              aria-label={t('freeText')}
              placeholder={t('freeText')}
              value={freeText}
              disabled={busy}
              onChange={(event) => setFreeText(event.target.value)}
            />
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
      {pending && feedback.can_write ? (
        <Card size="sm" className={styles.stack}>
          <p className={styles.text}>
            {t('question', {
              sender: pending.sender_email_norm,
              field: t(pending.field),
              value: label(pending.field, pending.value),
            })}
          </p>
          <label className={styles.option}>
            <Checkbox
              flush
              checked={domain}
              disabled={busy}
              onCheckedChange={(checked) => setDomain(checked === true)}
            />
            {t('domain')}
          </label>
          <div className={styles.row}>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void mutate(() =>
                  answerEmailClassificationRule(mail.id, {
                    rule_id: pending.id,
                    answer: 'yes',
                    scope: domain ? 'domain' : 'sender',
                  })
                )
              }
            >
              {t('yes')}
            </Button>
            <Button
              size="sm"
              variant="neutral"
              disabled={busy}
              onClick={() =>
                void mutate(() =>
                  answerEmailClassificationRule(mail.id, { rule_id: pending.id, answer: 'no' })
                )
              }
            >
              {t('no')}
            </Button>
          </div>
        </Card>
      ) : null}
      {error ? <Alert tone="danger" density="compact" description={t('error')} /> : null}
      <Accordion type="single" collapsible variant="plain">
        <AccordionItem value="history">
          <AccordionTrigger>{t('history')}</AccordionTrigger>
          <AccordionContent contentClassName={styles.stack}>
          {feedback.history.rows.map((item) => (
            <Card key={item.id} size="sm" className={styles.entry}>
              <p>
                {t(item.field)} · {t(item.action === 'confirm' ? 'confirmed' : 'corrected')} ·{' '}
                {t('beforeAfter', {
                  previous: label(item.field, item.previous_value),
                  value: label(item.field, item.value),
                })}
              </p>
              <p>{formatDateTime(formatter, item.created_at)}</p>
              {item.reasons.map((reason) => (
                <p key={reason.id}>
                  {reason.missing ? t('missingReason', { id: reason.id }) : reason.label}
                </p>
              ))}
              {item.free_text ? <p className={styles.freeText}>{item.free_text}</p> : null}
            </Card>
          ))}
          {!feedback.history.total ? (
            <p className={styles.meta}>{t('emptyHistory')}</p>
          ) : null}
          {feedback.history.has_more ? (
            <Button size="sm" variant="neutral" disabled={busy} onClick={() => void more()}>
              {t('more')}
            </Button>
          ) : null}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  )
}
