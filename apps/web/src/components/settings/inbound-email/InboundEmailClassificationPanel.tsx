'use client'

import { useEffect, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import {
  Alert,
  Badge,
  Button,
  Card,
  Input,
  Skeleton,
  StateNotice,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  addClassificationReason,
  getClassificationReasons,
  getClassificationRules,
  updateClassificationReason,
  undoClassificationRule,
  isForbidden,
  type ClassificationReasonsResponse,
  type ClassificationRulesResponse,
} from '@/lib/api/settings-inbound-email'
import type {
  EmailClassificationReason,
  EmailClassificationRule,
} from '@/lib/api/email-gate-emails'
import styles from './inbound-email.module.css'
import { formatDateTime } from './messages'

export function InboundEmailClassificationPanel() {
  const t = useTranslations('email.classification')
  const formatter = useFormatter()
  const [reasons, setReasons] = useState<ClassificationReasonsResponse | null>(null)
  const [rules, setRules] = useState<ClassificationRulesResponse | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [forbidden, setForbidden] = useState(false)
  const [reload, setReload] = useState(0)
  const inFlight = useRef(false)
  useEffect(() => {
    let alive = true
    setError(false)
    setForbidden(false)
    void Promise.all([getClassificationReasons(), getClassificationRules()])
      .then(([nextReasons, nextRules]) => {
        if (alive) {
          setReasons(nextReasons)
          setRules(nextRules)
        }
      })
      .catch((err) => {
        if (alive) {
          setError(true)
          setForbidden(isForbidden(err))
        }
      })
    return () => {
      alive = false
    }
  }, [reload])
  async function run(action: () => Promise<void>) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(false)
    try {
      await action()
    } catch (err) {
      setError(true)
      setForbidden(isForbidden(err))
    } finally {
      setBusy(false)
      inFlight.current = false
    }
  }
  async function move(reason: EmailClassificationReason, direction: -1 | 1) {
    const rows = reasons?.rows.filter((row) => !row.archived_at) ?? []
    const index = rows.findIndex((row) => row.id === reason.id)
    const other = rows[index + direction]
    if (!other) return
    // The API persists integer positions; normalize to remove ties before swapping.
    const ordered = [...rows]
    ;[ordered[index], ordered[index + direction]] = [ordered[index + direction], ordered[index]]
    for (let position = 0; position < ordered.length; position++) {
      if (ordered[position].sort_order !== position)
        setReasons(await updateClassificationReason(ordered[position].id, { sort_order: position }))
    }
    setReasons(await getClassificationReasons())
  }
  const label = (rule: EmailClassificationRule) =>
    t(
      rule.field === 'urgency'
        ? { high: 'urgent', normal: 'ordinary', low: 'notUrgent' }[rule.value]
        : rule.value
    )
  return (
    <div className={styles.page}>
      {error ? (
        <Alert tone="danger" icon="status.error">
          <div className={styles.rowBetween}>
            <span>{t(forbidden ? 'readOnly' : 'error')}</span>
            <Button size="sm" variant="secondary" onClick={() => setReload((value) => value + 1)}>
              {t('retry')}
            </Button>
          </div>
        </Alert>
      ) : null}
      {!reasons || !rules ? (
        !error ? (
          <Card role="status" aria-label={t('loading')}>
            <div className={styles.stack}>
              <Skeleton size="sm" className={styles.skeletonTitle} />
              <Skeleton size="lg" />
              <Skeleton size="lg" />
            </div>
          </Card>
        ) : null
      ) : (
        <>
          <SettingsGroup
        padded
        title={t('reasons')}
      >
            {reasons.can_write && !forbidden ? (
              <form
                className={styles.row}
                onSubmit={(event) => {
                  event.preventDefault()
                  if (name.trim())
                    void run(async () => {
                      setReasons(await addClassificationReason(name.trim()))
                      setName('')
                    })
                }}
              >
                <div className={styles.grow}>
                  <Input
                    size="sm"
                    aria-label={t('reasonName')}
                    value={name}
                    disabled={busy}
                    onChange={(event) => setName(event.target.value)}
                  />
                </div>
                <Button type="submit" size="sm" disabled={busy || !name.trim()}>
                  {t('add')}
                </Button>
              </form>
            ) : null}
            {reasons.rows.length ? (
              <div className={styles.dividedList}>
                {reasons.rows.map((reason) => (
                  <ReasonRow
                    key={reason.id}
                    reason={reason}
                    disabled={busy || !reasons.can_write || forbidden}
                    canWrite={reasons.can_write && !forbidden}
                    onSave={(label) =>
                      void run(async () => {
                        setReasons(await updateClassificationReason(reason.id, { label }))
                      })
                    }
                    onArchive={() =>
                      void run(async () => {
                        setReasons(
                          await updateClassificationReason(reason.id, {
                            archived: !reason.archived_at,
                          })
                        )
                      })
                    }
                    canUp={
                      reasons.rows
                        .filter((row) => !row.archived_at)
                        .findIndex((row) => row.id === reason.id) > 0
                    }
                    canDown={
                      reasons.rows
                        .filter((row) => !row.archived_at)
                        .findIndex((row) => row.id === reason.id) <
                      reasons.rows.filter((row) => !row.archived_at).length - 1
                    }
                    onMove={(direction) => void run(() => move(reason, direction))}
                  />
                ))}
              </div>
            ) : (
              <StateNotice kind="empty" message={t('noReasons')} />
            )}
          </SettingsGroup>
          <SettingsGroup
        padded
        title={t('rules')}
      >
            {rules.rows.length ? (
              <div className={styles.dividedList}>
                {rules.rows.map((rule) => (
                  <section key={rule.id} className={styles.settingRow}>
                    <div className={styles.stackTight}>
                      <p className={styles.strong}>
                        {t(`scope_${rule.scope}`)}: {rule.match_value}
                      </p>
                      <p className={styles.text}>
                        {t(rule.field)}: {label(rule)}
                      </p>
                      <p className={styles.meta}>{formatDateTime(formatter, rule.created_at)}</p>
                      {rule.status === 'revoked' ? (
                        <p className={styles.meta}>
                          {t('revoked')} · {formatDateTime(formatter, rule.revoked_at)}
                        </p>
                      ) : null}
                    </div>
                    {rule.status === 'active' && rules.can_write && !forbidden ? (
                      <Button
                        size="sm"
                        variant="neutral"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const result = await undoClassificationRule(rule.id)
                            setRules((current) =>
                              current
                                ? {
                                    ...current,
                                    rows: current.rows.map((row) =>
                                      row.id === rule.id ? result.rule : row
                                    ),
                                  }
                                : current
                            )
                          })
                        }
                      >
                        {t('undo')}
                      </Button>
                    ) : null}
                  </section>
                ))}
              </div>
            ) : null}
            {!rules.total ? <StateNotice kind="empty" message={t('emptyRules')} /> : null}
            {rules.has_more ? (
              <div className={styles.row}>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const next = await getClassificationRules(rules.offset + rules.rows.length)
                      setRules({ ...next, offset: 0, rows: [...rules.rows, ...next.rows] })
                    })
                  }
                >
                  {t('more')}
                </Button>
              </div>
            ) : null}
          </SettingsGroup>
        </>
      )}
    </div>
  )
}

function ReasonRow({
  reason,
  disabled,
  canWrite,
  onSave,
  onArchive,
  canUp,
  canDown,
  onMove,
}: {
  reason: EmailClassificationReason
  disabled: boolean
  canWrite: boolean
  onSave: (label: string) => void
  onArchive: () => void
  canUp: boolean
  canDown: boolean
  onMove: (direction: -1 | 1) => void
}) {
  const t = useTranslations('email.classification')
  const [label, setLabel] = useState(reason.label)
  useEffect(() => setLabel(reason.label), [reason.label])
  return (
    <section className={styles.editRow}>
      <div className={styles.grow}>
        <Input
          size="sm"
          aria-label={t('reasonName')}
          value={label}
          disabled={disabled}
          onChange={(event) => setLabel(event.target.value)}
        />
      </div>
      {reason.archived_at ? (
        <Badge size="xs" icon="action.archive">
          {t('archived')}
        </Badge>
      ) : null}
      {canWrite ? (
        <div className={styles.row}>
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled || !label.trim() || label.trim() === reason.label}
            onClick={() => onSave(label.trim())}
          >
            {t('save')}
          </Button>
          {!reason.archived_at ? (
            <>
              <Button
                iconOnly
                icon="action.moveUp"
                size="sm"
                variant="ghost"
                disabled={disabled || !canUp}
                aria-label={t('up')}
                onClick={() => onMove(-1)}
              />
              <Button
                iconOnly
                icon="action.moveDown"
                size="sm"
                variant="ghost"
                disabled={disabled || !canDown}
                aria-label={t('down')}
                onClick={() => onMove(1)}
              />
            </>
          ) : null}
          <Button size="sm" variant="ghost" disabled={disabled} onClick={onArchive}>
            {t(reason.archived_at ? 'restore' : 'archive')}
          </Button>
        </div>
      ) : null}
    </section>
  )
}
