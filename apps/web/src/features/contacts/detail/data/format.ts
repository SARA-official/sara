import type { useTranslations } from 'next-intl'
import type { ContactsV2Detail } from '@/lib/api/contacts'

type Translator = ReturnType<typeof useTranslations>
type Channel = ContactsV2Detail['channels'][number]

/** Only http(s) targets become links; anything else is shown as recorded text. */
export function safeHref(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

/** "de" → "German" in the UI language; "unknown", empty or invalid codes are not a language. */
export function languageName(code: string | null | undefined, locale: string): string | null {
  if (!code || code === 'unknown') return null
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}

const GENDER_KEYS = {
  male: 'male',
  female: 'female',
  'non-binary': 'nonBinary',
  other: 'other',
  unknown: 'unknown',
} as const

/** `t` is `crm.contactsV2.detail3.data`. */
export function genderText(value: ContactsV2Detail['gender'], t: Translator): string | null {
  return value ? t(`genderValue.${GENDER_KEYS[value]}`) : null
}

/**
 * Where a channel value was read from, as Core reports it. Unknown source codes are shown as
 * recorded rather than hidden or guessed at. `t` is `crm.contactsV2.detail3.data`.
 */
export function channelSource(source: string, t: Translator): string {
  if (source === 'legacy_contacts_json') return t('channelSource.legacyContacts')
  if (source === 'legacy_metadata') return t('channelSource.legacyMetadata')
  // A canonical row says where it first came from: a contact's own entry, a connected account, or
  // — when no visible observation records it — nothing at all.
  if (source === 'manual') return t('channelSource.manual')
  if (source === 'provider') return t('channelSource.provider')
  if (source === 'contact_channel_link') return t('channelSource.unrecorded')
  return t('channelSource.other', { source })
}

/** Primary, source, verification and ambiguity — `verified: null` means unchecked and says nothing. */
export function channelMarkers(channel: Channel, t: Translator): string[] {
  return [
    channel.primary ? t('primary') : null,
    channelSource(channel.source, t),
    channel.verified === true ? t('verified') : channel.verified === false ? t('unverified') : null,
    channel.ambiguous ? t('ambiguous') : null,
  ].filter((value): value is string => Boolean(value))
}

/** "Email", "Email · Work" — the type, then the label the record carries. */
export function channelLabel(channel: Channel, t: Translator): string {
  const type = t(`channelType.${channel.type}`)
  return channel.label?.trim() ? `${type} · ${channel.label.trim()}` : type
}
