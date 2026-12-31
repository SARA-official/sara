'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { ArtifactCard } from '@/features/artifacts/ArtifactCard'
import { useFormatter, useTranslations } from 'next-intl'
import { markNotificationRead } from '@/lib/api/notifications'
import type { CompletedWorkItem } from '@/lib/api/processes'
import { useAuth } from '@/lib/supabase/auth-context'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'
import { readDeviceTimezone } from '@/lib/locale-cookie'
import { readTimezonePreference } from '@/i18n/timezone-preference'
import { instantCivilDate } from '@/lib/boards/date-view/dateMath'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  SaraIcon,
  StateNotice,
  useToast,
} from '@/design-system'
import { useNotifications } from '@/components/notifications/NotificationProvider'
import { useWorkSources } from './work-read-data'
import { GridTable, GridRow, GridCell, Pager } from './WorkTable'
import { ListLoading, TestDataFold } from './WorkParts'
import lists from './WorkLists.module.css'
import ui from './WorkUi.module.css'

const kinds = [
  'task',
  'presentation',
  'research',
  'routine',
  'chart',
  'diagram',
  'document',
  'page',
  'result',
] as const

/** One completed-result table; every source and older page remains reachable. */
export function WorkRecentResults({
  sources,
  testTasksOpen,
  onTestTasksOpenChange,
}: {
  sources: ReturnType<typeof useWorkSources>
  testTasksOpen: boolean
  onTestTasksOpenChange: (open: boolean) => void
}) {
  const t = useTranslations('work')
  const format = useFormatter()
  const { refreshNotifications } = useNotifications()
  const { user, loading } = useAuth()
  const preferences = useUserPreferencesQuery(user?.id ?? null, !loading)
  const timezone = preferences.isSuccess
    ? (readTimezonePreference(preferences.data.additional_preferences) ?? readDeviceTimezone())
    : readDeviceTimezone()
  const [openedArtifact, setOpenedArtifact] = useState<string | null>(null)
  const page = sources.completed
  const { toast } = useToast()
  const unavailable = !sources.scopeReady ? !sources.scopeLoading : page.isError
  useEffect(() => {
    // States are a skeleton or a toast, never a line of text in the list.
    if (unavailable) toast.error({ title: t(sources.scopeReady ? 'reads.failed' : 'reads.scopeUnavailable') })
  }, [unavailable]) // eslint-disable-line react-hooks/exhaustive-deps
  if (unavailable) return null
  if (!sources.scopeReady || page.isPending)
    return (
      <ListLoading label={t('reads.loading')} rows={3} />
    )

  const today = instantCivilDate(new Date().toISOString(), timezone)
  const [year, month, date] = today.split('-').map(Number)
  const yesterday = new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10)
  const groups = ['today', 'yesterday', 'earlier'] as const
  // Typed fields only, never the title. A planner report is an ordinary row (own label, no link)
  // and is handled before the none/withheld grouping.
  const isBackground = (item: CompletedWorkItem) => item.source === 'background_action'
  const isWithheld = (item: CompletedWorkItem) =>
    isBackground(item) && item.kind !== 'planner_report' && item.source_detail_state === 'withheld'
  const isNoObject = (item: CompletedWorkItem) =>
    isBackground(item) && item.kind !== 'planner_report' && item.source_detail_state === 'none'
  const allItems = page.data?.items ?? []
  const withheldCount = allItems.filter(isWithheld).length
  const noObjectCount = allItems.filter(isNoObject).length
  const items = allItems.filter((item) => !isWithheld(item) && !isNoObject(item))
  const testItems = items.filter((item) => item.is_test === true)
  const renderGroups = (rows: CompletedWorkItem[]) =>
    groups.map((group) => {
        const items = rows.filter((item) => {
          const closed = instantCivilDate(item.closed_at, timezone)
          return (
            (closed === today ? 'today' : closed === yesterday ? 'yesterday' : 'earlier') === group
          )
        })
        if (!items.length) return null
        return (
          <div key={group} className={lists.listWrap}>
            <h3 className={ui.sectionLabel}>{t(`recent.${group}`)}</h3>
            <GridTable
              label={t(`recent.${group}`)}
              columns="13px 22px 118px minmax(0,1fr) 72px 120px 84px"
              head={[
                { label: '' },
                { label: '' },
                { label: t('flow.table.company') },
                { label: t('flow.closedColumns.item') },
                { label: t('flow.groups.kind') },
                { label: t('flow.closedColumns.doneBy') },
                { label: t('flow.closedColumns.closed'), align: 'end' },
              ]}
            >
              {items.map((item) => {
                const paragraphs = item.result?.split('\n\n') ?? []
                const kind = kinds.includes(item.kind as (typeof kinds)[number])
                  ? item.kind
                  : 'result'
                const open = () => {
                  void Promise.all(item.notification_ids.map((id) => markNotificationRead(id)))
                    .then(() => refreshNotifications())
                    .catch((error) =>
                      console.error('[Notifications] Failed to mark opened result read', error)
                    )
                }
                return (
                  <GridRow key={`${item.source}:${item.id}`}>
                    <span
                      role="cell"
                      className={lists.closedIcon}
                      data-tone={item.held || item.partial ? 'quiet' : 'done'}
                    >
                      {!item.held && !item.partial ? <SaraIcon name="action.approve" size="sm" decorative /> : null}
                    </span>
                    <span role="cell">
                      <span className={lists.companyChipEmpty} aria-hidden="true" />
                    </span>
                    <GridCell label={t('flow.table.company')}>
                      {item.company_label ?? t('reads.noCompanyShort')}
                    </GridCell>
                    <div role="cell" className={lists.rowMain}>
                      {item.href ? (
                        <Button variant="ghost" appearance="title" asChild>
                          <Link href={item.href} onClick={open}>
                            {item.title}
                          </Link>
                        </Button>
                      ) : item.source === 'artifact_revision' ? (
                        <Button
                          variant="ghost"
                          appearance="title"
                          aria-expanded={openedArtifact === item.id}
                          onClick={() => {
                            setOpenedArtifact((current) => (current === item.id ? null : item.id))
                            open()
                          }}
                        >
                          {item.title}
                        </Button>
                      ) : (
                        <span>{item.title}</span>
                      )}
                      <span
                        className={lists.rowSub}
                        data-full="true"
                      >
                        {item.background_outcome ? t(`recent.backgroundOutcome.${item.background_outcome}`) : paragraphs[0] || t('flow.resultUnavailable')}
                      </span>
                      {paragraphs.length > 1 ? (
                        <Accordion
                          type="single"
                          collapsible
                          variant="plain"
                          onValueChange={(value) => {
                            if (value) open()
                          }}
                        >
                          <AccordionItem value="full">
                            <AccordionTrigger>{t('recent.fullResult')}</AccordionTrigger>
                            <AccordionContent>
                              <span className={lists.rowSub} data-full="true">
                                {paragraphs.slice(1).join('\n\n')}
                              </span>
                            </AccordionContent>
                          </AccordionItem>
                        </Accordion>
                      ) : null}
                      {item.source === 'artifact_revision' && openedArtifact === item.id ? (
                        <ArtifactCard
                          params={{
                            artifact_ref: null,
                            revision_ref: item.id,
                            operation_ref: null,
                            state: item.partial ? 'partial' : 'ready',
                          }}
                          body={null}
                        />
                      ) : null}
                      {item.partial ? (
                        <span className={lists.rowSub}>{t('recent.partial')}</span>
                      ) : null}
                      {item.held ? <span className={lists.rowSub}>{t('recent.held')}</span> : null}
                      {item.held && item.href ? (
                        <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
                          <Link href={item.href} onClick={open}>{t('recent.confirm')}</Link>
                        </Button>
                      ) : null}
                    </div>
                    <GridCell label={t('flow.groups.kind')}>
                      <span className={lists.kindTag}>{t(`recent.kinds.${kind}`)}</span>
                    </GridCell>
                    <GridCell label={t('flow.closedColumns.doneBy')}>
                      {item.source === 'background_action' ? t('recent.doneBySara') : item.who_label ?? t('recent.actorUnavailable')}
                    </GridCell>
                    <GridCell label={t('flow.closedColumns.closed')} align="end">
                      <time dateTime={item.closed_at}>
                        {format.dateTime(new Date(item.closed_at), {
                          day: '2-digit',
                          month: '2-digit',
                          timeZone: timezone,
                        })}
                      </time>
                    </GridCell>
                  </GridRow>
                )
              })}
            </GridTable>
          </div>
        )
      })
  return (
    <>
      {!allItems.length ? <StateNotice kind="empty" message={t('recent.empty')} /> : null}
      {renderGroups(items.filter((item) => !item.is_test))}
      {testItems.length ? (
        <TestDataFold
          label={t('box.captures.testData', { count: testItems.length })}
          marker="task-test-data"
          open={testTasksOpen}
          onOpenChange={onTestTasksOpenChange}
        >
          {renderGroups(testItems)}
        </TestDataFold>
      ) : null}
      {withheldCount ? (
        <p className={ui.sectionHint}>
          <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
            <Link href="/settings/sara/proactive">{t('recent.withheld', { count: withheldCount })}</Link>
          </Button>
        </p>
      ) : null}
      {noObjectCount ? (
        <p className={ui.sectionHint}>{t('recent.noObject', { count: noObjectCount })}</p>
      ) : null}
      <nav aria-label={t('recent.archives')} className={ui.sectionTools}>
        <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
          <Link href="/tasks">{t('recent.tasks')}</Link>
        </Button>
        <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
          <Link href="/projects">{t('recent.projects')}</Link>
        </Button>
        <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
          <Link href="/initiatives">{t('recent.initiatives')}</Link>
        </Button>
        <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
          <Link href="/operations/runtime/runs">{t('recent.runs')}</Link>
        </Button>
      </nav>
      <Pager
        coverage={t('recent.page', { page: sources.completedPage + 1 })}
        previous={{
          disabled: sources.completedPage === 0 || page.isFetching,
          onClick: sources.previousCompleted,
        }}
        next={{ disabled: !page.data?.has_more || page.isFetching, onClick: sources.nextCompleted }}
      />
    </>
  )
}
