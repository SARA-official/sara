import { createHash } from 'node:crypto'
import type { ContactTable } from '../../../config/database'
import { normalizeChannel, type ChannelType } from './normalize'

export interface LegacyChannel {
  id: string
  type: ChannelType
  fieldPath: string
  raw: string
  normalized: string
  label: string | null
  primary: boolean
}
export interface LegacyAddress {
  id: string
  fieldPath: string
  raw: string
  label: string | null
  line1: string | null
  line2: string | null
  locality: string | null
  region: string | null
  postalCode: string | null
  countryCode: string | null
  primary: boolean
}
export interface LegacyField {
  fieldPath: string
  presence: 'value' | 'empty' | 'missing'
  valueRaw: unknown | null
  valueNorm: string | null
}
export interface LegacyExtraction {
  channels: LegacyChannel[]
  addresses: LegacyAddress[]
  fields: LegacyField[]
  review: Array<{ field_path: string; reason: string }>
}

export function stableLegacyId(contactId: string, kind: string, value: string): string {
  const hex = createHash('sha256').update(`${contactId}\0${kind}\0${value}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** The raw text one legacy JSON entry carries (a string, or an object in any known shape). */
export function rawValue(
  value: unknown,
  type: ChannelType | 'address'
): { raw: string; label: string | null; row: Record<string, unknown> | null } | null {
  if (typeof value === 'string') return { raw: value, label: null, row: null }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const candidate =
    type === 'email'
      ? (row.value ?? row.email ?? row.address ?? row.raw)
      : type === 'phone'
        ? (row.value ?? row.phone ?? row.number ?? row.raw ?? row.formatted)
        : type === 'url'
          ? (row.value ?? row.url ?? row.website ?? row.raw)
          : (row.value ??
            row.address ??
            row.formatted ??
            row.raw ??
            (typeof row.line_1 === 'string'
              ? [row.line_1, row.locality, row.postal_code, row.country_code]
                  .filter((part) => typeof part === 'string' && part.trim())
                  .join(', ')
              : undefined))
  return typeof candidate === 'string'
    ? { raw: candidate, label: typeof row.label === 'string' ? row.label : null, row }
    : null
}

/** Extract legacy JSON without equating an absent field with an explicit empty field. */
export function extractLegacyChannels(
  person: Pick<ContactTable, 'id' | 'contacts' | 'metadata'>
): LegacyExtraction {
  const result: LegacyExtraction = { channels: [], addresses: [], fields: [], review: [] }
  const contacts = person.contacts ?? {}
  const seen = new Set<string>()
  const specs: Array<[ChannelType | 'address', string, unknown, boolean]> = [
    ['email', 'contacts.email', contacts.email, Object.hasOwn(contacts, 'email')],
    ['email', 'contacts.emails', contacts.emails, Object.hasOwn(contacts, 'emails')],
    ['phone', 'contacts.phone', contacts.phone, Object.hasOwn(contacts, 'phone')],
    ['phone', 'contacts.phones', contacts.phones, Object.hasOwn(contacts, 'phones')],
    ['phone', 'contacts.mobile', contacts.mobile, Object.hasOwn(contacts, 'mobile')],
    ['url', 'contacts.website', contacts.website, Object.hasOwn(contacts, 'website')],
    ['url', 'contacts.websites', contacts.websites, Object.hasOwn(contacts, 'websites')],
    ['url', 'contacts.urls', contacts.urls, Object.hasOwn(contacts, 'urls')],
    [
      'url',
      'metadata.website',
      person.metadata?.website,
      Object.hasOwn(person.metadata ?? {}, 'website'),
    ],
    ['address', 'contacts.addresses', contacts.addresses, Object.hasOwn(contacts, 'addresses')],
  ]
  for (const [type, key, value, present] of specs) {
    if (!present) {
      result.fields.push({ fieldPath: key, presence: 'missing', valueRaw: null, valueNorm: null })
      continue
    }
    const entries = Array.isArray(value) ? value : [value]
    if (entries.length === 0)
      result.fields.push({ fieldPath: key, presence: 'empty', valueRaw: [], valueNorm: null })
    for (const [index, item] of entries.entries()) {
      const fieldPath = Array.isArray(value) ? `${key}[${index}]` : key
      const parsed = rawValue(item, type)
      const raw = parsed?.raw ?? ''
      const normalized = type === 'address' ? raw.trim() : normalizeChannel(type, raw)
      const presence = normalized ? 'value' : 'empty'
      result.fields.push({
        fieldPath,
        presence,
        valueRaw: item ?? null,
        valueNorm: normalized || null,
      })
      if (!normalized) {
        if (raw.trim()) result.review.push({ field_path: fieldPath, reason: 'invalid_value' })
        continue
      }
      const identity = `${type}:${normalized}`
      if (seen.has(identity)) {
        result.review.push({ field_path: fieldPath, reason: 'duplicate_legacy_value' })
        continue
      }
      seen.add(identity)
      if (type === 'address') {
        const row = parsed?.row
        result.addresses.push({
          id: stableLegacyId(person.id, type, normalized),
          fieldPath,
          raw,
          label: parsed?.label ?? null,
          line1: typeof row?.line_1 === 'string' ? row.line_1 : null,
          line2: typeof row?.line_2 === 'string' ? row.line_2 : null,
          locality: typeof row?.locality === 'string' ? row.locality : null,
          region: typeof row?.region === 'string' ? row.region : null,
          postalCode: typeof row?.postal_code === 'string' ? row.postal_code : null,
          countryCode: typeof row?.country_code === 'string' ? row.country_code : null,
          primary: row?.primary === true || row?.is_primary === true,
        })
      } else {
        result.channels.push({
          id: stableLegacyId(person.id, type, normalized),
          type,
          fieldPath,
          raw,
          normalized,
          label: parsed?.label ?? null,
          primary: key === `contacts.${type}` || (type === 'url' && key === 'contacts.website'),
        })
      }
    }
  }
  return result
}
