'use client'

import { useTranslations } from 'next-intl'
import * as React from 'react'

import { Button, MobileDrawer, SearchField } from '@/design-system'

import type { EmailsFolderItem, EmailsFolderKey } from './EmailsFolderColumn'
import { setEmailsPhoneSheet, useEmailsPhoneUi, type EmailsPhoneSheet } from './emails-phone-ui-store'
import { CHIP_ICON, EmailsMailboxCombobox, type EmailsToolbarChip, type EmailsToolbarMailbox, type EmailsToolbarSortOption } from './EmailsToolbar'
import styles from './EmailsPhoneSheets.module.css'

export interface EmailsPhoneSheetsProps {
  searchValue: string
  searchBusy?: boolean
  onSearchChange: (value: string) => void
  /** Result count text, as the toolbar shows it ("50 von 1090" / "6 Mails"). */
  countLong: string
  chips: readonly EmailsToolbarChip[]
  sortOptions: readonly EmailsToolbarSortOption[]
  sortValue: string
  onSortChange: (value: string) => void
  mailbox: EmailsToolbarMailbox
  /** The existing EmailsFilterPopover, rendered inline. */
  filterContent: React.ReactNode
  /** Resets the chips, the popover's filters, the search text and the hide-sorted setting. */
  onReset: () => void
  /** Folders as a simple radio list, the first section of the filter drawer. */
  folders: { items: readonly EmailsFolderItem[]; selected: EmailsFolderKey; onSelect: (key: EmailsFolderKey) => void }
}

export function EmailsPhoneSheets(props: EmailsPhoneSheetsProps) {
  const { sheet } = useEmailsPhoneUi()
  if (sheet === null || typeof document === 'undefined') return null
  return <MailListDrawer key={sheet} kind={sheet} {...props} />
}

function MailListDrawer({ kind, ...props }: EmailsPhoneSheetsProps & { kind: Exclude<EmailsPhoneSheet, null> }) {
  const t = useTranslations('email.phoneSheetV2')
  const tToolbar = useTranslations('email.listV2.toolbar')
  const actions = useTranslations('common.actions')
  const close = React.useCallback(() => setEmailsPhoneSheet(null), [])
  const tFolders = useTranslations('email.foldersV2')
  const notWired = props.chips.filter((chip) => chip.disabled && chip.disabledReason)

  return (
    <MobileDrawer
      open
      title={kind === 'search' ? t('searchTitle') : t('filterTitle')}
      closeLabel={actions('close')}
      initialPoint={kind === 'search' ? 'compact' : 'half'}
      onOpenChange={(open) => { if (!open) close() }}
    >
      <div className={styles.body}>
        {kind === 'search' ? (
          <>
            <SearchField
              autoFocus
              value={props.searchValue}
              onChange={props.onSearchChange}
              placeholder={tToolbar('searchPlaceholder')}
              aria-label={tToolbar('searchLabel')}
              clearLabel={tToolbar('clearSearch')}
              loading={props.searchBusy}
              loadingLabel={tToolbar('searching')}
            />
            <p className={styles.count} aria-live="polite">
              {props.countLong}
            </p>
          </>
        ) : (
          <>
            <div className={styles.section} role="radiogroup" aria-label={tFolders('label')}>
              <h2 className={styles.title}>{tFolders('label')}</h2>
              <div className={styles.sortList}>
                {props.folders.items.map((folder) => (
                  <Button
                    key={folder.key}
                    variant="ghost"
                    size="md"
                    align="start"
                    role="radio"
                    aria-checked={folder.key === props.folders.selected}
                    leadingIcon={folder.icon}
                    trailingIcon={folder.key === props.folders.selected ? 'action.approve' : undefined}
                    disabled={folder.disabled}
                    disabledLook="dimmed"
                    onClick={() => props.folders.onSelect(folder.key)}
                  >
                    {folder.count === null ? folder.label : `${folder.label} (${folder.count})`}
                  </Button>
                ))}
              </div>
              {props.folders.items.some((folder) => folder.disabled) ? (
                <p className={styles.note}>{tFolders('notWiredPhone')}</p>
              ) : null}
            </div>
            <div className={styles.chips} role="group" aria-label={tToolbar('chipsLabel')}>
              {props.chips.map((chip) => (
                <Button
                  key={chip.key}
                  variant="neutral"
                  shape="pill"
                  size="sm"
                  tone={chip.key === 'important' || chip.key === 'urgent' ? 'amber' : undefined}
                  leadingIcon={CHIP_ICON[chip.key]}
                  aria-pressed={chip.active}
                  disabled={chip.disabled}
                  onClick={chip.onToggle}
                >
                  {chip.label}
                  {chip.count !== null ? (
                    <span className={styles.chipCount}>{chip.count}</span>
                  ) : chip.disabled ? (
                    <span className={styles.chipCount}>{tToolbar('noCount')}</span>
                  ) : null}
                </Button>
              ))}
            </div>
            {notWired.map((chip) => (
              <p key={chip.key} className={styles.note}>
                {t('notWiredNote', { name: chip.label })}
              </p>
            ))}
            <div className={styles.section} role="radiogroup" aria-label={tToolbar('sortLabel')}>
              <h2 className={styles.title}>{tToolbar('sort')}</h2>
              <div className={styles.sortList}>
                {props.sortOptions.map((option) => (
                  <Button
                    key={option.value}
                    variant="ghost"
                    size="md"
                    align="start"
                    role="radio"
                    aria-checked={option.value === props.sortValue}
                    trailingIcon={option.value === props.sortValue ? 'action.approve' : undefined}
                    onClick={() => props.onSortChange(option.value)}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            </div>
            <div className={styles.section}>
              <h2 className={styles.title}>{tToolbar('mailbox')}</h2>
              <EmailsMailboxCombobox mailbox={props.mailbox} variant="field" />
            </div>
            {props.filterContent}
            <div className={styles.actions}>
              <Button variant="ghost" size="md" onClick={props.onReset}>
                {t('reset')}
              </Button>
              <Button variant="primary" size="md" onClick={close}>
                {t('done')}
              </Button>
            </div>
          </>
        )}
      </div>
    </MobileDrawer>
  )
}
