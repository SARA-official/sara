import { createHash } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { artifactRenderBackingExclusionPredicate } from '../artifacts/assetBackingScope'
import { internalToolBrokerResultExclusionPredicate } from '../toolbroker/ToolBrokerPersistenceBudget'
import {
  emailMessageAiUsablePredicate,
  loadResearchMailSourceIdentities,
  mailboxOwnerPredicate,
  resolveMailboxOwnerScope,
} from '../services/MailIdentityService'
import {
  mailAttachmentAssetAccessPredicate,
  preparedObjectMailboxAccessPredicate,
} from '../services/prepared-metadata/PreparedObjectReadService'

/**
 * Turns the bare source references a finished dossier cites into sources a
 * person can actually identify.
 *
 * A delivered answer carried 133 citations rendered `[Source 1]`…`[Source 133]`
 * and `sources_json` held only `{ ref, kind }`. Nothing downstream could say
 * what any of them were, so the dossier was unauditable: the reader had the
 * argument and no way to check it.
 *
 * Compact markers inline are correct — inlining a subject line 133 times would
 * swamp the prose. What was missing is the appendix, and an appendix needs
 * identity. Resolution is grouped by evidence chain (message → attachment →
 * document) because that is what makes the result evidence rather than a list of
 * links (KNO-004).
 */

export interface ResolvedEvidenceSource {
  ref: string
  kind: 'evidence_ref'
  source_kind: 'email_message' | 'email_attachment' | 'asset_version' | 'unknown'
  /** What a reader sees: a subject line, or a filename. */
  title: string | null
  /** Public page address, only for an owner-authorized persisted browser capture. */
  url?: string
  limitations?: string[]
  /** ISO date of the message, when the source has one. */
  occurred_at: string | null
  sender: string | null
  recipients: string[]
  /** The message this attachment or document hangs from, for chain grouping. */
  parent_ref: string | null
  revision?: string | null
  content_hash?: string | null
  source_scope?: string | null
  backing_state?: 'complete' | 'partial' | 'unavailable'
}

function text(value: unknown, max = 300): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
}

/** Browser capture identity comes from server-written asset provenance, never a supplied citation. */
export function webCaptureSourceIdentity(
  version: Record<string, unknown> | null | undefined,
  actorUserId: string | null | undefined
): { title: string; url: string; revision: string; source_scope: 'web' } | null {
  if (!version || !actorUserId || version.owner_id !== actorUserId ||
      version.mime !== 'application/json' ||
      !version.metadata || typeof version.metadata !== 'object' ||
      (version.metadata as Record<string, unknown>).source !== 'artifact_render_worker' ||
      typeof version.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(version.checksum) ||
      typeof version.description !== 'string') return null
  let provenance: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(version.description)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    provenance = value as Record<string, unknown>
  } catch { return null }
  if (provenance.capability_id !== 'sara.web.browse' ||
      provenance.sha256 !== version.checksum || typeof provenance.final_url !== 'string') return null
  let url: URL
  try { url = new URL(provenance.final_url) } catch { return null }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null
  return {
    title: text(version.title) ?? url.hostname,
    url: url.href,
    revision: version.checksum,
    source_scope: 'web',
  }
}

/** Register only the exact owner-created immutable capture, preserving any existing policy. */
export async function registerEvidenceResearchWebCapture(
  db: Kysely<Database>,
  input: {
    tenantId: string
    actorUserId: string
    page: { asset_id: string; asset_version_id: string }
  }
): Promise<void> {
  if (!input.actorUserId) throw new Error('WEB_RESEARCH_CAPTURE_OWNER_REQUIRED')
  const version = await (db as any).selectFrom('asset_versions as version')
    .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
    .select(['version.checksum', 'version.mime', 'version.metadata',
      'asset.owner_id', 'asset.title', 'asset.description'])
    .where('asset.tenant_id', '=', input.tenantId)
    .where('asset.id', '=', input.page.asset_id)
    .where('asset.owner_id', '=', input.actorUserId)
    .where('version.id', '=', input.page.asset_version_id)
    .where('asset.deleted_at', 'is', null).where('asset.no_ai_usage', '=', false)
    .where('version.deleted_at', 'is', null).where('version.status', '=', 'ready')
    .where(internalToolBrokerResultExclusionPredicate('asset.id'))
    .where(artifactRenderBackingExclusionPredicate('asset.id', input.actorUserId))
    .executeTakeFirst()
  const capture = webCaptureSourceIdentity(version, input.actorUserId)
  if (!capture) throw new Error('WEB_RESEARCH_CAPTURE_UNAVAILABLE')
  const { PreparedObjectMetadataService } =
    await import('../services/prepared-metadata/PreparedObjectMetadataService')
  // A retry must not reset consent, deletion, source generation or private scope.
  await new PreparedObjectMetadataService(db).createObjectRefIfMissing({
    tenantId: input.tenantId, objectType: 'asset_version', objectId: input.page.asset_version_id,
    sourceKind: 'user_created', sourceProvider: 'sara', ownerUserId: input.actorUserId,
    creatorUserId: input.actorUserId, visibilityScope: 'scope',
    sourcePayload: { asset_id: input.page.asset_id, asset_version_id: input.page.asset_version_id,
      checksum: capture.revision, capability_id: 'sara.web.browse' },
  })
}

function addresses(value: unknown, max = 8): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) =>
      typeof entry === 'string' ? entry : text((entry as { email?: unknown })?.email)
    )
    .filter((entry): entry is string => Boolean(entry))
    .slice(0, max)
}

function splitRefs(refs: string[]): { messageIds: string[]; attachmentIds: string[] } {
  const messageIds: string[] = []
  const attachmentIds: string[] = []
  for (const ref of refs) {
    const [kind, id] = ref.split(':')
    if (!id) continue
    if (kind === 'email_message') messageIds.push(id)
    if (kind === 'email_attachment') attachmentIds.push(id)
  }
  return { messageIds, attachmentIds }
}

/** Identity-only disclosure for unfinished sources; missing text backing is not missing identity. */
export async function resolveEvidenceResearchGapIdentities(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; runId: string; scopeRevision: number; refs: string[] }
): Promise<Map<string, string>> {
  const refs = [...new Set(input.refs)]
  if (!refs.length) return new Map()
  const run = await (db as any).selectFrom('evidence_research_run').select('id')
    .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId)
    .where('user_id', '=', input.userId).executeTakeFirst()
  if (!run) return new Map()
  // Match sourceReviewProgress's typed revision plus legacy metadata interpretation exactly.
  const candidates: any[] = await (db as any).selectFrom(sql`(
    SELECT id, tenant_id, run_id, source_kind, source_ref, metadata_json, scope_revision
    FROM evidence_research_candidate
    UNION ALL
    SELECT id, tenant_id, run_id, source_kind, source_ref, metadata_json, scope_revision
    FROM evidence_research_candidate_archive
  )`.as('candidate'))
    .select(['id', 'source_kind', 'source_ref', 'metadata_json'])
    .where('tenant_id', '=', input.tenantId).where('run_id', '=', input.runId)
    .where(sql<boolean>`(scope_revision = ${input.scopeRevision} OR (scope_revision IS NULL AND CASE
      WHEN metadata_json->>'_scope_revision' ~ '^[0-9]+$'
        THEN (metadata_json->>'_scope_revision')::bigint = ${input.scopeRevision}
      ELSE ${input.scopeRevision} = 0 END))`).execute()
  const metadata = (row: any): Record<string, any> => row?.metadata_json ?? {}
  const uuid = (value: unknown): value is string => typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  const byId = new Map(candidates.map(row => [row.id, row]))
  const byRef = new Map(candidates.map(row => [row.source_ref, row]))
  const attachmentFor = (row: any) => row?.source_kind === 'attachment' ? row
    : byId.get(metadata(row).attachment_candidate_id)
  const messageIdFor = (row: any) => metadata(row).email_message_id ?? metadata(row).message_id ??
    metadata(attachmentFor(row)).email_message_id ?? metadata(attachmentFor(row)).message_id ??
    (row?.source_ref?.startsWith('email_message:') ? row.source_ref.slice('email_message:'.length) : null)
  const messageIds = [...new Set(candidates.map(messageIdFor).filter(uuid))]
  const attachmentIds = [...new Set(candidates.filter(row => row.source_kind === 'attachment')
    .map(row => metadata(row).attachment_id ?? row.source_ref?.split(':')[1]).filter(uuid))]
  const [inventory, scope] = await Promise.all([
    loadResearchMailSourceIdentities(input.tenantId, input.userId, db),
    resolveMailboxOwnerScope(db, { tenantId: input.tenantId, userId: input.userId }),
  ])
  const identities = new Map(inventory.map(identity => [identity.source_account_id, identity]))
  const access = { tenantId: input.tenantId, mailboxOwnerUserId: input.userId, hasActiveMailbox: scope.readable }
  // Translate measured provider system IDs; customer folder/label names remain verbatim.
  const googleSystemLabels = {
    CATEGORY_PERSONAL: 'Allgemein', CATEGORY_PROMOTIONS: 'Werbung',
    CATEGORY_SOCIAL: 'Soziale Netzwerke', CATEGORY_UPDATES: 'Benachrichtigungen',
    IMPORTANT: 'Wichtig', INBOX: 'Posteingang', SENT: 'Gesendet', UNREAD: 'Ungelesen',
  }
  const messages: any[] = scope.readable && messageIds.length ? await (db as any)
    .selectFrom('email_message as message')
    .innerJoin('object_ref as message_ref', (join: any) => join
      .onRef('message_ref.tenant_id', '=', 'message.tenant_id')
      .on('message_ref.object_type', '=', 'email_message').onRef('message_ref.object_id', '=', 'message.id'))
    .select(['message.id', 'message.source_account_id', 'message.subject',
      sql`coalesce(message.sent_at, message.received_at, message.ingested_at)`.as('occurred_at'),
      sql<string[]>`ARRAY(SELECT DISTINCT CASE
          WHEN container.source_provider = 'google'
            THEN coalesce(${JSON.stringify(googleSystemLabels)}::jsonb ->> container.source_container_id, container.name)
          WHEN container.source_provider = 'imap' AND container.source_container_id = 'INBOX'
            THEN 'Posteingang'
          ELSE container.name END
        FROM email_message_container membership JOIN external_container container
          ON container.id = membership.external_container_id
        WHERE membership.email_message_id = message.id AND container.tenant_id = message.tenant_id
          AND container.user_id = ${input.userId}::uuid
          AND container.source_account_id = message.source_account_id
          AND container.source_provider = message.source_provider
          AND container.deleted_at IS NULL ORDER BY 1)`.as('folders')])
    .where('message.tenant_id', '=', input.tenantId).where('message.id', 'in', messageIds)
    .where('message.deleted_at', 'is', null).where('message_ref.deleted_at', 'is', null)
    .where('message_ref.no_ai_usage', '=', false).where(mailboxOwnerPredicate(scope, 'message'))
    .where(emailMessageAiUsablePredicate('message'))
    .where(preparedObjectMailboxAccessPredicate({ tenantId: 'message_ref.tenant_id',
      objectType: 'message_ref.object_type', objectId: 'message_ref.object_id' }, access)).execute() : []
  const messagesById = new Map(messages.map(row => [row.id, row]))
  const attachments: any[] = scope.readable && attachmentIds.length && messages.length ? await (db as any)
    .selectFrom('email_attachment as attachment')
    .innerJoin('object_ref as attachment_ref', (join: any) => join
      .onRef('attachment_ref.tenant_id', '=', 'attachment.tenant_id')
      .on('attachment_ref.object_type', '=', 'email_attachment').onRef('attachment_ref.object_id', '=', 'attachment.id'))
    .select(['attachment.id', 'attachment.filename', 'attachment.email_message_id'])
    .where('attachment.tenant_id', '=', input.tenantId).where('attachment.id', 'in', attachmentIds)
    .where('attachment.email_message_id', 'in', [...messagesById.keys()])
    .where('attachment.deleted_at', 'is', null).where('attachment_ref.deleted_at', 'is', null)
    .where('attachment_ref.no_ai_usage', '=', false).where(mailboxOwnerPredicate(scope, 'attachment'))
    .where(preparedObjectMailboxAccessPredicate({ tenantId: 'attachment_ref.tenant_id',
      objectType: 'attachment_ref.object_type', objectId: 'attachment_ref.object_id' }, access)).execute() : []
  const attachmentsById = new Map(attachments.map(row => [row.id, row]))
  const mailCandidatesByMessage = new Map(candidates.filter(row => row.source_kind === 'email_message')
    .map(row => [messageIdFor(row), row]))
  const date = new Intl.DateTimeFormat('de-AT', { dateStyle: 'medium', timeZone: 'Europe/Vienna' })
  const periodKey = (message: any) => JSON.stringify([message.source_account_id, message.folders])
  const periods = new Map<string, { first: number; last: number }>()
  for (const ref of refs) {
    const message = messagesById.get(messageIdFor(byRef.get(ref)))
    const at = message?.occurred_at ? new Date(message.occurred_at).getTime() : NaN
    if (!Number.isFinite(at)) continue
    const key = periodKey(message)
    const previous = periods.get(key)
    periods.set(key, { first: Math.min(previous?.first ?? at, at), last: Math.max(previous?.last ?? at, at) })
  }
  const labels = new Map<string, string>()
  for (const ref of refs) {
    const candidate = byRef.get(ref)
    if (!candidate) continue
    const messageId = messageIdFor(candidate)
    const message = messagesById.get(messageId)
    const accountId = message?.source_account_id ?? metadata(candidate).source_account_id ??
      metadata(mailCandidatesByMessage.get(messageId)).source_account_id
    const identity = identities.get(accountId)
    const mailbox = identity?.account_email || identity?.account_label
    const location = [mailbox ? `Postfach „${mailbox}“` : 'Postfach derzeit nicht freigegeben oder nicht auflösbar']
    if (message) {
      location.push(message.folders?.length ? `Ordner/Markierungen: ${message.folders.join(', ')}` : 'Ordner oder Markierungen nicht überliefert')
      const occurred = message.occurred_at ? new Date(message.occurred_at) : null
      const period = periods.get(periodKey(message))
      location.push(period ? `Zeitraum der datierten Quellenlücken: ${date.format(period.first)} bis ${date.format(period.last)}`
        : 'Zeitraum der Quellenlücken nicht überliefert')
      location.push(occurred && Number.isFinite(occurred.getTime()) ? `Datum: ${date.format(occurred)}` : 'Datum nicht überliefert')
      const attachment = attachmentFor(candidate)
      const authorizedAttachment = attachmentsById.get(metadata(attachment).attachment_id ?? attachment?.source_ref?.split(':')[1])
      if (attachment) location.push(authorizedAttachment?.email_message_id === messageId
        ? `Anhang: ${authorizedAttachment.filename || 'ohne Dateiname'}`
        : 'Anhangname derzeit nicht freigegeben oder nicht auflösbar')
      else if (candidate.source_kind !== 'email_message') location.push('Dokumentname derzeit nicht freigegeben oder nicht auflösbar')
      location.push(`Betreff: ${message.subject || 'ohne Betreff'}`)
    } else location.push('Ordner, Datum und Quellenname derzeit nicht freigegeben oder nicht auflösbar')
    labels.set(ref, location.join(' · '))
  }
  return labels
}

export async function resolveEvidenceSources(
  db: Kysely<Database>,
  input: { tenantId: string; refs: string[]; userId?: string | null }
): Promise<ResolvedEvidenceSource[]> {
  const refs = [...new Set(input.refs)].slice(0, 256)
  if (refs.length === 0) return []
  const { messageIds, attachmentIds } = splitRefs(refs)
  const segmentIds = refs.flatMap(ref => {
    const [kind, id] = ref.split(':')
    return kind === 'asset_text_segment' && id ? [id] : []
  })
  // A segment cites an exact location in its immutable original. Resolve its
  // parent through the same asset-version authorization and reopen path below.
  // Do not read or expose segment text before that parent has passed its fences.
  const segments: Array<{ id: string; asset_version_id: string }> = segmentIds.length
    ? await (db as any).selectFrom('asset_text_segment')
      .select(['id', 'asset_version_id'])
      .where('tenant_id', '=', input.tenantId).where('id', 'in', segmentIds).execute()
    : []
  const segmentById = new Map(segments.map(segment => [String(segment.id), segment]))
  const assetVersionIds = [...new Set([
    ...refs.flatMap((ref) => {
      const [kind, id] = ref.split(':')
      return kind === 'asset_version' && id ? [id] : []
    }),
    ...segments.map(segment => segment.asset_version_id),
  ])]
  const mailboxScope =
    typeof input.userId === 'string' && input.userId.trim()
      ? await resolveMailboxOwnerScope(db, { tenantId: input.tenantId, userId: input.userId })
      : null
  const readableMailbox = mailboxScope?.readable ? mailboxScope : null
  const mailboxAccess = {
    tenantId: input.tenantId,
    mailboxOwnerUserId: readableMailbox?.userId ?? null,
    hasActiveMailbox: Boolean(readableMailbox),
  }

  // The prepared-object predicate embeds the canonical private-render check.
  // Build it for the same server-bound actor even in a background worker whose
  // ambient database context carries only the tenant, without changing that context.
  const assetObjectAccess = () => preparedObjectMailboxAccessPredicate({
    tenantId: 'version_ref.tenant_id', objectType: 'version_ref.object_type',
    objectId: 'version_ref.object_id',
  }, mailboxAccess)
  const assetObjectPredicate = input.userId
    ? runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), userId: input.userId }, assetObjectAccess)
    : assetObjectAccess()

  const [messages, attachments, assetVersions] = await Promise.all([
    messageIds.length > 0 && readableMailbox
      ? ((await (db as any)
          .selectFrom('email_message as message')
          .innerJoin('object_ref as message_ref', (join: any) =>
            join
              .onRef('message_ref.tenant_id', '=', 'message.tenant_id')
              .on('message_ref.object_type', '=', 'email_message')
              .onRef('message_ref.object_id', '=', 'message.id')
          )
          .select([
            'message.id',
            'message.subject',
            'message.from_name',
            'message.from_email_norm',
            'message.to_emails_norm',
            'message.source_provider',
            'message.source_account_id',
            'message.source_object_id',
            'message.body_hash',
            'message.body_text',
            'message.body_clean_text',
            'message.updated_at',
            'message.deleted_at',
            'message_ref.id as object_ref_id',
            sql`coalesce(message.sent_at, message.received_at, message.ingested_at)`.as(
              'occurred_at'
            ),
          ])
          .where('message.tenant_id', '=', input.tenantId)
          .where('message.id', 'in', messageIds)
          .where('message.deleted_at', 'is', null)
          .where('message_ref.deleted_at', 'is', null)
          .where('message_ref.no_ai_usage', '=', false)
          .where(mailboxOwnerPredicate(readableMailbox, 'message'))
          .where(emailMessageAiUsablePredicate('message'))
          .where(
            preparedObjectMailboxAccessPredicate(
              {
                tenantId: 'message_ref.tenant_id',
                objectType: 'message_ref.object_type',
                objectId: 'message_ref.object_id',
              },
              mailboxAccess
            )
          )
          .execute()) as any[])
      : [],
    attachmentIds.length > 0 && readableMailbox
      ? ((await (db as any)
          .selectFrom('email_attachment as attachment')
          .innerJoin('email_message as message', (join: any) =>
            join
              .onRef('message.tenant_id', '=', 'attachment.tenant_id')
              .onRef('message.id', '=', 'attachment.email_message_id')
          )
          .innerJoin('object_ref as attachment_ref', (join: any) =>
            join
              .onRef('attachment_ref.tenant_id', '=', 'attachment.tenant_id')
              .on('attachment_ref.object_type', '=', 'email_attachment')
              .onRef('attachment_ref.object_id', '=', 'attachment.id')
          )
          .select([
            'attachment.id',
            'attachment.filename',
            'attachment.email_message_id',
            'attachment.source_provider',
            'attachment.source_account_id',
            'attachment.asset_version_id',
            'attachment.dam_ingest_status',
            'attachment.deleted_at',
            'attachment_ref.id as object_ref_id',
          ])
          .where('attachment.tenant_id', '=', input.tenantId)
          .where('attachment.id', 'in', attachmentIds)
          .where('attachment.deleted_at', 'is', null)
          .where('message.deleted_at', 'is', null)
          .where('attachment_ref.deleted_at', 'is', null)
          .where('attachment_ref.no_ai_usage', '=', false)
          .where(mailboxOwnerPredicate(readableMailbox, 'attachment'))
          .where(emailMessageAiUsablePredicate('message'))
          .where(
            preparedObjectMailboxAccessPredicate(
              {
                tenantId: 'attachment_ref.tenant_id',
                objectType: 'attachment_ref.object_type',
                objectId: 'attachment_ref.object_id',
              },
              mailboxAccess
            )
          )
          .execute()) as any[])
      : [],
    assetVersionIds.length > 0
      ? ((await (db as any)
          .selectFrom('asset_versions as version')
          .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
          .innerJoin('object_ref as version_ref', (join: any) =>
            join
              .onRef('version_ref.tenant_id', '=', 'asset.tenant_id')
              .on('version_ref.object_type', '=', 'asset_version')
              .onRef('version_ref.object_id', '=', 'version.id')
          )
          .select([
            'version.id',
            'version.version_number',
            'version.checksum',
            'version.status',
            'version.deleted_at',
            'asset.tenant_id',
            'asset.owner_id',
            'asset.title',
            'asset.description',
            'version.metadata',
            'version.mime',
          ])
          .where('version.id', 'in', assetVersionIds)
          .where('asset.tenant_id', '=', input.tenantId)
          .where('asset.deleted_at', 'is', null)
          .where('asset.no_ai_usage', '=', false)
          .where('version_ref.deleted_at', 'is', null)
          .where('version_ref.no_ai_usage', '=', false)
          .where('version.deleted_at', 'is', null)
          .where('version.status', '=', 'ready')
          .where(assetObjectPredicate)
          .where(
            mailAttachmentAssetAccessPredicate(
              { tenantId: 'asset.tenant_id', assetId: 'asset.id' },
              mailboxAccess
            )
          )
          .where(internalToolBrokerResultExclusionPredicate('asset.id'))
          .where(input.userId === undefined
            ? artifactRenderBackingExclusionPredicate('asset.id')
            : artifactRenderBackingExclusionPredicate('asset.id', input.userId))
          .execute()) as any[])
      : [],
  ])

  const messageById = new Map(messages.map((row) => [String(row.id), row]))
  const attachmentById = new Map(attachments.map((row) => [String(row.id), row]))
  const versionById = new Map(assetVersions.map((row) => [String(row.id), row]))
  const attachmentVersionIds = attachments
    .map((row) => row.asset_version_id)
    .filter((id): id is string => typeof id === 'string' && !versionById.has(String(id)))
  if (attachmentVersionIds.length > 0) {
    const attachedVersions = (await (db as any)
      .selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .innerJoin('object_ref as version_ref', (join: any) =>
        join
          .onRef('version_ref.tenant_id', '=', 'asset.tenant_id')
          .on('version_ref.object_type', '=', 'asset_version')
          .onRef('version_ref.object_id', '=', 'version.id')
      )
      .select([
        'version.id',
        'version.version_number',
        'version.checksum',
        'version.status',
        'version.deleted_at',
        'asset.tenant_id',
      ])
      .where('version.id', 'in', attachmentVersionIds)
      .where('asset.tenant_id', '=', input.tenantId)
      .where('asset.deleted_at', 'is', null)
      .where('asset.no_ai_usage', '=', false)
      .where('version_ref.deleted_at', 'is', null)
      .where('version_ref.no_ai_usage', '=', false)
      .where('version.deleted_at', 'is', null)
      .where('version.status', '=', 'ready')
      .where(
        preparedObjectMailboxAccessPredicate(
          {
            tenantId: 'version_ref.tenant_id',
            objectType: 'version_ref.object_type',
            objectId: 'version_ref.object_id',
          },
          mailboxAccess
        )
      )
      .where(
        mailAttachmentAssetAccessPredicate(
          { tenantId: 'asset.tenant_id', assetId: 'asset.id' },
          mailboxAccess
        )
      )
      .where(internalToolBrokerResultExclusionPredicate('asset.id'))
      .where(artifactRenderBackingExclusionPredicate('asset.id'))
      .execute()) as any[]
    for (const version of attachedVersions) versionById.set(String(version.id), version)
  }

  return refs.map((ref) => {
    const [kind, id] = ref.split(':')
    const base = { ref, kind: 'evidence_ref' as const, recipients: [] as string[] }
    if (kind === 'email_message') {
      const row = messageById.get(String(id))
      // Reopen selects these exact bytes and verifies their digest. Body presence alone
      // cannot promise complete original backing: an old/raw body can differ from the
      // normalized body the stored hash describes. This is a disclosure, not a read gate.
      const body = row?.body_clean_text ?? row?.body_text
      const completeBacking =
        Boolean(row?.object_ref_id) &&
        !row?.deleted_at &&
        Boolean(row?.updated_at) &&
        typeof body === 'string' &&
        body.length > 0 &&
        typeof row?.body_hash === 'string' &&
        /^[a-f0-9]{64}$/.test(row.body_hash) &&
        createHash('sha256').update(body, 'utf8').digest('hex') === row.body_hash
      return {
        ...base,
        source_kind: 'email_message' as const,
        title: text(row?.subject) ?? '(no subject)',
        occurred_at: row?.occurred_at ? new Date(row.occurred_at).toISOString() : null,
        sender: text(row?.from_name) ?? text(row?.from_email_norm),
        recipients: addresses(row?.to_emails_norm),
        parent_ref: null,
        revision: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
        content_hash: text(row?.body_hash, 128),
        source_scope: row
          ? `email_message:${row.id}:${row.source_provider}:${row.source_account_id}:${row.source_object_id}`
          : null,
        backing_state: completeBacking ? 'complete' : 'unavailable',
      }
    }
    if (kind === 'email_attachment') {
      const row = attachmentById.get(String(id))
      const version = row?.asset_version_id ? versionById.get(String(row.asset_version_id)) : null
      return {
        ...base,
        source_kind: 'email_attachment' as const,
        title: text(row?.filename),
        occurred_at: null,
        sender: null,
        // Chains the attachment to the message that carried it, so the appendix
        // can show how the evidence was reached rather than listing it flat.
        parent_ref: row?.email_message_id ? `email_message:${row.email_message_id}` : null,
        revision: version ? String(version.version_number) : null,
        content_hash: version?.checksum ?? null,
        source_scope:
          row?.asset_version_id && version
            ? `email_attachment:${row.id}:asset_version:${row.asset_version_id}`
            : null,
        backing_state:
          Boolean(row?.object_ref_id) &&
          !row?.deleted_at &&
          row?.dam_ingest_status === 'ready' &&
          row?.asset_version_id &&
          version
            ? 'complete'
            : 'unavailable',
      }
    }
    const segment = kind === 'asset_text_segment' ? segmentById.get(String(id)) : null
    const version = kind === 'asset_version' ? versionById.get(String(id))
      : segment ? versionById.get(String(segment.asset_version_id)) : null
    const webCapture = kind === 'asset_version'
      ? webCaptureSourceIdentity(version, input.userId) : null
    return {
      ...base,
      // Keep the segment ref as citation identity; its backing is the complete,
      // authorized original version rather than an invented second text reader.
      source_kind: kind === 'asset_version' || kind === 'asset_text_segment'
        ? ('asset_version' as const) : ('unknown' as const),
      title: webCapture?.title ?? null,
      ...(webCapture ? { url: webCapture.url } : {}),
      occurred_at: null,
      sender: null,
      parent_ref: segment && version ? `asset_version:${version.id}` : null,
      revision: webCapture?.revision ?? (version ? String(version.version_number) : null),
      content_hash: version?.checksum ?? null,
      source_scope: webCapture?.source_scope ?? (version
        ? `asset_version:${version.id}:version:${version.version_number}`
        : null),
      backing_state:
        version?.status === 'ready' && !version.deleted_at ? 'complete' : 'unavailable',
    }
  })
}
