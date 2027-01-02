'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import { CHAT_TOOL_DISPLAY_KEY_BY_NAME } from '@sara/contracts'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  EmptyState,
  Sheet,
  SheetContent,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/design-system'
import { proactiveApi, type ProactiveHistoryEntry } from '@/lib/api/proactive'
import { getAgentRuntimeTrace } from '@/lib/api/agent-runtime'
import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import {
  OUTCOME_BADGE,
  durationSeconds,
  formatDuration,
  mergeWakesAndRuns,
  rowOutcome,
  type HistoryRow,
} from './proactiveHistoryModel'
import styles from './ProactiveRunHistory.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const text = (value: unknown) => (typeof value === 'string' && value ? value : null)
const numeric = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const SKELETON_ROWS = 6

function useHistoryFormat() {
  const t = useTranslations('settings.proactive')
  const locale = useLocale()
  const when = (at: unknown) => {
    const date = new Date(typeof at === 'string' ? at : '')
    return Number.isNaN(date.getTime())
      ? t('unavailable')
      : formatDisplayStamp(locale, date, undefined, { style: STAMP.short, plain: true })
  }
  return { t, locale, when }
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className={styles.detail}>
      <dt className={styles.detailLabel}>{label}</dt>
      <dd className={styles.detailValue}>{children}</dd>
    </div>
  )
}

function RunDetail({
  entry,
  showTrigger,
  triggerLabel,
  secondary,
}: {
  entry: ProactiveHistoryEntry
  showTrigger: boolean
  triggerLabel: string
  secondary: boolean
}) {
  const { t, locale } = useHistoryFormat()
  const all = useTranslations()
  const run = entry.value
  const value = (input: unknown) => text(input) ?? numeric(input) ?? t('unavailable')
  const toolName = (name: string) =>
    Object.prototype.hasOwnProperty.call(CHAT_TOOL_DISPLAY_KEY_BY_NAME, name)
      ? all(CHAT_TOOL_DISPLAY_KEY_BY_NAME[name as keyof typeof CHAT_TOOL_DISPLAY_KEY_BY_NAME])
      : t('toolNameUnavailable')
  const tools = Array.isArray(run?.tools)
    ? run.tools.flatMap((item) => {
        if (!item || typeof item !== 'object' || !('name' in item) || typeof item.name !== 'string')
          return []
        return [{ name: item.name, count: 'count' in item ? numeric(item.count) : null }]
      })
    : []
  const cost = numeric(run.cost_usd)
  const outcome = text(run.outcome)
  const seconds = durationSeconds({
    key: entry.id,
    at: entry.at,
    wake: null,
    run: entry,
    runs: [entry],
  })
  return (
    <section className={styles.block}>
      <h4 className={styles.blockTitle}>
        {t('run')}
        {secondary && seconds !== null ? ` · ${formatDuration(seconds, locale)}` : ''}
      </h4>
      <dl className={styles.details}>
        {secondary ? (
          <Detail label={t('result')}>
            {outcome && OUTCOME_BADGE[outcome] ? t(`states.${outcome}`) : t('unavailable')}
          </Detail>
        ) : null}
        {showTrigger ? <Detail label={t('trigger')}>{triggerLabel}</Detail> : null}
        <Detail label={t('model')}>{value(run?.model)}</Detail>
        <Detail label={t('configuration')}>{value(run?.config_revision)}</Detail>
        <Detail label={t('toolsHeading')}>
          {tools.length ? (
            <ul className={styles.toolList}>
              {tools.map((tool, index) => (
                <li key={`${tool.name}:${index}`}>
                  {toolName(tool.name)}
                  {tool.count === null ? '' : ` × ${tool.count}`}
                </li>
              ))}
            </ul>
          ) : (
            t('noRecordedTools')
          )}
        </Detail>
        <Detail label={t('inputTokens')}>{value(run?.cumulative_prompt_tokens)}</Detail>
        <Detail label={t('outputTokens')}>{value(run?.cumulative_completion_tokens)}</Detail>
        <Detail label={t('cost')}>
          {cost === null
            ? t('unavailable')
            : new Intl.NumberFormat(locale, {
                style: 'currency',
                currency: 'USD',
                maximumFractionDigits: 6,
              }).format(cost)}
        </Detail>
      </dl>
      {run?.error_code ? (
        <Alert tone="danger" density="compact" role="note" title={t('error')} description={t('runFailure')} />
      ) : null}
    </section>
  )
}

function WakeRow({ row }: { row: HistoryRow }) {
  const { t, locale, when } = useHistoryFormat()
  const wake = row.wake?.value
  const run = row.run?.value
  const outcome = rowOutcome(row)
  const badge = outcome ? OUTCOME_BADGE[outcome] : undefined
  const seconds = durationSeconds(row)
  const trigger = text(wake?.trigger ?? run?.trigger)
  const triggerLabel =
    trigger === 'heartbeat'
      ? t('triggerHeartbeat')
      : trigger === 'manual'
        ? t('triggerManual')
        : trigger === 'message'
          ? t('triggerMessage')
          : t('unavailable')
  const sources = Array.isArray(wake?.deltas)
    ? wake.deltas.flatMap((delta) => {
        if (
          !delta ||
          typeof delta !== 'object' ||
          !('source' in delta) ||
          !['mail', 'tasks', 'knowledge', 'activity'].includes(String(delta.source))
        )
          return []
        const coverage = 'status' in delta ? delta.status : null
        const count = 'count' in delta ? numeric(delta.count) : null
        const label =
          coverage === 'complete'
            ? t('coverageComplete')
            : coverage === 'partial'
              ? t('states.partial')
              : t('unavailable')
        return [{ source: String(delta.source), text: `${label} · ${count ?? t('unavailable')}` }]
      })
    : []
  // A failure_code alone is not a failure: Core also writes it on completed wake-ups (assistant_reply_persisted).
  const failed = badge?.tone === 'danger'
  const resultLabel = outcome && badge ? t(`states.${outcome}`) : t('unavailable')
  return (
    <AccordionItem value={row.key} data-testid="proactive-history-entry">
      <AccordionTrigger>
        <span className={styles.row}>
          <span className={styles.time}>{when(row.at)}</span>
          <Badge
            size="sm"
            tone={badge?.tone ?? 'neutral'}
            icon={badge?.icon}
            aria-label={`${t('result')}: ${resultLabel}`}
          >
            {resultLabel}
          </Badge>
          <span className={styles.duration}>
            {seconds === null ? '' : formatDuration(seconds, locale)}
          </span>
        </span>
      </AccordionTrigger>
      <AccordionContent>
        <div className={styles.blocks}>
          {row.wake ? (
            <section className={styles.block}>
              <h4 className={styles.blockTitle}>{t('wake')}</h4>
              <dl className={styles.details}>
                <Detail label={t('trigger')}>{triggerLabel}</Detail>
                {sources.map((source) => (
                  <Detail key={source.source} label={t(source.source)}>
                    {source.text}
                  </Detail>
                ))}
              </dl>
            </section>
          ) : null}
          {row.runs.map((entry, index) => (
            <RunDetail
              key={entry.id}
              entry={entry}
              showTrigger={!row.wake}
              triggerLabel={triggerLabel}
              secondary={index > 0}
            />
          ))}
          {failed ? (
            <Alert tone="danger" density="compact" role="note" title={t('error')} description={t('runFailure')} />
          ) : null}
        </div>
      </AccordionContent>
    </AccordionItem>
  )
}

function NoteRow({ entry, sessionId }: { entry: ProactiveHistoryEntry; sessionId: string }) {
  const { t, when } = useHistoryFormat()
  const [fullNote, setFullNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const note = fullNote ?? text(entry.value.content) ?? ''
  const showFullNote = async () => {
    if (busy) return
    setBusy(true)
    try {
      // Read only the selected working note; the full trace can contain large wire metadata.
      const trace = await getAgentRuntimeTrace(sessionId, { contextBlockId: entry.id })
      const block = trace.context_blocks.find((candidate) => candidate.id === entry.id)
      const content = block && text(block.content)
      if (content) setFullNote(content)
    } catch {
      // Keep the last saved excerpt and allow another explicit attempt.
    } finally {
      setBusy(false)
    }
  }
  return (
    <AccordionItem value={entry.id} data-testid="proactive-history-entry">
      <AccordionTrigger>
        <span className={styles.row}>
          <span className={styles.time}>{t('workNotes')} · {when(entry.at)}</span>
        </span>
      </AccordionTrigger>
      <AccordionContent>
        <div className={styles.note}>
          <MarkdownBody content={note} />
          {!fullNote && entry.value.content_truncated === true ? (
            <Button size="sm" variant="ghost" loading={busy} onClick={() => void showFullNote()}>
              {t('showFullNote', { count: numeric(entry.value.char_count) ?? 0 })}
            </Button>
          ) : null}
        </div>
      </AccordionContent>
    </AccordionItem>
  )
}

function LoadingRows() {
  return (
    <div className={styles.skeletons} aria-hidden="true">
      {Array.from({ length: SKELETON_ROWS }, (_, index) => <Skeleton key={index} size="lg" />)}
    </div>
  )
}

export function ProactiveRunHistory({ scope, sessionId, lastProcessedAt }: { scope: string; sessionId: string; lastProcessedAt: string | null }) {
  const t = useTranslations('settings.proactive')
  const all = useTranslations()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState('history')
  const client = useQueryClient()
  const queryKey = ['proactive-history', scope, sessionId]
  const processed = useRef(lastProcessedAt)
  const history = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => proactiveApi.history(pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.has_more ? last.next_cursor ?? undefined : undefined),
    enabled: open,
    staleTime: Infinity,
    retry: 3,
    refetchOnWindowFocus: false,
  })
  useEffect(() => {
    if (processed.current === lastProcessedAt) return
    processed.current = lastProcessedAt
    void client.invalidateQueries({ queryKey, refetchType: open ? 'active' : 'none' })
  }, [lastProcessedAt, scope, sessionId, open, client])
  const entries = useMemo(() => history.data?.pages.flatMap((page) => page.entries) ?? [], [history.data])
  const rows = useMemo(() => mergeWakesAndRuns(entries), [entries])
  const notes = entries.filter((entry) => entry.kind === 'context')
  // Empty only once every page is in: notes can sit behind the first pages.
  const settled = history.isSuccess && !history.hasNextPage && !history.isFetchingNextPage
  const loadMore = history.hasNextPage ? (
    <Button size="sm" variant="neutral" loading={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
      {t('loadMore')}
    </Button>
  ) : null
  return (
    <div className={styles.opener}>
      <Button variant="ghost" size="md" align="start" trailingIcon="action.peek" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span className={styles.openerContent}>
          <span className={styles.openerLabel}>{t('historyAndDetails')}</span>
          <span className={styles.openerCount}>{history.isSuccess ? rows.length + notes.length : ''}</span>
        </span>
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" size="md" title={t('historyAndDetails')} closeLabel={all('chat.peek.close')}>
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList>
              <TabsTrigger value="history">{t('history')}</TabsTrigger>
              <TabsTrigger value="notes">{t('workNotes')}</TabsTrigger>
            </TabsList>
            <TabsContent value="history">
              {history.isPending ? <LoadingRows /> : null}
              {settled && rows.length === 0 ? <EmptyState state="empty" title={t('noHistory')} description={null} /> : null}
              {rows.length ? (
                <Accordion type="single" collapsible>
                  {rows.map((row) => <WakeRow key={row.key} row={row} />)}
                </Accordion>
              ) : null}
              {loadMore ? <div className={styles.more}>{loadMore}</div> : null}
            </TabsContent>
            <TabsContent value="notes">
              {history.isPending ? <LoadingRows /> : null}
              {settled && notes.length === 0 ? <EmptyState state="empty" title={t('noNotes')} description={null} /> : null}
              {notes.length ? (
                <Accordion type="single" collapsible>
                  {notes.map((entry) => <NoteRow key={entry.id} entry={entry} sessionId={sessionId} />)}
                </Accordion>
              ) : null}
              {loadMore ? <div className={styles.more}>{loadMore}</div> : null}
            </TabsContent>
          </Tabs>
        </SheetContent>
      </Sheet>
    </div>
  )
}
