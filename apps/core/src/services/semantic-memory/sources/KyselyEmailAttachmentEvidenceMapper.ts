import { SemanticSourceDataError } from '../admission/SemanticSourceFailure'
import type { Kysely } from 'kysely'

import type { Database } from '../../../config/database'

export async function readContainerIds(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  sourceAccountId: string
) {
  const rows = await db
    .selectFrom('email_message_container as link')
    .innerJoin('external_container as container', 'container.id', 'link.external_container_id')
    .select('container.id')
    .where('container.tenant_id', '=', tenantId)
    .where('container.source_account_id', '=', sourceAccountId)
    .where('container.product', '=', 'mail')
    .where('container.deleted_at', 'is', null)
    .where('link.email_message_id', '=', messageId)
    .distinct()
    .orderBy('container.id', 'asc')
    .execute()
  return rows.map((row) => row.id)
}

export async function readEvidenceLocators(
  db: Kysely<Database>,
  tenantId: string,
  assetId: string,
  assetVersionId: string
) {
  const rows = await db
    .selectFrom('asset_text_segment')
    .select([
      'id',
      'segment_index',
      'segment_kind',
      'char_start',
      'char_end',
      'page_number',
      'sheet_name',
      'row_start',
      'row_end',
      'content_hash',
      'metadata_json',
    ])
    .where('tenant_id', '=', tenantId)
    .where('asset_id', '=', assetId)
    .where('asset_version_id', '=', assetVersionId)
    .orderBy('segment_index', 'asc')
    .limit(501)
    .execute()
  if (rows.length > 500) {
    return { state: 'incomplete' as const, reason: 'evidence_segment_limit_exceeded' as const }
  }
  if (rows.length === 0) {
    return { state: 'incomplete' as const, reason: 'evidence_segments_missing' as const }
  }
  return {
    state: 'complete' as const,
    locators: rows.map((row) => mapEmailAttachmentEvidenceLocator(row, tenantId, assetVersionId)),
  }
}

export function mapEmailAttachmentEvidenceLocator(
  row: {
    id: string
    segment_index: number
    segment_kind: string
    char_start: number | string | bigint
    char_end: number | string | bigint
    page_number: number | null
    sheet_name: string | null
    row_start: number | null
    row_end: number | null
    content_hash: string
    metadata_json: Record<string, unknown>
  },
  tenantId: string,
  assetVersionId: string
) {
  const textHash = row.content_hash.toLowerCase()
  if (
    row.row_start !== null ||
    row.row_end !== null ||
    row.sheet_name !== null ||
    row.segment_kind.toLowerCase().includes('table')
  ) {
    return {
      kind: 'table' as const,
      tenantId,
      assetVersionId,
      tableObjectId: row.id,
      rowKey: `${row.row_start ?? row.segment_index}:${row.row_end ?? row.row_start ?? row.segment_index}`,
      columnKey:
        metadataString(row.metadata_json, 'column_key') ?? row.sheet_name ?? row.segment_kind,
      textHash,
    }
  }
  if (row.page_number !== null) {
    const region = metadataRegion(row.metadata_json)
    return {
      kind: 'page' as const,
      tenantId,
      assetVersionId,
      pageObjectId: row.id,
      pageNumber: row.page_number,
      textHash,
      ...(region ? { region } : {}),
    }
  }
  return {
    kind: 'text_segment' as const,
    tenantId,
    assetVersionId,
    segmentObjectId: row.id,
    segmentIndex: row.segment_index,
    charStart: safeSegmentOffset(row.char_start),
    charEnd: safeSegmentOffset(row.char_end),
    textHash,
  }
}

/** pg returns int8 offsets as strings. Never round an evidence boundary to fit Number. */
function safeSegmentOffset(value: number | string | bigint): number {
  if (!['number', 'string', 'bigint'].includes(typeof value) ||
      (typeof value === 'string' && !/^(0|[1-9][0-9]*)$/.test(value))) {
    throw new SemanticSourceDataError('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new SemanticSourceDataError('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  return number
}

function metadataString(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function metadataRegion(metadata: Record<string, unknown>) {
  const candidate = metadata.region ?? metadata.bbox
  if (!candidate || typeof candidate !== 'object') return null
  const record = candidate as Record<string, unknown>
  const values = [record.x, record.y, record.width, record.height]
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
    return null
  }
  return {
    x: record.x as number,
    y: record.y as number,
    width: record.width as number,
    height: record.height as number,
  }
}

export async function readMailboxOwnedEmailNorms(
  db: Kysely<Database>,
  tenantId: string,
  sourceAccountId: string
): Promise<string[]> {
  const [account, identities] = await Promise.all([
    db
      .selectFrom('integration_account')
      .select('account_email')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sourceAccountId)
      .executeTakeFirst(),
    db
      .selectFrom('mailbox_identity_profile')
      .select('identity_email_norm')
      .where('tenant_id', '=', tenantId)
      .where('source_account_id', '=', sourceAccountId)
      .where('is_owned_reply_identity', '=', true)
      .execute(),
  ])
  return [account?.account_email, ...identities.map((row) => row.identity_email_norm)]
    .flatMap((value) => (typeof value === 'string' ? [normalizeEmail(value)] : []))
    .filter((value) => value.includes('@'))
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase()
}
