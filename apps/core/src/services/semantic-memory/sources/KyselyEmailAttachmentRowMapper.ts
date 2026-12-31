import { SemanticSourceDataError } from '../admission/SemanticSourceFailure'
import type { Kysely } from 'kysely'

import type { AssetTextSource, Database } from '../../../config/database'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from '../admission/SemanticSourceAdmissionContracts'
import { deriveEmailAttachmentSemanticSourceHash } from './EmailAttachmentSemanticSourceIdentity'
import {
  readContainerIds,
  readEvidenceLocators,
  readMailboxOwnedEmailNorms,
} from './KyselyEmailAttachmentEvidenceMapper'
import type { EmailAttachmentSemanticSourceRow } from './KyselyEmailAttachmentSemanticSourceQuery'
import {
  EmailAttachmentSemanticSourceAdapterError,
  type EmailAttachmentAssetChain,
  type EmailAttachmentSemanticSourceRecord,
} from './EmailAttachmentSemanticSourceContracts'

export async function mapEmailAttachmentSemanticSourceRecord(
  db: Kysely<Database>,
  row: EmailAttachmentSemanticSourceRow
): Promise<EmailAttachmentSemanticSourceRecord> {
  const byteSize = normalizeEmailAttachmentByteSize(row.attachment_size_bytes)
  if (!row.mime_type || !row.direction || !Number.isFinite(row.discovery_cursor_at.getTime())) {
    throw new SemanticSourceDataError('EMAIL_ATTACHMENT_CANONICAL_METADATA_INCOMPLETE')
  }
  const [source, externalContainerIds, mailboxOwnedEmailNorms] = await Promise.all([
    db
      .selectFrom('email_attachment_source')
      .select('provider_attachment_id')
      .where('tenant_id', '=', row.tenant_id)
      .where('email_attachment_id', '=', row.id)
      .where('source_account_id', '=', row.source_account_id)
      .orderBy('id', 'asc')
      .executeTakeFirst(),
    readContainerIds(db, row.tenant_id, row.message_id, row.source_account_id),
    readMailboxOwnedEmailNorms(db, row.tenant_id, row.source_account_id),
  ])
  const evidence =
    row.asset_id && row.version_id
      ? await readEvidenceLocators(db, row.tenant_id, row.asset_id, row.version_id)
      : { state: 'incomplete' as const, reason: 'evidence_segments_missing' as const }
  const extractedTextSource = textSource(row.text_source)
  const assetChain: EmailAttachmentAssetChain = !row.asset_id
    ? ({ state: 'unavailable', reason: 'asset_link_missing' } as const)
    : !row.version_id
      ? ({ state: 'unavailable', reason: 'asset_version_missing' } as const)
      : !row.content_hash || !extractedTextSource
        ? ({ state: 'unavailable', reason: 'extracted_text_unavailable' } as const)
        : ({
            state: 'available',
            tenantId: row.tenant_id,
            assetId: row.asset_id,
            assetVersionId: row.version_id,
            assetVersionNumber: row.version_number!,
            assetVersionChecksum: row.checksum?.toLowerCase() ?? null,
            assetVersionTextHash: row.content_hash.toLowerCase(),
            extractedTextSource,
          } as const)
  const incompleteReason = !source
    ? ('provider_source_missing' as const)
    : !row.parent_object_id
      ? ('parent_message_ref_missing' as const)
      : !row.asset_id
        ? ('asset_link_missing' as const)
        : !row.version_id
          ? ('asset_version_missing' as const)
          : assetChain.state === 'unavailable'
            ? ('extracted_text_unavailable' as const)
            : evidence.state === 'incomplete'
              ? evidence.reason
              : null
  const complete = incompleteReason === null
  const deletedAt = row.attachment_object_deleted_at
  const noAiUsage = row.attachment_object_no_ai_usage ?? false
  const sourceHash =
    complete && source && assetChain.state === 'available'
      ? deriveEmailAttachmentSemanticSourceHash({
          tenantId: row.tenant_id,
          sourceObjectId: row.id,
          sourceProvider: row.source_provider,
          providerAttachmentId: source.provider_attachment_id,
          attachmentChecksum: assetChain.assetVersionChecksum,
          attachmentVersion: assetChain.assetVersionNumber,
          sourceAccountId: row.source_account_id,
          parentMessageObjectId: row.message_id,
          assetChain,
        })
      : null
  return {
    tenantId: row.tenant_id,
    sourceObjectId: row.id,
    sourceProvider: row.source_provider,
    providerAttachmentId: complete ? source!.provider_attachment_id : null,
    attachmentChecksum: complete ? row.checksum?.toLowerCase() ?? null : null,
    attachmentVersion: complete ? row.version_number : null,
    sourceAccountId: row.source_account_id,
    workspaceKey: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
    scopeKind: 'tenant',
    ownerUserId: null,
    mime: row.mime_type.trim().toLowerCase(),
    byteSize,
    cursorAt: row.discovery_cursor_at,
    sourceHash,
    noAiUsage,
    deletedAt,
    processingOutcome: !complete
      ? 'failed_terminal'
      : row.attachment_object_id && row.attachment_object_source_hash !== sourceHash
        ? 'stale_reprocess_required'
        : 'eligible_unprocessed',
    objectRef:
      complete &&
      sourceHash !== null &&
      row.attachment_object_id &&
      row.attachment_object_source_hash === sourceHash
        ? {
            id: row.attachment_object_id,
            tenantId: row.tenant_id,
            objectType: 'email_attachment',
            objectId: row.id,
            sourceHash,
            sourceVersion: Number(row.attachment_object_source_version),
            noAiUsage,
            deletedAt,
          }
        : null,
    parentMessage: {
      tenantId: row.tenant_id,
      messageObjectId: row.message_id,
      messageObjectRefId: row.parent_object_id ?? null,
      sourceAccountId: row.source_account_id,
      externalContainerIds,
      direction: row.direction,
      occurredAt: row.sent_at ?? row.received_at ?? row.ingested_at,
      parties: parties(row, mailboxOwnedEmailNorms),
      noAiUsage: false,
      deletedAt: null,
    },
    assetChain,
    layoutTableState: complete
      ? row.coverage_status === 'complete'
        ? 'complete'
        : 'partial'
      : 'unavailable',
    // Locators cannot prove a version whose immutable asset chain is unavailable. Keep
    // the precise incomplete reason rather than manufacturing an invalid mixed state.
    evidenceLocators: assetChain.state === 'available' && evidence.state === 'complete'
      ? evidence.locators : [],
    sourceAvailability: complete
      ? { state: 'complete' }
      : { state: 'incomplete', reason: incompleteReason },
  }
}

/**
 * PostgreSQL BIGINT values arrive from node-postgres as decimal strings by default. Normalize that
 * runtime boundary without accepting precision loss or malformed sizes.
 */
export function normalizeEmailAttachmentByteSize(value: number | string | bigint | null): number {
  let normalized: number
  if (typeof value === 'number') {
    normalized = value
  } else if (typeof value === 'bigint') {
    normalized = Number(value)
  } else if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(value)) {
    normalized = Number(value)
  } else {
    throw new EmailAttachmentSemanticSourceAdapterError('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    throw new EmailAttachmentSemanticSourceAdapterError('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  return normalized
}

function textSource(value: AssetTextSource | null): 'native' | 'ocr' | null {
  if (value === 'ocr') return 'ocr'
  if (value === 'unknown') return null
  return 'native'
}

function parties(
  row: {
    from_email_norm: string | null
    to_emails_norm: unknown
    cc_emails_norm: unknown
    bcc_emails_norm: unknown
  },
  mailboxOwnedEmailNorms: readonly string[]
) {
  const values: Array<{
    role: 'sender' | 'recipient' | 'counterparty'
    emailNorm: string
  }> = []
  if (row.from_email_norm)
    values.push({ role: 'sender', emailNorm: normalizeEmail(row.from_email_norm) })
  for (const source of [row.to_emails_norm, row.cc_emails_norm, row.bcc_emails_norm]) {
    for (const address of stringArray(source))
      values.push({ role: 'recipient', emailNorm: normalizeEmail(address) })
  }
  const valid = values.filter((entry) => entry.emailNorm.includes('@'))
  const owned = new Set(mailboxOwnedEmailNorms)
  return [
    ...valid,
    ...[...new Set(valid.map((entry) => entry.emailNorm).filter((email) => !owned.has(email)))].map(
      (emailNorm) => ({ role: 'counterparty' as const, emailNorm })
    ),
  ]
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase()
}
