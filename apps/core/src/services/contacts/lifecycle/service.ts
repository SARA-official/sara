import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { auditLogService } from '../../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import { OperationError } from '../../../utils/errors'

type LifecycleRow = {
  id: string
  tenant_id: string
  record_version: number
  deleted_at: Date | null
  deleted_by: string | null
  purge_at: Date | null
  contacts: unknown
}

export type LifecycleResult = {
  id: string
  record_version: number
  deleted_at: Date | null
  deleted_by: string | null
  purge_at: Date | null
}

export function emailFingerprints(tenantId: string, contacts: unknown): string[] {
  if (!contacts || typeof contacts !== 'object') return []
  const data = contacts as Record<string, unknown>
  const candidates = [data.email, ...(Array.isArray(data.emails) ? data.emails : [])]
  const emails = candidates
    .map((item) => {
      if (typeof item === 'string') return item
      if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>
        return entry.email ?? entry.address ?? entry.value
      }
      return null
    })
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return [...new Set(emails)].map((email) =>
    createHash('sha256').update(`${tenantId}:${email}`).digest('hex')
  )
}

function result(row: LifecycleRow): LifecycleResult {
  return {
    id: row.id,
    record_version: row.record_version,
    deleted_at: row.deleted_at,
    deleted_by: row.deleted_by,
    purge_at: row.purge_at,
  }
}

export function mayRestore(dbNow: Date, purgeAt: Date): boolean {
  return dbNow.getTime() < purgeAt.getTime()
}

async function lockedContact(db: Kysely<Database>, tenantId: string, id: string) {
  const rows = await sql<LifecycleRow>`
    SELECT id, tenant_id, record_version, deleted_at, deleted_by, purge_at, contacts
    FROM public.contact WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid
    FOR UPDATE
  `.execute(db)
  return rows.rows[0] ?? null
}

async function decisionTime(db: Kysely<Database>): Promise<Date> {
  const rows = await sql<{ db_now: Date }>`SELECT clock_timestamp() AS db_now`.execute(db)
  return rows.rows[0]!.db_now
}

async function missingOrPurged(db: Kysely<Database>, tenantId: string, id: string): Promise<never> {
  const tombstone = await sql<{ contact_id: string }>`
    SELECT contact_id FROM public.contact_lifecycle_tombstone
    WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${id}::uuid
  `.execute(db)
  if (tombstone.rows.length > 0) {
    throw new OperationError('Contact restore deadline passed', 'RESTORE_EXPIRED', 410)
  }
  throw new OperationError('Contact not found', 'NOT_FOUND', 404)
}

/** An address that belongs to a deleted contact, and where that contact is now. */
export interface DeletedAddress {
  email: string
  contact_id: string
  /** `trash`: still restorable or awaiting purge; `purged`: only the tombstone remains. */
  state: 'trash' | 'purged'
  purge_at: Date | null
}

/**
 * The honest refusal for re-creating a deleted contact from an address. A trashed contact is
 * restored, not duplicated; a purged one is only recreated by a separate, confirmed user intent.
 */
export function deletedAddressError(entry: DeletedAddress): OperationError {
  return new OperationError(
    deletedAddressMessage(entry),
    entry.state === 'trash' ? 'CONTACT_IN_TRASH' : 'ADDRESS_SUPPRESSED',
    409
  )
}

export function deletedAddressMessage(entry: DeletedAddress): string {
  return entry.state === 'trash'
    ? 'This address belongs to a contact in the trash; restore that contact instead'
    : 'This address belonged to a deleted contact; it is not recreated without confirmation'
}

/** The outcome code a batch writer records for an address it skipped. */
export function deletedAddressReason(
  entry: DeletedAddress
): 'contact_in_trash' | 'address_suppressed' {
  return entry.state === 'trash' ? 'contact_in_trash' : 'address_suppressed'
}

export class ContactLifecycleService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /**
   * Which of these addresses belong to a deleted contact. Deletion writes a tenant-bound
   * fingerprint per address; the tombstone outlives purge, so the answer survives it. Every
   * path that can create a contact from an address asks this first.
   */
  async deletedAddresses(
    tenantId: string,
    emails: readonly (string | null | undefined)[],
    executor: Kysely<Database> = this.db
  ): Promise<Map<string, DeletedAddress>> {
    const byFingerprint = new Map<string, string>()
    for (const raw of emails) {
      if (typeof raw !== 'string') continue
      const email = raw.trim().toLowerCase()
      const fingerprint = emailFingerprints(tenantId, { email })[0]
      if (fingerprint) byFingerprint.set(fingerprint, email)
    }
    const found = new Map<string, DeletedAddress>()
    if (!byFingerprint.size) return found
    const rows = await sql<{
      email_fingerprint: string
      contact_id: string
      person_exists: boolean
      deleted_at: Date | null
      purge_at: Date | null
    }>`
      SELECT s.email_fingerprint, s.contact_id, p.id IS NOT NULL AS person_exists,
             p.deleted_at, p.purge_at
      FROM public.contact_lifecycle_suppression s
      LEFT JOIN public.contact p ON p.tenant_id = s.tenant_id AND p.id = s.contact_id
      WHERE s.tenant_id = ${tenantId}::uuid
        AND s.email_fingerprint IN (${sql.join([...byFingerprint.keys()])})
      ORDER BY s.contact_id
    `.execute(executor)
    for (const row of rows.rows) {
      const email = byFingerprint.get(row.email_fingerprint)
      // A restored contact removes its tombstone and fingerprints; a live row here is stale.
      if (!email || (row.person_exists && !row.deleted_at)) continue
      const entry: DeletedAddress = {
        email,
        contact_id: row.contact_id,
        state: row.person_exists ? 'trash' : 'purged',
        purge_at: row.purge_at,
      }
      // A restorable contact is the more useful answer than a purged one for the same address.
      if (!found.has(email) || entry.state === 'trash') found.set(email, entry)
    }
    return found
  }

  /**
   * Where a contact ID leads now: merged-away sources follow their redirect to the surviving
   * contact; a trashed contact stays trashed. Writers attach new evidence only to `active`.
   */
  async resolveContact(
    tenantId: string,
    id: string,
    executor: Kysely<Database> = this.db
  ): Promise<{ state: 'active' | 'trash' | 'missing'; id: string }> {
    let current = id
    // Merge refuses an already merged source, so a chain only grows when a target is merged
    // later; eight hops is far beyond any real chain and still bounded.
    for (let hop = 0; hop < 8; hop += 1) {
      const row = (
        await sql<{ deleted_at: Date | null; target_id: string | null }>`
          SELECT p.deleted_at, r.target_id FROM public.contact p
          LEFT JOIN public.contact_merge_redirect r
            ON r.tenant_id = p.tenant_id AND r.source_id = p.id
          WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${current}::uuid
        `.execute(executor)
      ).rows[0]
      if (!row) return { state: 'missing', id: current }
      if (!row.target_id) return { state: row.deleted_at ? 'trash' : 'active', id: current }
      current = row.target_id
    }
    return { state: 'missing', id: current }
  }

  async isEmailSuppressed(tenantId: string, email: string): Promise<boolean> {
    const fingerprint = emailFingerprints(tenantId, { email })[0]
    if (!fingerprint) return false
    const rows = await sql<{ suppressed: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM public.contact_lifecycle_suppression
        WHERE tenant_id = ${tenantId}::uuid AND email_fingerprint = ${fingerprint}
      ) AS suppressed
    `.execute(this.db)
    return rows.rows[0]!.suppressed
  }

  async trash(tenantId: string, page: number, pageSize: number) {
    const offset = (page - 1) * pageSize
    return this.db.transaction().execute(async (trx) => {
      const dbNow = await decisionTime(trx)
      const rows = await sql<LifecycleRow & { first_name: string; last_name: string }>`
        SELECT id, tenant_id, record_version, deleted_at, deleted_by, purge_at,
               first_name, last_name, contacts
        FROM public.contact
        WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NOT NULL
        ORDER BY deleted_at DESC, id DESC
        LIMIT ${pageSize} OFFSET ${offset}
      `.execute(trx)
      const summary = await sql<{ total: string; revision: string | null }>`
        SELECT count(*)::text AS total, max(updated_at)::text AS revision
        FROM public.contact WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NOT NULL
      `.execute(trx)
      const total = Number(summary.rows[0]!.total)
      return {
        items: rows.rows.map((row) => ({
          id: row.id,
          display_name: [row.first_name, row.last_name].filter(Boolean).join(' ') || 'Contact',
          lifecycle: {
            state: 'trash' as const,
            deleted_at: row.deleted_at!.toISOString(),
            deleted_by: row.deleted_by!,
            purge_at: row.purge_at!.toISOString(),
          },
          record_version: row.record_version,
          can_restore: mayRestore(dbNow, row.purge_at!),
        })),
        total,
        revision: summary.rows[0]!.revision ?? 'empty',
        serverNow: dbNow,
      }
    })
  }

  async softDelete(
    tenantId: string,
    id: string,
    actor: RequestActorContext,
    expectedVersion?: number
  ): Promise<LifecycleResult> {
    return this.db.transaction().execute(async (trx) => {
      const outcome = await trashContactWithin(trx, tenantId, id, actor, expectedVersion)
      if (outcome.kind === 'missing') return missingOrPurged(trx, tenantId, id)
      if (outcome.kind === 'version_conflict')
        throw new OperationError('Contact version changed', 'VERSION_CONFLICT', 409)
      return outcome.row
    })
  }

  async restore(
    tenantId: string,
    id: string,
    actor: RequestActorContext,
    expectedVersion?: number
  ): Promise<LifecycleResult> {
    return this.db.transaction().execute(async (trx) => {
      const outcome = await restoreContactWithin(trx, tenantId, id, actor, expectedVersion)
      if (outcome.kind === 'missing') return missingOrPurged(trx, tenantId, id)
      if (outcome.kind === 'expired')
        throw new OperationError('Restore deadline passed', 'RESTORE_EXPIRED', 410)
      if (outcome.kind === 'version_conflict')
        throw new OperationError('Contact version changed', 'VERSION_CONFLICT', 409)
      return outcome.row
    })
  }
}

/**
 * What one trash or restore did inside the caller's transaction. `unchanged` is an idempotent
 * repeat (already in the trash / already active); `missing` means no person row, which the
 * single-contact routes turn into 404 or 410 and a bulk job records as its outcome.
 */
export type ContactTrashOutcome =
  | { kind: 'applied'; row: LifecycleResult }
  | { kind: 'unchanged'; row: LifecycleResult }
  | { kind: 'missing' }
  | { kind: 'version_conflict' }
/** A restore can also find the deadline passed (`expired`), decided on the database clock. */
export type ContactRestoreOutcome = ContactTrashOutcome | { kind: 'expired' }

/**
 * Moves one contact to the trash inside an open transaction: row lock, database clock, 720 h
 * deadline, tombstone, address suppression and audit, exactly as the single-contact delete. A
 * repeated delete never extends the deadline.
 */
export async function trashContactWithin(
  trx: Kysely<Database>,
  tenantId: string,
  id: string,
  actor: RequestActorContext,
  expectedVersion?: number
): Promise<ContactTrashOutcome> {
  const before = await lockedContact(trx, tenantId, id)
  if (!before) return { kind: 'missing' }
  if (before.deleted_at) return { kind: 'unchanged', row: result(before) }
  if (expectedVersion !== undefined && before.record_version !== expectedVersion)
    return { kind: 'version_conflict' }
  const dbNow = await decisionTime(trx)
  const context = resolveMutationContext(tenantId, actor)
  const rows = await sql<LifecycleRow>`
    UPDATE public.contact
    SET deleted_at = ${dbNow}, deleted_by = ${context.actorId}::uuid,
        purge_at = ${dbNow}::timestamptz + interval '720 hours',
        record_version = record_version + 1, updated_at = ${dbNow}
    WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid
    RETURNING id, tenant_id, record_version, deleted_at, deleted_by, purge_at, contacts
  `.execute(trx)
  const after = rows.rows[0]!
  await sql`
    INSERT INTO public.contact_lifecycle_tombstone
      (tenant_id, contact_id, deleted_at)
    VALUES (${tenantId}::uuid, ${id}::uuid, ${dbNow})
    ON CONFLICT (tenant_id, contact_id) DO NOTHING
  `.execute(trx)
  for (const emailFingerprint of emailFingerprints(tenantId, before.contacts)) {
    await sql`
      INSERT INTO public.contact_lifecycle_suppression
        (tenant_id, contact_id, email_fingerprint)
      VALUES (${tenantId}::uuid, ${id}::uuid, ${emailFingerprint})
      ON CONFLICT (tenant_id, contact_id, email_fingerprint) DO NOTHING
    `.execute(trx)
  }
  await auditLogService.logMutation(trx, context, {
    action: 'delete',
    entityType: 'contact',
    entityId: id,
    revisions: [
      {
        tableName: 'person',
        recordPk: id,
        op: 'U',
        before: before as unknown as Record<string, unknown>,
        after: after as unknown as Record<string, unknown>,
      },
    ],
  })
  return { kind: 'applied', row: result(after) }
}

/**
 * Restores one trashed contact inside an open transaction, decided on the database clock against
 * the stored deadline; the browser's clock is never consulted.
 */
export async function restoreContactWithin(
  trx: Kysely<Database>,
  tenantId: string,
  id: string,
  actor: RequestActorContext,
  expectedVersion?: number
): Promise<ContactRestoreOutcome> {
  const before = await lockedContact(trx, tenantId, id)
  if (!before) return { kind: 'missing' }
  const dbNow = await decisionTime(trx)
  if (!before.deleted_at) return { kind: 'unchanged', row: result(before) }
  if (!before.purge_at || !mayRestore(dbNow, before.purge_at)) return { kind: 'expired' }
  if (expectedVersion !== undefined && before.record_version !== expectedVersion)
    return { kind: 'version_conflict' }
  const rows = await sql<LifecycleRow>`
    UPDATE public.contact
    SET deleted_at = NULL, deleted_by = NULL, purge_at = NULL,
        purge_claim_owner = NULL, purge_claim_until = NULL,
        purge_retry_at = NULL, purge_last_error = NULL,
        record_version = record_version + 1, updated_at = ${dbNow}
    WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid
    RETURNING id, tenant_id, record_version, deleted_at, deleted_by, purge_at, contacts
  `.execute(trx)
  const after = rows.rows[0]!
  await sql`DELETE FROM public.contact_lifecycle_tombstone
    WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${id}::uuid`.execute(trx)
  await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
    action: 'update',
    entityType: 'contact',
    entityId: id,
    revisions: [
      {
        tableName: 'person',
        recordPk: id,
        op: 'U',
        before: before as unknown as Record<string, unknown>,
        after: after as unknown as Record<string, unknown>,
      },
    ],
  })
  return { kind: 'applied', row: result(after) }
}
