import { extractLegacyChannels } from '../channels/legacy'

export interface ContactChannelTexts {
  phones: string[]
  websites: string[]
  postal_addresses: string[]
}

/** Every stored phone, website and postal address of one contact, the primary one first and each with its label.
 * The channel writer keeps `contacts` in step with the channel tables, so a reader needs no second query. */
export function contactChannelTexts(contacts: unknown, website?: unknown): ContactChannelTexts {
  const stored = extractLegacyChannels({ id: '', contacts: contacts && typeof contacts === 'object' && !Array.isArray(contacts) ? contacts : {}, metadata: website ? { website } : null } as never)
  const texts = (entries: readonly { raw: string; label: string | null; primary: boolean }[]) =>
    [...entries].sort((a, b) => Number(b.primary) - Number(a.primary)).map(({ raw, label }) => raw.trim() + (label?.trim() ? ` (${label.trim()})` : ''))
  const channels = (type: string) => texts(stored.channels.filter(channel => channel.type === type))
  return { phones: channels('phone'), websites: channels('url'), postal_addresses: texts(stored.addresses) }
}
