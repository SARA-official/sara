'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  PageHeader,
  PanelCard,
  SaraIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  type IconName,
} from '@/design-system'
import {
  getTimelineEvents,
  getTimelineHats,
  type TimelineEvent,
  type TimelineEventType,
} from '@/lib/api/timeline'
import { getTenantId } from '@/lib/api/tasks'
import type { Hat } from '@/types/hats'
import styles from './TimelinePage.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type Translate = ReturnType<typeof useTranslations<'navigation.timelinePage'>>

type EventMeta = {
  labelKey: string
  icon: IconName
  tone: 'neutral' | 'info' | 'success' | 'warning'
}

const TRACKED_EVENT_TYPES = [
  'proposal.proposed',
  'proposal.accepted',
  'proposal.executed',
  'task.created',
  'task.completed',
  'automation.executed',
] as const

const EVENT_META: Record<
  (typeof TRACKED_EVENT_TYPES)[number] | 'coreengine.command.executed' | 'tools.catalog_synced',
  EventMeta
> = {
  'coreengine.command.executed': { labelKey: 'commandExecuted', icon: 'status.completed', tone: 'info' },
  'tools.catalog_synced': { labelKey: 'catalogSynced', icon: 'action.refresh', tone: 'info' },
  'proposal.proposed': { labelKey: 'proposalProposed', icon: 'entity.proposal', tone: 'info' },
  'proposal.accepted': { labelKey: 'proposalAccepted', icon: 'status.success', tone: 'success' },
  'proposal.executed': { labelKey: 'proposalExecuted', icon: 'entity.proposal', tone: 'success' },
  'task.created': { labelKey: 'taskCreated', icon: 'entity.task', tone: 'warning' },
  'task.completed': { labelKey: 'taskCompleted', icon: 'status.completed', tone: 'success' },
  'automation.executed': {
    labelKey: 'automationExecuted',
    icon: 'entity.automation',
    tone: 'info',
  },
}

function formatDateTime(value: string, locale: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(locale, date, undefined, { style: STAMP.full, plain: true })
}

function toIsoStartOfDay(dateValue: string | null): string | undefined {
  if (!dateValue) return undefined
  const date = new Date(`${dateValue}T00:00:00`)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toISOString()
}

function toIsoEndOfDay(dateValue: string | null): string | undefined {
  if (!dateValue) return undefined
  const date = new Date(`${dateValue}T23:59:59.999`)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toISOString()
}

function getEventMeta(eventType: TimelineEventType): EventMeta | null {
  return eventType in EVENT_META
    ? EVENT_META[eventType as keyof typeof EVENT_META]
    : null
}

function eventSummary(event: TimelineEvent, t: Translate): string {
  const payload = event.payload || {}
  if (event.event_type.startsWith('proposal.')) {
    const proposalType = typeof payload.proposal_type === 'string' ? payload.proposal_type : null
    return proposalType ? t('summary.proposalType', { type: proposalType }) : t('summary.proposal')
  }
  if (event.event_type.startsWith('task.')) {
    const title = typeof payload.title === 'string' ? payload.title : null
    return title ? t('summary.taskTitle', { title }) : t('summary.task')
  }
  if (event.event_type === 'automation.executed') {
    return t('summary.automation', {
      name:
        typeof payload.automation_name === 'string'
          ? payload.automation_name
          : t('summary.automationName'),
      status: typeof payload.status === 'string' ? payload.status : t('summary.statusUnknown'),
      input: typeof payload.input_count === 'number' ? payload.input_count : 0,
      output: typeof payload.output_count === 'number' ? payload.output_count : 0,
    })
  }
  return t('summary.event')
}

export function TimelinePage() {
  const t = useTranslations('navigation.timelinePage')
  const tHats = useTranslations('navigation.hats')
  const locale = useLocale()
  const [events, setEvents] = useState<TimelineEvent[]>([])
  const [hats, setHats] = useState<Hat[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const [hatFilter, setHatFilter] = useState<string>('all')
  const [eventTypeFilter, setEventTypeFilter] = useState<string>('all')
  const [fromDate, setFromDate] = useState<string>('')
  const [toDate, setToDate] = useState<string>('')

  const unassignedHat = useMemo(
    () => hats.find((hat) => hat.name.toLowerCase() === 'unassigned') || null,
    [hats]
  )

  const hatNameById = useMemo(() => {
    return new Map(hats.map((hat) => [hat.id, hat.name]))
  }, [hats])

  const loadTimeline = useCallback(
    async (
      input: {
        hatFilter: string
        eventTypeFilter: string
        fromDate: string
        toDate: string
      },
      showRefreshState = false
    ) => {
      if (showRefreshState) {
        setRefreshing(true)
      } else {
        setLoading(true)
      }
      setFailure(null)

      try {
        const tenantId = await getTenantId()
        if (!tenantId) {
          throw new Error('No tenant available for timeline')
        }

        const [fetchedHats, fetchedEvents] = await Promise.all([
          getTimelineHats(tenantId),
          getTimelineEvents({
            tenant_id: tenantId,
            hat_id: input.hatFilter === 'all' ? undefined : input.hatFilter,
            event_type: input.eventTypeFilter === 'all' ? undefined : input.eventTypeFilter,
            from: toIsoStartOfDay(input.fromDate || null),
            to: toIsoEndOfDay(input.toDate || null),
            limit: 200,
          }),
        ])

        setHats(fetchedHats)
        setEvents(fetchedEvents)
      } catch (loadError) {
        setFailure(loadError instanceof Error ? loadError.message : 'Failed to load timeline')
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    []
  )

  useEffect(() => {
    void loadTimeline(
      {
        hatFilter,
        eventTypeFilter,
        fromDate,
        toDate,
      },
      false
    )
  }, [loadTimeline])

  const reload = () => loadTimeline({ hatFilter, eventTypeFilter, fromDate, toDate }, true)

  return (
    <div className={styles.page}>
      <div className={styles.intro}>
        <PageHeader
          title={t('title')}
          description={t('description')}
          actions={
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.refresh"
              onClick={reload}
              loading={refreshing}
            >
              {t('refresh')}
            </Button>
          }
        />
        <div className={styles.badges}>
          <Badge size="xs" icon={false}>
            {tHats('all')}
          </Badge>
          <Badge size="xs" icon={false}>
            {t('context', { name: unassignedHat?.name || tHats('unassigned') })}
          </Badge>
          <Badge size="xs" icon={false}>
            {t('readOnly')}
          </Badge>
        </div>
      </div>

      <PanelCard title={t('filters')}>
        <p className={styles.hint}>{t('filtersHint')}</p>
        <div className={styles.filters}>
          <Field label={tHats('label')} controlId="timeline-hat">
            <TimelineSelect
              value={hatFilter}
              onValueChange={setHatFilter}
              placeholder={tHats('all')}
              options={[
                { value: 'all', label: tHats('all') },
                ...hats.map((hat) => ({ value: hat.id, label: hat.name })),
              ]}
            />
          </Field>
          <Field label={t('eventType')} controlId="timeline-event-type">
            <TimelineSelect
              value={eventTypeFilter}
              onValueChange={setEventTypeFilter}
              placeholder={t('allEventTypes')}
              options={[
                { value: 'all', label: t('allEventTypes') },
                ...TRACKED_EVENT_TYPES.map((type) => ({
                  value: type,
                  label: t(`events.${EVENT_META[type].labelKey}`),
                })),
              ]}
            />
          </Field>
          <Field label={t('from')}>
            <Input
              type="date"
              size="sm"
              value={fromDate}
              onChange={(event) => setFromDate(event.target.value)}
            />
          </Field>
          <Field label={t('to')}>
            <Input
              type="date"
              size="sm"
              value={toDate}
              onChange={(event) => setToDate(event.target.value)}
            />
          </Field>
        </div>
        <div>
          <Button
            variant="secondary"
            size="sm"
            leadingIcon="action.filterList"
            onClick={reload}
            loading={refreshing}
          >
            {t('apply')}
          </Button>
        </div>
      </PanelCard>

      {loading ? (
        <div className={styles.events} role="status" aria-busy="true" aria-label={t('loading')}>
          {[0, 1, 2, 3, 4].map((row) => (
            <Card key={row}>
              <Skeleton size="lg" />
            </Card>
          ))}
        </div>
      ) : failure ? (
        <Card>
          <StateNotice
            kind="error"
            message={t('loadFailed')}
            traceId={failure}
            supportLabel={t('errorDetail')}
            action={{ label: t('retry'), onAction: () => void reload() }}
          />
        </Card>
      ) : events.length === 0 ? (
        <Card>
          <StateNotice kind="filteredEmpty" message={t('empty')} />
        </Card>
      ) : (
        <div className={styles.events}>
          {events.map((event) => {
            const meta = getEventMeta(event.event_type)

            return (
              <Card key={event.id} size="md" className={styles.event}>
                <span className={styles.mark} data-tone={meta?.tone ?? 'neutral'}>
                  <SaraIcon name={meta?.icon ?? 'status.pending'} size="md" decorative />
                </span>
                <div>
                  <div className={styles.heading}>
                    <span className={styles.name}>
                      {meta ? t(`events.${meta.labelKey}`) : event.event_type}
                    </span>
                    <Badge size="xs" icon={false}>
                      {hatNameById.get(event.hat_id) || t('unknownHat')}
                    </Badge>
                  </div>
                  <p className={styles.summary}>{eventSummary(event, t)}</p>
                </div>
                <div className={styles.meta}>
                  <span>{formatDateTime(event.occurred_at, locale)}</span>
                  <span>{t('trace', { id: event.id.slice(0, 8) })}</span>
                </div>
              </Card>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** `Field` wires the id of the label to this trigger. */
function TimelineSelect({
  id,
  value,
  onValueChange,
  placeholder,
  options,
}: {
  id?: string
  value: string
  onValueChange: (value: string) => void
  placeholder: string
  options: Array<{ value: string; label: string }>
}) {
  return (
    <Select value={value} onValueChange={onValueChange}>
      <SelectTrigger id={id} size="sm" fill>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
