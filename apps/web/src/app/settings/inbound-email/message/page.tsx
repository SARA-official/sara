'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { useTranslations } from 'next-intl'

import { Button, Skeleton } from '@/design-system'
import { InboundEmailHeader } from '@/components/settings/inbound-email/InboundEmailHeader'
import { InboundEmailMessagePanel } from '@/components/settings/inbound-email/InboundEmailMessagePanel'
import { SETTINGS_INBOUND_EMAIL_NAMESPACE } from '@/components/settings/inbound-email/messages'

/**
 * Explanation view for one message (spec §5), addressed as
 * `/settings/inbound-email/message?id=<uuid>`.
 *
 * The id travels in the query string rather than in a `[id]` segment: the canonical navigation
 * guard resolves a dynamic settings segment to a literal pathname that no canonical entry can
 * match, and every other dynamic `/settings/*` page in this app is an alias redirecting outside
 * `/settings` — which would contradict the canonical route this spec fixes.
 *
 * Thin route: it reads the param, keeps the Suspense boundary `useSearchParams` needs, and
 * delegates everything else. A missing or unusable id is the not-found state, not a crash.
 */

function InboundEmailMessageRoute() {
  const searchParams = useSearchParams()
  return <InboundEmailMessagePanel messageId={searchParams.get('id') ?? ''} />
}

export default function InboundEmailMessagePage() {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  return (
    <InboundEmailHeader active="overview">
      <div>
        <Button asChild variant="ghost" size="sm" leadingIcon="navigation.back">
          <Link href="/settings/inbound-email">{t('nav.backToOverview')}</Link>
        </Button>
      </div>
      <Suspense
        fallback={
          <div role="status" aria-label={t('state.loadingMessage')}>
            <Skeleton size="lg" />
          </div>
        }
      >
        <InboundEmailMessageRoute />
      </Suspense>
    </InboundEmailHeader>
  )
}
