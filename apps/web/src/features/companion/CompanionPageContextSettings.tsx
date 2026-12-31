'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Input } from '@/design-system'
import {
  getWorkerRuntimeSettings,
  updateWorkerRuntimeSettings,
  type WorkerRuntimeFieldState,
  type WorkerRuntimeSettingsResponse,
} from '@/lib/api/settings-system'
import { toast } from '@/lib/toast'
import styles from '@/features/proactive/ProactiveScreen.module.css'

/** Visible runtime settings that bound what SARA is told about the open object. */
const ROWS = [
  { key: 'COMPANION_CONTEXT_MAIL_CHARS', label: 'mailChars', unit: 1 },
  { key: 'COMPANION_CONTEXT_FIELD_CHARS', label: 'fieldChars', unit: 1 },
  { key: 'COMPANION_CONTEXT_LIST_ENTRIES', label: 'listEntries', unit: 1 },
  { key: 'COMPANION_CONTEXT_TOTAL_CHARS', label: 'totalChars', unit: 1 },
  { key: 'COMPANION_STALE_TOPIC_NOTICE_MIN_MS', label: 'staleTopicMinutes', unit: 60_000 },
] as const

/**
 * Settings › SARA › Companion › Page context. Each value is the platform runtime setting itself
 * (same registry, audit and Core restart rule as the operator page); an empty field resets it to
 * its default. The group stays hidden for users who cannot read platform runtime settings.
 */
export function CompanionPageContextSettings() {
  const c = useTranslations('settings.companion')
  const [state, setState] = useState<WorkerRuntimeSettingsResponse | null>(null)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const next = await getWorkerRuntimeSettings()
      setState(next)
      setDraft({})
    } catch {
      setState(null)
    }
  }, [])
  useEffect(() => { void load() }, [load])

  if (!state) return null
  const field = (key: string): WorkerRuntimeFieldState | undefined => state.fields.find(item => item.key === key)
  const rows = ROWS.flatMap(row => { const f = field(row.key); return f ? [{ ...row, field: f }] : [] })
  if (!rows.length) return null

  const shown = (row: (typeof rows)[number]) => {
    const overridden = row.field.override_value
    return typeof overridden === 'number' ? String(overridden / row.unit) : ''
  }
  const save = async (row: (typeof rows)[number], text: string) => {
    if (busy || text === shown(row)) return
    const trimmed = text.trim()
    const value = trimmed === '' ? null : Number(trimmed) * row.unit
    const min = row.field.min ?? 0, max = row.field.max ?? Number.MAX_SAFE_INTEGER
    if (value !== null && (!Number.isInteger(value) || value < min || value > max)) {
      toast({ variant: 'destructive', title: c('saveFailed') })
      setDraft(current => { const { [row.key]: _drop, ...rest } = current; return rest })
      return
    }
    setBusy(true)
    try {
      const next = await updateWorkerRuntimeSettings({
        values: { [row.key]: value }, expectedRevision: state.revision, reason: 'Companion settings: page context',
      })
      setState(next)
      setDraft({})
    } catch {
      toast({ variant: 'destructive', title: c('saveFailed') })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={styles.field} aria-labelledby="companion-page-context">
      <div id="companion-page-context" className={styles.fieldLabel}>{c('pageContext')}</div>
      <p>{c('pageContextHint')}</p>
      {rows.map(row => (
        <label key={row.key} className={styles.field}>
          <span>{c(row.label)}</span>
          <Input
            type="number"
            inputMode="numeric"
            disabled={busy}
            min={Math.ceil((row.field.min ?? 0) / row.unit)}
            max={Math.floor((row.field.max ?? 0) / row.unit)}
            placeholder={c('pageContextDefault', { value: Number(row.field.default_value) / row.unit })}
            value={draft[row.key] ?? shown(row)}
            onChange={event => setDraft(current => ({ ...current, [row.key]: event.target.value }))}
            onBlur={event => void save(row, event.target.value)}
          />
        </label>
      ))}
    </section>
  )
}
