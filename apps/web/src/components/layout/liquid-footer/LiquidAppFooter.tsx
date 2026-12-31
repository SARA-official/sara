'use client'

/**
 * The app's side of the liquid phone footer: its texts and the history.
 * Loaded only for readers who chose this footer (`AppFooter` imports it on demand); the
 * pattern is imported by path, not from the design-system barrel, so nothing else pulls it in.
 */
import { useKeyboardOpen } from '@/lib/hooks/useKeyboardOpen'
import { useEffect, useState, type ReactNode } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import { usePathname, useRouter } from 'next/navigation'

import type { IconName } from '@/design-system'
import { LiquidFooter, type LiquidFooterProps } from '@/design-system/patterns/LiquidFooter/LiquidFooter'
import { getActivityRecentsPage, type RecentActivityItem, type RecentActivityResponse } from '@/lib/api/activity-intelligence'
import { startNewConversation } from '@/lib/chat-navigation'
import { useAuth } from '@/lib/supabase/auth-context'

import { EverywhereFooterControls } from '../EverywhereFooterControls'
import { useShellMobileMenu } from '../ShellNavigationContext'

type ObjectType = RecentActivityItem['object_type']

const TYPE_ICON: Record<ObjectType, IconName> = {
  task: 'entity.task',
  task_board: 'navigation.views',
  note: 'entity.note',
  chat_thread: 'navigation.chat',
  contact: 'entity.contact',
  company: 'entity.company',
  initiative: 'entity.initiative',
  approval: 'navigation.approvals',
  email_message: 'navigation.email',
}

/** The history kinds that belong to the page the reader is on. */
function typesHere(pathname: string): ObjectType[] {
  const first = `/${pathname.split('/')[1] ?? ''}`
  const map: Record<string, ObjectType[]> = {
    '/chat': ['chat_thread'],
    '/emails': ['email_message'],
    '/tasks': ['task', 'task_board'],
    '/boards': ['task', 'task_board'],
    '/notes': ['note'],
    '/contacts': ['contact'],
    '/companies': ['company'],
  }
  return map[first] ?? []
}

function when(value: string, locale: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const minutes = Math.round((date.getTime() - Date.now()) / 60_000)
  if (minutes > -60) return new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' }).format(Math.min(0, minutes), 'minute')
  const today = date.toDateString() === new Date().toDateString()
  return new Intl.DateTimeFormat(locale, today ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' }).format(date)
}

const PAGE_SIZE = 20
const FRESH_MS = 30_000
/** The first page is read after the screen's own requests, so it is ready before the first pull. */
const PREPARE_AFTER_MS = 1_500

/** One cached list per reader and scope; it survives route changes for the life of the tab. */
function historyQuery(userId: string, types: ObjectType[] | undefined) {
  return {
    queryKey: ['footer-history', userId, types?.join(',') ?? 'all'] as const,
    queryFn: ({ pageParam }: { pageParam: number }) => getActivityRecentsPage({ limit: PAGE_SIZE, offset: pageParam, types }),
    initialPageParam: 0,
    getNextPageParam: (page: RecentActivityResponse) => page.next_offset ?? undefined,
    staleTime: FRESH_MS,
    gcTime: Number.POSITIVE_INFINITY,
  }
}

export function LiquidAppFooter({ footer, children }: { footer: LiquidFooterProps['footer']; children: ReactNode }) {
  const t = useTranslations('navigation')
  const keyboardOpen = useKeyboardOpen()
  const locale = useLocale()
  const pathname = usePathname() || '/'
  const router = useRouter()
  const menu = useShellMobileMenu()
  const { user } = useAuth()
  const client = useQueryClient()
  const [scope, setScope] = useState<'all' | 'here'>('all')
  const here = typesHere(pathname)
  const effectiveScope = here.length > 0 ? scope : 'all'
  const userId = user?.id ?? ''

  const query = useInfiniteQuery({
    ...historyQuery(userId, effectiveScope === 'here' ? here : undefined),
    enabled: false,
  })

  // Prepare the first page of "all" and of "here" in the background. A cached list is shown at once
  // and only renewed quietly; after a route change the new visit appears the same way.
  const hereKey = here.join(',')
  useEffect(() => {
    if (!userId) return
    const timer = window.setTimeout(() => {
      void client.prefetchInfiniteQuery(historyQuery(userId, undefined))
      if (hereKey) void client.prefetchInfiniteQuery(historyQuery(userId, hereKey.split(',') as ObjectType[]))
    }, PREPARE_AFTER_MS)
    return () => window.clearTimeout(timer)
  }, [client, userId, hereKey, pathname])

  const rows = query.data?.pages.flatMap((page) => page.items) ?? []
  const remaining = query.data?.pages[query.data.pages.length - 1]?.remaining ?? 0

  return (
    <LiquidFooter
      footer={footer}
      resetKey={pathname}
      keyboardOpen={keyboardOpen}
      onHistoryOpen={() => {
        if (userId && (!query.data || Date.now() - query.dataUpdatedAt > FRESH_MS)) void query.refetch()
      }}
      history={{
        items: rows.map((row) => ({
          id: `${row.object_type}:${row.object_id}`,
          icon: TYPE_ICON[row.object_type],
          title: row.title,
          meta: t(`liquidFooter.types.${row.object_type}`),
          when: when(row.last_opened_at, locale),
          detail: row.detail,
          href: row.href,
        })),
        loading: (!userId || query.isFetching) && rows.length === 0,
        error: query.isError && rows.length === 0,
        remaining: query.isFetchingNextPage ? 0 : remaining,
        scope: effectiveScope,
        hasHere: here.length > 0,
        onScopeChange: (next) => {
          setScope(next)
          if (userId) void client.prefetchInfiniteQuery(historyQuery(userId, next === 'here' ? here : undefined))
        },
        onMore: () => void query.fetchNextPage(),
        onRetry: () => void query.refetch(),
      }}
      everywhere={({ openHistory }) => (
        <EverywhereFooterControls
          labels={{ search: t('liquidFooter.search'), newChat: t('chatFooter.newChat'), recent: t('liquidFooter.recent') }}
          onSearch={() => menu?.openSearch()}
          onNewChat={() => startNewConversation(router)}
          onHistory={openHistory}
        />
      )}
      labels={{
        openHistory: t('liquidFooter.openHistory'),
        close: t('liquidFooter.close'),
        deckHere: t('liquidFooter.deckHere'),
        deckEverywhere: t('liquidFooter.deckEverywhere'),
        historyCard: t('liquidFooter.historyCard'),
        historyTitle: t('liquidFooter.historyTitle'),
        all: t('liquidFooter.all'),
        here: t('liquidFooter.here'),
        more: (remaining) => t('liquidFooter.more', { remaining }),
        failed: t('liquidFooter.failed'),
        retry: t('liquidFooter.retry'),
        empty: t('liquidFooter.empty'),
        resize: t('chatFooter.resize'),
        points: { compact: t('chatFooter.sizeCompact'), half: t('chatFooter.sizeHalf'), full: t('chatFooter.sizeFull') },
      }}
    >
      {children}
    </LiquidFooter>
  )
}
