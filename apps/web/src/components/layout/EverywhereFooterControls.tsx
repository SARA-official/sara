'use client'

import { PhoneFooterAction } from '@/design-system'

/**
 * Side two of the liquid footer's pill, the same on every page: search everywhere, a new chat (the
 * disc) and where the reader was. Same cells as the chat footer.
 */
export function EverywhereFooterControls({
  labels,
  onSearch,
  onNewChat,
  onHistory,
}: {
  labels: { search: string; newChat: string; recent: string }
  onSearch: () => void
  onNewChat: () => void
  onHistory: () => void
}) {
  return (
    <>
      <PhoneFooterAction icon="action.search" label={labels.search} onClick={onSearch} />
      <PhoneFooterAction icon="action.create" emphasis="primary" label={labels.newChat} onClick={onNewChat} />
      <PhoneFooterAction icon="navigation.history" label={labels.recent} onClick={onHistory} />
    </>
  )
}
