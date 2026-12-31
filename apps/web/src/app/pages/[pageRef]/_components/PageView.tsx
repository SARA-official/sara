'use client'

/**
 * The private page viewer (PPW-602). Loads the page through the authenticated Core transport
 * (`GET /api/artifacts/:ref`, the documented `{ receipt, source_json, instance.title }` read shape —
 * the page spec remains the persisted revision source, never a second store), validates against
 * the controlled `page.v1` mirror and dispatches to one of the four approved template layouts.
 *
 * A non-owner receives the transport's neutral 404 (RLS decides, per the J7 journey) and this
 * component renders the not-found state with the identical copy the route returned; the browser
 * never learns whether the page exists. Reads share the authenticated user/workspace cache and
 * revalidate on mount; live receipts poll. Reload reconstructs durable data (103 §6).
 */

import { useTranslations } from 'next-intl'
import { Skeleton, StateNotice } from '@/design-system'
import { useArtifactRevision } from '@/features/artifacts/data/artifact-revision'
import {
  CustomLayout,
  MeetingFollowupLayout,
  ReportCoverLayout,
  WeeklyReviewLayout,
} from './TemplateLayouts'
import { readPageSpec, type PageTemplateId } from './page-spec'
import styles from './pages.module.css'

const LAYOUT_BY_TEMPLATE: Readonly<Record<PageTemplateId, typeof MeetingFollowupLayout>> = {
  meeting_followup: MeetingFollowupLayout,
  weekly_review: WeeklyReviewLayout,
  report_cover: ReportCoverLayout,
  custom: CustomLayout,
}

function PageNotice({ message }: { message: string }) {
  return (
    <div className={styles.page}>
      <div className={styles.neutral}>
        <StateNotice kind="empty" message={message} />
      </div>
    </div>
  )
}

export function PageView({ pageRef }: { pageRef: string }) {
  const t = useTranslations('chat.artifact.page.view')
  const query = useArtifactRevision(pageRef, { staleTime: 0 })

  // Cached private content must wait for the current read to confirm access again.
  if (query.isPending || query.isFetching) {
    return (
      <div className={styles.page} role="status" aria-label={t('loading')}>
        <Skeleton size="md" className={styles.loadingTitle} />
        <div className={styles.loading}>
          <Skeleton size="xs" />
          <Skeleton size="xs" />
          <Skeleton size="xs" className={styles.loadingShort} />
        </div>
        <Skeleton className={styles.loadingBlock} />
      </div>
    )
  }
  // A thrown parse failure of the documented read shape behaves like any broken durable state:
  // the query settles on error and the reader sees the neutral line, never a half-rendered page.
  if (query.isError || query.data === undefined) {
    return <PageNotice message={t('notFound')} />
  }

  const read = query.data
  const spec = readPageSpec(read.source_json)
  if (spec === null) {
    // The persisted revision is not a controlled page.v1 — refuse to render (ADR10).
    return <PageNotice message={t('unsupported')} />
  }

  const Layout = LAYOUT_BY_TEMPLATE[spec.template]
  return <Layout spec={spec} receipt={read.receipt} />
}
