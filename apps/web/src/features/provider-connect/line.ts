import type { ProviderConnectResponse } from '@sara/contracts'
import { providerConnectMessages } from './messages'

export type ConnectedParts = { mail: boolean; calendar: boolean; contacts: boolean }

export const connectedParts = (result: ProviderConnectResponse): ConnectedParts => ({
  mail: result.mail.status === 'connected',
  calendar: result.calendar.status === 'connected',
  contacts: result.contacts.status === 'connected',
})

/** The one confirmation line: provider, what is really connected, "Connected". Nothing connected, no line. */
export function connectedLine(locale: string, provider: 'icloud' | 'other', parts: ConnectedParts): string | null {
  const text = providerConnectMessages(locale)
  const names = (['mail', 'calendar', 'contacts'] as const).filter(part => parts[part]).map(part => text[part])
  if (!names.length) return null
  return [provider === 'icloud' ? 'iCloud' : text.otherProvider,
    new Intl.ListFormat(locale, { type: 'conjunction' }).format(names), text.connected].join(' · ')
}
