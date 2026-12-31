import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getSupabaseServiceClient } from '../lib/auth'
import { getDatabaseTenantContext } from './DatabaseTenantContext'

type Executor = Kysely<any>
interface RawRow {
  tenant_id: string
  email_message_id: string
  raw_json: string | null
  raw_object_key: string | null
  raw_sha256: string | null
  raw_size_bytes: string | number | null
}

function assertTenant(tenantId: string): void {
  // The argument is a selector, never permission to establish a tenant context.
  if (getDatabaseTenantContext()?.tenantId !== tenantId) {
    throw new Error('EMAIL_RAW_TENANT_DENIED')
  }
}

function objectKey(row: Pick<RawRow, 'tenant_id' | 'email_message_id'>): string {
  return `tenant/${row.tenant_id}/mail/${row.email_message_id}/raw.json`
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function inTransaction<T>(db: Executor, work: (tx: Executor) => Promise<T>): Promise<T> {
  return db.isTransaction ? work(db) : db.transaction().execute(work)
}

async function readColdRow(db: Executor, tenantId: string, messageId: string, write: boolean) {
  // Read under the caller's RLS context before using the privileged storage client.
  // Locking also serializes fixed-key uploads against sync, restore and object readers.
  const result = await sql<RawRow>`
    SELECT tenant_id, email_message_id, raw::text AS raw_json,
      raw_object_key, raw_sha256, raw_size_bytes
    FROM public.email_message_raw
    WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
    ${write ? sql`FOR UPDATE` : sql`FOR SHARE`}
  `.execute(db)
  const row = result.rows[0]
  if (row && (row.tenant_id !== tenantId || row.email_message_id !== messageId)) {
    throw new Error('EMAIL_RAW_TENANT_DENIED')
  }
  return row
}

async function downloadVerified(row: RawRow): Promise<Buffer> {
  // Exact identity rejects another tenant, another message and path traversal.
  if (row.raw_object_key !== objectKey(row)) throw new Error('EMAIL_RAW_OBJECT_KEY_INVALID')
  if (!row.raw_sha256 || !/^[0-9a-f]{64}$/.test(row.raw_sha256)
    || row.raw_size_bytes === null || !/^\d+$/.test(String(row.raw_size_bytes))) {
    throw new Error('EMAIL_RAW_OBJECT_METADATA_INVALID')
  }
  const { data, error } = await getSupabaseServiceClient().storage.from('assets').download(row.raw_object_key)
  if (error || !data) throw new Error('EMAIL_RAW_OBJECT_DOWNLOAD_FAILED')
  const bytes = Buffer.from(await data.arrayBuffer())
  if (sha256(bytes) !== row.raw_sha256 || BigInt(bytes.length) !== BigInt(row.raw_size_bytes)) {
    throw new Error('EMAIL_RAW_OBJECT_INTEGRITY_MISMATCH')
  }
  return bytes
}

/** Verify the exact stored JSON text in object storage before the separate release step. */
export async function offloadEmailMessageRaw(db: Executor, tenantId: string, messageId: string): Promise<boolean> {
  assertTenant(tenantId)
  return inTransaction(db, async tx => {
    const row = await readColdRow(tx, tenantId, messageId, true)
    if (!row || row.raw_json === null) return false
    // PostgreSQL text avoids a parse/stringify round trip that could round large JSON numbers.
    const bytes = Buffer.from(row.raw_json, 'utf8')
    const key = objectKey(row)
    const checksum = sha256(bytes)
    if (row.raw_object_key === key && row.raw_sha256 === checksum
      && row.raw_size_bytes !== null && BigInt(row.raw_size_bytes) === BigInt(bytes.length)) {
      try {
        await downloadVerified(row)
        return true
      } catch (error) {
        const reason = error instanceof Error ? error.message : undefined
        const code = reason === 'EMAIL_RAW_OBJECT_DOWNLOAD_FAILED' || reason === 'EMAIL_RAW_OBJECT_INTEGRITY_MISMATCH'
          ? reason
          : 'EMAIL_RAW_PRECHECK_FAILED'
        console.warn('email.raw_precheck_failed', { code })
      }
    }

    const { error } = await getSupabaseServiceClient().storage.from('assets').upload(key, bytes, {
      upsert: true, contentType: 'application/json',
    })
    if (error) throw new Error('EMAIL_RAW_OBJECT_UPLOAD_FAILED')
    await downloadVerified({
      ...row, raw_object_key: key, raw_sha256: checksum, raw_size_bytes: bytes.length,
    })
    await sql`
      UPDATE public.email_message_raw
      SET raw_object_key=${key}, raw_sha256=${checksum}, raw_size_bytes=${bytes.length}
      WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
    `.execute(tx)
    return true
  })
}

/** Release only the exact JSON version verified in object storage while holding the row lock. */
export async function releaseEmailMessageRaw(db: Executor, tenantId: string, messageId: string): Promise<boolean> {
  assertTenant(tenantId)
  return inTransaction(db, async tx => {
    const row = await readColdRow(tx, tenantId, messageId, true)
    if (!row || row.raw_json === null || !row.raw_object_key) return false
    try {
      await downloadVerified(row)
      if (sha256(Buffer.from(row.raw_json, 'utf8')) !== row.raw_sha256) {
        throw new Error('EMAIL_RAW_OBJECT_INTEGRITY_MISMATCH')
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'EMAIL_RAW_OBJECT_INTEGRITY_MISMATCH') {
        console.warn('email.raw_release_sha_mismatch', { tenantId, emailMessageId: messageId })
      }
      throw error
    }
    await sql`
      UPDATE public.email_message_raw SET raw=NULL, raw_offloaded_at=clock_timestamp()
      WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
    `.execute(tx)
    return true
  })
}

/** Resolve the complete reply without ever treating an unavailable object as an empty reply. */
export async function loadEmailMessageRaw(db: Executor, tenantId: string, messageId: string): Promise<any> {
  assertTenant(tenantId)
  return inTransaction(db, async tx => {
    const row = await readColdRow(tx, tenantId, messageId, false)
    if (row?.raw_json !== null && row?.raw_json !== undefined) return JSON.parse(row.raw_json)
    if (row?.raw_object_key !== null && row?.raw_object_key !== undefined) {
      return JSON.parse((await downloadVerified(row)).toString('utf8'))
    }
    const result = await sql<{ raw: unknown }>`
      SELECT raw FROM public.email_message
      WHERE tenant_id=${tenantId}::uuid AND id=${messageId}::uuid
    `.execute(tx)
    return result.rows[0]?.raw ?? null
  })
}

/** Restore the verified bytes to jsonb atomically; keep the object for reversible recovery. */
export async function restoreEmailMessageRaw(db: Executor, tenantId: string, messageId: string): Promise<boolean> {
  assertTenant(tenantId)
  return inTransaction(db, async tx => {
    const row = await readColdRow(tx, tenantId, messageId, true)
    if (!row || row.raw_json !== null || !row.raw_object_key) return false
    const bytes = await downloadVerified(row)
    await sql`
      UPDATE public.email_message_raw
      SET raw=${bytes.toString('utf8')}::jsonb, raw_object_key=NULL, raw_sha256=NULL,
        raw_size_bytes=NULL, raw_offloaded_at=NULL
      WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
    `.execute(tx)
    return true
  })
}

type EmlFailureStatus = 'fetch_failed' | 'upload_failed' | 'verify_failed'

function emlFailureReason(error: unknown): string {
  // Provider messages/bodies may contain tokens or mail. Retain only a known class and HTTP status.
  const value = error as { name?: unknown; status?: unknown; statusCode?: unknown; code?: unknown; response?: { status?: unknown } } | null
  const classes = new Set(['Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError',
    'GraphError', 'GaxiosError', 'StorageError', 'StorageApiError', 'StorageUnknownError'])
  const name = typeof value?.name === 'string' && classes.has(value.name) ? value.name : 'Error'
  const status = [value?.statusCode, value?.status, value?.response?.status, value?.code]
    .map(Number).find(code => Number.isInteger(code) && code >= 100 && code <= 599)
  return status === undefined ? name : `${name}; HTTP ${status}`
}

/** Capture only after the caller commits its new mail; source failures never undo mail sync. */
export async function captureEmailMessageEml(
  db: Executor, tenantId: string, messageId: string, fetchSource: () => Promise<Uint8Array>,
): Promise<void> {
  let status: EmlFailureStatus = 'fetch_failed'
  let authorized = false
  try {
    assertTenant(tenantId)
    // Verify the cold row under RLS before provider access or privileged object storage.
    const visible = await sql<{ tenant_id: string; email_message_id: string }>`
      SELECT tenant_id, email_message_id FROM public.email_message_raw
      WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
    `.execute(db)
    const row = visible.rows[0]
    if (!row || row.tenant_id !== tenantId || row.email_message_id !== messageId) return
    authorized = true
    const bytes = Buffer.from(await fetchSource())
    if (!bytes.length) throw new Error('EMAIL_EML_SOURCE_EMPTY')
    const key = `tenant/${row.tenant_id}/mail/${row.email_message_id}/raw.eml`
    const checksum = sha256(bytes)
    await inTransaction(db, async tx => {
      // Serialize writes to the fixed key and recheck visibility after the provider fetch.
      const locked = await readColdRow(tx, tenantId, messageId, true)
      if (!locked) return
      status = 'upload_failed'
      const bucket = getSupabaseServiceClient().storage.from('assets')
      const uploaded = await bucket.upload(key, bytes, { upsert: true, contentType: 'message/rfc822' })
      if (uploaded.error) throw uploaded.error
      status = 'verify_failed'
      const downloaded = await bucket.download(key)
      if (downloaded.error) throw downloaded.error
      if (!downloaded.data) throw new Error('EMAIL_EML_READ_BACK_MISSING')
      const readBack = Buffer.from(await downloaded.data.arrayBuffer())
      if (sha256(readBack) !== checksum || readBack.length !== bytes.length) {
        throw new Error('EMAIL_EML_SHA_MISMATCH')
      }
      await sql`
        UPDATE public.email_message_raw
        SET eml_object_key=${key}, eml_sha256=${checksum}, eml_size_bytes=${bytes.length},
          eml_status='stored', eml_status_reason=NULL, eml_stored_at=clock_timestamp()
        WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
      `.execute(tx)
    })
  } catch (error) {
    const reason = emlFailureReason(error)
    let statusPersisted = false
    if (authorized) {
      try {
        const updated = await sql`
          UPDATE public.email_message_raw SET eml_status=${status}, eml_status_reason=${reason}
          WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
        `.execute(db)
        statusPersisted = updated.numAffectedRows === 1n
      } catch { /* A database outage must not turn a committed mail into a failed sync. */ }
    }
    console.warn('email.eml_capture_failed', {
      tenantId, emailMessageId: messageId, status, reason, statusPersisted,
    })
  }
}

type HtmlRow = {
  tenant_id: string
  email_message_id: string
  body_html: string | null
  body_html_object_key: string | null
  body_html_sha256: string | null
  body_html_size_bytes: string | number | null
}

async function readHtmlRow(db: Executor, tenantId: string, messageId: string, write: boolean): Promise<HtmlRow | undefined> {
  const result = await sql<HtmlRow>`
    SELECT r.tenant_id, r.email_message_id, m.body_html,
      r.body_html_object_key, r.body_html_sha256, r.body_html_size_bytes
    FROM public.email_message_raw r
    JOIN public.email_message m ON m.id=r.email_message_id AND m.tenant_id=r.tenant_id
    WHERE r.tenant_id=${tenantId}::uuid AND r.email_message_id=${messageId}::uuid
    ${write ? sql`FOR UPDATE OF r, m` : sql`FOR SHARE OF r, m`}
  `.execute(db)
  return result.rows[0]
}

async function downloadHtml(row: HtmlRow): Promise<Buffer> {
  const key = `tenant/${row.tenant_id}/mail/${row.email_message_id}/body.html`
  if (row.body_html_object_key !== key) throw new Error('EMAIL_HTML_OBJECT_KEY_INVALID')
  if (!row.body_html_sha256 || !/^[0-9a-f]{64}$/.test(row.body_html_sha256)
    || row.body_html_size_bytes === null || !/^\d+$/.test(String(row.body_html_size_bytes))) {
    throw new Error('EMAIL_HTML_OBJECT_METADATA_INVALID')
  }
  const { data, error } = await getSupabaseServiceClient().storage.from('assets').download(key)
  if (error || !data) throw new Error('EMAIL_HTML_OBJECT_DOWNLOAD_FAILED')
  const bytes = Buffer.from(await data.arrayBuffer())
  if (sha256(bytes) !== row.body_html_sha256 || BigInt(bytes.length) !== BigInt(row.body_html_size_bytes)) {
    throw new Error('EMAIL_HTML_OBJECT_INTEGRITY_MISMATCH')
  }
  return bytes
}

/** Copy the current HTML to private storage and verify it without removing the database value. */
export async function offloadEmailBodyHtml(db: Executor, tenantId: string, messageId: string): Promise<boolean> {
  assertTenant(tenantId)
  return inTransaction(db, async tx => {
    const row = await readHtmlRow(tx, tenantId, messageId, true)
    if (!row || row.body_html === null) return false
    const bytes = Buffer.from(row.body_html, 'utf8')
    const key = `tenant/${row.tenant_id}/mail/${row.email_message_id}/body.html`
    const checksum = sha256(bytes)
    // Never overwrite an object referenced by an earlier committed version.
    if (row.body_html_object_key && (row.body_html_object_key !== key || row.body_html_sha256 !== checksum)) {
      throw new Error('EMAIL_HTML_OBJECT_VERSION_CONFLICT')
    }
    const { error } = await getSupabaseServiceClient().storage.from('assets').upload(key, bytes, {
      upsert: true, contentType: 'text/html; charset=utf-8',
    })
    if (error) throw new Error('EMAIL_HTML_OBJECT_UPLOAD_FAILED')
    await downloadHtml({ ...row, body_html_object_key: key, body_html_sha256: checksum, body_html_size_bytes: bytes.length })
    await sql`
      UPDATE public.email_message_raw
      SET body_html_object_key=${key}, body_html_sha256=${checksum}, body_html_size_bytes=${bytes.length}
      WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
    `.execute(tx)
    return true
  })
}

/** Populate only missing HTML on authorized message rows; unavailable objects fail visibly. */
export async function hydrateEmailBodyHtml<T extends { id: string; body_html?: string | null }>(
  db: Executor, tenantId: string, rows: T[],
): Promise<void> {
  assertTenant(tenantId)
  await inTransaction(db, async tx => {
    for (const message of rows) {
      if (message.body_html != null) continue
      const row = await readHtmlRow(tx, tenantId, message.id, false)
      if (!row) continue
      if (row.body_html !== null) message.body_html = row.body_html
      else if (row.body_html_object_key !== null) message.body_html = (await downloadHtml(row)).toString('utf8')
    }
  })
}
