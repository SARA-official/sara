import ICAL from 'ical.js'

type Component = InstanceType<typeof ICAL.Component>
type Property = InstanceType<typeof ICAL.Property>

export interface ContactPointValue { value: string; label: string | null; is_primary: boolean }
export interface ContactAddress {
  label: string | null; street: string | null; city: string | null; region: string | null
  postal_code: string | null; country: string | null
}

export interface VCardContact {
  /** Address book groups are lists of people, not people. */
  isGroup: boolean
  displayName: string | null
  givenName: string | null
  familyName: string | null
  orgName: string | null
  jobTitle: string | null
  emails: ContactPointValue[]
  phones: ContactPointValue[]
  addresses: ContactAddress[]
  lastModifiedAt: string | null
  /** The card without embedded media, as kept beside the contact. */
  stored: string
}

/** Fields SARA may set. An absent field stays untouched; null or an empty list removes it. */
export interface ContactFields {
  displayName?: string
  givenName?: string | null
  familyName?: string | null
  orgName?: string | null
  jobTitle?: string | null
  emails?: string[]
  phones?: string[]
}

const parse = (data: string): Component => {
  const card = new ICAL.Component(ICAL.parse(data))
  if (card.name !== 'vcard') throw new Error('VCARD_INVALID')
  return card
}
const text = (value: unknown): string | null => {
  const joined = (Array.isArray(value) ? value.filter(Boolean).join(' ') : typeof value === 'string' ? value : '').trim()
  return joined || null
}
const parts = (property: Property | null): unknown[] => {
  const value: unknown = property?.getFirstValue()
  return Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]
}
const types = (property: Property): string[] =>
  [property.getParameter('type') ?? []].flat().flatMap(value => String(value).split(','))

function label(card: Component, property: Property): string | null {
  // Apple keeps the visible label beside the value, linked by the group name.
  const group = property.getParameter('group')
  const named = group && card.getAllProperties('x-ablabel').find(item => item.getParameter('group') === group)
  if (named) return text(String(named.getFirstValue()).replace(/^_\$!<(.*)>!\$_$/, '$1'))
  return types(property).find(type => !['internet', 'pref', 'voice'].includes(type.toLowerCase()))?.toLowerCase() ?? null
}

function points(card: Component, name: 'email' | 'tel'): ContactPointValue[] {
  const properties = card.getAllProperties(name)
  const preferred = properties.findIndex(item => item.getParameter('pref') !== undefined ||
    types(item).some(type => type.toLowerCase() === 'pref'))
  return properties.map((item, index) => ({
    value: String(item.getFirstValue() ?? '').replace(/^tel:/i, '').trim(),
    label: label(card, item),
    is_primary: index === Math.max(preferred, 0),
  })).filter(point => point.value)
}

export function readVCard(data: string): VCardContact {
  const card = parse(data)
  const [family, given] = parts(card.getFirstProperty('n'))
  const [organization] = parts(card.getFirstProperty('org'))
  const emails = points(card, 'email')
  const givenName = text(given), familyName = text(family), orgName = text(organization)
  const kind = card.getFirstPropertyValue('x-addressbookserver-kind') ?? card.getFirstPropertyValue('kind')
  const revision = card.getFirstPropertyValue('rev')
  const modified = revision ? Date.parse(String(revision)) : NaN
  for (const media of ['photo', 'logo', 'sound']) card.removeAllProperties(media)
  return {
    isGroup: String(kind ?? '').toLowerCase() === 'group',
    displayName: text(card.getFirstPropertyValue('fn')) ??
      text([givenName, familyName].filter(Boolean).join(' ')) ?? orgName ?? emails[0]?.value ?? null,
    givenName, familyName, orgName,
    jobTitle: text(card.getFirstPropertyValue('title')),
    emails, phones: points(card, 'tel'),
    addresses: card.getAllProperties('adr').map(item => {
      const [box, extended, street, city, region, postal, country] = parts(item)
      return { label: label(card, item),
        street: text([box, extended, street].flat()), city: text(city), region: text(region),
        postal_code: text(postal), country: text(country) }
    }),
    lastModifiedAt: Number.isFinite(modified) ? new Date(modified).toISOString() : null,
    stored: card.toString(),
  }
}

function setText(card: Component, name: string, value: string | string[] | null) {
  const property = card.getFirstProperty(name)
  if (value === null) { card.removeAllProperties(name); return }
  if (!property) {
    const created = new ICAL.Property(name, card)
    created.setValue(value as string)
    card.addProperty(created)
  } else property.setValue(value as string)
}

function setPoints(card: Component, name: 'email' | 'tel', values: string[]) {
  const kept = new Set<string>()
  for (const property of [...card.getAllProperties(name)]) {
    const value = String(property.getFirstValue() ?? '').replace(/^tel:/i, '').trim()
    if (values.includes(value) && !kept.has(value)) { kept.add(value); continue }
    const group = property.getParameter('group')
    card.removeProperty(property)
    if (group) for (const item of [...card.getAllProperties('x-ablabel')])
      if (item.getParameter('group') === group) card.removeProperty(item)
  }
  for (const value of values) if (!kept.has(value)) { card.addPropertyWithValue(name, value); kept.add(value) }
}

function apply(card: Component, fields: ContactFields) {
  if (fields.displayName !== undefined) setText(card, 'fn', fields.displayName)
  if (fields.givenName !== undefined || fields.familyName !== undefined) {
    const current = parts(card.getFirstProperty('n'))
    const name = Array.from({ length: 5 }, (_, index) => current[index] ?? '') as string[]
    if (fields.familyName !== undefined) name[0] = fields.familyName ?? ''
    if (fields.givenName !== undefined) name[1] = fields.givenName ?? ''
    setText(card, 'n', name)
  }
  if (fields.orgName !== undefined) {
    const departments = parts(card.getFirstProperty('org')).slice(1) as string[]
    setText(card, 'org', fields.orgName === null ? null : [fields.orgName, ...departments])
  }
  if (fields.jobTitle !== undefined) setText(card, 'title', fields.jobTitle)
  if (fields.emails) setPoints(card, 'email', fields.emails)
  if (fields.phones) setPoints(card, 'tel', fields.phones)
}

export function patchVCard(data: string, changes: ContactFields): string {
  const card = parse(data)
  apply(card, changes)
  return card.toString() + '\r\n'
}

export function buildVCard(fields: ContactFields, uid: string): string {
  const card = parse(['BEGIN:VCARD', 'VERSION:3.0', 'END:VCARD', ''].join('\r\n'))
  card.addPropertyWithValue('uid', uid)
  apply(card, { familyName: null, givenName: null, ...fields, displayName: fields.displayName ??
    ([fields.givenName, fields.familyName].filter(Boolean).join(' ') || fields.orgName || fields.emails?.[0] || '') })
  return card.toString() + '\r\n'
}
