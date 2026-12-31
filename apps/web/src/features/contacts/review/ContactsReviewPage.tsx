'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'
import { getContactsV2Detail } from '@/lib/api/contacts'
import {
  Button,
  SegmentedControl,
  Separator,
  WorkspaceLayout,
  type IconName,
} from '@/design-system'
import { HatCandidateReview } from './HatCandidateReview'
import { ImportReview } from './ImportReview'
import { MergeReview } from './MergeReview'
import { UnmatchedReview } from './UnmatchedReview'
import { REVIEW_TABS, readReviewTab, reviewTabHref, type ReviewTab } from './review-model'
import { useReviewCounts } from './review-queries'
import styles from './review.module.css'

const TAB_ICONS: Record<ReviewTab, IconName> = {
  unmatched: 'status.unmatchedAddress',
  // These candidates come from sent mail; the icon registry has no hat glyph.
  hats: 'entity.email',
  merge: 'action.merge',
  import: 'action.upload',
}

/**
 * `/contacts/review?tab=unmatched|merge|import` (and `/contacts/import`, which opens the import
 * tab). The URL is the tab state: the Contacts rail deep-links here and switching keeps it current.
 */
export function ContactsReviewPage({ initialTab = 'unmatched' }: { initialTab?: ReviewTab }) {
  const t = useTranslations('crm.contactsV2.review2')
  const router = useRouter()
  const searchParams = useSearchParams()
  const tab = readReviewTab(searchParams?.get('tab'), initialTab)
  const counts = useReviewCounts()
  // "Merge with another contact" from a contact's page: that contact is the first pick. Its name
  // comes from Core, never from the URL.
  const withParam = searchParams?.get('with') ?? null
  const withId = withParam && /^[0-9a-f-]{36}$/i.test(withParam) ? withParam : null
  const withContact = useQuery({
    queryKey: ['contacts-review', 'merge-with', withId],
    queryFn: () => getContactsV2Detail(withId!),
    enabled: tab === 'merge' && Boolean(withId),
    retry: false,
  })
  const withDetail = withContact.data?.data
  const preselect =
    withDetail && withDetail.id.toLowerCase() === withId?.toLowerCase()
      ? {
          id: withDetail.id,
          name: withDetail.display_name,
          email:
            withDetail.channels.find((channel) => channel.type === 'email' && channel.primary)
              ?.value ?? null,
        }
      : null

  function select(next: ReviewTab) {
    if (next !== tab) router.replace(reviewTabHref(next), { scroll: false })
  }

  /**
   * The merge badge counts open suggestions: exact from Core's `open_total`. Should that be missing,
   * the open pairs of the first page are a lower bound ("12+"), and with none open there the count
   * is unknown ("?"), each with a label that says so.
   */
  function badge(item: ReviewTab): { text: string; label: string } | null {
    if (item === 'unmatched') {
      const count = counts.unmatched
      return typeof count === 'number' && count > 0
        ? { text: String(count), label: t('tabCount.unmatched', { count }) }
        : null
    }
    if (item === 'hats') {
      // Exact from Core's per-status totals. Unknown (the read failed) is a question mark, not 0.
      const count = counts.hatCandidates
      if (typeof count === 'number')
        return count > 0 ? { text: String(count), label: t('tabCount.hats', { count }) } : null
      return counts.hatCandidatesFailed ? { text: '?', label: t('tabCount.hatsUnknown') } : null
    }
    if (item !== 'merge') return null
    const open = counts.duplicatesOpen
    if (!open) return null
    if (open.relation === 'exact')
      return open.open > 0
        ? {
            text: String(open.open),
            label: t('tabCount.open', { count: open.open }),
          }
        : null
    // Core sends `open_total`, so the count is exact; a lower bound only comes from an older Core
    // without it, and then only a positive count is worth a badge.
    return open.open > 0
      ? {
          text: `${open.open}+`,
          label: t('tabCount.atLeast', { count: open.open, total: open.total }),
        }
      : null
  }

  const header = (
    <div className={styles.bar}>
      <Button asChild variant="ghost" appearance="toolbar" leadingIcon="navigation.back">
        <Link href="/contacts">{t('back')}</Link>
      </Button>
      <span className={styles.barDivider}>
        <Separator orientation="vertical" />
      </span>
      <h1 className={styles.title}>{t('title')}</h1>
    </div>
  )

  return (
    <WorkspaceLayout scrollRegionLabel={t('region')} header={header}>
      <div className={styles.page}>
        <div className={styles.tabs}>
          <SegmentedControl
            semantics="tablist"
            size="compact"
            narrow="scroll"
            label={t('tabsLabel')}
            value={tab}
            onValueChange={(next) => select(next as ReviewTab)}
            options={REVIEW_TABS.map((item) => {
              const count = badge(item)
              return {
                value: item,
                id: `review-tab-${item}`,
                controls: 'review-panel',
                icon: TAB_ICONS[item],
                label: t(`tabs.${item}`),
                ...(count ? { count: count.text, countLabel: count.label } : {}),
              }
            })}
          />
        </div>
        <div id="review-panel" role="tabpanel" aria-labelledby={`review-tab-${tab}`}>
          {tab === 'unmatched' ? (
            <UnmatchedReview />
          ) : tab === 'hats' ? (
            <HatCandidateReview />
          ) : tab === 'merge' ? (
            <MergeReview preselect={preselect} />
          ) : (
            <ImportReview />
          )}
        </div>
      </div>
    </WorkspaceLayout>
  )
}
