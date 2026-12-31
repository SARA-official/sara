import type { IconName } from '../../icons/icon-types'

export interface LiquidHistoryItem {
  id: string
  icon: IconName
  title: string
  /** What it is, e.g. "Mail". */
  meta: string
  when: string
  /** A short literal excerpt, shown under the newest entry. */
  detail?: string
  href: string
}

export interface LiquidHistory {
  items: readonly LiquidHistoryItem[]
  loading: boolean
  error: boolean
  /** Stored visits not loaded yet; the button under the list loads the next page. */
  remaining: number
  scope: 'all' | 'here'
  /** The page has a kind of its own in the history, so "here" can be chosen. */
  hasHere: boolean
  onScopeChange: (scope: 'all' | 'here') => void
  onMore: () => void
  onRetry: () => void
}
