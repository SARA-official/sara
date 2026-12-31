import { z } from 'zod'
import { openReadCursor, sealReadCursor, readCursorBinding, ReadAdapterRequestError } from '../read-adapters/ReadAdapter'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { preparedObjectMailboxAccessPredicate, resolvePreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'
import { EmailExtractionLimitationBatchSchema } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { AuthenticatedJsonPayloadCipher, type AuthenticatedJsonContext } from '../../security/AuthenticatedJsonPayloadCipher'
import type { EmailExtractionLimitationBatch } from '../semantic-memory/sources/EmailSemanticSourceContracts'

export interface EmailExtractionLimitationIdentity {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly preparedJobId: string
}

function context(identity: EmailExtractionLimitationIdentity): AuthenticatedJsonContext {
  return {
    tenantId: identity.tenantId,
    workspaceKey: identity.workspaceKey,
    recordType: 'prepared_job',
    recordId: identity.preparedJobId,
    field: 'unsupported_statements',
    payloadSchemaVersion: 'email-extraction-limitations.v1',
    purpose: 'prepared-email.extraction-limitations',
  }
}

/** Reuses the canonical authenticated cipher; source text never enters plaintext job metadata. */
export function protectEmailExtractionLimitations(
  identity: EmailExtractionLimitationIdentity,
  statements: readonly string[]
): EmailExtractionLimitationBatch {
  const payload = [...statements]
  const envelope = new AuthenticatedJsonPayloadCipher().encrypt(
    payload, context(identity), Math.max(1, Buffer.byteLength(JSON.stringify(payload), 'utf8'))
  )
  return {
    count: payload.length,
    ciphertext: envelope.ciphertext.toString('base64'),
    nonce: envelope.nonce.toString('base64'),
    tag: envelope.tag.toString('base64'),
    keyVersion: envelope.keyVersion,
  }
}

/** Call only after the existing owner/source access checks; ciphertext is bound to this job. */
export function readEmailExtractionLimitations(
  identity: EmailExtractionLimitationIdentity,
  batch: EmailExtractionLimitationBatch
): readonly string[] {
  const ciphertext = Buffer.from(batch.ciphertext, 'base64')
  const payload = new AuthenticatedJsonPayloadCipher().decrypt({
    ciphertext,
    nonce: Buffer.from(batch.nonce, 'base64'),
    tag: Buffer.from(batch.tag, 'base64'),
    keyVersion: batch.keyVersion,
  }, context(identity), Math.max(1, ciphertext.byteLength))
  if (!Array.isArray(payload) || payload.length !== batch.count ||
      payload.some(value => typeof value !== 'string' || !value.length)) {
    throw new Error('EMAIL_EXTRACTION_LIMITATIONS_INVALID')
  }
  return payload as string[]
}

export interface EmailExtractionLimitationsPage {
  jobs: Array<{
    id: string
    completed_at: string
    source_type: 'email_message' | 'email_thread'
    source_title: string | null
    status: 'available' | 'unavailable'
    statement_count: number | null
    statements: readonly string[]
  }>
  examined_count: number
  next_cursor: string | null
}

/** Inspect a page of the indexed job population, never scan all job JSON to discover limits. */
export async function listEmailExtractionLimitations(
  input: {
    tenantId: string
    userId: string
    variant?: string
    cursor?: string
  },
  db: Kysely<Database> = getDatabase()
): Promise<EmailExtractionLimitationsPage> {
  const claims = {
    scope: { tenantId: input.tenantId, actorId: input.userId },
    adapter: 'knowledge' as const, shape: 'process.email_extraction_limits.v1',
    binding: readCursorBinding({ variant: input.variant ?? null }),
  }
  const position = input.cursor ? openReadCursor({ ...claims, token: input.cursor, field: 'process_cursor' }) : null
  const parsed = input.cursor ? z.object({ created_at: z.string().datetime({ offset: true }), id: z.string().uuid() }).strict().safeParse(position) : null
  if (parsed && !parsed.success) throw new ReadAdapterRequestError('invalid_request', 'Invalid process cursor.')
  const before = parsed?.success ? parsed.data : undefined
  return db.transaction().execute(async transaction => {
    await sql`SET LOCAL statement_timeout = '5s'`.execute(transaction)
    const access = await resolvePreparedObjectMailboxAccess(transaction, { ...input, use: 'reading' })
    const pageSize = 20
    const result = await sql<{
      id: string; workspace_key: string; created_at: Date; updated_at: Date
      object_type: 'email_message' | 'email_thread'; source_title: string | null
      metrics_json: Record<string, unknown>
    }>`
      SELECT job.id, job.created_at, job.updated_at, job.metrics_json,
        ref.workspace_id AS workspace_key, ref.object_type, message.subject AS source_title
      FROM prepared_job job
      JOIN object_ref ref ON ref.tenant_id = job.tenant_id AND ref.id = job.object_ref_id
      LEFT JOIN email_message message ON message.tenant_id = ref.tenant_id
        AND ref.object_type = 'email_message' AND message.id = ref.object_id
      WHERE job.tenant_id = ${input.tenantId}::uuid
        AND job.lane = 'prepared.atomic_unit' AND job.status = 'completed'
        ${input.variant ? sql`AND job.job_version = ${input.variant}` : sql``}
        AND ref.object_type IN ('email_message', 'email_thread')
        AND ref.deleted_at IS NULL AND ref.no_ai_usage IS FALSE
        AND (ref.object_type = 'email_message' AND message.deleted_at IS NULL
          OR ref.object_type = 'email_thread' AND EXISTS (
            SELECT 1 FROM email_thread thread WHERE thread.tenant_id = ref.tenant_id
              AND thread.id = ref.object_id AND thread.deleted_at IS NULL)
            AND NOT EXISTS (
              SELECT 1 FROM email_message member
              WHERE member.tenant_id = ref.tenant_id AND member.thread_id = ref.object_id
                AND (member.deleted_at IS NOT NULL OR NOT EXISTS (
                  SELECT 1 FROM object_ref member_ref
                  WHERE member_ref.tenant_id = member.tenant_id AND member_ref.object_type = 'email_message'
                    AND member_ref.object_id = member.id AND member_ref.deleted_at IS NULL
                    AND member_ref.no_ai_usage IS FALSE
                    AND ${preparedObjectMailboxAccessPredicate({
                      tenantId: 'member_ref.tenant_id', objectType: 'member_ref.object_type', objectId: 'member_ref.object_id',
                      objectRefId: 'member_ref.id', sourceProvider: 'member_ref.source_provider',
                    }, access, ['email_message'])}
                )))
          )
        AND ${preparedObjectMailboxAccessPredicate({
          tenantId: 'ref.tenant_id', objectType: 'ref.object_type', objectId: 'ref.object_id',
          objectRefId: 'ref.id', sourceProvider: 'ref.source_provider',
        }, access, ['email_message', 'email_thread'])}
        ${before ? sql`AND (job.created_at, job.id) < (${before.created_at}::timestamptz, ${before.id}::uuid)` : sql``}
      ORDER BY job.created_at DESC, job.id DESC
      LIMIT ${pageSize + 1}
    `.execute(transaction)
    const rows = result.rows.slice(0, pageSize)
    const jobs: EmailExtractionLimitationsPage['jobs'] = []
    for (const row of rows) {
      if (row.metrics_json.extraction_complete !== false &&
          row.metrics_json.unsupported_statement_count === undefined &&
          row.metrics_json.unsupported_statement_batches === undefined) continue
      const common = { id: row.id, completed_at: row.updated_at.toISOString(),
        source_type: row.object_type, source_title: row.source_title }
      try {
        const raw = row.metrics_json.unsupported_statement_batches
        if (!Array.isArray(raw) || !raw.length) throw new Error('EMAIL_EXTRACTION_LIMITATIONS_INVALID')
        const batches = raw.map(batch => EmailExtractionLimitationBatchSchema.parse(batch))
        const statements = batches.flatMap(batch => readEmailExtractionLimitations({
          tenantId: input.tenantId,
          workspaceKey: row.workspace_key ?? '00000000-0000-0000-0000-000000000000',
          preparedJobId: row.id,
        }, batch))
        if (row.metrics_json.extraction_complete !== false ||
            row.metrics_json.unsupported_statement_count !== statements.length) {
          throw new Error('EMAIL_EXTRACTION_LIMITATIONS_INVALID')
        }
        jobs.push({ ...common, status: 'available', statement_count: statements.length, statements })
      } catch {
        // A malformed or unavailable payload is visible on its job, never reclassified as complete.
        jobs.push({ ...common, status: 'unavailable', statement_count: null, statements: [] })
      }
    }
    const last = rows.at(-1)
    return { jobs, examined_count: rows.length,
      next_cursor: result.rows.length > pageSize && last
        ? sealReadCursor({ ...claims, position: { created_at: last.created_at.toISOString(), id: last.id } }) : null }
  })
}
