import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { MAIL_NOT_ADMITTED } from '../assetTextFailure'
import { emailGateDroppedOrQuarantined, emailRecognizedAsSpam } from '../email-index/EmailIndexSource'
import { mailAdmitted, storedMailAdmission } from '../email-index/EmailVerdict'

export { MAIL_NOT_ADMITTED }

type FileRef = { tenantId: RawBuilder<unknown>; assetId: RawBuilder<unknown> }

const mailModelFloor = sql`statement_timestamp() - interval '7 days'`

function attachedMail({ tenantId, assetId }: FileRef) {
  return sql`FROM public.email_attachment AS file_part
      JOIN public.email_message AS file_mail ON file_mail.tenant_id = file_part.tenant_id AND file_mail.id = file_part.email_message_id
      WHERE file_part.tenant_id = ${tenantId} AND file_part.asset_id = ${assetId}
        AND file_part.deleted_at IS NULL AND file_mail.deleted_at IS NULL`
}

function uploadedInChat({ tenantId, assetId }: FileRef) {
  return sql<boolean>`EXISTS (SELECT 1 FROM public.chat_upload_draft AS file_upload
      WHERE file_upload.tenant_id = ${tenantId} AND file_upload.asset_id = ${assetId})`
}

/** Retire only when every remaining mail is known to be too old. A fresh copy may still get a verdict. */
export function mailFileModelWindowExpired(file: FileRef) {
  return sql<boolean>`(EXISTS (SELECT 1 ${attachedMail(file)}
    HAVING bool_and(COALESCE(file_mail.received_at, file_mail.sent_at) < ${mailModelFloor} IS TRUE))
    AND NOT ${uploadedInChat(file)})`
}

/** Use the mail's arrival, never the date of the file or a later import. Either provenance link identifies
 * mail. One current, admitted mail is enough. An independent chat upload still stands on its own. */
export function mailFileAllowsModel({ tenantId, assetId }: FileRef) {
  return sql<boolean>`((NOT EXISTS (SELECT 1 FROM public.asset_sources AS file_source
      WHERE file_source.asset_id = ${assetId} AND file_source.source_parent_type IN ('email_message', 'email_attachment'))
      AND NOT EXISTS (SELECT 1 FROM public.email_attachment AS attachment
        WHERE attachment.tenant_id = ${tenantId} AND attachment.asset_id = ${assetId}))
    OR EXISTS (SELECT 1 ${attachedMail({ tenantId, assetId })}
        AND COALESCE(file_mail.received_at, file_mail.sent_at) >= ${mailModelFloor}
        AND NOT (${emailRecognizedAsSpam('file_mail')})
        AND NOT (${emailGateDroppedOrQuarantined('file_mail')})
        AND ${mailAdmitted(storedMailAdmission('file_mail'))})
    OR ${uploadedInChat({ tenantId, assetId })})`
}

export async function readMailFileAllowsModel(db: Kysely<Database>, input: { tenantId: string; assetId: string }) {
  const { rows } = await sql<{ allowed: boolean }>`SELECT ${mailFileAllowsModel({
    tenantId: sql`${input.tenantId}::uuid`, assetId: sql`${input.assetId}::uuid`,
  })} AS allowed`.execute(db)
  return rows[0]?.allowed === true
}

export function waitingForMailFileAdmission(jobAlias: string) {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  return sql<boolean>`COALESCE(${job('last_error')} ->> 'reason' LIKE ${MAIL_NOT_ADMITTED + ':%'}
    AND ${job('payload')} ->> 'requested_by_tool' IS NULL AND ${job('payload')} ->> 'requested_by_chat_read' IS NULL, false)`
}

/** A picture of such a mail has its Tesseract text already. Its job waits here until a mail is admitted
 * or somebody asks to read it. Only waiting jobs are checked, so the scan for new work does not get slower. */
export function waitingMailFileStillBlocked(jobAlias: string) {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  return sql<boolean>`(${waitingForMailFileAdmission(jobAlias)}
    AND NOT ${mailFileAllowsModel({ tenantId: job('tenant_id'), assetId: job('asset_id') })})`
}

/** Reading a file on request is not background work: search and reading stay open for every mail. */
export function fileReadRequested(payload: Record<string, unknown>): boolean {
  return typeof payload.requested_by_chat_read === 'string' || typeof payload.requested_by_tool === 'string'
}

/** A request that reuses a job leaves its wish on it, so that a waiting picture is read. A running job takes it
 * too: it may still end up waiting. */
export async function recordFileReadRequest(db: Kysely<Database>, input: { tenantId: string; jobId: string; requestedByTool: unknown }) {
  if (typeof input.requestedByTool !== 'string') return
  await db.updateTable('asset_processing_jobs')
    .set({ payload: sql`coalesce(payload, '{}'::jsonb) || jsonb_build_object('requested_by_tool', ${input.requestedByTool}::text)` })
    .where('tenant_id', '=', input.tenantId).where('id', '=', input.jobId)
    .where('status', 'in', ['pending', 'running', 'failed'])
    .execute()
}
