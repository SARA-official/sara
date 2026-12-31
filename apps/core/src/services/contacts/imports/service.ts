import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { OperationError } from '../../../utils/errors'
import { auditLogService } from '../../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import { recordChannelObservation } from '../provenance/channel-observation'
import {
  ContactLifecycleService,
  deletedAddressMessage,
  deletedAddressReason,
} from '../lifecycle/service'
import { parseImport, type ImportFormat, type ImportRow } from './parser'
import { recordImportActivity } from './job-activity'

interface JobRow {
  id: string
  tenant_id: string
  actor_id: string
  filename: string
  format: ImportFormat
  content_bytes: Buffer
  status: string
  mapping: Record<string, string>
  preview: PreviewRow[]
  row_errors: Array<{ row: number; message: string }>
  outcomes: Outcome[]
  total_count: number
  completed_count: number
  confirmed_request_id: string | null
}

interface PreviewRow {
  row: number
  original: Record<string, string>
  fields: Record<string, string>
  duplicate_warning: string | null
  /** Why the row will be skipped, when its address belongs to a deleted contact. */
  reason_code?: 'contact_in_trash' | 'address_suppressed'
  /** The row's company is linked to one that exists by that name, or created. */
  company_match?: 'existing' | 'new'
}
interface Outcome {
  row: number
  status: 'succeeded' | 'failed' | 'skipped'
  message?: string
  reason_code?: 'contact_in_trash' | 'address_suppressed'
  contact_id?: string
  company_id?: string
  company_created?: boolean
}

/** Fields a column can be mapped to. `email` and `phone` take several columns, in file order. */
const ALLOWED = new Set([
  'first_name',
  'last_name',
  'title_before',
  'title_after',
  'nickname',
  'email',
  'phone',
  'organization',
  'department',
  'role',
  'linkedin_url',
  'website',
  'notes',
])
const MULTI = new Set(['email', 'phone'])
const aliases: Record<string, string> = {
  firstname: 'first_name',
  first: 'first_name',
  givenname: 'first_name',
  vorname: 'first_name',
  lastname: 'last_name',
  last: 'last_name',
  surname: 'last_name',
  familyname: 'last_name',
  nachname: 'last_name',
  titlebefore: 'title_before',
  nameprefix: 'title_before',
  prefix: 'title_before',
  titleafter: 'title_after',
  namesuffix: 'title_after',
  suffix: 'title_after',
  nickname: 'nickname',
  email: 'email',
  emailaddress: 'email',
  email1value: 'email',
  email2value: 'email',
  email3value: 'email',
  email2address: 'email',
  email3address: 'email',
  phone: 'phone',
  telephone: 'phone',
  mobile: 'phone',
  mobilephone: 'phone',
  businessphone: 'phone',
  homephone: 'phone',
  phone1value: 'phone',
  phone2value: 'phone',
  phone3value: 'phone',
  organization: 'organization',
  organisation: 'organization',
  company: 'organization',
  firma: 'organization',
  organization1name: 'organization',
  department: 'department',
  organization1department: 'department',
  role: 'role',
  jobtitle: 'role',
  position: 'role',
  organization1title: 'role',
  linkedin: 'linkedin_url',
  linkedinurl: 'linkedin_url',
  website: 'website',
  webpage: 'website',
  notes: 'notes',
  note: 'notes',
  notizen: 'notes',
  // A vCard's repeated channels arrive as email_2, phone_3, …
  ...Object.fromEntries(
    Array.from({ length: 8 }, (_, index) => [
      [`email${index + 2}`, 'email'],
      [`phone${index + 2}`, 'phone'],
    ]).flat()
  ),
}
const normalizeColumn = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * How many rows one `confirm` call commits before it hands the job back as `running`. Each row is
 * its own transaction and stays committed, so the caller continues by calling `confirm` again with
 * the same request id; the job's `completed_count` and `total_count` say how far it got.
 */
export const CONFIRM_ROWS_PER_CALL = 500

/** The rows one call still has to commit: everything without an outcome yet, bounded. */
export function pendingRows<Item extends { row: number }>(
  preview: readonly Item[],
  outcomes: readonly { row: number }[],
  limit: number = CONFIRM_ROWS_PER_CALL
): Item[] {
  const done = new Set(outcomes.map((outcome) => outcome.row))
  return preview.filter((item) => !done.has(item.row)).slice(0, Math.max(1, limit))
}

export function defaultMapping(columns: string[]): Record<string, string> {
  const used = new Set<string>()
  return Object.fromEntries(
    columns.flatMap((column) => {
      const field = aliases[normalizeColumn(column)]
      // Single fields take the first matching column; channels take every one.
      if (!field || (used.has(field) && !MULTI.has(field))) return []
      used.add(field)
      return [[column, field]]
    })
  )
}

/** The mapped values of one row: `email`/`phone` hold the first value, `email_2`… the rest. */
export function mapFields(row: ImportRow, mapping: Record<string, string>) {
  const fields: Record<string, string> = {}
  const channels: Record<string, string[]> = { email: [], phone: [] }
  for (const [source, target] of Object.entries(mapping)) {
    if (!ALLOWED.has(target))
      throw new OperationError(
        `Unknown import field: ${target}`,
        'IMPORT_MAPPING_UNKNOWN_FIELD',
        400
      )
    if (!(source in row.values))
      throw new OperationError(
        `Unknown import column: ${source}`,
        'IMPORT_MAPPING_UNKNOWN_COLUMN',
        400
      )
    const value = row.values[source]?.trim() ?? ''
    if (MULTI.has(target)) {
      const normalized = target === 'email' ? value.toLowerCase() : value
      if (normalized && !channels[target]!.includes(normalized)) channels[target]!.push(normalized)
      continue
    }
    if (fields[target] !== undefined)
      throw new OperationError(`Multiple columns map to ${target}`, 'IMPORT_MAPPING_DUPLICATE', 400)
    fields[target] = value
  }
  for (const [target, values] of Object.entries(channels))
    values.forEach((value, index) => {
      fields[index === 0 ? target : `${target}_${index + 1}`] = value
    })
  return fields
}

/** Every value of a channel field, first one first. */
export function channelValues(fields: Record<string, string>, target: 'email' | 'phone'): string[] {
  return Object.keys(fields)
    .filter((key) => key === target || new RegExp(`^${target}_\\d+$`).test(key))
    .sort((a, b) =>
      a === target ? -1 : b === target ? 1 : Number(a.split('_')[1]) - Number(b.split('_')[1])
    )
    .map((key) => fields[key]!)
    .filter(Boolean)
}

/** A company name as it is matched: trimmed and case-insensitive; empty = no company. */
export function companyKey(name: string | undefined): string {
  return name?.trim().toLowerCase() ?? ''
}

/**
 * Channels some contact of the tenant already has, as `email:<value>` / `phone:<value>`: the
 * legacy record's own fields and every current canonical link (additional addresses included).
 */
async function existingChannels(
  executor: Kysely<Database>,
  tenantId: string,
  emails: string[],
  phones: string[]
): Promise<Set<string>> {
  const rows = (
    await sql<{ type: string; value: string }>`
      select 'email' as type, lower(p.contacts->>'email') as value from public.contact p
      where p.tenant_id = ${tenantId}::uuid and lower(p.contacts->>'email') = any(${emails}::text[])
      union
      select 'phone', p.contacts->>'phone' from public.contact p
      where p.tenant_id = ${tenantId}::uuid and p.contacts->>'phone' = any(${phones}::text[])
      union
      select point.type, point.value_norm from public.contact_channel_link link
      join public.contact_point point on point.id = link.contact_point_id
        and point.tenant_id = link.tenant_id
      where link.tenant_id = ${tenantId}::uuid and link.valid_to is null
        and ((point.type = 'email' and point.value_norm = any(${emails}::text[]))
          or (point.type = 'phone' and point.value_norm = any(${phones}::text[])))
    `.execute(executor)
  ).rows
  return new Set(rows.map((row) => `${row.type}:${row.value}`))
}

export function rowError(fields: Record<string, string>): string | null {
  if (!fields.first_name || !fields.last_name) return 'First and last name are required'
  if (!fields.email && !fields.phone) return 'Email or phone is required'
  if (channelValues(fields, 'email').some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))
    return 'Invalid email address'
  if (
    fields.linkedin_url &&
    !/^https?:\/\/([a-z0-9-]+\.)*linkedin\.com\//i.test(fields.linkedin_url)
  )
    return 'Invalid LinkedIn URL'
  return null
}

/**
 * What the company column does, counted by Core: how many companies the confirmed import will
 * create and how many existing ones it will link (distinct names, importable rows only), and what
 * it actually did once the rows are committed.
 */
export function companySummary(job: Pick<JobRow, 'preview' | 'row_errors' | 'outcomes'>): {
  plan_new: number
  plan_existing: number
  created: number
  linked: number
} {
  const failing = new Set(job.row_errors.map((error) => error.row))
  const planned = job.preview.filter((row) => !failing.has(row.row) && !row.duplicate_warning)
  const distinct = (match: 'existing' | 'new') =>
    new Set(
      planned
        .filter((row) => row.company_match === match)
        .map((row) => companyKey(row.fields.organization))
        .filter(Boolean)
    ).size
  return {
    plan_new: distinct('new'),
    plan_existing: distinct('existing'),
    created: job.outcomes.filter((outcome) => outcome.company_created === true).length,
    linked: job.outcomes.filter((outcome) => !!outcome.company_id && !outcome.company_created)
      .length,
  }
}

function dto(job: JobRow) {
  const succeeded = job.outcomes.filter((row) => row.status === 'succeeded').length
  const failed = job.outcomes.filter((row) => row.status === 'failed').length
  const skipped = job.outcomes.filter((row) => row.status === 'skipped').length
  return {
    id: job.id,
    job_id: job.id,
    filename: job.filename,
    columns: parseImport(job.content_bytes, job.format).columns,
    status:
      job.status === 'uploaded' || job.status === 'mapping' || job.status === 'preview'
        ? 'pending'
        : job.status,
    total: job.total_count,
    completed: job.completed_count,
    succeeded,
    failed,
    skipped,
    /** Rows the preview would create: everything without an error and without a warning. */
    importable: job.preview.filter(
      (row) => !row.duplicate_warning && !job.row_errors.some((error) => error.row === row.row)
    ).length,
    companies: companySummary(job),
    row_errors: job.row_errors,
    outcomes: job.outcomes,
    mapping: job.mapping,
    preview: job.preview,
  }
}

export class ContactFileImportService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async row(tenantId: string, actorId: string, id: string): Promise<JobRow> {
    const job = (
      await sql<JobRow>`select * from public.contact_candidate_import_job
      where tenant_id = ${tenantId}::uuid and actor_id = ${actorId}::uuid
        and id = ${id}::uuid`.execute(this.db)
    ).rows[0]
    if (!job) throw new OperationError('Import job not found', 'IMPORT_JOB_NOT_FOUND', 404)
    return job
  }

  async upload(tenantId: string, actorId: string, filename: string, bytes: Buffer) {
    const format: ImportFormat = /\.csv$/i.test(filename)
      ? 'csv'
      : /\.(vcf|vcard)$/i.test(filename)
        ? 'vcard'
        : (() => {
            throw new OperationError('Use a CSV or vCard file', 'IMPORT_FILE_TYPE', 400)
          })()
    const parsed = parseImport(bytes, format)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const initialMapping = defaultMapping(parsed.columns)
    const inserted = (
      await sql<{ id: string }>`insert into public.contact_candidate_import_job
      (id, tenant_id, actor_id, filename, format, content_sha256, content_bytes,
       status, mapping, total_count)
      values (${randomUUID()}::uuid, ${tenantId}::uuid, ${actorId}::uuid, ${filename},
        ${format}, ${digest}, ${bytes}::bytea, 'uploaded',
        ${JSON.stringify(initialMapping)}::jsonb, ${parsed.rows.length})
      on conflict (tenant_id, actor_id, content_sha256) do nothing returning id`.execute(this.db)
    ).rows[0]
    const id =
      inserted?.id ??
      (
        await sql<{ id: string }>`select id from public.contact_candidate_import_job
      where tenant_id = ${tenantId}::uuid and actor_id = ${actorId}::uuid
        and content_sha256 = ${digest}`.execute(this.db)
      ).rows[0]!.id
    return dto(await this.row(tenantId, actorId, id))
  }

  async get(tenantId: string, actorId: string, id: string) {
    return dto(await this.row(tenantId, actorId, id))
  }

  async setMapping(tenantId: string, actorId: string, id: string, mapping: Record<string, string>) {
    const job = await this.row(tenantId, actorId, id)
    if (job.confirmed_request_id)
      throw new OperationError('Import is already confirmed', 'IMPORT_ALREADY_CONFIRMED', 409)
    const columns = parseImport(job.content_bytes, job.format).columns
    for (const [source, target] of Object.entries(mapping)) {
      if (!columns.includes(source))
        throw new OperationError(
          `Unknown import column: ${source}`,
          'IMPORT_MAPPING_UNKNOWN_COLUMN',
          400
        )
      if (!ALLOWED.has(target))
        throw new OperationError(
          `Unknown import field: ${target}`,
          'IMPORT_MAPPING_UNKNOWN_FIELD',
          400
        )
    }
    const single = Object.values(mapping).filter((target) => !MULTI.has(target))
    if (new Set(single).size !== single.length)
      throw new OperationError(
        'Each import field can have only one source column',
        'IMPORT_MAPPING_DUPLICATE',
        400
      )
    await sql`update public.contact_candidate_import_job set mapping = ${JSON.stringify(mapping)}::jsonb,
      preview = '[]'::jsonb, row_errors = '[]'::jsonb, status = 'mapping', updated_at = now()
      where tenant_id = ${tenantId}::uuid and actor_id = ${actorId}::uuid
        and id = ${id}::uuid and confirmed_request_id is null`.execute(this.db)
    return this.get(tenantId, actorId, id)
  }

  async preview(tenantId: string, actorId: string, id: string) {
    const job = await this.row(tenantId, actorId, id)
    if (job.confirmed_request_id)
      throw new OperationError('Import is already confirmed', 'IMPORT_ALREADY_CONFIRMED', 409)
    const parsed = parseImport(job.content_bytes, job.format)
    const mapping = Object.keys(job.mapping).length ? job.mapping : defaultMapping(parsed.columns)
    const errors = [...parsed.errors]
    const seen = new Set<string>()
    const rows: PreviewRow[] = []
    for (const row of parsed.rows) {
      const fields = mapFields(row, mapping)
      const invalid = rowError(fields)
      if (invalid) errors.push({ row: row.row, message: invalid })
      const keys = [
        ...channelValues(fields, 'email').map((value) => `email:${value}`),
        ...channelValues(fields, 'phone').map((value) => `phone:${value}`),
      ]
      const repeated = keys.some((key) => seen.has(key))
      for (const key of keys) seen.add(key)
      rows.push({
        row: row.row,
        original: row.values,
        fields,
        duplicate_warning: repeated ? 'Duplicate in file' : null,
      })
    }
    const emails = [...new Set(rows.flatMap((row) => channelValues(row.fields, 'email')))]
    const phones = [...new Set(rows.flatMap((row) => channelValues(row.fields, 'phone')))]
    if (emails.length || phones.length) {
      const existing = await existingChannels(this.db, tenantId, emails, phones)
      for (const row of rows) {
        if (
          channelValues(row.fields, 'email').some((value) => existing.has(`email:${value}`)) ||
          channelValues(row.fields, 'phone').some((value) => existing.has(`phone:${value}`))
        )
          row.duplicate_warning = 'Existing contact has this channel'
      }
      // An address of a deleted contact is named as such before anything is confirmed.
      const deleted = await new ContactLifecycleService(this.db).deletedAddresses(tenantId, emails)
      for (const row of rows) {
        const entry = channelValues(row.fields, 'email')
          .map((value) => deleted.get(value))
          .find(Boolean)
        if (!entry || row.duplicate_warning === 'Duplicate in file') continue
        row.duplicate_warning = deletedAddressMessage(entry)
        row.reason_code = deletedAddressReason(entry)
      }
    }
    // Which company each row will be linked to: one that exists by that name, or a new one.
    const names = [
      ...new Set(rows.map((row) => companyKey(row.fields.organization)).filter(Boolean)),
    ]
    if (names.length) {
      const known = new Set(
        (
          await sql<{ key: string }>`select lower(btrim(name)) as key from public.company
            where tenant_id = ${tenantId}::uuid and lower(btrim(name)) = any(${names}::text[])`.execute(
            this.db
          )
        ).rows.map((row) => row.key)
      )
      for (const row of rows) {
        const key = companyKey(row.fields.organization)
        if (key) row.company_match = known.has(key) ? 'existing' : 'new'
      }
    }
    await sql`update public.contact_candidate_import_job set
      mapping = ${JSON.stringify(mapping)}::jsonb, preview = ${JSON.stringify(rows)}::jsonb,
      row_errors = ${JSON.stringify(errors)}::jsonb, total_count = ${rows.length},
      status = 'preview', updated_at = now()
      where tenant_id = ${tenantId}::uuid and actor_id = ${actorId}::uuid
        and id = ${id}::uuid and confirmed_request_id is null`.execute(this.db)
    return this.get(tenantId, actorId, id)
  }

  async confirm(
    tenantId: string,
    actorId: string,
    id: string,
    requestId: string,
    actorContext?: RequestActorContext
  ) {
    if (!requestId.trim() || requestId.length > 160)
      throw new OperationError('Invalid request ID', 'BAD_REQUEST', 400)
    const job = await this.row(tenantId, actorId, id)
    if (job.confirmed_request_id && job.confirmed_request_id !== requestId)
      throw new OperationError(
        'Import job already confirmed by another request',
        'IMPORT_ALREADY_CONFIRMED',
        409
      )
    if (!job.confirmed_request_id && job.status !== 'preview')
      throw new OperationError(
        'Preview the import before confirming',
        'IMPORT_PREVIEW_REQUIRED',
        409
      )
    const claimed = (
      await sql<JobRow>`update public.contact_candidate_import_job
      set confirmed_request_id = ${requestId},
      status = 'running', updated_at = now() where tenant_id = ${tenantId}::uuid
        and actor_id = ${actorId}::uuid and id = ${id}::uuid
        and ((confirmed_request_id is null and status = 'preview')
          or (confirmed_request_id = ${requestId} and status = 'running'))
      returning *`.execute(this.db)
    ).rows[0]
    const current = claimed ?? (await this.row(tenantId, actorId, id))
    // The bell learns the import is running, so leaving the page does not lose track of it.
    if (claimed && !job.confirmed_request_id)
      await recordImportActivity({
        tenantId,
        userId: actorId,
        jobId: id,
        filename: current.filename,
        total: current.preview.length,
        phase: 'running',
      })
    if (current.confirmed_request_id !== requestId)
      throw new OperationError(
        'Import job was changed or claimed by another request',
        'IMPORT_JOB_CLAIMED',
        409
      )
    // One call commits at most this many rows and hands the rest back as "running", with the
    // counts the job already keeps. A 5 MB file is tens of thousands of rows; committing all of
    // them inside one request would sit on an open connection for minutes and lose the run to a
    // timeout while the rows were already written. Calling confirm again with the same request id
    // continues exactly where this one stopped -- that is what the outcome list is for.
    for (const item of pendingRows(current.preview, current.outcomes)) {
      const createdCompanies: string[] = []
      await this.db.transaction().execute(async (trx) => {
        const locked = (
          await sql<JobRow>`select * from public.contact_candidate_import_job
          where tenant_id = ${tenantId}::uuid and actor_id = ${actorId}::uuid
            and id = ${id}::uuid for update`.execute(trx)
        ).rows[0]!
        if (locked.confirmed_request_id !== requestId)
          throw new OperationError(
            'Import job belongs to another request',
            'IMPORT_JOB_CLAIMED',
            409
          )
        if (locked.outcomes.some((outcome) => outcome.row === item.row)) return
        let outcome: Outcome
        const invalid = locked.row_errors.find((error) => error.row === item.row)
        if (invalid) outcome = { row: item.row, status: 'failed', message: invalid.message }
        else if (item.duplicate_warning)
          outcome = {
            row: item.row,
            status: 'skipped',
            message: item.duplicate_warning,
            ...(item.reason_code ? { reason_code: item.reason_code } : {}),
          }
        else {
          const fields = item.fields
          const emails = channelValues(fields, 'email')
          const phones = channelValues(fields, 'phone')
          // One lock per channel, in a fixed order, so two imports of the same address serialise.
          for (const key of [
            ...emails.map((value) => `email:${value}`),
            ...phones.map((value) => `phone:${value}`),
          ].sort())
            await sql`select pg_advisory_xact_lock(hashtextextended(${tenantId + ':' + key}, 0))`.execute(
              trx
            )
          // Rechecked at commit: the contact may have been deleted since the preview.
          const deletedByAddress = emails.length
            ? await new ContactLifecycleService(trx).deletedAddresses(tenantId, emails, trx)
            : new Map()
          const deleted = emails.map((value) => deletedByAddress.get(value)).find(Boolean)
          const existing = await existingChannels(trx, tenantId, emails, phones)
          const duplicate =
            emails.some((value) => existing.has(`email:${value}`)) ||
            phones.some((value) => existing.has(`phone:${value}`))
          if (deleted)
            outcome = {
              row: item.row,
              status: 'skipped',
              message: deletedAddressMessage(deleted),
              reason_code: deletedAddressReason(deleted),
            }
          else if (duplicate)
            outcome = {
              row: item.row,
              status: 'skipped',
              message: 'Existing contact has this channel',
            }
          else {
            const text = (value: string | undefined) => value?.trim() || null
            const created = await trx
              .insertInto('contact')
              .values({
                id: randomUUID(),
                tenant_id: tenantId,
                first_name: fields.first_name!,
                last_name: fields.last_name!,
                title_before: text(fields.title_before),
                title_after: text(fields.title_after),
                nickname: text(fields.nickname),
                linkedin_url: text(fields.linkedin_url),
                notes: text(fields.notes),
                formality: 'unknown',
                preferred_language: 'unknown',
                contacts: {
                  email: emails[0] ?? null,
                  ...(emails.length > 1
                    ? { emails: emails.slice(1).map((value) => ({ value, label: null })) }
                    : {}),
                  phone: phones[0] ?? null,
                  ...(phones.length > 1
                    ? { phones: phones.slice(1).map((value) => ({ value, label: null })) }
                    : {}),
                  organization: text(fields.organization),
                  ...(text(fields.role) ? { role: text(fields.role) } : {}),
                  ...(text(fields.department) ? { department: text(fields.department) } : {}),
                  ...(text(fields.website) ? { website: text(fields.website) } : {}),
                },
                metadata: {
                  source: 'file_import',
                  import_job_id: id,
                  import_row: item.row,
                  original: item.original,
                },
                tags: {},
                created_at: new Date(),
                updated_at: new Date(),
              })
              .returningAll()
              .executeTakeFirstOrThrow()
            await auditLogService.logMutation(
              trx as any,
              resolveMutationContext(tenantId, actorContext),
              {
                action: 'create',
                entityType: 'contact',
                entityId: created.id,
                revisions: [
                  {
                    tableName: 'contact',
                    recordPk: created.id,
                    op: 'I',
                    after: created as Record<string, unknown>,
                  },
                ],
              }
            )
            // Which file column a value came from: the mapping and the original are kept.
            const columnOf = (value: string) =>
              Object.entries(item.original).find(
                ([column, raw]) =>
                  current.mapping[column] !== undefined &&
                  (raw.trim() === value || raw.trim().toLowerCase() === value)
              )?.[0] ?? null
            const observe = (
              fieldPath: string,
              value: string,
              channelLinkId: string | null = null
            ) =>
              recordChannelObservation(trx, {
                tenantId,
                contactId: created.id,
                channelLinkId,
                fieldPath,
                sourceType: 'legacy_import',
                sourceRef: `import:${id}:row:${item.row}`,
                sourceVersion: requestId,
                presence: 'value',
                valueRaw: value,
                valueNorm: value,
                authority: 'imported',
                confirmation: 'unknown',
                extractionLocator: columnOf(value),
              })
            for (const [type, values] of [
              ['email', emails],
              ['phone', phones],
            ] as const) {
              for (const [index, value] of values.entries()) {
                await sql`insert into public.contact_point (tenant_id, type, value_norm, value_raw)
                  values (${tenantId}::uuid, ${type}, ${value}, ${value})
                  on conflict (tenant_id, type, value_norm) do nothing`.execute(trx)
                const point = (
                  await sql<{ id: string }>`select id from public.contact_point
                  where tenant_id = ${tenantId}::uuid and type = ${type} and value_norm = ${value}`.execute(
                    trx
                  )
                ).rows[0]!
                const link = (
                  await sql<{ id: string }>`insert into public.contact_channel_link
                  (tenant_id, person_id, contact_point_id, type, value_raw, is_primary)
                  values (${tenantId}::uuid, ${created.id}::uuid, ${point.id}::uuid, ${type}, ${value}, ${index === 0})
                  returning id`.execute(trx)
                ).rows[0]!
                await observe(
                  index === 0 ? `contacts.${type}` : `contacts.${type}s[${index - 1}]`,
                  value,
                  link.id
                )
              }
            }
            for (const [target, fieldPath] of [
              ['first_name', 'first_name'],
              ['last_name', 'last_name'],
              ['title_before', 'title_before'],
              ['title_after', 'title_after'],
              ['nickname', 'nickname'],
              ['linkedin_url', 'linkedin_url'],
              ['notes', 'notes'],
              ['organization', 'contacts.organization'],
              ['role', 'contacts.role'],
              ['department', 'contacts.department'],
              ['website', 'contacts.website'],
            ] as const) {
              const value = text(fields[target])
              if (value) await observe(fieldPath, value)
            }
            // The company column links the contact to the company of that name, created when
            // the tenant has none yet; the preview said which of the two happens.
            let company: { id: string; created: boolean } | null = null
            const organization = text(fields.organization)
            if (organization) {
              const found = (
                await sql<{ id: string }>`select id from public.company
                  where tenant_id = ${tenantId}::uuid and lower(btrim(name)) = ${companyKey(organization)}
                  order by created_at, id limit 1`.execute(trx)
              ).rows[0]
              if (found) company = { id: found.id, created: false }
              else {
                const inserted = await trx
                  .insertInto('company')
                  .values({
                    id: randomUUID(),
                    tenant_id: tenantId,
                    name: organization,
                    website: text(fields.website),
                    industry: null,
                    size: null,
                    contacts: {},
                    metadata: { source: 'file_import', import_job_id: id, import_row: item.row },
                    created_at: new Date(),
                    updated_at: new Date(),
                  })
                  .returningAll()
                  .executeTakeFirstOrThrow()
                await auditLogService.logMutation(
                  trx as any,
                  resolveMutationContext(tenantId, actorContext),
                  {
                    action: 'create',
                    entityType: 'company',
                    entityId: inserted.id,
                    revisions: [
                      {
                        tableName: 'company',
                        recordPk: inserted.id,
                        op: 'I',
                        after: inserted as Record<string, unknown>,
                      },
                    ],
                  }
                )
                company = { id: inserted.id, created: true }
                createdCompanies.push(inserted.id)
              }
              await trx
                .insertInto('contact_company')
                .values({
                  id: randomUUID(),
                  tenant_id: tenantId,
                  contact_id: created.id,
                  company_id: company.id,
                  role_title: text(fields.role),
                  department: text(fields.department),
                  email: null,
                  phone: null,
                  is_primary: true,
                  is_current: true,
                  started_at: null,
                  ended_at: null,
                  created_at: new Date(),
                  updated_at: new Date(),
                })
                .execute()
            }
            outcome = {
              row: item.row,
              status: 'succeeded',
              contact_id: created.id,
              ...(company ? { company_id: company.id, company_created: company.created } : {}),
            }
          }
        }
        const outcomes = [...locked.outcomes, outcome]
        await sql`update public.contact_candidate_import_job set outcomes = ${JSON.stringify(outcomes)}::jsonb,
          completed_count = ${outcomes.length}, updated_at = now()
          where tenant_id = ${tenantId}::uuid and actor_id = ${actorId}::uuid and id = ${id}::uuid`.execute(
          trx
        )
      })
      // A company created by the import becomes known to SARA like one created by hand.
      if (createdCompanies.length) void registerCreatedCompanies(tenantId, createdCompanies)
    }
    const finished = (
      await sql<{ status: string }>`update public.contact_candidate_import_job set
      status = case when exists (select 1 from jsonb_array_elements(outcomes) item
        where item->>'status' <> 'succeeded') then 'partial' else 'complete' end,
      updated_at = now() where tenant_id = ${tenantId}::uuid and actor_id = ${actorId}::uuid
        and id = ${id}::uuid and completed_count = total_count and status = 'running'
      returning status`.execute(this.db)
    ).rows[0]
    const result = await this.get(tenantId, actorId, id)
    // Only the call that ended the job reports its outcome, with Core's counted rows.
    if (finished)
      await recordImportActivity({
        tenantId,
        userId: actorId,
        jobId: id,
        filename: result.filename,
        total: result.total,
        phase: 'finished',
        counts: {
          succeeded: result.succeeded,
          skipped: result.skipped,
          failed: result.failed,
          companies_created: result.companies.created,
        },
      })
    return result
  }
}

export const contactFileImportService = new ContactFileImportService()

async function registerCreatedCompanies(tenantId: string, companyIds: string[]): Promise<void> {
  try {
    const [{ getKnowledgeJobService }, { preparedObjectRegistrationService }] = await Promise.all([
      import('../../KnowledgeJobService'),
      import('../../prepared-metadata'),
    ])
    for (const companyId of companyIds) {
      await getKnowledgeJobService().enqueueEntityRefresh({
        tenantId,
        entityType: 'company',
        entityId: companyId,
        source: 'contact_file_import',
      })
      void preparedObjectRegistrationService.registerCompanyById(tenantId, companyId)
    }
  } catch (error) {
    console.error('[ContactFileImport] Failed to register imported companies', error)
  }
}
