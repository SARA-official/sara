'use client'

import type { ReactNode } from 'react'

import { HeaderIconButton, TopHeader, type TopHeaderCopy } from './TopHeader'
import styles from './TopHeader.module.css'

export interface TopHeaderPreviewProps {
  copy: TopHeaderCopy
  areaLabel: string
  documentTitle: string
  documentMeta: string
  clockText: string
  meetingLabel: string
  activityLabel: string
  activityPortrait: ReactNode
}

export function TopHeaderPreview({
  copy,
  areaLabel,
  documentTitle,
  documentMeta,
  clockText,
  meetingLabel,
  activityLabel,
  activityPortrait,
}: TopHeaderPreviewProps) {
  return (
    <div className={styles.previewFrame}>
      <TopHeader
        copy={copy}
        areaLabel={areaLabel}
        areaHref="/tasks"
        documentTitle={documentTitle}
        documentMeta={documentMeta}
        clockText={clockText}
        meeting={{ label: meetingLabel, onSelect: () => undefined }}
        quiet
        activity={{
          label: activityLabel,
          portrait: activityPortrait,
        }}
        notificationCount={3}
        onToggleSidebar={() => undefined}
        onNewConversation={() => undefined}
        onSearch={() => undefined}
        onToggleQuiet={() => undefined}
        notificationPanel={null}
        notificationsOpen={false}
        onNotificationsOpenChange={() => undefined}
      />
    </div>
  )
}


/** Same button outside TopHeader, proving that new header callers can reuse its exact geometry. */
export function HeaderIconButtonPreview({ label }: { label: string }) {
  return <HeaderIconButton label={label} icon="action.search" onClick={() => undefined} />
}
