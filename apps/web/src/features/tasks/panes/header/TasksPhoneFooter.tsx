'use client'

/**
 * The /tasks phone footer (round 3, owner items 11 and the "Neu" correction): the canonical
 * `AppFooter` in its pill layout, like chat and e-mail. SARA leads (`ChatFooterLead`), the grid menu
 * closes it (as on Today), and the pill holds the board's three phone actions:
 * "Ansicht" (layout switch and views sheet) | "Neu" (new task or record, the header's Add task) |
 * "Filter" (filter sheet). The two sheets are rendered by the toolbar; the store says which is open.
 * The project switcher is not here: choosing a project is not part of the board, it stays on top.
 */

import { useTranslations } from 'next-intl'

import { AppFooter } from '@/components/layout/AppFooter'
import { ChatFooterLead } from '@/components/layout/ChatFooterControls'
import { useShellNavigation } from '@/components/layout/ShellNavigationContext'
import { PhoneFooterAction } from '@/design-system'

import { toggleTasksPhoneSheet, useTasksPhoneSheet } from '../toolbar/phone-sheet-store'

export function TasksPhoneFooter({
  onNew,
  newDisabled = false,
  activeFilterCount = 0,
}: {
  onNew: () => void
  newDisabled?: boolean
  activeFilterCount?: number
}) {
  const t = useTranslations('tasks')
  const companion = useTranslations('companion')
  const { openCompanion } = useShellNavigation()
  const sheet = useTasksPhoneSheet()
  return (
    <AppFooter
      label={t('header.footerLabel')}
      lead={<ChatFooterLead label={companion('title')} onSara={openCompanion} saraOpen={false} />}
      pill
      surface="surface"
    >
      <PhoneFooterAction
        aria-expanded={sheet === 'view'}
        aria-haspopup="dialog"
        icon="navigation.views"
        label={t('header.footerView')}
        onClick={() => toggleTasksPhoneSheet('view')}
      />
      <PhoneFooterAction
        disabled={newDisabled}
        emphasis="primary"
        icon="action.create"
        label={t('header.footerNew')}
        onClick={onNew}
      />
      <PhoneFooterAction
        aria-expanded={sheet === 'filter'}
        aria-haspopup="dialog"
        badge={activeFilterCount}
        icon="action.filterList"
        label={t('header.footerFilter')}
        onClick={() => toggleTasksPhoneSheet('filter')}
      />
    </AppFooter>
  )
}
