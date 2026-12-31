'use client'

import { PhoneFooterAction } from '@/design-system'
import { toggleEmailsPhoneSheet, useEmailsPhoneUi } from '@/components/emails-v2/emails-phone-ui-store'
import { openComposer } from '@/features/communication/compose/composer-host-store'

/** The one "new mail" request: the toolbar button (desktop) and the phone footer cell open the composer with it. */
export function openNewMailComposer(): void {
  openComposer({ id: `new:${Date.now()}`, contactId: null, kind: 'new' })
}

export interface EmailsFooterControlsLabels {
  search: string
  newMail: string
  filter: string
}

export interface EmailsFooterControlsProps {
  labels: EmailsFooterControlsLabels
  /** Called before a drawer opens, so the shell can close what else is open. */
  onBeforeSheet: () => void
}

/**
 * What /emails puts into the app's phone footer (`AppFooter`, `pill`, like the chat's): the
 * pill's three cells, search, new mail (the disc) and filter. SARA is the footer's `lead`
 * (`ChatFooterLead`), the menu button the canonical footer's.
 * Search and Filter open the drawers `EmailsPhoneSheets` renders, through the phone UI store.
 */
export function EmailsFooterControls({ labels, onBeforeSheet }: EmailsFooterControlsProps) {
  const { sheet, activeFilterCount } = useEmailsPhoneUi()
  const open = (which: 'search' | 'filter') => {
    onBeforeSheet()
    toggleEmailsPhoneSheet(which)
  }
  return (
    <>
      <PhoneFooterAction
        icon="action.search"
        label={labels.search}
        onClick={() => open('search')}
        aria-haspopup="dialog"
        aria-expanded={sheet === 'search'}
      />
      <PhoneFooterAction icon="action.create" emphasis="primary" label={labels.newMail} onClick={openNewMailComposer} />
      <PhoneFooterAction
        icon="action.filterList"
        label={labels.filter}
        badge={activeFilterCount}
        onClick={() => open('filter')}
        aria-haspopup="dialog"
        aria-expanded={sheet === 'filter'}
      />
    </>
  )
}
