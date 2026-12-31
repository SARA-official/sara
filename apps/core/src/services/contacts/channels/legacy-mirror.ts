import { rawValue } from './legacy'
import { normalizeChannel, type ChannelType } from './normalize'

/**
 * The contact record's legacy JSON (`person.contacts`, `person.metadata.website`), which every
 * older reader still reads: the list, search, duplicate detection, mail matching, suppression on
 * delete, exports. The channel writer changes the canonical rows first and then brings these two
 * documents in step with them, touching only the values of the type it wrote and leaving every
 * other key (role, organization, department, …) and every entry shape it does not need to change
 * as it was. Pure: the input is never mutated.
 */
export interface LegacyRecord {
  contacts: Record<string, unknown>
  metadata: Record<string, unknown>
}

/** A current canonical channel of one type, as the record should carry it. */
export interface MirrorChannel {
  raw: string
  norm: string
  label: string | null
  primary: boolean
}

/** A current canonical postal address, as the record should carry it. */
export interface MirrorAddress {
  raw: string
  label: string | null
  primary: boolean
  line_1: string | null
  line_2: string | null
  locality: string | null
  region: string | null
  postal_code: string | null
  country_code: string | null
}

/** Where `extractLegacyChannels` reads each type from: the primary scalar, the list, extras. */
const CONTACT_KEYS: Record<ChannelType, { primary: string; list: string; others: string[] }> = {
  email: { primary: 'email', list: 'emails', others: [] },
  phone: { primary: 'phone', list: 'phones', others: ['mobile'] },
  url: { primary: 'website', list: 'websites', others: ['urls'] },
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {}
}

export function legacyRecord(person: { contacts?: unknown; metadata?: unknown }): LegacyRecord {
  return { contacts: plainObject(person.contacts), metadata: plainObject(person.metadata) }
}

function clone(record: LegacyRecord): LegacyRecord {
  return { contacts: { ...record.contacts }, metadata: { ...record.metadata } }
}

function entryNorm(type: ChannelType, entry: unknown): string | null {
  const parsed = rawValue(entry, type)
  return parsed ? normalizeChannel(type, parsed.raw) : null
}

function entryAddress(entry: unknown): string | null {
  const parsed = rawValue(entry, 'address')
  return parsed?.raw.trim() || null
}

/** The legacy locations of one type as [document, key] pairs, primary scalar first. */
function locations(type: ChannelType): Array<['contacts' | 'metadata', string]> {
  const keys = CONTACT_KEYS[type]
  return [
    ['contacts', keys.primary],
    ['contacts', keys.list],
    ...keys.others.map((key) => ['contacts', key] as ['contacts', string]),
    ...(type === 'url' ? [['metadata', 'website'] as ['metadata', string]] : []),
  ]
}

/** Whether the record carries this value anywhere a legacy reader looks. */
export function mirrorCarries(record: LegacyRecord, type: ChannelType, norm: string): boolean {
  return locations(type).some(([document, key]) => {
    const value = record[document][key]
    const entries = Array.isArray(value) ? value : [value]
    return entries.some((entry) => entryNorm(type, entry) === norm)
  })
}

/** The value leaves the record everywhere: a scalar holding it becomes `null`, list entries go. */
function removeValue(record: LegacyRecord, type: ChannelType, norm: string): void {
  for (const [document, key] of locations(type)) {
    if (!Object.hasOwn(record[document], key)) continue
    const value = record[document][key]
    if (Array.isArray(value))
      record[document][key] = value.filter((entry) => entryNorm(type, entry) !== norm)
    else if (entryNorm(type, value) === norm) record[document][key] = null
  }
}

function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return [...value]
  return value === undefined || value === null ? [] : [value]
}

function relabelEntries(
  record: LegacyRecord,
  type: ChannelType,
  norm: string,
  label: string | null
): void {
  for (const [document, key] of locations(type)) {
    const value = record[document][key]
    if (!Array.isArray(value)) continue
    record[document][key] = value.map((entry) => {
      if (entryNorm(type, entry) !== norm) return entry
      if (entry && typeof entry === 'object') return { ...(entry as object), label }
      // A bare string carries no label; it only becomes an entry object when there is one.
      return label === null ? entry : { value: entry, label }
    })
  }
}

/**
 * Brings one channel type of the record in step with its current canonical channels:
 * `removed` values leave it, the primary sits in the primary scalar (a value it displaces there
 * moves to the list while it is still current), every current value is carried somewhere, and
 * `relabel` (a normalized value) gets its canonical label on its list entries.
 */
export function mirrorChannels(
  record: LegacyRecord,
  type: ChannelType,
  change: { current: readonly MirrorChannel[]; removed?: readonly string[]; relabel?: string }
): LegacyRecord {
  const next = clone(record)
  const currentNorms = new Set(change.current.map((item) => item.norm))
  for (const norm of change.removed ?? [])
    if (!currentNorms.has(norm)) removeValue(next, type, norm)
  const scalarKey = CONTACT_KEYS[type].primary
  const primary = change.current.find((item) => item.primary)
  if (primary) {
    const held = next.contacts[scalarKey]
    const holdsPrimary = !Array.isArray(held) && entryNorm(type, held) === primary.norm
    if (!holdsPrimary) {
      removeValue(next, type, primary.norm)
      // Whatever the scalar held is re-added below if it is still a current channel.
      next.contacts[scalarKey] = primary.raw
    }
  } else if (Object.hasOwn(next.contacts, scalarKey)) {
    // No current primary: a scalar still naming a current value would make it look primary.
    const held = next.contacts[scalarKey]
    const heldNorms = listOf(held).map((entry) => entryNorm(type, entry))
    if (heldNorms.some((norm) => norm !== null && currentNorms.has(norm)))
      next.contacts[scalarKey] = null
  }
  const listKey = CONTACT_KEYS[type].list
  for (const item of change.current) {
    if (mirrorCarries(next, type, item.norm)) continue
    next.contacts[listKey] = [
      ...listOf(next.contacts[listKey]),
      { value: item.raw, label: item.label },
    ]
  }
  if (change.relabel) {
    const item = change.current.find((entry) => entry.norm === change.relabel)
    if (item) relabelEntries(next, type, item.norm, item.label)
  }
  return next
}

/**
 * Brings `contacts.addresses` in step with the current canonical postal addresses: `removed`
 * texts leave it, every current address is carried, exactly the canonical primary is flagged
 * primary, and `relabel` (an address text) gets its canonical label.
 */
export function mirrorAddresses(
  record: LegacyRecord,
  change: { current: readonly MirrorAddress[]; removed?: readonly string[]; relabel?: string }
): LegacyRecord {
  const next = clone(record)
  const currentTexts = new Set(change.current.map((item) => item.raw.trim()))
  const removed = new Set(
    (change.removed ?? []).map((text) => text.trim()).filter((text) => !currentTexts.has(text))
  )
  let entries = listOf(next.contacts.addresses).filter((entry) => {
    const text = entryAddress(entry)
    return !(text && removed.has(text))
  })
  for (const item of change.current) {
    if (entries.some((entry) => entryAddress(entry) === item.raw.trim())) continue
    entries.push({
      value: item.raw,
      label: item.label,
      line_1: item.line_1,
      line_2: item.line_2,
      locality: item.locality,
      region: item.region,
      postal_code: item.postal_code,
      country_code: item.country_code,
      primary: item.primary,
    })
  }
  const primary = change.current.find((item) => item.primary)?.raw.trim() ?? null
  const relabel = change.relabel?.trim()
  const relabelTo = relabel
    ? (change.current.find((item) => item.raw.trim() === relabel)?.label ?? null)
    : null
  entries = entries.map((entry) => {
    const text = entryAddress(entry)
    const shouldBePrimary = text !== null && text === primary
    let result = entry
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const row = entry as Record<string, unknown>
      const isPrimary = row.primary === true || row.is_primary === true
      if (isPrimary !== shouldBePrimary) {
        result = {
          ...row,
          primary: shouldBePrimary,
          ...(Object.hasOwn(row, 'is_primary') ? { is_primary: shouldBePrimary } : {}),
        }
      }
    } else if (shouldBePrimary && typeof entry === 'string') {
      result = { value: entry, primary: true }
    }
    if (relabel && text === relabel) {
      if (result && typeof result === 'object') result = { ...(result as object), label: relabelTo }
      else if (relabelTo !== null) result = { value: result, label: relabelTo }
    }
    return result
  })
  if (entries.length || Object.hasOwn(next.contacts, 'addresses')) next.contacts.addresses = entries
  return next
}
