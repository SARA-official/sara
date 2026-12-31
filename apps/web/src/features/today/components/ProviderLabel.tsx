'use client'

import { useQuery } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import { GoogleBrandIcon, MicrosoftBrandIcon } from '@/components/integrations/ProviderBrandIcons'
import { SaraIcon } from '@/design-system'
import { getEmailWorkspaceDetail } from '@/lib/api/email-gate-emails'

import type { TodayBriefItem } from '../contract/brief'

import styles from './BriefItem.module.css'

const MAIL_REF = /^email_message:(.+)$/

/** The stored mail an entry came from (its first `email_message:` source ref), if any. */
export function mailIdOf(item: TodayBriefItem): string | null {
  for (const ref of [...(item.source_refs ?? []), ...item.sources.map((source) => source.ref ?? '')]) {
    const match = MAIL_REF.exec(ref)
    if (match) return match[1]
  }
  return null
}

type Kind = 'google' | 'microsoft' | 'imap'

function kindOf(provider: string | null | undefined): Kind | null {
  const value = (provider ?? '').toLowerCase()
  if (value.includes('google') || value.includes('gmail')) return 'google'
  if (value.includes('microsoft') || value.includes('outlook') || value.includes('graph')) return 'microsoft'
  if (value) return 'imap'
  return null
}

/**
 * Where an entry came from, as the provider's logo (the one the integrations settings use). The account
 * kind is only the accessible name and tooltip; there is no label text. The provider comes from the
 * existing mail detail read of the entry's source mail, cached per mail; nothing is drawn until it is known.
 */
export function ProviderLabel({ mailId }: { mailId: string }) {
  const t = useTranslations('today.provider')
  const { data } = useQuery({
    queryKey: ['today-mail-provider', mailId],
    queryFn: () => getEmailWorkspaceDetail(mailId),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  })
  const kind = kindOf(data?.source_provider)
  const label = kind ? t(kind) : ''
  return (
    <span className={styles.provider} title={label || undefined} role={kind ? 'img' : undefined} aria-label={label || undefined}>
      {kind === 'google' ? <GoogleBrandIcon className={styles.providerLogo} /> : null}
      {kind === 'microsoft' ? <MicrosoftBrandIcon className={styles.providerLogo} /> : null}
      {kind === 'imap' ? <SaraIcon name="entity.email" size="sm" decorative /> : null}
    </span>
  )
}
