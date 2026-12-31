'use client'

import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'
import { ChatScreen, type CompanionDraftMemory, type ComposerDraftRequest } from '@/features/chat/ChatScreen'
import { Button, DrawerHeader, MobileDrawer, type MobileDrawerProps } from '@/design-system'
import { useAuth } from '@/lib/supabase/auth-context'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import { useCurrentChatTenantId } from '@/lib/chat-queries'
import { usePageTitleSegments } from '@/components/layout/usePageTitleSegments'
import { buildCompanionPageContext } from './companion-page-context'
import { requestHandoff } from './companion-handoff'
import styles from './CompanionPanel.module.css'

export type { CompanionDraftMemory }
export type CompanionDraftRequest = ComposerDraftRequest & { userId: string; tenantId: string }

export function CompanionPanel({ onClose, drawer, draft, discussionMemory, onDraftConsumed }: {
  discussionMemory?: CompanionDraftMemory
  drawer?: Pick<MobileDrawerProps, 'initialPoint' | 'onPointChange'>
  onClose: () => void
  draft?: CompanionDraftRequest | null
  onDraftConsumed?: (id: number) => void
}) {
  const t = useTranslations('companion')
  const navigation = useTranslations('navigation')
  const { user } = useAuth()
  const tenant = useCurrentChatTenantId()
  const pathname = usePathname() || '/'
  const searchParams = useSearchParams()
  const { segments } = usePageTitleSegments()
  const companionPage = buildCompanionPageContext(pathname, searchParams,
    (segments[0] ?? '').slice(0, 60), (segments.slice(1).join(' › ') || segments[0] || '').slice(0, 120))
  const query = useQuery({
    queryKey: ['companion', tenant.data, user?.id],
    enabled: Boolean(tenant.data && user?.id),
    queryFn: async ({ signal }) => {
      const response = await fetch(`${getApiBaseUrl()}/api/companion`, {
        headers: await getAuthHeaders(), cache: 'no-store', signal,
      })
      if (!response.ok) throw new Error('COMPANION_UNAVAILABLE')
      return response.json() as Promise<{ thread_id: string }>
    },
    // React Query owns the saved binding and quiet retries; a failed read never replaces it.
    retry: false,
    refetchInterval: query => query.state.error ? 5000 : false,
    refetchOnWindowFocus: true,
  })
  const threadId = query.data?.thread_id
  const scopedDraft = draft && draft.userId === user?.id && draft.tenantId === tenant.data
    ? draft : null
  const header = (
    <DrawerHeader
      title={t('title')}
      closeLabel={t('close')}
      onClose={onClose}
      actions={threadId ? (
        <Button asChild variant="ghost" appearance="link" size="xs">
          <Link href={`/chat?conversation=${encodeURIComponent(threadId)}`} onClick={() => {
            // Otherwise the shell closes the panel once Chat has painted this thread.
            if (pathname === '/chat' && searchParams.get('conversation') === threadId) onClose()
            else requestHandoff(threadId)
          }}>{t('openInChat')}</Link>
        </Button>
      ) : null}
    />
  )
  const conversation = (
    <div className={styles.conversation} data-companion-panel={drawer ? '' : undefined}>
      {threadId ? (
        <ChatScreen
          variant="companion"
          fixedThreadId={threadId}
          companionPage={companionPage}
          discussionMemory={discussionMemory}
          composerDraftRequest={scopedDraft}
          onComposerDraftConsumed={onDraftConsumed}
        />
      ) : null}
    </div>
  )
  if (drawer) {
    return (
      <MobileDrawer
        {...drawer}
        open
        id="sara-companion-panel"
        onOpenChange={(open) => { if (!open) onClose() }}
        title={t('title')}
        resizeLabel={t('grabber')}
        pointLabels={{
          compact: navigation('chatFooter.sizeCompact'),
          half: navigation('chatFooter.sizeHalf'),
          full: navigation('chatFooter.sizeFull'),
        }}
        preserveOnNavigation
        expandOnKeyboard
        header={header}
      >
        {conversation}
      </MobileDrawer>
    )
  }
  return (
    <section className={styles.panel} aria-label={t('title')} data-companion-panel="">
      {header}
      {conversation}
    </section>
  )
}
