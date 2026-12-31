import { Readable } from 'node:stream'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { ContactSelectionService } from '../read/selection/snapshot'
import { activeContactPredicate } from '../read/selection/predicate'

interface ExportRow {
  id: string
  title_before: string | null
  first_name: string
  last_name: string
  title_after: string | null
  nickname: string | null
  preferred_language: string | null
  formality: string | null
  linkedin_url: string | null
  contacts: Record<string, unknown> | null
  tags: Record<string, unknown> | null
  company_name: string | null
  role_title: string | null
  label_names: string[] | null
  notes: string | null
  postal_addresses: string[] | null
}

export type ContactExportFormat = 'csv' | 'vcard' | 'json'

/** Every distinct text value of a legacy channel field: a string, an array, or `{value|email|number|raw}`. */
export function channelValues(...values: unknown[]): string[] {
  const out: string[] = []
  const visit = (value: unknown) => {
    if (typeof value === 'string') {
      const text = value.trim()
      if (text && !out.includes(text)) out.push(text)
    } else if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') {
      const item = value as Record<string, unknown>
      visit(item.value ?? item.email ?? item.number ?? item.raw)
    }
  }
  values.forEach(visit)
  return out
}

function tagValues(tags: Record<string, unknown> | null): string[] {
  return channelValues(...Object.values(tags ?? {}))
}

/** One contact as exported: every address, number, company, role, labels and tags it has. */
export function exportRecord(row: ExportRow) {
  const contacts = row.contacts ?? {}
  return {
    id: row.id,
    title_before: row.title_before ?? null,
    first_name: row.first_name,
    last_name: row.last_name,
    title_after: row.title_after ?? null,
    nickname: row.nickname ?? null,
    emails: channelValues(contacts.email, contacts.emails),
    phones: channelValues(contacts.phone, contacts.phones, contacts.mobile),
    company: row.company_name ?? null,
    role: row.role_title ?? (typeof contacts.role === 'string' ? contacts.role : null),
    labels: row.label_names ?? [],
    tags: tagValues(row.tags),
    linkedin: row.linkedin_url ?? null,
    // Every other profile or site the record carries, and every current postal address.
    websites: channelValues(contacts.website, contacts.websites, contacts.urls, contacts.url),
    addresses: [
      ...(row.postal_addresses ?? []),
      ...channelValues(contacts.address, contacts.addresses).filter(
        (value) => !(row.postal_addresses ?? []).includes(value)
      ),
    ],
    notes: row.notes?.trim() || null,
    language:
      row.preferred_language && row.preferred_language !== 'unknown'
        ? row.preferred_language
        : null,
    formality: row.formality && row.formality !== 'unknown' ? row.formality : null,
  }
}

export const CSV_COLUMNS = [
  'id',
  'title_before',
  'first_name',
  'last_name',
  'title_after',
  'nickname',
  'emails',
  'phones',
  'company',
  'role',
  'labels',
  'tags',
  'linkedin',
  'websites',
  'addresses',
  'notes',
  'language',
  'formality',
] as const

export function csvLine(record: ReturnType<typeof exportRecord>): string {
  return (
    CSV_COLUMNS.map((column) => {
      const value = record[column]
      return csvCell(Array.isArray(value) ? value.join('; ') : (value ?? ''))
    }).join(',') + '\r\n'
  )
}

export function vcard(record: ReturnType<typeof exportRecord>): string {
  const full = [record.title_before, record.first_name, record.last_name, record.title_after]
    .filter((part) => part && part.trim())
    .join(' ')
  const categories = [...record.labels, ...record.tags]
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `N:${vcardText(record.last_name)};${vcardText(record.first_name)};;${vcardText(record.title_before ?? '')};${vcardText(record.title_after ?? '')}`,
    `FN:${vcardText(full || record.first_name || record.last_name)}`,
    ...(record.nickname ? [`NICKNAME:${vcardText(record.nickname)}`] : []),
    ...record.emails.map((email) => `EMAIL:${vcardText(email)}`),
    ...record.phones.map((phone) => `TEL:${vcardText(phone)}`),
    ...(record.company ? [`ORG:${vcardText(record.company)}`] : []),
    ...(record.role ? [`TITLE:${vcardText(record.role)}`] : []),
    ...(record.linkedin ? [`URL:${vcardText(record.linkedin)}`] : []),
    ...record.websites.map((url) => `URL:${vcardText(url)}`),
    // One-line addresses: the parts are not kept apart in every source, so they go in the street
    // field of ADR, which is what a reader shows.
    ...record.addresses.map((address) => `ADR:;;${vcardText(address)};;;;`),
    ...(record.notes ? [`NOTE:${vcardText(record.notes)}`] : []),
    ...(categories.length ? [`CATEGORIES:${categories.map(vcardText).join(',')}`] : []),
    'END:VCARD',
    '',
  ].join('\r\n')
}

/** Spreadsheet formula protection applies after trimming controls, before CSV quoting. */
export function csvCell(value: unknown): string {
  const raw = typeof value === 'string' ? value : ''
  const safe = /^[\s\p{Cc}]*[=+@-]/u.test(raw) ? `'${raw}` : raw
  return `"${safe.replace(/"/g, '""')}"`
}

export function vcardText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
}

export class ContactExportService {
  private readonly selection: ContactSelectionService
  constructor(private readonly db: Kysely<Database>) {
    this.selection = new ContactSelectionService(db)
  }

  async stream(request: FastifyRequest, token: string, format: ContactExportFormat) {
    const { scope, snapshot } = await this.selection.resolve(request, token)
    const db = this.db
    async function* pages() {
      if (format === 'csv') yield CSV_COLUMNS.join(',') + '\r\n'
      if (format === 'json') yield '['
      let first = true
      let after: string | null = null
      for (;;) {
        // Keyset over immutable frozen target IDs; current tenant/person existence and the
        // active domain are checked on every page. This excludes removed, trashed and merged-away
        // contacts and never admits newly matched contacts.
        const rows: ExportRow[] = (
          await sql<ExportRow>`select p.id, p.title_before, p.first_name, p.last_name,
            p.title_after, p.nickname, p.preferred_language, p.formality, p.linkedin_url,
            p.contacts, p.tags, p.notes, company.name as company_name, company.role_title,
            labels.names as label_names, addresses.lines as postal_addresses
          from public.contact_selection_target target
          join public.contact p on p.id = target.contact_id and p.tenant_id = target.tenant_id
          left join lateral (
            select c.name, nullif(btrim(cc.role_title), '') as role_title
            from public.contact_company cc
            join public.company c on c.id = cc.company_id and c.tenant_id = cc.tenant_id
            where cc.contact_id = p.id and cc.tenant_id = p.tenant_id and cc.is_current = true
            order by cc.is_primary desc, cc.created_at desc, c.id asc
            limit 1
          ) company on true
          left join lateral (
            select array_agg(l.name order by l.sort_order, l.name_norm, l.id) as names
            from public.contact_label_membership m
            join public.contact_label l on l.tenant_id = m.tenant_id and l.id = m.label_id
            where m.tenant_id = p.tenant_id and m.contact_id = p.id and l.archived_at is null
          ) labels on true
          left join lateral (
            select array_agg(
              coalesce(
                nullif(btrim(a.value_raw), ''),
                nullif(btrim(concat_ws(', ', nullif(btrim(a.line_1), ''), nullif(btrim(a.line_2), ''),
                  nullif(btrim(concat_ws(' ', nullif(btrim(a.postal_code), ''),
                    nullif(btrim(a.locality), ''))), ''),
                  nullif(btrim(a.region), ''), nullif(btrim(a.country_code), ''))), '')
              )
              order by a.is_primary desc, a.created_at, a.id
            ) filter (where coalesce(nullif(btrim(a.value_raw), ''), nullif(btrim(a.line_1), ''),
              nullif(btrim(a.locality), '')) is not null) as lines
            from public.contact_postal_address a
            where a.tenant_id = p.tenant_id and a.person_id = p.id and a.valid_to is null
          ) addresses on true
          where target.tenant_id = ${scope.tenantId}::uuid
            and target.snapshot_id = ${snapshot.id}::uuid
            and ${activeContactPredicate('p')}
            and (${after}::uuid is null or target.contact_id > ${after}::uuid)
          order by target.contact_id limit 500`.execute(db)
        ).rows
        if (!rows.length) break
        for (const row of rows) {
          const record = exportRecord(row)
          if (format === 'csv') yield csvLine(record)
          else if (format === 'vcard') yield vcard(record)
          else {
            yield (first ? '' : ',') + JSON.stringify(record)
            first = false
          }
        }
        after = rows.at(-1)!.id
      }
      if (format === 'json') yield ']'
    }
    return Readable.from(pages())
  }
}
