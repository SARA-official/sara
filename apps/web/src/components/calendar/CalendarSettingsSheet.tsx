'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { FORMAT_LOCALE_BY_UI_LOCALE, isUiLocale } from '@/i18n/config'
import {
  Alert,
  Button,
  Card,
  DrawerHeader,
  Field,
  Input,
  Label,
  MobileDrawer,
  OptionSelect,
  SegmentedControl,
  Separator,
  Sheet,
  SheetContent,
  SheetFooter,
  Skeleton,
  Switch,
} from '@/design-system'
import { calendarAPI } from '@/lib/api/calendar'
import type {
  CalendarDefaultView,
  CalendarPreparedSemanticsStatus,
  CalendarSettings,
  CalendarSemanticVocabularyItem,
  CalendarTimeFormat,
} from '@/lib/api/calendar'
import { cn } from '@/lib/utils'
import styles from './calendar-panels.module.css'

interface CalendarSettingsSheetProps {
  mobile: boolean
  open: boolean
  settings: CalendarSettings
  isSaving?: boolean
  onOpenChange: (open: boolean) => void
  onSave: (settings: CalendarSettings) => Promise<void>
}

/** JavaScript weekday numbers (0 is Sunday); the names come from Intl for the active locale. */
const WEEK_START_DAYS = [1, 0, 6] as const
const DEFAULT_VIEWS: CalendarDefaultView[] = ['month', 'week', 'day']
const TIME_FORMATS: Array<{
  value: CalendarTimeFormat
  key: 'auto' | 'twelveHour' | 'twentyFourHour'
}> = [
  { value: 'auto', key: 'auto' },
  { value: '12h', key: 'twelveHour' },
  { value: '24h', key: 'twentyFourHour' },
]

function normalizeHour(value: string, fallback: number, min: number, max: number) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(max, Math.max(min, Math.round(numeric)))
}

function SettingsGroup({
  mobile,
  title,
  hint,
  action,
  children,
}: {
  mobile: boolean
  title: string
  hint: string
  action?: ReactNode
  children: ReactNode
}) {
  if (mobile) {
    return (
      <section className={styles.group} aria-label={title}>
        <div className={styles.settingsHeading}>
          <div className={styles.settingsTitle}>
            <h3 className={styles.groupTitle}>{title}</h3>
            {action}
          </div>
          <p className={styles.meta}>{hint}</p>
        </div>
        {children}
      </section>
    )
  }
  return (
    <Card size="md" role="group" aria-label={title} className={styles.form}>
      <div className={cn(styles.row, styles.between, styles.top)}>
        <div className={styles.grow}>
          <h3 className={styles.groupTitle}>{title}</h3>
          <p className={styles.meta}>{hint}</p>
        </div>
        {action}
      </div>
      {children}
    </Card>
  )
}

export function CalendarSettingsSheet({
  mobile,
  open,
  settings,
  isSaving = false,
  onOpenChange,
  onSave,
}: CalendarSettingsSheetProps) {
  const t = useTranslations('calendar')
  const uiLocale = useLocale()
  const locale = isUiLocale(uiLocale) ? FORMAT_LOCALE_BY_UI_LOCALE[uiLocale] : uiLocale
  const weekdayName = (day: number) =>
    // 4 January 2026 is a Sunday, so 4 + day lands on the requested weekday.
    new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(new Date(2026, 0, 4 + day))
  const [draft, setDraft] = useState<CalendarSettings>(settings)
  const [semanticsStatus, setSemanticsStatus] = useState<CalendarPreparedSemanticsStatus | null>(
    null
  )
  const [semanticVocabulary, setSemanticVocabulary] = useState<CalendarSemanticVocabularyItem[]>([])
  const [isLoadingSemantics, setIsLoadingSemantics] = useState(false)
  const [isRefreshingSemantics, setIsRefreshingSemantics] = useState(false)
  const [semanticError, setSemanticError] = useState<string | null>(null)
  const [termDraft, setTermDraft] = useState({
    term: '',
    normalized_meaning: '',
    semantic_type: 'calendar_availability_marker',
  })

  useEffect(() => {
    if (open) {
      setDraft(settings)
    }
  }, [open, settings])

  async function loadPreparedSemantics() {
    setIsLoadingSemantics(true)
    setSemanticError(null)
    try {
      const [status, vocabulary] = await Promise.all([
        calendarAPI.getPreparedSemanticsStatus(),
        calendarAPI.listSemanticVocabulary(),
      ])
      setSemanticsStatus(status)
      setSemanticVocabulary(vocabulary)
    } catch (error) {
      setSemanticError(error instanceof Error ? error.message : t('settings.semantics.loadFailed'))
    } finally {
      setIsLoadingSemantics(false)
    }
  }

  useEffect(() => {
    if (open) {
      void loadPreparedSemantics()
    }
  }, [open])

  async function refreshPreparedSemantics() {
    setIsRefreshingSemantics(true)
    setSemanticError(null)
    try {
      await calendarAPI.runPreparedSemanticsBackfill(200)
      await loadPreparedSemantics()
    } catch (error) {
      setSemanticError(
        error instanceof Error ? error.message : t('settings.semantics.refreshFailed')
      )
    } finally {
      setIsRefreshingSemantics(false)
    }
  }

  async function addVocabularyTerm() {
    if (!termDraft.term.trim() || !termDraft.normalized_meaning.trim()) return
    setSemanticError(null)
    try {
      await calendarAPI.createSemanticVocabulary({
        term: termDraft.term,
        normalized_meaning: termDraft.normalized_meaning,
        semantic_type: termDraft.semantic_type,
        applies_to: ['calendar_event'],
        confidence: 0.9,
      })
      setTermDraft({
        term: '',
        normalized_meaning: '',
        semantic_type: 'calendar_availability_marker',
      })
      await loadPreparedSemantics()
    } catch (error) {
      setSemanticError(
        error instanceof Error ? error.message : t('settings.semantics.saveTermFailed')
      )
    }
  }

  async function toggleVocabularyTerm(item: CalendarSemanticVocabularyItem) {
    setSemanticError(null)
    try {
      await calendarAPI.updateSemanticVocabulary(item.id, { is_active: !item.is_active })
      await loadPreparedSemantics()
    } catch (error) {
      setSemanticError(
        error instanceof Error ? error.message : t('settings.semantics.updateTermFailed')
      )
    }
  }

  const validationMessage = useMemo(() => {
    if (draft.start_hour >= draft.end_hour) {
      return t('settings.range.invalid')
    }
    return null
  }, [draft.end_hour, draft.start_hour, t])

  const isDirty = useMemo(
    () =>
      draft.default_view !== settings.default_view ||
      draft.week_start_day !== settings.week_start_day ||
      draft.start_hour !== settings.start_hour ||
      draft.end_hour !== settings.end_hour ||
      draft.time_format !== settings.time_format ||
      draft.show_week_numbers !== settings.show_week_numbers,
    [draft, settings]
  )

  const tiles = [
    ['prepared', semanticsStatus?.prepared_count],
    ['detailRequired', semanticsStatus?.detail_required_count],
    ['entityLinks', semanticsStatus?.entity_link_count],
    ['vocabulary', semanticsStatus?.active_vocabulary_count],
  ] as const

  const viewOptions = DEFAULT_VIEWS.map((view) => ({ value: view, label: t(`view.${view}`) }))
  const changeView = (value: string) =>
    setDraft((current) => ({ ...current, default_view: value as CalendarDefaultView }))

  const fields = (
    <div className={styles.picker}>
      <SettingsGroup
        mobile={mobile}
        title={t('settings.defaultView.title')}
        hint={t('settings.defaultView.hint')}
      >
        {mobile ? (
          <SegmentedControl
            fullWidth
            label={t('settings.defaultView.label')}
            options={viewOptions}
            value={draft.default_view}
            onValueChange={changeView}
          />
        ) : (
          <OptionSelect
            aria-label={t('settings.defaultView.label')}
            options={viewOptions}
            value={draft.default_view}
            onValueChange={changeView}
          />
        )}
      </SettingsGroup>
      {mobile ? <Separator /> : null}

      <SettingsGroup mobile={mobile} title={t('settings.range.title')} hint={t('settings.range.hint')}>
        <div className={cn(styles.pair, styles.pairTop)}>
          <Field
            label={t('settings.range.start')}
            controlId="calendar-visible-start"
            invalid={mobile && Boolean(validationMessage)}
          >
            <Input
              type="number"
              min={0}
              max={23}
              step={1}
              trailingAdornment={<span className={styles.meta}>:00</span>}
              value={draft.start_hour}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  start_hour: normalizeHour(event.target.value, current.start_hour, 0, 23),
                }))
              }
            />
          </Field>
          <Field
            label={t('settings.range.end')}
            controlId="calendar-visible-end"
            invalid={mobile && Boolean(validationMessage)}
          >
            <Input
              type="number"
              min={1}
              max={24}
              step={1}
              trailingAdornment={<span className={styles.meta}>:00</span>}
              value={draft.end_hour}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  end_hour: normalizeHour(event.target.value, current.end_hour, 1, 24),
                }))
              }
            />
          </Field>
        </div>
        {validationMessage ? (
          <Alert tone="danger" density="compact" description={validationMessage} />
        ) : null}
      </SettingsGroup>
      {mobile ? <Separator /> : null}

      <SettingsGroup mobile={mobile} title={t('settings.display.title')} hint={t('settings.display.hint')}>
        <div className={mobile ? styles.displayFields : styles.picker}>
          <Field label={t('settings.display.weekStart')} controlId="calendar-week-start">
            <OptionSelect
              value={String(draft.week_start_day)}
              options={WEEK_START_DAYS.map((day) => ({ value: String(day), label: weekdayName(day) }))}
              onValueChange={(value) =>
                setDraft((current) => ({ ...current, week_start_day: Number(value) }))
              }
            />
          </Field>
          <Field label={t('settings.display.timeFormat')} controlId="calendar-time-format">
            <OptionSelect
              value={draft.time_format}
              options={TIME_FORMATS.map(({ key, value }) => ({ value, label: t(`settings.timeFormat.${key}`) }))}
              onValueChange={(value) =>
                setDraft((current) => ({ ...current, time_format: value as CalendarTimeFormat }))
              }
            />
          </Field>
        </div>

        <div className={styles.switchRow}>
          <div className={styles.grow}>
            <Label htmlFor="calendar-show-week-numbers">
              {t('settings.display.weekNumbers')}
            </Label>
            <p className={styles.meta}>{t('settings.display.weekNumbersHint')}</p>
          </div>
          <Switch
            flush
            id="calendar-show-week-numbers"
            checked={draft.show_week_numbers}
            onCheckedChange={(checked) =>
              setDraft((current) => ({
                ...current,
                show_week_numbers: checked,
              }))
            }
          />
        </div>
      </SettingsGroup>
      {mobile ? <Separator /> : null}

      <SettingsGroup
        mobile={mobile}
        title={t('settings.semantics.title')}
        hint={t('settings.semantics.hint')}
        action={
          <Button
            variant="neutral"
            size="sm"
            onClick={() => void refreshPreparedSemantics()}
            disabled={isLoadingSemantics}
            loading={isRefreshingSemantics}
          >
            {t('settings.semantics.refresh')}
          </Button>
        }
      >
        {semanticError ? (
          <Alert tone="danger" density="compact" description={semanticError} />
        ) : null}

        <div className={styles.tiles}>
          {tiles.map(([key, value]) => (
            <div key={key} className={styles.section}>
              <p className={styles.meta}>{t(`settings.semantics.${key}`)}</p>
              {isLoadingSemantics && !semanticsStatus ? (
                <Skeleton size="sm" />
              ) : (
                <p className={styles.tileValue}>{value ?? '-'}</p>
              )}
            </div>
          ))}
        </div>

        <p className={styles.meta}>
          {semanticsStatus?.latest_prepared_at
            ? t('settings.semantics.lastPrepared', {
                when: new Intl.DateTimeFormat(locale, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }).format(new Date(semanticsStatus.latest_prepared_at)),
              })
            : t('settings.semantics.neverPrepared')}
        </p>

        <Field label={t('settings.semantics.term')} controlId="calendar-semantic-term">
          <Input
            value={termDraft.term}
            onChange={(event) =>
              setTermDraft((current) => ({ ...current, term: event.target.value }))
            }
            placeholder={t('settings.semantics.termPlaceholder')}
          />
        </Field>
        <Field label={t('settings.semantics.meaning')} controlId="calendar-semantic-meaning">
          <Input
            value={termDraft.normalized_meaning}
            onChange={(event) =>
              setTermDraft((current) => ({
                ...current,
                normalized_meaning: event.target.value,
              }))
            }
            placeholder={t('settings.semantics.meaningPlaceholder')}
          />
        </Field>
        <div className={styles.actions}>
          <Button
            variant="neutral"
            size="sm"
            onClick={() => void addVocabularyTerm()}
            disabled={!termDraft.term.trim() || !termDraft.normalized_meaning.trim()}
          >
            {t('settings.semantics.addTerm')}
          </Button>
        </div>

        {semanticVocabulary.length === 0 ? (
          <p className={styles.meta}>{t('settings.semantics.empty')}</p>
        ) : (
          <ul className={styles.list}>
            {semanticVocabulary.map((item) => (
              <li key={item.id} className={cn(styles.row, styles.between, styles.top)}>
                <div className={styles.grow}>
                  <p className={cn(styles.text, styles.strong)}>{item.term}</p>
                  <p className={styles.meta}>{item.normalized_meaning}</p>
                </div>
                <Switch
                  flush
                  checked={item.is_active}
                  onCheckedChange={() => void toggleVocabularyTerm(item)}
                  aria-label={t('settings.semantics.toggleTerm', { term: item.term })}
                />
              </li>
            ))}
          </ul>
        )}
      </SettingsGroup>
    </div>
  )
  const actions = (
    <>
      <Button
        variant="neutral"
        onClick={() => setDraft(settings)}
        disabled={!isDirty || isSaving}
      >
        {t('settings.reset')}
      </Button>
      <Button
        aria-label={mobile ? t('settings.save') : undefined}
        onClick={() => void onSave(draft)}
        disabled={!isDirty || Boolean(validationMessage)}
        loading={isSaving}
      >
        {mobile ? t('settings.saveShort') : t('settings.save')}
      </Button>
    </>
  )

  const title = t('settings.title')
  const description = t('settings.description')
  const closeLabel = t('form.close')
  if (mobile) {
    return (
      <MobileDrawer
        open={open}
        onOpenChange={onOpenChange}
        title={title}
        initialPoint="full"
        expandOnKeyboard
        header={<DrawerHeader title={title} closeLabel={closeLabel} onClose={() => onOpenChange(false)} />}
        footer={<div className={styles.settingsFooter}>{actions}</div>}
      >
        <div className={styles.panelBody} data-sara-scroll="">
          <div className={styles.picker}>
            <p className={styles.meta}>{description}</p>
            {fields}
          </div>
        </div>
      </MobileDrawer>
    )
  }
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="md" title={title} description={description} closeLabel={closeLabel}>
        {fields}
        <SheetFooter>{actions}</SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
