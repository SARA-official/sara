'use client'

import Link from 'next/link'
import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button, ItemCard } from '@/design-system'
import { useNotifications } from '@/components/notifications/NotificationProvider'
import { dismissNotification, listNotifications, type UserNotification } from '@/lib/api/notifications'
import { useSaraInfoText } from '@/lib/notifications/sara-info-text'
import { Disclosure, SectionHead } from './WorkBoxV4'
import { groupInfos, isTestInfo, type InfoGroup } from './workSaraInfoModel'
import { useWorkReadScope } from './work-read-data'
import styles from './WorkSaraInfo.module.css'

const VISIBLE_LIMIT = 5

function InfoKind({ label }: { label: string }) {
  return <span className={styles.kind}>{label}</span>
}

/** Existing notifications remain the one owner; every page is read before publishing a snapshot. */
export function WorkSaraInfo() {
  const t = useTranslations('notifications.saraInfo')
  const info = useSaraInfoText()
  const { scope } = useWorkReadScope()
  const scopeKey = JSON.stringify(scope)
  const currentScope = useRef(scopeKey)
  currentScope.current = scopeKey
  const queryClient = useQueryClient()
  const { refreshNotifications } = useNotifications()
  const [hidden, setHidden] = useState<{ scope: string; ids: string[] }>({ scope: scopeKey, ids: [] })
  const [expanded, setExpanded] = useState<string[]>([])
  const [showAll, setShowAll] = useState(false)
  const [testsOpen, setTestsOpen] = useState(false)
  const queryKey = ['work', 'sara-info', scopeKey] as const
  const read = useQuery({
    queryKey,
    enabled: Boolean(scope),
    queryFn: async () => {
      const rows: UserNotification[] = []
      const cursors = new Set<string>()
      let cursor: string | null = null
      do {
        if (currentScope.current !== scopeKey) throw new DOMException('Work scope retired', 'AbortError')
        const page = await listNotifications({ state: 'active', type: 'sara.info', limit: 100, cursor })
        if (currentScope.current !== scopeKey) throw new DOMException('Work scope retired', 'AbortError')
        rows.push(...page.notifications)
        cursor = page.next_cursor
        if (cursor && cursors.has(cursor)) throw new Error('Notification continuation repeated')
        if (cursor) cursors.add(cursor)
      } while (cursor)
      return rows
    },
    retry: (_count, cause) => !(cause instanceof Error && cause.name === 'AbortError'),
    refetchInterval: 60_000,
  })
  const dismiss = async (ids: string[]) => {
    if (currentScope.current !== scopeKey) return
    setHidden(previous => ({ scope: scopeKey, ids: [...(previous.scope === scopeKey ? previous.ids : []), ...ids] }))
    try {
      for (const id of ids) await dismissNotification(id, { action: 'done' })
      queryClient.setQueryData<UserNotification[]>(queryKey, previous => previous?.filter(row => !ids.includes(row.id)))
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['start'] }),
        queryClient.invalidateQueries({ queryKey: ['decide'] }),
        queryClient.invalidateQueries({ queryKey }),
        refreshNotifications(),
      ])
    } catch {
      if (currentScope.current === scopeKey) setHidden(previous => ({ scope: scopeKey, ids: previous.ids.filter(value => !ids.includes(value)) }))
    }
  }
  const rows = scope ? (read.data ?? []).filter(row => hidden.scope !== scopeKey || !hidden.ids.includes(row.id)) : []
  if (!rows.length) return null

  const absolute = info.formatTime
  const relative = info.relative
  const humanize = info.humanize

  const card = (group: InfoGroup) => {
    const row = group.rows[0]!
    const count = group.rows.length
    const open = expanded.includes(row.id)
    const critical = row.metadata?.urgency === 'time_critical'
    const needsDecision = row.metadata?.needs_decision === true
    const source = typeof row.metadata?.source_label === 'string' ? humanize(row.metadata.source_label) : null
    const body = row.body ? humanize(row.body) : ''
    return (
      <li key={group.key}>
        <ItemCard
          data-testid="work-sara-info-card"
          tone={needsDecision ? 'attention' : 'default'}
          kicker={<InfoKind label={critical ? t('timeCritical') : t('kicker')} />}
          meta={relative(row.created_at)}
          title={humanize(row.title)}
          basis={count > 1 ? t('groupBasis', { count, time: absolute(row.created_at) }) : [source, absolute(row.created_at)].filter(Boolean).join(' · ')}
          actions={
            <div className={styles.actions}>
              {body ? (
                <Button variant="ghost" appearance="link" flush size="sm" aria-expanded={open} onClick={() => setExpanded(previous => previous.includes(row.id) ? previous.filter(id => id !== row.id) : [...previous, row.id])}>
                  {t(open ? 'collapse' : 'expand')}
                </Button>
              ) : null}
              {row.href ? <Button variant="ghost" appearance="link" flush size="sm" asChild><Link href={row.href}>{t('open')}</Link></Button> : null}
              {needsDecision ? <Button variant="ghost" appearance="link" flush size="sm" asChild><Link href="/decide">{t('needsDecision')}</Link></Button> : null}
              <Button variant="secondary" size="sm" onClick={() => void dismiss(group.rows.map(item => item.id))}>{t('done')}</Button>
            </div>
          }
          sources={count > 1 ? (
            <Accordion type="single" collapsible>
              <AccordionItem value={group.key}>
                <AccordionTrigger>{t('groupShow', { count })}</AccordionTrigger>
                <AccordionContent>
                  <ul className={styles.entries}>
                    {group.rows.map(item => <li key={item.id}>{absolute(item.created_at)}</li>)}
                  </ul>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          ) : undefined}
        >
          {body ? <p className={open ? styles.body : `${styles.body} ${styles.clamped}`}>{body}</p> : null}
        </ItemCard>
      </li>
    )
  }
  const list = (groups: InfoGroup[]) => <ul className={styles.list}>{groups.map(card)}</ul>

  const real = rows.filter(row => !isTestInfo(row))
  const tests = rows.filter(isTestInfo)
  const groups = groupInfos(real)
  const visible = showAll ? groups : groups.slice(0, VISIBLE_LIMIT)
  const hiddenCount = groups.length - visible.length
  return (
    <section aria-label={t('label')} data-work-el="sara-info">
      {real.length ? (
        <>
          <SectionHead id="work-sara-info-title" label={t('label')} count={real.length} countReason="" tone="teal" />
          {list(visible)}
          {hiddenCount > 0 ? (
            <div className={styles.more}>
              <Button variant="ghost" appearance="link" flush size="sm" onClick={() => setShowAll(true)}>{t('moreCount', { count: hiddenCount })}</Button>
            </div>
          ) : null}
        </>
      ) : null}
      {tests.length ? (
        <div className={styles.tests}>
          <Disclosure id="work-sara-info-tests" label={t('testDataLabel')} count={tests.length} countReason="" open={testsOpen} onOpenChange={setTestsOpen}>
            {list(groupInfos(tests))}
          </Disclosure>
        </div>
      ) : null}
    </section>
  )
}
