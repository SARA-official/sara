import type { WelcomeConnection, WelcomeConnections, WelcomeConnectionStatusFacts } from './model'
import { welcomeCore, welcomePayload } from './welcome-saas-chat'

const integrationProviders = ['google', 'microsoft', 'imap', 'icloud'] as const
const noFacts: WelcomeConnectionStatusFacts = {
  account: 'unknown', mailbox: 'unknown', calendar: 'unknown', initialSync: 'unknown',
}
const connectionStates = new Set(['pending', 'connected', 'unknown'])
const syncStates = new Set(['pending', 'syncing', 'synced', 'failed', 'unknown'])

export async function readWelcomeConnections(signal: AbortSignal): Promise<WelcomeConnections> {
  type StoredConnectionKey = WelcomeConnection | 'caldav'
  const stored = await welcomeCore('/api/integrations/status?view=onboarding', signal)
    .then(welcomePayload<{ data: Partial<Record<StoredConnectionKey, WelcomeConnectionStatusFacts>> }>)
    .then(receipt => receipt.data).catch(() => undefined)
  signal.throwIfAborted()
  const facts = (provider: WelcomeConnection): WelcomeConnectionStatusFacts => {
    const row = stored?.[provider] ?? (provider === 'icloud' ? stored?.caldav : undefined)
    return {
      account: row && connectionStates.has(row.account) ? row.account : noFacts.account,
      mailbox: row && connectionStates.has(row.mailbox) ? row.mailbox : noFacts.mailbox,
      calendar: row && connectionStates.has(row.calendar) ? row.calendar : noFacts.calendar,
      initialSync: row && syncStates.has(row.initialSync) ? row.initialSync : noFacts.initialSync,
    }
  }
  const providerStatus = {
    google: facts('google'), microsoft: facts('microsoft'),
    imap: facts('imap'), icloud: facts('icloud'),
  }
  const combined = (kind: 'mailbox' | 'calendar') => {
    const values = integrationProviders.map(provider => providerStatus[provider][kind])
    if (kind === 'calendar' && stored?.caldav) values.push(stored.caldav.calendar)
    return values.includes('connected') ? 'connected' : values.includes('unknown') ? 'unknown' : 'pending'
  }
  return {
    available: integrationProviders,
    providerStatus,
    mailbox: combined('mailbox'),
    calendar: combined('calendar'),
  }
}
