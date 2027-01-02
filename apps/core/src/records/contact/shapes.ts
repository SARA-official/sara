// The other names and shapes under which contact fields are taken, and which of them are written beside the identity.
import { addressText, entryList, isRow, renamed, textList, type Row } from '../shapes'
import { CONTACT_PROFILE_NAMES } from './fields'

const ADDRESS = { street: 'line_1', city: 'locality', zip: 'postal_code', zip_code: 'postal_code', postcode: 'postal_code', country: 'country_code' }

/** A stored address is named by existing; a new one also carries its whole text. */
function addresses(value: unknown): unknown {
  const entries = entryList(value, undefined, ADDRESS)
  return Array.isArray(entries) ? entries.map(entry => !isRow(entry) || entry.existing !== undefined || entry.value_raw !== undefined ||
    !(entry.line_1 || entry.locality) ? entry : { ...entry, value_raw: addressText(entry) }) : entries
}

export function contactShapes(fields: Row): Row {
  const result = renamed(fields, { website: 'websites', urls: 'websites', address_list: 'postal_addresses', addresses: 'postal_addresses' })
  if (result.emails !== undefined) result.emails = entryList(result.emails, 'address', { value: 'address', email: 'address' })
  if (result.phones !== undefined) result.phones = entryList(result.phones, 'number', { value: 'number', phone: 'number' })
  if (result.websites !== undefined) result.websites = entryList(result.websites, 'url', { value: 'url', website: 'url' })
  if (result.postal_addresses !== undefined) result.postal_addresses = addresses(result.postal_addresses)
  if (isRow(result.tags)) result.tags = Object.fromEntries(Object.entries(result.tags).map(([name, value]) => [name, textList(value)]))
  if (typeof result.business_relationship === 'string') result.business_relationship = result.business_relationship.trim().toLowerCase()
  if (result.is_active === 'true' || result.is_active === 'false') result.is_active = result.is_active === 'true'
  return result
}

/** The fields of a contact as the writer takes them: identity as before, the rest together as profile_change. */
export function splitContactFields(fields: Row): { fields: Row; profile?: Row } {
  const own: Row = {}, profile: Row = {}
  for (const [name, value] of Object.entries(fields)) {
    if (name === 'postal_addresses' && Array.isArray(value)) {
      const added = value.filter(entry => !(isRow(entry) && entry.existing !== undefined))
      const changed = value.filter(entry => isRow(entry) && entry.existing !== undefined)
      if (added.length) own[name] = added
      if (changed.length) profile.address_changes = changed
    } else if (CONTACT_PROFILE_NAMES.includes(name) && value !== undefined) profile[name] = value
    else own[name] = value
  }
  return { fields: own, ...(Object.keys(profile).length ? { profile } : {}) }
}
