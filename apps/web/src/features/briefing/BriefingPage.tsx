'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { TestMarkerInfo } from '@/components/shared/TestMarkerInfo'
import { useLocale, useTranslations } from 'next-intl'
import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button, Card, PageHeader, Progress,
  Skeleton, StateNotice, useToast,
} from '@/design-system'
import type { BriefingJudgment, BriefingProgress, BriefingSection } from '@/lib/api/briefing'
import {
  useBriefingInspection, useBriefingJudgments, useBriefingProgress,
  useBriefingRebuild, useBriefingScopeKey,
} from './briefing-queries'
import {
  briefingBackgroundIsEmpty, briefingDate, briefingDay, briefingWeeklyFact, briefingEntryHref, briefingEntryTitle, briefingSnapshotRows,
  briefingSourceIndex, storedObject, storedRows, storedStrings, storedText,
  type StoredBriefingRow,
} from './briefing-display'
import styles from './BriefingPage.module.css'

type Translate = ReturnType<typeof useTranslations<'briefing'>>
type SourceIndex = Map<string, StoredBriefingRow>

function useDelayed(active: boolean, delay: number): boolean {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    setVisible(false)
    if (!active) return
    const timer = window.setTimeout(() => setVisible(true), delay)
    return () => window.clearTimeout(timer)
  }, [active, delay])
  return active && visible
}

function StoredDisclosure({ id, label, aside, children, defaultOpen = false }: {
  id: string; label: ReactNode; aside?: ReactNode; children: ReactNode; defaultOpen?: boolean
}) {
  const scope = useBriefingScopeKey()
  const [saved, setSaved] = useState<{ scope: string; open: boolean }>({ scope: '', open: defaultOpen })
  const key = `sara.briefing:${scope}:${id}`
  useEffect(() => {
    let open = defaultOpen
    try {
      const value = window.localStorage.getItem(key)
      if (value !== null) open = value === 'open'
    } catch { /* A disabled browser store must not hide the saved content. */ }
    setSaved({ scope, open })
  }, [key, scope, defaultOpen])
  const open = saved.scope === scope ? saved.open : defaultOpen
  const card = id.startsWith('section:') || id === 'judgments'
  return <Accordion type="single" collapsible variant={card ? 'card' : 'plain'}
    className={card ? undefined : styles.disclosure} value={open ? id : ''}
    onValueChange={value => {
      const next = value === id
      if (next === open || !scope || saved.scope !== scope) return
      setSaved({ scope, open: next })
      try { window.localStorage.setItem(key, next ? 'open' : 'closed') } catch { /* Optional UI preference. */ }
    }}>
    <AccordionItem value={id} data-briefing-disclosure={id}>
      <AccordionTrigger aside={aside}>{label}</AccordionTrigger>
      <AccordionContent>{children}</AccordionContent>
    </AccordionItem>
  </Accordion>
}

function Reason({ value, t }: { value: string; t: Translate }) {
  // Exact stored reason codes only: no content or subject classification.
  return <>{t.has(`reasons.${value}`) ? t(`reasons.${value}`) : value}</>
}

function DecisionTrace({ value, t, locale }: { value: unknown; t: Translate; locale: string }) {
  const trace = storedRows(value)
  if (!trace.length) return null
  return <ol className={styles.trace}>
    {trace.map((step, index) => {
      const stage = storedText(step, 'stage'), outcome = storedText(step, 'outcome')
      return <li key={index}>
        <strong>{t.has(`stages.${stage}`) ? t(`stages.${stage}`) : t('notRecorded')}</strong>
        {' · '}{t.has(`outcomes.${outcome}`) ? t(`outcomes.${outcome}`) : t('outcomes.unknown')}
        {storedText(step, 'reason') ? <p>{storedText(step, 'reason')}</p> : <p>{t('reasonNotRecorded')}</p>}
        {Object.entries(storedObject(step.scores)).map(([name, score]) =>
          typeof score === 'number' && Number.isFinite(score) ? <div key={name} className={styles.muted}>
            {t.has(`scores.${name}`) ? t(`scores.${name}`) : t('savedScore')}: {new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(score)}
          </div> : null)}
      </li>
    })}
  </ol>
}

function SourceList({ row, index, t, locale }: { row: StoredBriefingRow; index: SourceIndex; t: Translate; locale: string }) {
  const refs = storedStrings(row.source_refs)
  const single = storedText(row, 'source_ref') || storedText(row, 'ref')
  const sources = refs.length ? refs : single ? [single] : []
  if (!sources.length) {
    const href = briefingEntryHref(row)
    return <div className={styles.sources}>
      {href ? <Link href={href}>{t('openSource')}</Link> : <span className={styles.muted}>{t('sourceNotRecorded')}</span>}
    </div>
  }
  return <div className={styles.sources}>
    <span className={styles.muted}>{t('sources')}</span>
    <ul>{sources.map((ref, position) => {
      const source = index.get(ref) ?? (ref === single ? row : { ref })
      const title = briefingEntryTitle(source)
      const href = briefingEntryHref(source)
      const name = storedText(source, 'from_display_name') || storedText(source, 'from') ||
        storedText(source, 'calendar_name') || storedText(source, 'board_name')
      const date = briefingDate(source.received_at || source.start_at || source.start_date ||
        source.due_day || source.updated_at || source.created_at, locale)
      return <li key={`${ref}:${position}`}>
        {href ? <Link href={href}>{title || t('openSource')}</Link> : <span>{title || t('sourceNameNotRecorded')}</span>}
        {name ? <span> · {name}</span> : null}{date ? <span> · {date}</span> : null}
      </li>
    })}</ul>
  </div>
}

function EntryList({ rows, index, t, locale }: { rows: StoredBriefingRow[]; index: SourceIndex; t: Translate; locale: string }) {
  if (!rows.length) return null
  return <ul className={styles.list}>{rows.map((row, position) => {
    const title = briefingEntryTitle(row), href = briefingEntryHref(row)
    const date = briefingDate(row.start_at || row.start_date || row.received_at || row.due_day ||
      row.due_date || row.updated_at || row.created_at, locale)
    const sender = storedText(row, 'from_display_name') || storedText(row, 'from')
    const name = storedText(row, 'calendar_name') || storedText(row, 'board_name')
    const reasons = storedStrings(row.waiting_exclusion_reasons)
    const exclusion = storedText(row, 'exclusion_reason') || storedText(row, 'filter_reason')
    const variants = storedRows(row.source_variants)
    return <li className={styles.entry} key={`${storedText(row, 'ref') || storedText(row, 'id')}:${position}`} data-briefing-entry="">
      <div className={styles.entryTitle}>{href ? <Link href={href}>{title || t('untitled')}</Link> : title || t('untitled')}</div>
      <div className={`${styles.entryMeta} ${styles.muted}`}>
        {date ? <span>{date}</span> : null}{sender ? <span>{sender}</span> : null}{name ? <span>{name}</span> : null}
      </div>
      {['subtitle', 'summary', 'preview', 'description', 'body', 'reason', 'next_action', 'blocked_reason'].map(key =>
        storedText(row, key) ? <p key={key}>{storedText(row, key)}</p> : null)}
      {storedText(row, 'background_outcome') && t.has(`backgroundOutcome.${storedText(row, 'background_outcome')}`) ? <p>{t(`backgroundOutcome.${storedText(row, 'background_outcome')}`)}</p> : null}
      {storedText(row, 'label') ? <p className={styles.muted}>{storedText(row, 'label')}</p> : null}
      {storedText(row, 'origin') === 'background' && ['executed', 'prepared'].includes(storedText(row, 'background_outcome')) ? <p className={styles.muted} data-briefing-origin="background">{t('doneBySara')}</p> : null}
      {reasons.length || exclusion ? <div className={styles.muted}>
        {t('filterReason')}: {reasons.map((reason, i) => <span key={i}>{i ? ' · ' : ''}<Reason value={reason} t={t} /></span>)}
        {exclusion ? <Reason value={exclusion} t={t} /> : null}
      </div> : null}
      {storedText(row, 'origin') === 'background' ? null : <SourceList row={row} index={index} t={t} locale={locale} />}
      {storedRows(row.decision_trace).length || variants.length ? <Accordion type="multiple" variant="plain" className={styles.entryMore}>
        {storedRows(row.decision_trace).length ? <AccordionItem value="decision">
          <AccordionTrigger>{t('decisionPath')}</AccordionTrigger>
          <AccordionContent><DecisionTrace value={row.decision_trace} t={t} locale={locale} /></AccordionContent>
        </AccordionItem> : null}
        {variants.length ? <AccordionItem value="variants">
          <AccordionTrigger>{t('sourceVariants', { count: variants.length })}</AccordionTrigger>
          <AccordionContent><EntryList rows={variants} index={index} t={t} locale={locale} /></AccordionContent>
        </AccordionItem> : null}
      </Accordion> : null}
    </li>
  })}</ul>
}

function BuildMetadata({ section, t, locale }: { section: BriefingSection; t: Translate; locale: string }) {
  const info = storedObject(section.build_info)
  const started = briefingDate(info.started_at || section.last_started_at, locale)
  const completed = briefingDate(info.completed_at, locale)
  const duration = typeof info.duration_ms === 'number' && Number.isFinite(info.duration_ms)
    ? t('durationValue', { seconds: new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(info.duration_ms / 1000) }) : t('notRecorded')
  const trigger = storedText(info, 'trigger')
  return <dl className={styles.metadata}>
    <div><dt>{t('buildStarted')}</dt><dd>{started || t('notRecorded')}</dd></div>
    <div><dt>{t('buildCompleted')}</dt><dd>{completed || t('notRecorded')}</dd></div>
    <div><dt>{t('duration')}</dt><dd>{duration}</dd></div>
    <div><dt>{t('trigger')}</dt><dd>{t.has(`triggers.${trigger}`) ? t(`triggers.${trigger}`) : t('notRecorded')}</dd></div>
    <div><dt>{t('storedState')}</dt><dd>{t.has(`states.${section.state}`) ? t(`states.${section.state}`) : t('notRecorded')}</dd></div>
    {section.error_code ? <div data-error-code={section.error_code}><dt>{t('storedError')}</dt><dd>
      {t.has(`errors.${section.error_code}`) ? t(`errors.${section.error_code}`) : t('errors.unknown')}
    </dd></div> : null}
  </dl>
}

function TestEntries({ id, payload, index, t, locale }: {
  id: string; payload: StoredBriefingRow; index: SourceIndex; t: Translate; locale: string
}) {
  const tests = storedRows(payload.test_items)
  const count = typeof payload.collapsed_test_count === 'number' ? payload.collapsed_test_count : tests.length
  if (!count && !tests.length) return null
  return <StoredDisclosure id={`tests:${id}`} label={t('testEntries', { count })}>
    <TestMarkerInfo label={t('testEntries', { count })} reasons={tests.map((row) => storedText(row, 'test_marker_reason'))} />
    <EntryList rows={tests} index={index} t={t} locale={locale} />
    {!tests.length ? <p className={styles.muted}>{t('testItemsNotReturned')}</p> : null}
  </StoredDisclosure>
}

function SectionCard({ section, index, localizedLimitations, localizedHintLimitations, t, locale }: {
  section: BriefingSection; index: SourceIndex; localizedLimitations: string[] | undefined;
  localizedHintLimitations: string[] | undefined; t: Translate; locale: string
}) {
  const payload = storedObject(section.payload)
  const allItems = storedRows(payload.items)
  // Rows whose source is no longer readable are one factual count line, never generic rows.
  const returnedWithheld = section.section === 'background' ? allItems.filter(row => storedText(row, 'source_detail_state') === 'withheld').length : 0
  // Core's own count when the field is present; otherwise the lower bound from the returned rows.
  const reported = storedObject(payload.background).withheld_count
  const withheld = section.section === 'background' && typeof reported === 'number' && Number.isInteger(reported) && reported >= returnedWithheld ? reported : returnedWithheld
  const weekly = briefingWeeklyFact(section)
  const items = returnedWithheld ? allItems.filter(row => storedText(row, 'source_detail_state') !== 'withheld') : allItems
  const snapshots = briefingSnapshotRows(payload.snapshot)
  const savedHints = storedObject(payload.saved_hints)
  const hints = storedRows(savedHints.items)
  const hintLimitations = localizedHintLimitations ?? storedStrings(savedHints.limitations)
  const excluded = storedRows(payload.excluded_items)
  const starters = storedRows(payload.starters)
  const changes = storedRows(payload.change_history)
  const limitations = localizedLimitations ?? storedStrings(payload.limitations)
  const asOf = section.as_of && Number.isFinite(Date.parse(section.as_of))
    ? new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Vienna' }).format(new Date(section.as_of))
    : null
  return <StoredDisclosure id={`section:${section.section}`} defaultOpen label={t(`sections.${section.section}`)}
    aside={<span className={styles.stamp}>{asOf ? t('asOf', { time: asOf }) : t('noSavedAsOf')}</span>}>
    <BuildMetadata section={section} t={t} locale={locale} />
    <EntryList rows={items} index={index} t={t} locale={locale} />
    {section.section === 'background' && Number(storedObject(payload.background).total_count) > 0 ? <p className={styles.muted}>{t('backgroundCount', {count: Number(storedObject(payload.background).total_count)})}</p> : null}
    {withheld > 0 ? <p><Link href={storedText(storedObject(payload.background), 'href') || '/settings/sara/proactive'}>{t('backgroundWithheld', { count: withheld })}</Link></p> : null}
    {section.section === 'background' && Number(storedObject(payload.background).remaining_count) > 0 ? <p><Link href={storedText(storedObject(payload.background), 'href') || '/settings/sara/proactive'}>{t('backgroundMore', {count: Number(storedObject(payload.background).remaining_count)})}</Link></p> : null}
    <EntryList rows={snapshots} index={index} t={t} locale={locale} />
    {weekly ? <>
      <p className={styles.empty} data-briefing-weekly-fact={weekly.kind}>
        {weekly.kind === 'lastExpired' ? t('weeklyPriorities.lastExpired', { title: weekly.title, date: briefingDay(weekly.validUntil, locale, weekly.timeZone) }) : t('weeklyPriorities.noneCurrent')}
      </p>
      <p className={styles.empty} data-briefing-weekly-link=""><Link href={weekly.href}>{t('weeklyPriorities.manage')}</Link></p>
    </> : null}
    {section.section !== 'background' && !weekly && !items.length && !snapshots.length ? <StateNotice kind="empty" message={section.payload ? t('noEntries') : t('notBuilt')} /> : null}
    <TestEntries id={section.section} payload={payload} index={index} t={t} locale={locale} />
    {Object.keys(savedHints).length ? <StoredDisclosure id={`hints:${section.section}`} defaultOpen label={t('savedHints')}>
      <EntryList rows={hints} index={index} t={t} locale={locale} />
      <TestEntries id={`${section.section}:hints`} payload={savedHints} index={index} t={t} locale={locale} />
      {hintLimitations.length ? <ul className={`${styles.noticeList} ${styles.muted}`}>
        {hintLimitations.map((notice, i) => <li key={i}><Reason value={notice} t={t} /></li>)}
      </ul> : null}
    </StoredDisclosure> : null}
    {starters.length ? <StoredDisclosure id={`starters:${section.section}`} label={t('savedStarters')}>
      <EntryList rows={starters} index={index} t={t} locale={locale} />
      <DecisionTrace value={payload.starter_decision_trace} t={t} locale={locale} />
    </StoredDisclosure> : null}
    {excluded.length ? <StoredDisclosure id={`excluded:${section.section}`} label={t('filteredEntries', { count: excluded.length })}>
      <EntryList rows={excluded} index={index} t={t} locale={locale} />
    </StoredDisclosure> : null}
    {changes.length ? <StoredDisclosure id={`changes:${section.section}`} label={t('changes', { count: changes.length })}>
      <ul className={styles.list}>{changes.map((change, i) => <li className={styles.entry} key={i}>
        <strong>{t.has(`changesKind.${storedText(change, 'kind')}`) ? t(`changesKind.${storedText(change, 'kind')}`) : t('savedChange')}</strong>
        {briefingDate(change.detected_at, locale) ? <span className={styles.muted}> · {briefingDate(change.detected_at, locale)}</span> : null}
        {Object.keys(storedObject(change.baseline)).length ? <><h3 className={styles.muted}>{t('before')}</h3>
          <EntryList rows={[storedObject(change.baseline)]} index={index} t={t} locale={locale} /></> : null}
        {Object.keys(storedObject(change.current)).length ? <><h3 className={styles.muted}>{t('after')}</h3>
          <EntryList rows={[storedObject(change.current)]} index={index} t={t} locale={locale} /></> : null}
      </li>)}</ul>
    </StoredDisclosure> : null}
    {limitations.length ? <StoredDisclosure id={`limitations:${section.section}`} label={t('limitations')}>
      <ul className={`${styles.noticeList} ${styles.muted}`}>{limitations.map((notice, i) => <li key={i}><Reason value={notice} t={t} /></li>)}</ul>
    </StoredDisclosure> : null}
    {section.source_refs.length ? <StoredDisclosure id={`sources:${section.section}`} label={t('sectionSources')}>
      <SourceList row={{ source_refs: section.source_refs }} index={index} t={t} locale={locale} />
    </StoredDisclosure> : null}
  </StoredDisclosure>
}

function Judgment({ judgment, t, locale }: { judgment: BriefingJudgment; t: Translate; locale: string }) {
  const verdict = storedObject(judgment.verdict)
  const trace = storedRows(verdict.decision_trace)
  const evidence = storedObject(verdict.evidence)
  const steps = trace.length ? trace : Object.keys(evidence).length ? [evidence] : []
  const outcome = storedText(evidence, 'outcome')
  const failedAttempt = judgment.status === 'failed' && judgment.verdict === null
  return <li className={styles.entry} data-briefing-judgment="">
    <div className={styles.judgmentHeader}>
      <strong>{failedAttempt ? t('judgmentFailed') : t.has(`outcomes.${outcome}`) ? t(`outcomes.${outcome}`) : t('outcomes.unknown')}</strong>
      <span className={styles.muted}>{briefingDate(judgment.created_at, locale) || t('notRecorded')}</span>
    </div>
    {failedAttempt ? (judgment.reason ? <p>{judgment.reason}</p> : null) : steps.length ? <DecisionTrace value={steps} t={t} locale={locale} /> : <>
      <p>{judgment.reason || t('reasonNotRecorded')}</p>
      <p className={styles.muted}>{judgment.stage && t.has(`stages.${judgment.stage}`) ? t(`stages.${judgment.stage}`) : t('notRecorded')}</p>
    </>}
    {['related', 'faithful', 'same'].map(key => typeof verdict[key] === 'boolean' ?
      <p key={key} className={styles.muted}>{t(`verdicts.${key}`)}: {t(verdict[key] ? 'yes' : 'no')}</p> : null)}
    {storedText(verdict, 'meaning') ? <p className={styles.muted}>{t('meaning')}: {
      t.has(`meanings.${storedText(verdict, 'meaning')}`) ? t(`meanings.${storedText(verdict, 'meaning')}`) : t('notRecorded')
    }</p> : null}
    {storedRows(verdict.groups).map((group, i) => <div key={i}>
      {storedText(group, 'template') ? <p>{storedText(group, 'template').replace(/\{\{fact_(\d+)\}\}/g,
        (_match, number: string) => `⟦${t('sourceFact', { number: Number(number) + 1 })}⟧`)}</p> : null}
      {storedStrings(group.facts).length ? <>
        <ul className={styles.noticeList}>{storedStrings(group.facts).map((fact, j) => <li key={j}>{
          /^fact_\d+$/.test(fact) ? t('sourceFact', { number: Number(fact.slice(5)) + 1 }) : fact
        }</li>)}</ul>
        <p className={styles.muted}>{t('factMappingNotReturned')}</p>
      </> : null}
    </div>)}
    {judgment.error_code ? <p className={styles.muted} data-error-code={judgment.error_code}>
      {t.has(`errors.${judgment.error_code}`) ? t(`errors.${judgment.error_code}`) : t('errors.unknown')}
    </p> : null}
  </li>
}

function RebuildProgress({ progress, t }: { progress: BriefingProgress; t: Translate }) {
  // A bar only: no status text in the content area.
  return <Progress label={t('rebuild')} visuallyHiddenHeader size="xs" value={progress.completed + progress.failed}
    max={progress.total || 1} statusText={t('rebuildProgress', { completed: progress.completed, total: progress.total })} />
}

function ScopedBriefingPage() {
  const t = useTranslations('briefing'), locale = useLocale(), scope = useBriefingScopeKey()
  const inspection = useBriefingInspection(), judgments = useBriefingJudgments(), rebuild = useBriefingRebuild()
  const [requestId, setRequestId] = useState<string | null>(null)
  const [rebuildFailed, setRebuildFailed] = useState(false)
  const currentScope = useRef(scope)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  currentScope.current = scope
  const progress = useBriefingProgress(requestId)
  const skeleton = useDelayed(inspection.isPending && !inspection.data, 300)
  const { toast } = useToast()
  const failedRead = !!inspection.error || !!judgments.error || rebuildFailed || !!progress.error || progress.data?.state === 'failed'
  useEffect(() => { if (failedRead) toast.error({ title: t('persistentError') }) }, [failedRead]) // eslint-disable-line react-hooks/exhaustive-deps
  const allSections = inspection.data?.sections ?? []
  const sections = useMemo(() => allSections.filter(section => !briefingBackgroundIsEmpty(section)), [allSections])
  const sourceIndex = useMemo(() => briefingSourceIndex(sections), [sections])
  const localizedLimitations = useMemo(() => new Map(storedRows(inspection.data?.snapshot.sections).map(section => [
    storedText(section, 'section'), storedStrings(storedObject(section.data).limitations),
  ])), [inspection.data])
  const runProgress = requestId ? progress.data ?? rebuild.data?.progress : null
  const rebuilding = rebuild.isPending || !!runProgress && !['ready', 'failed'].includes(runProgress.state)
  return <main className={styles.page} data-briefing-page="">
    <PageHeader title={t('title')} description={t('description')} actions={<>
      <Button size="sm" disabled={!scope} loading={rebuilding} onClick={async () => {
        const startedScope = scope
        setRebuildFailed(false)
        try {
          const response = await rebuild.mutateAsync(undefined)
          if (mounted.current && currentScope.current === startedScope) setRequestId(response.request_id)
        } catch { if (mounted.current && currentScope.current === startedScope) setRebuildFailed(true) }
      }}>{t('rebuild')}</Button>
      <Button variant="neutral" size="sm" asChild><Link href="/settings/briefing">{t('settings')}</Link></Button>
    </>} />
    {runProgress && !['ready', 'failed'].includes(runProgress.state) ? <RebuildProgress progress={runProgress} t={t} /> : null}
    {skeleton ? <div className={styles.skeletons} aria-label={t('title')} aria-busy="true">{[0, 1, 2].map(item =>
      <Card key={item} size="lg" aria-hidden="true"><Skeleton size="lg" /></Card>)}</div> : null}
    {inspection.error && !inspection.data ? <Card size="lg"><StateNotice kind="error" message={t('persistentError')}
      action={{ label: t('retry'), onAction: () => void inspection.refetch() }} /></Card> : null}
    {inspection.data && sections.every(section => !section.payload) ? <StateNotice kind="empty" message={t('notBuilt')} /> : null}
    {sections.map(section => <SectionCard key={section.section} section={section} index={sourceIndex}
      localizedLimitations={localizedLimitations.get(section.section)}
      localizedHintLimitations={section.section === 'important_mail' ? storedStrings(storedObject(inspection.data?.snapshot.hints).limitations) : undefined}
      t={t} locale={locale} />)}
    {inspection.data ? <StoredDisclosure id="judgments" label={t('judgments')} defaultOpen>
      <p className={styles.muted}>{t('judgmentsExplanation')}</p>
      <ul className={styles.list}>{judgments.data?.pages.flatMap(page => page.items).map(judgment =>
        <Judgment key={judgment.id} judgment={judgment} t={t} locale={locale} />)}</ul>
      {judgments.data && !judgments.data.pages.some(page => page.items.length) ? <StateNotice kind="empty" message={t('noJudgments')} /> : null}
      {judgments.error && !judgments.data ? <StateNotice kind="error" message={t('persistentError')}
        action={{ label: t('retry'), onAction: () => void judgments.refetch() }} /> : null}
      {judgments.hasNextPage ? <Button className={styles.more} variant="neutral" size="sm"
        loading={judgments.isFetchingNextPage} onClick={() => void judgments.fetchNextPage()}>{t('moreJudgments')}</Button> : null}
    </StoredDisclosure> : null}
  </main>
}

export function BriefingPage() {
  const scope = useBriefingScopeKey()
  return <ScopedBriefingPage key={scope} />
}
