'use client'

import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from '@/design-system'
import type { CalendarDefinition, CalendarEvent, CreateEventData } from '@/lib/api/calendar'
import { formatDateInputValue, getCalendarAccent, parseLocalDateValue } from '@/lib/calendar'
import { cn } from '@/lib/utils'
import styles from './calendar-panels.module.css'
import { DeleteEventDialog } from './DeleteEventDialog'
import { accentStyle } from './use-calendar-format'

type ShowAs = NonNullable<CreateEventData['state']>

export interface EventFormDialogProps {
  open: boolean
  mode: 'create' | 'edit'
  /** A create draft or the event being edited. */
  initial: Partial<CalendarEvent> | Partial<CreateEventData> | null
  calendars: CalendarDefinition[]
  defaultCalendarId?: string | null
  defaultDate?: Date
  onClose: () => void
  onSubmit: (data: CreateEventData) => Promise<void>
  onDelete?: () => Promise<void>
}

const timeValue = (date: Date) =>
  `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`

function initialDate(
  value: string | null | undefined,
  dateOnly: string | null | undefined,
  fallback: Date
) {
  if (dateOnly) return parseLocalDateValue(dateOnly, fallback)
  const parsed = value ? new Date(value) : fallback
  return Number.isNaN(parsed.getTime()) ? fallback : parsed
}

/** Create and edit share one form: same fields, same payload shape as the API expects. */
export function EventFormDialog({
  open,
  mode,
  initial,
  calendars,
  defaultCalendarId,
  defaultDate,
  onClose,
  onSubmit,
  onDelete,
}: EventFormDialogProps) {
  const t = useTranslations('calendar')
  const options = useMemo(
    () => (mode === 'create' ? calendars.filter((calendar) => calendar.writable) : calendars),
    [calendars, mode]
  )
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [location, setLocation] = useState('')
  const [calendarId, setCalendarId] = useState('')
  const [allDay, setAllDay] = useState(false)
  const [startDate, setStartDate] = useState('')
  const [startTime, setStartTime] = useState('09:00')
  const [endDate, setEndDate] = useState('')
  const [endTime, setEndTime] = useState('10:00')
  const [showAs, setShowAs] = useState<ShowAs>('busy')
  const [busy, setBusy] = useState<'saving' | 'deleting' | null>(null)
  const [confirming, setConfirming] = useState(false)

  useEffect(() => {
    if (!open) return
    const draft = (initial ?? {}) as Partial<CalendarEvent>
    const base = defaultDate ?? new Date()
    const start = initialDate(draft.start_time, draft.all_day ? draft.start_date : null, base)
    const end = initialDate(draft.end_time, draft.all_day ? draft.end_date : null, start)
    setTitle(draft.title ?? '')
    setDescription(draft.description ?? '')
    setLocation(draft.location ?? '')
    setCalendarId(
      draft.calendar_id ||
        defaultCalendarId ||
        options.find((calendar) => calendar.is_default)?.id ||
        options[0]?.id ||
        ''
    )
    setAllDay(Boolean(draft.all_day))
    setStartDate(formatDateInputValue(start))
    setEndDate(formatDateInputValue(end))
    setStartTime(draft.start_time ? timeValue(start) : '09:00')
    setEndTime(draft.end_time ? timeValue(end) : '10:00')
    setShowAs(draft.state ?? 'busy')
  }, [defaultCalendarId, defaultDate, initial, open, options])

  const selected = options.find((calendar) => calendar.id === calendarId) || null
  const canSave = Boolean(title.trim()) && (mode === 'edit' || Boolean(selected)) && !busy
  const states: ShowAs[] = mode === 'edit' ? ['busy', 'free', 'tentative'] : ['busy', 'free']

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSave) return
    setBusy('saving')
    try {
      const start = allDay ? parseLocalDateValue(startDate) : new Date(`${startDate}T${startTime}`)
      const end = allDay ? parseLocalDateValue(endDate) : new Date(`${endDate}T${endTime}`)
      const accent = getCalendarAccent(selected)
      await onSubmit({
        title: title.trim(),
        description: description.trim() || undefined,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        all_day: allDay,
        location: location.trim() || undefined,
        category: (initial as Partial<CalendarEvent> | null)?.category || 'default',
        state: showAs,
        calendar_id: selected?.id,
        color: accent,
        bg_color: accent,
        border_color: accent,
      })
      onClose()
    } finally {
      setBusy(null)
    }
  }

  const remove = async () => {
    if (!onDelete) return
    setBusy('deleting')
    try {
      await onDelete()
      onClose()
    } finally {
      setBusy(null)
    }
  }

  const id = (name: string) => `${mode}-${name}`
  const required = (label: string) => t('form.required', { label })

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent
        title={t(`form.${mode === 'edit' ? 'update' : 'create'}.title`)}
        description={t(`form.${mode === 'edit' ? 'update' : 'create'}.description`)}
        closeLabel={t('form.close')}
      >
        <form onSubmit={submit} className={styles.form}>
          <Field label={required(t('form.titleLabel'))} controlId={id('title')}>
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={t('form.titlePlaceholder')}
              required
            />
          </Field>
          <div className={styles.labelled}>
            <Label htmlFor={id('calendar')}>{t('form.calendar')}</Label>
            <Select value={calendarId} onValueChange={setCalendarId}>
              <SelectTrigger id={id('calendar')} fill>
                <SelectValue placeholder={t('form.calendarPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {options.map((calendar) => (
                  <SelectItem key={calendar.id} value={calendar.id}>
                    <span className={styles.row}>
                      <span className="cal-dot" style={accentStyle(calendar)} />
                      <span>{calendar.name}</span>
                      <span className={styles.meta}>
                        {calendar.account_email || calendar.account_label || calendar.provider}
                      </span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Field label={t('form.description')} controlId={id('description')}>
            <Textarea
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t('form.descriptionPlaceholder')}
              rows={3}
            />
          </Field>
          <div className={cn(styles.switchRow, styles.oneLine)}>
            <Label htmlFor={id('all-day')}>{t('event.allDay')}</Label>
            <Switch flush id={id('all-day')} checked={allDay} onCheckedChange={setAllDay} />
          </div>
          {(['start', 'end'] as const).map((edge) => (
            <div key={edge} className={allDay ? undefined : styles.pair}>
              <Field label={required(t(`form.${edge}`))} controlId={id(edge)}>
                <Input
                  type="date"
                  value={edge === 'start' ? startDate : endDate}
                  onChange={(event) =>
                    (edge === 'start' ? setStartDate : setEndDate)(event.target.value)
                  }
                  required
                />
              </Field>
              {allDay ? null : (
                <Input
                  type="time"
                  aria-label={t(`form.${edge}Time`)}
                  value={edge === 'start' ? startTime : endTime}
                  onChange={(event) =>
                    (edge === 'start' ? setStartTime : setEndTime)(event.target.value)
                  }
                  required
                />
              )}
            </div>
          ))}
          <Field label={t('form.location')} controlId={id('location')}>
            <Input
              value={location}
              onChange={(event) => setLocation(event.target.value)}
              placeholder={t('form.locationPlaceholder')}
            />
          </Field>
          <div className={styles.labelled}>
            <Label htmlFor={id('state')}>{t('form.showAs')}</Label>
            <Select value={showAs} onValueChange={(value) => setShowAs(value as ShowAs)}>
              <SelectTrigger id={id('state')} fill>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {states.map((state) => (
                  <SelectItem key={state} value={state}>
                    {t(`state.${state}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <DialogFooter>
            {onDelete ? (
              <Button
                variant="danger"
                onClick={() => setConfirming(true)}
                disabled={busy === 'saving'}
                loading={busy === 'deleting'}
              >
                {t('form.delete')}
              </Button>
            ) : null}
            <Button variant="neutral" onClick={onClose}>
              {t('form.cancel')}
            </Button>
            <Button type="submit" disabled={!canSave} loading={busy === 'saving'}>
              {t(`form.${mode === 'edit' ? 'update' : 'create'}.submit`)}
            </Button>
          </DialogFooter>
        </form>
        <DeleteEventDialog
          open={confirming}
          eventTitle={title}
          onOpenChange={setConfirming}
          onConfirm={() => void remove()}
        />
      </DialogContent>
    </Dialog>
  )
}
