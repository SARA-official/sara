'use client'

import { Avatar, SaraIcon } from '@/design-system'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'

import { usePhoneFooterStyle } from './PhoneFooterStyleProvider'
import styles from './ChatFooterControls.module.css'

export interface ChatFooterControlsLabels {
  /** Search the conversations. */
  search: string
  /** Start a new conversation. */
  newChat: string
  /** The list of recent conversations. */
  history: string
}

export interface ChatFooterControlsProps {
  labels: ChatFooterControlsLabels
  onSearch: () => void
  onNewChat: () => void
  onHistory: () => void
  /** The history drawer is open; the History cell shows it. */
  historyOpen: boolean
  /** Element id of the history drawer, for `aria-controls`. */
  historyControls?: string
  /** The companion sheet is open. */
  saraOpen: boolean
}

/**
 * Cell 1 of the chat footer (`AppFooter`'s `lead`): the always-on SARA companion, identical on every
 * page that uses the pill footer. In the floating footer she is as large as the menu button on the other side.
 */
export function ChatFooterLead({ label, onSara, saraOpen }: { label: string; onSara: () => void; saraOpen: boolean }) {
  const large = usePhoneFooterStyle().style === 'liquid'
  return (
    <button type="button" className={styles.cell} data-large={large || undefined} onClick={onSara} aria-haspopup="dialog" aria-expanded={saraOpen} aria-label={label}>
      <span className={styles.avatar}>
        <Avatar name="SARA" src={SARA_PORTRAIT_SRC ?? undefined} size={large ? 'disc' : 'sm'} decorative />
        <span className={styles.live} aria-hidden="true" />
      </span>
    </button>
  )
}

/**
 * What the chat surface puts into the app's phone footer (`AppFooter`, `pill`): the three cells of the pill,
 * search in the conversations, new conversation (the disc) and the history. SARA is the footer's `lead`
 * (`ChatFooterLead`), the menu button the canonical footer's. Each control here is one cell and one button; what a
 * control does is the shell's business and arrives as a handler.
 */
export function ChatFooterControls({
  labels,
  onSearch,
  onNewChat,
  onHistory,
  historyOpen,
  historyControls,
}: ChatFooterControlsProps) {
  return (
    <>
      <button type="button" className={styles.cell} onClick={onSearch} aria-label={labels.search}>
        <SaraIcon name="action.search" size="toolbar" decorative />
      </button>
      <button type="button" className={styles.cell} onClick={onNewChat} aria-label={labels.newChat}>
        <span className={styles.disc}>
          <SaraIcon name="action.create" size="toolbar" decorative />
        </span>
      </button>
      <button
        type="button"
        className={styles.cell}
        onClick={onHistory}
        aria-haspopup="dialog"
        aria-expanded={historyOpen}
        aria-controls={historyOpen ? historyControls : undefined}
        aria-label={labels.history}
      >
        <SaraIcon name="navigation.list" size="toolbar" decorative />
      </button>
    </>
  )
}
