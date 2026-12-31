'use client'

import { Button, StatusDot } from '@/design-system'
import type { providerConnectMessages } from '@/features/provider-connect/messages'
import styles from './ProviderConnectionParts.module.css'

export type DavAccount = {
  account_id: string
  label: string
  email: string
  apple: boolean
  connected: boolean
  products?: { calendar: boolean; contacts: boolean }
  sync_status: 'synced' | 'pending' | 'syncing' | 'failed'
  contacts_status?: 'synced' | 'pending' | 'syncing' | 'failed'
  last_synced_at: string | null
}

export type DavPart = 'calendar' | 'contacts'

/** The calendar and contacts that belong to a mailbox, matched by address. */
export function davForMailbox(
  accounts: DavAccount[], mailbox: { email?: string | null; host?: string | null },
  mailboxes: ReadonlyArray<{ email?: string | null }>,
): DavAccount[] {
  const address = mailbox.email?.toLowerCase()
  const own = accounts.filter(account => account.email?.toLowerCase() === address)
  if (own.length || !/(^|\.)mail\.me\.com$/i.test(mailbox.host ?? '')) return own
  // An Apple ID on another domain: its calendar belongs to the iCloud mailbox if no other mailbox claims it.
  const unclaimed = accounts.filter(account => account.apple &&
    !mailboxes.some(item => item.email?.toLowerCase() === account.email?.toLowerCase()))
  return unclaimed.length === 1 ? unclaimed : []
}

export function davProducts(account: DavAccount) {
  return account.products ?? { calendar: true, contacts: false }
}

/** One line each for calendar and contacts: its state and how to take it off. */
export function ProviderConnectionParts({ accounts, text, syncText, disconnectText, onDisconnect, onAdd, addText }: {
  accounts: DavAccount[]
  text: ReturnType<typeof providerConnectMessages>
  syncText: (status: DavAccount['sync_status']) => string
  disconnectText: (part: DavPart) => string
  onDisconnect: (account: DavAccount, part: DavPart) => void
  onAdd?: () => void
  addText: string
}) {
  const parts = (['calendar', 'contacts'] as const).map(part => ({
    part, account: accounts.find(account => davProducts(account)[part]),
  }))
  return (
    <>
      {parts.map(({ part, account }) => {
        const status = account && (part === 'calendar' ? account.sync_status : account.contacts_status)
        return <div key={part} className={styles.part}>
          <span className={styles.state}>
            <span>{text[part]}</span>
            <StatusDot tone={!account ? 'neutral' : !account.connected || status === 'failed' ? 'warning' : 'success'}>
              {!account ? text.skipped : status ? syncText(status) : account.connected ? text.connected : text.unreachable}
            </StatusDot>
          </span>
          {account && <Button size="sm" variant="ghost" onClick={() => onDisconnect(account, part)}>{disconnectText(part)}</Button>}
        </div>
      })}
      {onAdd && parts.some(item => !item.account) &&
        <div className={styles.part}><Button size="sm" variant="secondary" onClick={onAdd}>{addText}</Button></div>}
    </>
  )
}
