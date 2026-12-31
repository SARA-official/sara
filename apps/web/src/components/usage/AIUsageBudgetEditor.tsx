'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Field,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'

import {
  AIUsageAccountingRequestError,
  changeAIBudgetPolicy,
  getAIBudgetPolicy,
  type AIBudgetPeriodKind,
  type AICostBudgetKey,
  type AIBudgetPolicyEditView,
  type AIBudgetPolicyMode,
  type AIBudgetPolicyVersion,
} from '@/lib/api/ai-usage-accounting'
import { formatMicros, formatUtcDateTime } from './format'

import { UsageCard } from './UsageCard'
import styles from './usage.module.css'

type ReadState = 'loading' | 'ready' | 'failed'

const PERIODS: AIBudgetPeriodKind[] = ['day', 'month']
const MODES: AIBudgetPolicyMode[] = ['observe', 'warn', 'enforce']
const KNOWN_ERROR_CODES = new Set([
  'AI_BUDGET_EDIT_FORBIDDEN',
  'AI_BUDGET_LIMIT_OUT_OF_RANGE',
  'AI_BUDGET_LIMIT_PRECISION',
  'AI_BUDGET_WARNING_THRESHOLD_OUT_OF_RANGE',
  'AI_BUDGET_EDIT_CONFLICT',
  'AI_BUDGET_EDIT_UNAVAILABLE',
])

/** Micros as a plain decimal for the input field; no grouping, no rounding. */
function microsToInput(micros: string): string {
  if (!/^\d+$/u.test(micros)) return ''
  const value = BigInt(micros)
  const fraction = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/u, '')
  return `${value / 1_000_000n}${fraction ? `.${fraction}` : ''}`
}

/** Accepts `7.5` and `7,5`; returns the dot form or null. Nothing is rounded or cut. */
function parseLimitInput(value: string, maxDecimals: number): string | null {
  const trimmed = value.trim().replace(',', '.')
  const match = /^(\d{1,16})(?:\.(\d+))?$/u.exec(trimmed)
  if (!match) return null
  if ((match[2]?.length ?? 0) > maxDecimals) return null
  return trimmed
}

/** Percent with at most two decimals to whole basis points, or null. */
function parsePercentInput(value: string): number | null {
  const match = /^(\d{1,3})(?:[.,](\d{1,2}))?$/u.exec(value.trim())
  if (!match) return null
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
}

function limitToMicros(limit: string): bigint {
  const [whole, fraction = ''] = limit.split('.')
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0') || '0')
}

interface Draft {
  limit: string
  percent: string
  mode: AIBudgetPolicyMode
}

function draftFrom(version: AIBudgetPolicyVersion | null): Draft {
  return {
    limit: version ? microsToInput(version.limit_micros) : '',
    percent: version ? String(version.warning_threshold_bps / 100) : '80',
    mode: version?.mode ?? 'enforce',
  }
}

export interface AIUsageBudgetEditorProps {
  budgetKey?: AICostBudgetKey
  /** Called after a saved change so the surrounding report can be read again. */
  onChanged?: () => void
  loadPolicy?: typeof getAIBudgetPolicy
  savePolicy?: typeof changeAIBudgetPolicy
}

export function AIUsageBudgetEditor({
  budgetKey = 'ai-cost-total',
  onChanged,
  loadPolicy = getAIBudgetPolicy,
  savePolicy = changeAIBudgetPolicy,
}: AIUsageBudgetEditorProps) {
  const t = useTranslations('settings.workspacePage.aiUsage.budgetEdit')
  const locale = useLocale()
  const [state, setState] = useState<ReadState>('loading')
  const [policy, setPolicy] = useState<AIBudgetPolicyEditView | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<AIBudgetPeriodKind, Draft>>({
    day: draftFrom(null),
    month: draftFrom(null),
  })
  const [saving, setSaving] = useState<AIBudgetPeriodKind | null>(null)
  const [notice, setNotice] = useState<{
    period: AIBudgetPeriodKind
    kind: 'success' | 'error'
    text: string
  } | null>(null)

  const adopt = useCallback((next: AIBudgetPolicyEditView) => {
    setPolicy(next)
    setDrafts({ day: draftFrom(next.active.day), month: draftFrom(next.active.month) })
    setState('ready')
  }, [])

  const errorText = useCallback(
    (error: unknown): string => {
      if (error instanceof AIUsageAccountingRequestError) {
        if (KNOWN_ERROR_CODES.has(error.code)) {
          return t(`errors.${error.code}`, {
            min: policy?.limits.min_limit_usd ?? '?',
            max: policy?.limits.max_limit_usd ?? '?',
            decimals: policy?.limits.max_decimal_places ?? '?',
          })
        }
        return error.message
      }
      return error instanceof Error ? error.message : ''
    },
    [policy, t]
  )

  const read = useCallback(
    async (signal?: AbortSignal) => {
      setState('loading')
      setReadError(null)
      try {
        adopt(await loadPolicy(signal, budgetKey))
      } catch (error) {
        if (signal?.aborted) return
        // A failed read shows no budget at all rather than a stale or assumed one.
        setPolicy(null)
        setReadError(error instanceof Error ? error.message : '')
        setState('failed')
      }
    },
    [adopt, loadPolicy, budgetKey]
  )

  useEffect(() => {
    const controller = new AbortController()
    void read(controller.signal)
    return () => controller.abort()
  }, [read])

  const save = async (period: AIBudgetPeriodKind, limitUsd: string, bps: number) => {
    setSaving(period)
    setNotice(null)
    try {
      const result = await savePolicy({
        budgetKey,
        period,
        limitUsd,
        warningThresholdBps: bps,
        mode: drafts[period].mode,
      })
      if (result.policy) adopt(result.policy)
      else await read()
      setNotice({
        period,
        kind: 'success',
        text: result.changed ? t('saved') : t('unchanged'),
      })
      if (result.changed) onChanged?.()
    } catch (error) {
      setNotice({ period, kind: 'error', text: `${t('saveFailed')} ${errorText(error)}`.trim() })
    } finally {
      setSaving(null)
    }
  }

  const modeLabel = (mode: AIBudgetPolicyMode) => t(`modes.${mode}`)
  const amount = (micros: string) => formatMicros(micros, 'USD', locale, '?')
  const who = (version: AIBudgetPolicyVersion) =>
    version.policy_scope === 'platform'
      ? t('standard')
      : (version.changed_by_name ?? version.changed_by)

  return (
    <UsageCard
      id={budgetKey === 'ai-cost-test' ? 'ai-test-budget-policy' : undefined}
      title={t(budgetKey === 'ai-cost-test' ? 'testTitle' : 'title')}
      icon="action.edit"
      description={
        <>
          <span className={styles.line}>{t('description')}</span>
          {budgetKey === 'ai-cost-test' ? (
            <span className={styles.line}>{t('testDescription')}</span>
          ) : null}
        </>
      }
    >
      <div className={styles.section}>
        {state === 'loading' ? (
          <div className={styles.stack} role="status" aria-label={t('loading')}>
            {[0, 1, 2, 3].map((row) => (
              <Skeleton key={row} size="md" />
            ))}
          </div>
        ) : state === 'failed' || !policy ? (
          <Alert
            tone="danger"
            icon="status.error"
            title={t('readFailed')}
            description={readError || undefined}
          >
            <div className={styles.alertAction}>
              <Button variant="neutral" size="sm" onClick={() => void read()}>
                {t('retry')}
              </Button>
            </div>
          </Alert>
        ) : (
          <>
            <div className={styles.periods}>
              {PERIODS.map((period) => {
                const current = policy.active[period]
                const draft = drafts[period]
                const limit = parseLimitInput(draft.limit, policy.limits.max_decimal_places)
                const bps = parsePercentInput(draft.percent)
                const bpsValid =
                  bps !== null &&
                  bps >= policy.limits.min_warning_threshold_bps &&
                  bps <= policy.limits.max_warning_threshold_bps
                const differs =
                  limit !== null &&
                  bpsValid &&
                  (!current ||
                    limitToMicros(limit).toString() !== current.limit_micros ||
                    bps !== current.warning_threshold_bps ||
                    draft.mode !== current.mode)
                const setDraft = (patch: Partial<Draft>) =>
                  setDrafts((all) => ({ ...all, [period]: { ...all[period], ...patch } }))
                return (
                  <div key={period} className={styles.editor}>
                    <div className={styles.stack}>
                      <p className={styles.strong}>{t(`periods.${period}`)}</p>
                      {current ? (
                        <div className={styles.tight}>
                          <p className={styles.number}>
                            {t('current', {
                              amount: amount(current.limit_micros),
                              mode: modeLabel(current.mode),
                              percent: current.warning_threshold_bps / 100,
                            })}
                          </p>
                          <p className={styles.meta}>
                            {t('lastChanged', {
                              who: who(current),
                              when: formatUtcDateTime(current.changed_at, locale),
                            })}
                          </p>
                          <p className={styles.meta}>
                            {current.open_ended
                              ? t('inForceSinceOpen', {
                                  from: formatUtcDateTime(current.effective_from, locale),
                                })
                              : t('inForceSinceUntil', {
                                  from: formatUtcDateTime(current.effective_from, locale),
                                  until: formatUtcDateTime(current.effective_until, locale),
                                })}
                          </p>
                        </div>
                      ) : (
                        <p className={styles.muted}>{t('noneInForce')}</p>
                      )}
                    </div>

                    <div className={styles.editorBody}>
                      <div className={styles.fields}>
                        <Field label={t('newLimit')}>
                          <Input
                            size="sm"
                            id={`ai-budget-limit-${budgetKey}-${period}`}
                            inputMode="decimal"
                            value={draft.limit}
                            invalid={draft.limit !== '' && limit === null}
                            onChange={(event) => setDraft({ limit: event.target.value })}
                          />
                        </Field>
                        <Field label={t('warningAt')}>
                          <Input
                            size="sm"
                            id={`ai-budget-warning-${budgetKey}-${period}`}
                            inputMode="decimal"
                            value={draft.percent}
                            invalid={!bpsValid}
                            onChange={(event) => setDraft({ percent: event.target.value })}
                          />
                        </Field>
                        <div className={styles.tight}>
                          <Label htmlFor={`ai-budget-mode-${budgetKey}-${period}`}>
                            {t('mode')}
                          </Label>
                          <Select
                            value={draft.mode}
                            onValueChange={(mode) => setDraft({ mode: mode as AIBudgetPolicyMode })}
                          >
                            <SelectTrigger
                              size="sm"
                              fill
                              id={`ai-budget-mode-${budgetKey}-${period}`}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {MODES.map((mode) => (
                                <SelectItem key={mode} value={mode}>
                                  {modeLabel(mode)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      {draft.limit !== '' && limit === null ? (
                        <p role="alert" className={styles.error}>
                          {t('limitInvalid', { decimals: policy.limits.max_decimal_places })}
                        </p>
                      ) : null}
                      {!bpsValid ? (
                        <p role="alert" className={styles.error}>
                          {t('warningInvalid')}
                        </p>
                      ) : null}
                      <p className={styles.meta}>
                        {t('allowedRange', {
                          min: policy.limits.min_limit_usd,
                          max: policy.limits.max_limit_usd,
                        })}
                      </p>

                      {differs && limit !== null && bps !== null ? (
                        <p className={styles.preview}>
                          {current
                            ? t('preview', {
                                from: amount(current.limit_micros),
                                to: amount(limitToMicros(limit).toString()),
                                mode: modeLabel(draft.mode),
                                percent: bps / 100,
                              })
                            : t('previewFirst', {
                                to: amount(limitToMicros(limit).toString()),
                                mode: modeLabel(draft.mode),
                                percent: bps / 100,
                              })}
                        </p>
                      ) : null}

                      <div className={styles.row}>
                        <Button
                          size="sm"
                          type="button"
                          loading={saving === period}
                          disabled={!differs || saving !== null}
                          onClick={() => {
                            if (limit !== null && bps !== null) void save(period, limit, bps)
                          }}
                        >
                          {t('apply')}
                        </Button>
                        {notice?.period === period ? (
                          <span
                            role={notice.kind === 'error' ? 'alert' : 'status'}
                            className={notice.kind === 'error' ? styles.error : styles.meta}
                          >
                            {notice.text}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>

            <div className={styles.stack}>
              <p className={styles.strong}>{t('historyTitle', { count: policy.history.length })}</p>
              {policy.history.length === 0 ? (
                <StateNotice kind="empty" message={t('historyEmpty')} />
              ) : (
                <Table density="compact">
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('history.period')}</TableHead>
                      <TableHead numeric>{t('history.limit')}</TableHead>
                      <TableHead className={styles.colName}>{t('history.mode')}</TableHead>
                      <TableHead className={styles.colDate}>{t('history.from')}</TableHead>
                      <TableHead className={styles.colDate}>{t('history.until')}</TableHead>
                      <TableHead className={styles.colText}>{t('history.changedBy')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {policy.history.map((version) => (
                      <TableRow key={version.id}>
                        <TableCell>{t(`periods.${version.period_kind}`)}</TableCell>
                        <TableCell numeric>{amount(version.limit_micros)}</TableCell>
                        <TableCell>
                          {modeLabel(version.mode)} · {version.warning_threshold_bps / 100} %
                        </TableCell>
                        <TableCell>{formatUtcDateTime(version.effective_from, locale)}</TableCell>
                        <TableCell>
                          {version.open_ended
                            ? t('history.openEnded')
                            : formatUtcDateTime(version.effective_until, locale)}
                          {version.active ? ` · ${t('history.inForce')}` : ''}
                        </TableCell>
                        <TableCell>
                          {who(version)}
                          <span className={styles.metaBreakBlock}>
                            {formatUtcDateTime(version.changed_at, locale)} ·{' '}
                            {version.policy_scope === 'platform'
                              ? t('standard')
                              : version.source_revision}
                          </span>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </>
        )}
      </div>
    </UsageCard>
  )
}
