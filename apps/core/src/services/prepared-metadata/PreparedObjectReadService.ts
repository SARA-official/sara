import { openObjectReference } from '../../db/repositories/privateCalendarEvents'
import { proactiveSourceVisibility } from '../ProactivePrivacy'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import { Kysely, sql, type RawBuilder } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { mailboxReadAccountPredicate, mailboxProcessingAccountPredicate, mailboxSourcePredicate, type MailboxUse } from '../MailboxReadAccess'
import {
  connectorContactAiVisibilityPredicate,
  connectorSourceObjectVisibilityPredicate,
} from '../../connectors/ConnectorSourceAuthorization'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  activeContactPredicate,
  contactSearchPredicate,
} from '../contacts/read/selection/predicate'
import { artifactRenderBackingExclusionPredicate } from '../../artifacts/assetBackingScope'
import { PreparedObjectReadinessService } from '../prepared-work/PreparedObjectReadinessService'
import { listPreparedObjectDetailToolMappings } from './PreparedObjectSourceToolMapping'

export interface PreparedObjectSelector {
  objectRefId?: string | null
  objectType?: string | null
  objectId?: string | null
}

export interface PreparedObjectReadOptions {
  projectionKey?: string
  includeQuestions?: boolean
  includeItems?: boolean
  includeEvidence?: boolean
  limit?: number
  /**
   * The acting user's mailbox access. Every model- or user-facing read passes it -- the canonical
   * prepared-object tools and every HTTP read route, the admin workbench routes included -- and
   * email-derived objects and assets ingested from an email attachment then resolve only from that
   * user's owned or explicitly granted active mailboxes. Only internal server pipelines (the prompt-run pipeline,
   * registration and backfill) omit it and read tenant-wide.
   */
  mailboxAccess?: PreparedObjectMailboxAccess
}

export interface PreparedObjectWorkbenchListFilters {
  objectType?: string | null
  metadataStatus?: string | null
  detailRequired?: boolean | null
  rawSourceRequired?: boolean | null
  missingTool?: boolean | null
  query?: string | null
  limit?: number | null
  offset?: number | null
}

function clampLimit(value: number | null | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value ?? NaN)) return fallback
  return Math.min(Math.max(Math.trunc(value as number), 1), max)
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 'true'
}

function asNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    const text = textOrNull(value)
    if (text) return text
  }
  return null
}

function nestedBoolean(payload: Record<string, unknown>, key: string): boolean {
  const answerability = asObject(payload.answerability)
  return asBoolean(answerability[key]) || asBoolean(payload[key])
}

function truncateText(value: string | null | undefined, maxChars: number): string | null {
  if (!value) return null
  return value.length > maxChars ? `${value.slice(0, Math.max(0, maxChars - 3))}...` : value
}

function uniqueStrings(values: unknown[]): string[] {
  const result: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed && !result.includes(trimmed)) {
      result.push(trimmed)
    }
  }
  return result
}

function asToolCallArray(
  value: unknown
): Array<{ tool: string; reason: string; payload_preview: Record<string, unknown> }> {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is Record<string, unknown> =>
      Boolean(item && typeof item === 'object' && !Array.isArray(item))
    )
    .map((item) => ({
      tool: typeof item.tool === 'string' ? item.tool : '',
      reason: typeof item.reason === 'string' ? item.reason : '',
      payload_preview:
        item.payload_preview && typeof item.payload_preview === 'object'
          ? (item.payload_preview as Record<string, unknown>)
          : {},
    }))
    .filter((item) => item.tool.length > 0)
}

function dedupeToolCalls(
  calls: Array<{ tool: string; reason: string; payload_preview: Record<string, unknown> }>
) {
  const result: typeof calls = []
  const seen = new Set<string>()
  for (const call of calls) {
    const key = `${call.tool}:${JSON.stringify(call.payload_preview ?? {})}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(call)
  }
  return result
}

function missingToolMappings(
  calls: Array<{ tool: string; reason: string; payload_preview: Record<string, unknown> }>
) {
  return calls
    .filter((call) => call.tool === 'missing_tool')
    .map((call) => ({
      missing_tool:
        typeof call.payload_preview.missing_tool === 'string'
          ? call.payload_preview.missing_tool
          : null,
      object_type:
        typeof call.payload_preview.object_type === 'string'
          ? call.payload_preview.object_type
          : null,
      object_id:
        typeof call.payload_preview.object_id === 'string' ? call.payload_preview.object_id : null,
      object_ref_id:
        typeof call.payload_preview.object_ref_id === 'string'
          ? call.payload_preview.object_ref_id
          : null,
      reason_code:
        typeof call.payload_preview.reason_code === 'string'
          ? call.payload_preview.reason_code
          : 'canonical_agent_tool_missing',
    }))
}

const SOURCE_POLICY = {
  raw_source_inspected: false,
  raw_bodies_included: false,
  prompt_1_executed: false,
  prompt_2_executed: false,
}

// ---------------------------------------------------------------------------
// Mailbox owner access
//
// A mailbox belongs to one workspace user, and a prepared object whose source is an email row
// carries that mailbox's content: metadata summaries, extracted people and topics, questions,
// items, body segments and snippets. A model-facing read therefore resolves such an object only
// when its source row is in the acting user's owned or explicitly granted active mailboxes, and answers a foreign one
// exactly like a missing one.
//
// A DAM asset ingested from an email attachment carries the same mailbox content -- its extracted
// text, segments and prepared metadata are the attachment's -- so an `asset` or `asset_version`
// object whose asset came from mail is scoped to the parent email's mailbox the same way (the maintainer
// ruling on #1294, option a). An authorized reader sees it with an explicit private-attachment marker
// (`mailAttachmentAssetVisibility`); an ungranted colleague sees nothing, exactly as for a missing asset. Every
// ordinary workspace asset, and every other object type, keeps its tenant semantics. Recognized
// private Artifact backing is excluded from public reads and resolves through canonical Artifact APIs.
//
// Ownership is proven against the source row, not `object_ref.owner_user_id`: that column is
// nullable, denormalized, and written by several registration paths, while `user_id` and
// `source_account_id` are NOT NULL on every email source table. The active-mailbox set is read
// inside the statement that resolves the object, so a mailbox revoked before the read is not read.
//
// Current read grants and mailbox status are enforced by MailboxReadAccess in the source statement.
// ---------------------------------------------------------------------------

/** Object types whose source row lives in a mailbox, keyed to the table that records its owner. */
const EMAIL_DERIVED_OBJECT_SOURCE_TABLES = {
  email_message: 'email_message',
  email_thread: 'email_thread',
  email_attachment: 'email_attachment',
} as const

export type EmailDerivedPreparedObjectType = keyof typeof EMAIL_DERIVED_OBJECT_SOURCE_TABLES

export const EMAIL_DERIVED_PREPARED_OBJECT_TYPES = Object.keys(
  EMAIL_DERIVED_OBJECT_SOURCE_TABLES
) as EmailDerivedPreparedObjectType[]

export function isEmailDerivedPreparedObjectType(
  objectType: unknown
): objectType is EmailDerivedPreparedObjectType {
  return (
    typeof objectType === 'string' &&
    Object.prototype.hasOwnProperty.call(EMAIL_DERIVED_OBJECT_SOURCE_TABLES, objectType)
  )
}

/**
 * Who a model- or user-facing prepared-object read runs for: the canonical tools resolve it from
 * the run's acting user, the HTTP read routes (admin workbench included) from the authenticated
 * request user. A read without it is the tenant-wide read that only internal server pipelines
 * (prompt runs, registration, backfill) perform. Build it with `resolvePreparedObjectMailboxAccess`.
 */
export interface PreparedObjectMailboxAccess {
  /** 'processing' for jobs that chunk, index, embed or judge: connected mailboxes only. */
  use: MailboxUse
  /** The tenant the read runs in; mail-attachment assets are looked up only there. */
  tenantId: string
  /** The acting user, validated and lower-cased; null when the run carries none. */
  mailboxOwnerUserId: string | null
  /** Whether the actor could read an active mailbox when the read was prepared. */
  hasActiveMailbox: boolean
  /** False for mutation authority; mailbox read grants never confer write access. */
  allowReadGrants?: boolean
  /**
   * True only on the user-facing DAM routes: the person keeps an attachment whose parent
   * mail a model read leaves out (draft, removed at the provider). Email objects are not affected.
   */
  humanAssetRead?: boolean
}

/** Why a read under `access` can resolve no email-derived object at all, or null when it can. */
export type PreparedObjectMailboxRefusal = 'no_acting_user' | 'no_active_mailbox'

export function preparedObjectMailboxRefusal(
  access: PreparedObjectMailboxAccess
): PreparedObjectMailboxRefusal | null {
  if (!access.mailboxOwnerUserId) return 'no_acting_user'
  if (!access.hasActiveMailbox) return 'no_active_mailbox'
  return null
}

export function preparedObjectMailboxRefusalLimitation(
  refusal: PreparedObjectMailboxRefusal
): string {
  return refusal === 'no_acting_user'
    ? 'This run has no acting user, so no email-derived object (email message, thread, attachment, or document ingested from an email attachment) was read. This is not evidence that no such object exists.'
    : 'The acting user has no active connected mailbox available for reading in this workspace, so no email-derived object (email message, thread, attachment, or document ingested from an email attachment) was read. This is not evidence that no such object exists.'
}

/**
 * A calendar event belongs to the member whose account it came from, as on the calendar pages
 * (CalendarService reads by tenant and user only; there is no sharing between members).
 */
export const CALENDAR_PREPARED_OBJECT_TYPE = 'calendar_event'

/** Types this predicate gives to a person, not to the workspace: only a page without them may skip it. */
function isPersonalPreparedObjectType(objectType: unknown): boolean {
  return (
    isEmailDerivedPreparedObjectType(objectType) ||
    isAssetPreparedObjectType(objectType) ||
    objectType === CALENDAR_PREPARED_OBJECT_TYPE
  )
}

const MAILBOX_OWNER_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The acting user as a mailbox owner, or null when it is missing or malformed. Issues no SQL. */
export function preparedObjectMailboxOwner(userId: unknown): string | null {
  const candidate = typeof userId === 'string' ? userId.trim() : ''
  return MAILBOX_OWNER_PATTERN.test(candidate) ? candidate.toLowerCase() : null
}

/**
 * The access a model-facing read runs under. A missing or malformed actor issues no statement; an
 * actor's active mailboxes are counted once, so an answer can say why nothing email-derived was
 * read. The authoritative ownership check still runs inside each resolving statement.
 */
export async function resolvePreparedObjectMailboxAccess(
  db: Kysely<Database>,
  input: {
    tenantId: string
    userId: unknown
    /** See `PreparedObjectMailboxAccess.use`; no default. */
    use: MailboxUse
    /** See `PreparedObjectMailboxAccess.humanAssetRead`. */
    humanAssetRead?: boolean
    allowReadGrants?: boolean
  }
): Promise<PreparedObjectMailboxAccess> {
  const widened = input.humanAssetRead ? { humanAssetRead: true } : {}
  const grants = input.allowReadGrants === false ? { allowReadGrants: false } : {}
  const use = input.use
  const owner = preparedObjectMailboxOwner(input.userId)
  if (!owner) {
    return {
      use,
      tenantId: input.tenantId,
      mailboxOwnerUserId: null,
      hasActiveMailbox: false,
      ...widened,
      ...grants,
    }
  }
  const rows = await sql<{ id: string }>`
    SELECT ia.id
    FROM public.integration_account ia
    WHERE ia.tenant_id = ${input.tenantId}::uuid
      AND ${use === 'processing'
        ? mailboxProcessingAccountPredicate('ia', owner, input.allowReadGrants !== false)
        : mailboxReadAccountPredicate('ia', owner, input.allowReadGrants)}
    LIMIT 1
  `.execute(db)
  return {
    use,
    tenantId: input.tenantId,
    mailboxOwnerUserId: owner,
    hasActiveMailbox: rows.rows.length > 0,
    ...widened,
    ...grants,
  }
}

function ownedEmailSourcePredicate(
  objectType: EmailDerivedPreparedObjectType,
  refs: { tenantId: string; objectId: string },
  owner: string,
  allowReadGrants: boolean | undefined,
  pointRead: boolean,
  use: MailboxUse
) {
  const table = EMAIL_DERIVED_OBJECT_SOURCE_TABLES[objectType]
  // Exact reference reads can keep PostgreSQL on the bound source and thread keys.
  const pointReadOffset = pointRead ? sql`OFFSET 0` : sql``
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM ${sql.table(`public.${table}`)} AS owned_source
    WHERE owned_source.tenant_id = ${sql.ref(refs.tenantId)}
      AND owned_source.id = ${sql.ref(refs.objectId)}
      AND ${objectType === 'email_message' ? emailMessageCorrespondencePredicate('owned_source')
        : objectType === 'email_attachment' ? sql<boolean>`EXISTS (SELECT 1 FROM public.email_message parent_mail
          WHERE parent_mail.tenant_id=owned_source.tenant_id AND parent_mail.id=owned_source.email_message_id
            AND ${emailMessageCorrespondencePredicate('parent_mail')})`
        : sql<boolean>`EXISTS (SELECT 1 FROM public.email_message parent_mail
          WHERE parent_mail.tenant_id=owned_source.tenant_id AND parent_mail.thread_id=owned_source.id
            AND ${emailMessageCorrespondencePredicate('parent_mail')}
          ${pointReadOffset})`}
      AND ${mailboxSourcePredicate(use, {
          tenantId: 'owned_source.tenant_id',
          ownerUserId: 'owned_source.user_id',
          sourceAccountId: 'owned_source.source_account_id',
        }, owner, allowReadGrants ?? true)}
    ${pointReadOffset}
  )`
}

// ---------------------------------------------------------------------------
// Assets ingested from an email attachment
//
// Identification rule -- server-owned provenance only, no model input reaches it. An asset is a
// mail attachment when either record the attachment ingest writes names it:
//   1. an `email_attachment` row of the same tenant links it through `email_attachment.asset_id`
//      (AssetService.prepareEmailAttachmentIngest), whatever that row's `deleted_at`, or
//   2. an `asset_sources` row for it has `source_parent_type` 'email_message' or
//      'email_attachment' (AssetService.initIngest for a mail-sourced ingest; the only other writer
//      is the service-role ingest route).
// Either record alone suffices, so an asset keeps its scope when the other is missing -- an
// `asset_sources` insert that hit its unique key, or an attachment row whose link was cleared.
// An `asset_version` is a mail attachment when its asset is. `asset_entity_links` is not
// provenance: a user may link any workspace document to an email without it becoming mail content.
//
// Ownership: the acting user owns such an asset when a parent email reached through either record
// (`email_attachment.email_message_id`, an `asset_sources` parent email, or the email of an
// `asset_sources` parent attachment) has user_id = actor and source_account_id in the actor's
// active mailboxes -- the same test the email objects above use.
// ---------------------------------------------------------------------------

/** Object types that name a DAM asset; a mail-attachment asset among them is mailbox-scoped. */
export const ASSET_PREPARED_OBJECT_TYPES = ['asset', 'asset_version'] as const

export type AssetPreparedObjectType = (typeof ASSET_PREPARED_OBJECT_TYPES)[number]

export function isAssetPreparedObjectType(
  objectType: unknown
): objectType is AssetPreparedObjectType {
  return (
    typeof objectType === 'string' &&
    (ASSET_PREPARED_OBJECT_TYPES as readonly string[]).includes(objectType)
  )
}

const MAIL_ASSET_SOURCE_PARENT_TYPES = ['email_message', 'email_attachment'] as const

/** The asset id an asset-typed object names: the asset itself, or the asset a version belongs to. */
function assetIdOfObject(objectType: AssetPreparedObjectType, objectId: RawBuilder<unknown>) {
  return objectType === 'asset'
    ? objectId
    : sql<unknown>`(
        SELECT scoped_version.asset_id
        FROM public.asset_versions scoped_version
        WHERE scoped_version.id = ${objectId}
      )`
}

/**
 * True when `assetId` is a mail attachment by either provenance record. Both arms are correlated
 * EXISTS probes on the one asset row being tested, so no statement materialises the tenant's
 * attachment list: `asset_sources` is probed through its `asset_id` index, and `email_attachment`
 * through its tenant-leading unique index until the recommended
 * `idx_email_attachment_asset_id (asset_id) WHERE asset_id IS NOT NULL` exists (migration census).
 */
function mailAttachmentAssetPredicate(assetId: RawBuilder<unknown>, tenantId: string) {
  return sql<boolean>`(EXISTS (
    SELECT 1
    FROM public.email_attachment mail_attachment
    WHERE mail_attachment.tenant_id = ${tenantId}::uuid
      AND mail_attachment.asset_id = ${assetId}
  ) OR EXISTS (
    SELECT 1
    FROM public.asset_sources mail_asset_source
    WHERE mail_asset_source.asset_id = ${assetId}
      AND mail_asset_source.source_parent_type IN (${sql.join(
        MAIL_ASSET_SOURCE_PARENT_TYPES.map((type) => sql.lit(type))
      )})
  ))`
}

/**
 * True when a parent email of `assetId`, by either record, is in an active mailbox readable by the actor `owner`.
 * Each arm is a correlated EXISTS keyed on the asset row; the parent email is reached through the
 * `email_message` primary key.
 */
function ownedMailAttachmentAssetPredicate(
  assetId: RawBuilder<unknown>,
  tenantId: string,
  owner: string,
  humanAssetRead: boolean | undefined,
  allowReadGrants: boolean | undefined,
  use: MailboxUse
) {
  const ownedMessage = sql`owned_message.tenant_id = ${tenantId}::uuid
      AND NOT EXISTS (SELECT 1 FROM public.object_ref removed_mail
        WHERE removed_mail.tenant_id = owned_message.tenant_id
          AND removed_mail.object_type = 'email_message' AND removed_mail.object_id = owned_message.id
          AND removed_mail.privacy_flags ? 'mail_account_archive')
      AND ${humanAssetRead ? sql<boolean>`TRUE` : emailMessageCorrespondencePredicate('owned_message')}
      AND ${mailboxSourcePredicate(use, {
          tenantId: 'owned_message.tenant_id',
          ownerUserId: 'owned_message.user_id',
          sourceAccountId: 'owned_message.source_account_id',
        }, owner, allowReadGrants ?? true)}`
  // Deduplicate the same three provenance paths before the canonical mailbox check, so
  // PostgreSQL plans that account/grant predicate once rather than once per path.
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM (
      SELECT owned_attachment.email_message_id AS parent_email_id
      FROM public.email_attachment owned_attachment
      WHERE owned_attachment.tenant_id = ${tenantId}::uuid
        AND owned_attachment.asset_id = ${assetId}
      UNION
      SELECT owned_source.source_parent_id AS parent_email_id
      FROM public.asset_sources owned_source
      WHERE owned_source.asset_id = ${assetId}
        AND owned_source.source_parent_type = 'email_message'
      UNION
      SELECT parent_attachment.email_message_id AS parent_email_id
      FROM public.asset_sources owned_source
      JOIN public.email_attachment parent_attachment
        ON parent_attachment.id = owned_source.source_parent_id
      WHERE owned_source.asset_id = ${assetId}
        AND owned_source.source_parent_type = 'email_attachment'
        AND parent_attachment.tenant_id = ${tenantId}::uuid
    ) AS parent_emails
    JOIN public.email_message owned_message ON owned_message.id = parent_emails.parent_email_id
    WHERE ${ownedMessage}
  )`
}

/**
 * True for an asset the read may name: any asset that is not a mail attachment, and a mail
 * attachment only when its parent email is in the acting user's owned or explicitly granted active mailboxes. With no
 * acting user or no active mailbox no mail-attachment asset qualifies. An asset outside
 * `access.tenantId`, or an asset id that resolves to nothing, never qualifies (the result is
 * never NULL, so it also holds under NOT).
 *
 * `refs.tenantId` is the tenant column of the row being filtered; `refs.assetId` is the asset id
 * column, or an expression producing it.
 */
export function mailAttachmentAssetAccessPredicate(
  refs: { tenantId: string; assetId: string | RawBuilder<unknown> },
  access: PreparedObjectMailboxAccess
) {
  const assetId = typeof refs.assetId === 'string' ? sql.ref(refs.assetId) : refs.assetId
  const resolvable = sql<boolean>`${sql.ref(refs.tenantId)} = ${access.tenantId}::uuid AND ${assetId} IS NOT NULL`
  const notMailAttachment = sql<boolean>`NOT ${mailAttachmentAssetPredicate(assetId, access.tenantId)}`
  const owner = access.mailboxOwnerUserId
  if (!owner || !access.hasActiveMailbox) {
    return sql<boolean>`COALESCE((${resolvable} AND ${notMailAttachment}), false)`
  }
  return sql<boolean>`COALESCE((${resolvable} AND (${notMailAttachment} OR ${ownedMailAttachmentAssetPredicate(
    assetId,
    access.tenantId,
    owner,
    access.humanAssetRead,
    access.allowReadGrants,
    access.use
  )})), false)`
}

/**
 * Whether the asset is a mail attachment, as a boolean column to select beside the access filter,
 * so a read learns the marker in the statement that already resolved the asset. Never NULL.
 */
export function mailAttachmentAssetFlag(assetId: string | RawBuilder<unknown>, tenantId: string) {
  const asset = typeof assetId === 'string' ? sql.ref(assetId) : assetId
  return sql<boolean>`COALESCE(${mailAttachmentAssetPredicate(asset, tenantId)}, false)`
}

/** Internal minting marker: this readable mail asset needs an explicit grant, not owner access. */
export function mailAttachmentAssetGrantRequiredFlag(
  refs: { tenantId: string; assetId: string | RawBuilder<unknown> },
  access: PreparedObjectMailboxAccess
) {
  return sql<boolean>`(${mailAttachmentAssetFlag(refs.assetId, access.tenantId)}
    AND NOT ${mailAttachmentAssetAccessPredicate(refs, { ...access, allowReadGrants: false })})`
}

/**
 * The same flag for an object_ref row: true or false for an asset or asset version, NULL for every
 * other object type, which carries no asset marker.
 */
function objectMailAttachmentAssetFlag(
  refs: { objectType: string; objectId: string },
  tenantId: string
) {
  const objectType = sql.ref(refs.objectType)
  const objectId = sql.ref(refs.objectId)
  return sql<boolean | null>`CASE ${sql.join(
    ASSET_PREPARED_OBJECT_TYPES.map(
      (type) =>
        sql`WHEN ${objectType} = ${sql.lit(type)} THEN ${mailAttachmentAssetFlag(
          assetIdOfObject(type, objectId),
          tenantId
        )}`
    ),
    sql` `
  )} ELSE NULL END`
}

/** The explicit visibility an asset-typed object carries in a read result. */
export type AssetMailVisibility =
  | {
      scope: 'private_mail_attachment'
      label: string
      detail: string
      shareable: false
    }
  | {
      scope: 'workspace'
      label: string
      detail: string
    }

export const PRIVATE_MAIL_ATTACHMENT_VISIBILITY: AssetMailVisibility = {
  scope: 'private_mail_attachment',
  label: 'Private mail attachment',
  detail:
    'Visible only to the mailbox owner and explicitly authorized mailbox readers. This attachment is not shared with the workspace.',
  shareable: false,
}

export const WORKSPACE_ASSET_VISIBILITY: AssetMailVisibility = {
  scope: 'workspace',
  label: 'Workspace document',
  detail: 'Visible to everyone in this workspace.',
}

/**
 * The marker for an asset whose `mailAttachmentAssetFlag` a read selected. Use it only for an asset
 * that passed the read's access predicate: a private attachment that reaches it passed current mailbox read authority.
 */
export function assetMailVisibility(isMailAttachment: boolean): AssetMailVisibility {
  return isMailAttachment ? PRIVATE_MAIL_ATTACHMENT_VISIBILITY : WORKSPACE_ASSET_VISIBILITY
}

/**
 * True for an object the read may resolve: any object that is neither email-derived, an asset nor a
 * calendar event; a calendar event only for the member it belongs to;
 * an email-derived one only when its source row is in the acting user's owned or explicitly granted active mailboxes; and
 * an asset or asset version only when it is not a mail attachment or its parent email is in those
 * mailboxes, and it is not recognized private Artifact backing. With no acting user or no active
 * mailbox, no email-derived object and no mail-attachment asset qualifies, and no mail row is read
 * for ownership.
 */
export function preparedObjectMailboxAccessPredicate(
  refs: {
    tenantId: string
    objectType: string
    objectId: string
    objectRefId?: string
    sourceProvider?: string
  },
  access: PreparedObjectMailboxAccess,
  knownObjectTypes?: readonly string[],
  { pointRead = false }: { pointRead?: boolean } = {}
) {
  const objectType = sql.ref(refs.objectType)
  const objectId = sql.ref(refs.objectId)
  // A specialized predicate carries its own type guard: a row changed after candidate
  // selection can never fall through an omitted mailbox or asset authorization arm.
  const typeGuard = knownObjectTypes
    ? knownObjectTypes.length
      ? sql<boolean>`${objectType} IN (${sql.join(knownObjectTypes.map((type) => sql.lit(type)))})`
      : sql<boolean>`FALSE`
    : sql<boolean>`TRUE`
  const contactAiVisible = knownObjectTypes && !knownObjectTypes.includes('contact')
    ? sql<boolean>`TRUE`
    : sql<boolean>`(
    ${objectType} IS DISTINCT FROM 'contact'
    OR ${connectorContactAiVisibilityPredicate({
      tenantIdColumn: refs.tenantId,
      contactIdColumn: refs.objectId,
    })}
  )`
  const notMailScoped = sql<boolean>`(${objectType} IS NULL OR ${objectType} NOT IN (${sql.join(
    [
      ...EMAIL_DERIVED_PREPARED_OBJECT_TYPES,
      ...ASSET_PREPARED_OBJECT_TYPES,
      CALENDAR_PREPARED_OBJECT_TYPE,
    ].map((type) => sql.lit(type))
  )}))`
  const owner = access.mailboxOwnerUserId
  const emailArms =
    owner && access.hasActiveMailbox
      ? EMAIL_DERIVED_PREPARED_OBJECT_TYPES.filter(
          (type) => !knownObjectTypes || knownObjectTypes.includes(type)
        ).map(
          (type) =>
            sql<boolean>`(${objectType} = ${sql.lit(type)} AND ${ownedEmailSourcePredicate(
              type,
              refs,
              owner,
              access.allowReadGrants,
              pointRead,
              access.use
            )})`
        )
      : []
  const assetArms = ASSET_PREPARED_OBJECT_TYPES.filter(
    (type) => !knownObjectTypes || knownObjectTypes.includes(type)
  ).map(
    (type) =>
      sql<boolean>`(${objectType} = ${sql.lit(type)} AND ${mailAttachmentAssetAccessPredicate(
        { tenantId: refs.tenantId, assetId: assetIdOfObject(type, objectId) },
        access
      )} AND ${artifactRenderBackingExclusionPredicate(assetIdOfObject(type, objectId))})`
  )
  const calendarArms =
    owner && (!knownObjectTypes || knownObjectTypes.includes(CALENDAR_PREPARED_OBJECT_TYPE))
      ? [
          sql<boolean>`(${objectType} = ${sql.lit(CALENDAR_PREPARED_OBJECT_TYPE)} AND EXISTS (
            SELECT 1 FROM public.calendar_event own_event
            WHERE own_event.tenant_id = ${sql.ref(refs.tenantId)}
              AND own_event.id = ${objectId}
              AND own_event.user_id = ${owner}::uuid
          ))`,
        ]
      : []
  const connectorSourceAccess =
    refs.objectRefId && refs.sourceProvider
      ? connectorSourceObjectVisibilityPredicate({
          objectRefIdColumn: refs.objectRefId,
          sourceProviderColumn: refs.sourceProvider,
          ownerUserId: access.mailboxOwnerUserId,
        })
      : sql<boolean>`TRUE`
  return sql<boolean>`(${typeGuard} AND ${connectorSourceAccess} AND ${contactAiVisible}
    AND ${proactiveSourceVisibility(refs, access.mailboxOwnerUserId)} AND (${sql.join(
    [notMailScoped, ...emailArms, ...assetArms, ...calendarArms],
    sql` OR `
  )}))`
}

/**
 * True for a relation candidate whose target the read may name: the target's declared type and id,
 * and the object_ref it resolved to, must both pass the mailbox access predicate. A foreign email
 * target would otherwise disclose that the message exists, and its label and evidence.
 */
export function preparedRelationCandidateTargetAccessPredicate(
  candidateAlias: string,
  access: PreparedObjectMailboxAccess
) {
  const column = (name: string) => `${candidateAlias}.${name}`
  return sql<boolean>`(${preparedObjectMailboxAccessPredicate(
    {
      tenantId: column('tenant_id'),
      objectType: column('target_object_type'),
      objectId: column('target_object_id'),
    },
    access
  )} AND NOT EXISTS (
    SELECT 1
    FROM public.object_ref target_ref
    WHERE target_ref.tenant_id = ${sql.ref(column('tenant_id'))}
      AND target_ref.id = ${sql.ref(column('target_object_ref_id'))}
      AND NOT ${preparedObjectMailboxAccessPredicate(
        {
          tenantId: 'target_ref.tenant_id',
          objectType: 'target_ref.object_type',
          objectId: 'target_ref.object_id',
          objectRefId: 'target_ref.id',
          sourceProvider: 'target_ref.source_provider',
        },
        access
      )}
  ))`
}

function summarizeMetadataStatus(params: {
  metadataPresent: boolean
  projectionPresent: boolean
  metadataStale: boolean
  detailRequired: boolean
  rawSourceRequired: boolean
  blockingUnknowns: string[]
  payloadStatus?: string | null
  metadataProcessingStatus?: string | null
}): string {
  if (!params.metadataPresent) return 'missing_metadata'
  if (!params.projectionPresent) return 'missing_projection'
  if (params.metadataStale) return 'stale'
  if (params.payloadStatus) return params.payloadStatus
  if (params.detailRequired || params.rawSourceRequired || params.blockingUnknowns.length > 0) {
    return 'incomplete'
  }
  if (params.metadataProcessingStatus === 'completed') return 'complete'
  return 'deterministic_ready'
}

function aggregateMetadataStatus(statuses: string[]): string {
  if (!statuses.length) return 'empty'
  const priority = [
    'missing_metadata',
    'missing_projection',
    'stale',
    'incomplete',
    'partial',
    'deterministic_ready',
    'complete',
  ]
  for (const status of priority) {
    if (statuses.includes(status)) return status
  }
  return statuses[0]
}

export class PreparedObjectReadService {
  constructor(
    private db: Kysely<Database> = getDatabase(),
    /** For SARA: a private calendar event reads as missing, here and as the target of a relation. */
    private readonly forAi = false
  ) {}

  private connectorSourcePredicate(
    tenantId: string,
    alias: string,
    facts?: {
      sourceProviders?: readonly unknown[]
      objectTypes?: readonly unknown[]
    }
  ) {
    const context = getDatabaseTenantContext()
    const ownerUserId = context?.tenantId === tenantId ? (context.userId ?? null) : null
    const sourceProviders = facts?.sourceProviders
    const knownLocalSources = sourceProviders !== undefined && sourceProviders.length > 0 &&
      [...sourceProviders].every(
        (provider) => (provider === null || typeof provider === 'string') && provider !== 'uconnector'
      )
    // This factored gate carries its own source guard. A provider changed after candidate
    // selection cannot fall through the connector-account policy that is absent here.
    const sourceVisible = knownLocalSources
      ? sql<boolean>`${sql.ref(`${alias}.source_provider`)} IS DISTINCT FROM 'uconnector'`
      : connectorSourceObjectVisibilityPredicate({
          objectRefIdColumn: `${alias}.id`,
          sourceProviderColumn: `${alias}.source_provider`,
          ownerUserId,
        })
    const objectTypes = [...(facts?.objectTypes ?? [])]
    const knownNonContact = objectTypes.length > 0 && objectTypes.every(
      (type) => typeof type === 'string' && type !== 'contact'
    )
    // The specialized branch retains its own type guard. Contact provenance is still
    // checked in full whenever the page facts are absent, unknown or contact-capable.
    const contactVisible = knownNonContact
      ? sql<boolean>`${sql.ref(`${alias}.object_type`)} IN (${sql.join(objectTypes.map((type) => sql.lit(type)))})`
      : sql<boolean>`(
          ${sql.ref(`${alias}.object_type`)} IS DISTINCT FROM 'contact'
          OR ${connectorContactAiVisibilityPredicate({
            tenantIdColumn: `${alias}.tenant_id`,
            contactIdColumn: `${alias}.object_id`,
          })}
        )`
    return sql<boolean>`(${sourceVisible} AND ${contactVisible})`
  }

  private visibleSourceObjectRef(tenantId: string, refIdColumn: string) {
    const context = getDatabaseTenantContext()
    const ownerUserId = context?.tenantId === tenantId ? (context.userId ?? null) : null
    const refId = sql.ref(refIdColumn)
    return sql<boolean>`EXISTS (
      SELECT 1 FROM public.object_ref source_ref
      WHERE source_ref.tenant_id = ${tenantId}::uuid AND source_ref.id = ${refId}
        AND source_ref.deleted_at IS NULL
        AND ${connectorSourceObjectVisibilityPredicate({
          objectRefIdColumn: 'source_ref.id',
          sourceProviderColumn: 'source_ref.source_provider',
          ownerUserId,
        })}
        AND (
          source_ref.object_type IS DISTINCT FROM 'contact'
          OR ${connectorContactAiVisibilityPredicate({
            tenantIdColumn: 'source_ref.tenant_id',
            contactIdColumn: 'source_ref.object_id',
          })}
        )
    )`
  }

  private visibleGenericTargetIfPresent(tenantId: string, refIdColumn: string) {
    const refId = sql.ref(refIdColumn)
    return sql<boolean>`NOT EXISTS (
      SELECT 1 FROM public.object_ref generic_target
      WHERE generic_target.tenant_id = ${tenantId}::uuid
        AND generic_target.id = ${refId}
        AND generic_target.source_provider = 'uconnector'
    ) OR ${this.visibleSourceObjectRef(tenantId, refIdColumn)}`
  }

  async listWorkbenchObjectTypes(tenantId: string) {
    // Walk the tenant/type index to each next distinct value instead of visiting every
    // object merely to enumerate its type. There is no fixed type list or result cap.
    const candidateTypes = sql<{ object_type: string }>`(
      WITH RECURSIVE candidate_types(object_type) AS (
        (SELECT type_ref.object_type
         FROM object_ref AS type_ref
         WHERE type_ref.tenant_id = ${tenantId} AND type_ref.deleted_at IS NULL
         ORDER BY type_ref.object_type LIMIT 1)
        UNION ALL
        SELECT next_type.object_type
        FROM candidate_types AS previous_type
        CROSS JOIN LATERAL (
          SELECT type_ref.object_type
          FROM object_ref AS type_ref
          WHERE type_ref.tenant_id = ${tenantId} AND type_ref.deleted_at IS NULL
            AND type_ref.object_type > previous_type.object_type
          ORDER BY type_ref.object_type LIMIT 1
        ) AS next_type
      )
      SELECT object_type FROM candidate_types
    )`.as('types')
    // Every non-contact local ref satisfies the existing source/contact policy under
    // these guards. Keep all enumerated types so unresolved ones still reach that full policy.
    const probes = await this.db
      .selectFrom(candidateTypes)
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom('object_ref as local_ref')
            .select('local_ref.id')
            .where('local_ref.tenant_id', '=', tenantId)
            .where('local_ref.deleted_at', 'is', null)
            .whereRef('local_ref.object_type', '=', 'types.object_type')
            .where('local_ref.object_type', '!=', 'contact')
            .where(sql<boolean>`local_ref.source_provider IS DISTINCT FROM 'uconnector'`)
            .limit(1)
            .as('local_authorized'),
        (join) => join.onTrue()
      )
      .select(['types.object_type', 'local_authorized.id as local_ref_id'])
      .orderBy('types.object_type', 'asc')
      .execute()
    const unresolvedTypes = probes
      .filter((row) => typeof row.local_ref_id !== 'string')
      .map((row) => row.object_type)
    const rows = unresolvedTypes.length
      ? await this.db
          .selectFrom(candidateTypes)
          .where('types.object_type', 'in', unresolvedTypes)
          // Probe only until one authorized object establishes that a type exists. The lateral
          // LIMIT prevents flattening this into an authorized scan of every tenant object,
          // while a type containing only unavailable connector sources is still hidden.
          .innerJoinLateral(
            (eb) =>
              eb
                .selectFrom('object_ref as ref')
                .select('ref.id')
                .where('ref.tenant_id', '=', tenantId)
                .where('ref.deleted_at', 'is', null)
                .whereRef('ref.object_type', '=', 'types.object_type')
                .where(this.connectorSourcePredicate(tenantId, 'ref'))
                .limit(1)
                .as('authorized'),
            (join) => join.onTrue()
          )
          .select('types.object_type')
          .orderBy('types.object_type', 'asc')
          .execute()
      : []
    const visibleTypes = new Set([
      ...probes.filter((row) => typeof row.local_ref_id === 'string').map((row) => row.object_type),
      ...rows.map((row) => row.object_type),
    ])

    return {
      status: 'ok' as const,
      // The complete probe list already has the database's type order and no duplicates.
      object_types: probes
        .filter((row) => visibleTypes.has(row.object_type))
        .map((row) => row.object_type),
      generated_at: new Date().toISOString(),
    }
  }

  async listWorkbenchObjects(
    tenantId: string,
    filters: PreparedObjectWorkbenchListFilters = {},
    mailboxAccess?: PreparedObjectMailboxAccess,
    signal?: AbortSignal
  ) {
    const limit = clampLimit(filters.limit, 50, 200)
    const offset =
      Number.isFinite(filters.offset ?? NaN) && Number(filters.offset) > 0
        ? Math.trunc(Number(filters.offset))
        : 0
    const projectionKey = 'agent_context_v1'

    // Bound expensive source authorization and projection/job work to an indexed candidate
    // page. A candidate is not a visible result: continue past hidden rows until the visible
    // offset and the extra has_more result have actually been found.
    let candidates = this.db
      .selectFrom('object_ref as candidate')
      .select([
        'candidate.id',
        'candidate.object_type',
        'candidate.source_provider',
        // Keep PostgreSQL's microseconds for the keyset cursor; a JS Date loses precision.
        sql<string>`candidate.updated_at::text`.as('cursor_updated_at'),
      ])
      .where('candidate.tenant_id', '=', tenantId)
      .where('candidate.deleted_at', 'is', null)

    if (filters.objectType) {
      candidates = candidates.where('candidate.object_type', '=', filters.objectType)
    }
    const search = filters.query?.trim()
    if (search) {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search)) {
        candidates = candidates.where((eb) =>
          eb.or([eb('candidate.id', '=', search), eb('candidate.object_id', '=', search)])
        )
      } else {
        const pattern = `%${search}%`
        // A fixed type starts at its indexed object refs before reading titles. Use the
        // current ref type rather than trusting a possibly stale metadata type copy.
        const titleMatches = filters.objectType
          ? this.db
              .selectFrom('object_ref as title_ref')
              .innerJoin('prepared_object_metadata as title_metadata', (join) =>
                join
                  .onRef('title_metadata.object_ref_id', '=', 'title_ref.id')
                  .onRef('title_metadata.tenant_id', '=', 'title_ref.tenant_id')
              )
              .select('title_metadata.object_ref_id')
              .where('title_ref.tenant_id', '=', tenantId)
              .where('title_ref.object_type', '=', filters.objectType)
              .where('title_ref.deleted_at', 'is', null)
              .where('title_metadata.title', 'ilike', pattern)
          : this.db
              .selectFrom('prepared_object_metadata')
              .select('object_ref_id')
              .where('tenant_id', '=', tenantId)
              .where('title', 'ilike', pattern)
        candidates = candidates.where((eb) => {
          const matches = [eb('candidate.id', 'in', titleMatches)]
          if (filters.objectType === 'contact') {
            const contacts = this.db
              .selectFrom('contact as contact_match')
              .select('contact_match.id')
              .where('contact_match.tenant_id', '=', tenantId)
              .where(activeContactPredicate('contact_match'))
              .where(contactSearchPredicate({ tenantId }, search, 'contact_match'))
            matches.push(eb('candidate.object_id', 'in', contacts))
          } else if (filters.objectType === 'company') {
            const companies = this.db
              .selectFrom('company')
              .select('id')
              .where('tenant_id', '=', tenantId)
              .where('deleted_at', 'is', null)
              .where('name', 'ilike', pattern)
            matches.push(eb('candidate.object_id', 'in', companies))
          } else if (filters.objectType === 'task') {
            const tasks = this.db
              .selectFrom('task')
              .select('id')
              .where('tenant_id', '=', tenantId)
              .where('deleted_at', 'is', null)
              .where('title', 'ilike', pattern)
            matches.push(eb('candidate.object_id', 'in', tasks))
          }
          if (!filters.objectType || filters.objectType === 'asset') {
            // Keep document-content search, but produce asset IDs once rather than evaluating
            // the asset/text joins for every candidate object. Canonical source authorization
            // still runs below before any matching object or title can leave this service.
            const assetMatches = this.db
              .selectFrom('assets as asset')
              .leftJoin('asset_versions as version', (join) =>
                join
                  .onRef('version.asset_id', '=', 'asset.id')
                  .onRef('version.version_number', '=', 'asset.current_version')
                  .on('version.deleted_at', 'is', null)
              )
              .leftJoin('asset_text as text', 'text.asset_version_id', 'version.id')
              .select('asset.id')
              .where('asset.tenant_id', '=', tenantId)
              .where('asset.deleted_at', 'is', null)
              .where((assetEb) =>
                assetEb.or([
                  assetEb('asset.title', 'ilike', pattern),
                  assetEb('asset.original_filename', 'ilike', pattern),
                  assetEb('text.text_plain', 'ilike', pattern),
                ])
              )
            matches.push(
              eb.and([
                eb('candidate.object_type', '=', 'asset'),
                eb('candidate.object_id', 'in', assetMatches),
              ])
            )
          }
          return eb.or(matches)
        })
      }
    }

    const queryForPage = (pageTypes: readonly string[]) => {
      // The page's type guard is reapplied below. Unrelated display joins cannot supply a
      // title, and avoiding them keeps their planning cost out of this bounded read.
      const titleCases: RawBuilder<unknown>[] = []
      if (pageTypes.includes('contact')) {
        titleCases.push(sql`WHEN 'contact' THEN NULLIF(BTRIM(CONCAT_WS(' ',
          display_contact.first_name, display_contact.last_name)), '')`)
      }
      if (pageTypes.includes('company')) titleCases.push(sql`WHEN 'company' THEN display_company.name`)
      if (pageTypes.includes('task')) titleCases.push(sql`WHEN 'task' THEN display_task.title`)
      const canonicalTitle = titleCases.length
        ? sql<string | null>`CASE ref.object_type ${sql.join(titleCases, sql` `)} ELSE NULL END`
        : sql<string | null>`NULL::text`

      let query = this.db
        .selectFrom('object_ref as ref')
        .leftJoin('prepared_object_metadata as metadata', (join) =>
          join
            .onRef('metadata.object_ref_id', '=', 'ref.id')
            .onRef('metadata.tenant_id', '=', 'ref.tenant_id')
        )
        .$if(pageTypes.includes('contact'), (builder) =>
          builder.leftJoin('contact as display_contact', (join) =>
            join
              .onRef('display_contact.id', '=', 'ref.object_id')
              .onRef('display_contact.tenant_id', '=', 'ref.tenant_id')
              .on('ref.object_type', '=', 'contact')
              .on(activeContactPredicate('display_contact'))
          )
        )
        .$if(pageTypes.includes('company'), (builder) =>
          builder.leftJoin('company as display_company', (join) =>
            join
              .onRef('display_company.id', '=', 'ref.object_id')
              .onRef('display_company.tenant_id', '=', 'ref.tenant_id')
              .on('ref.object_type', '=', 'company')
              .on('display_company.deleted_at', 'is', null)
          )
        )
        .$if(pageTypes.includes('task'), (builder) =>
          builder.leftJoin('task as display_task', (join) =>
            join
              .onRef('display_task.id', '=', 'ref.object_id')
              .onRef('display_task.tenant_id', '=', 'ref.tenant_id')
              .on('ref.object_type', '=', 'task')
              .on('display_task.deleted_at', 'is', null)
          )
        )
        .leftJoin('prepared_object_projection as projection', (join) =>
          join
            .onRef('projection.object_ref_id', '=', 'ref.id')
            .onRef('projection.tenant_id', '=', 'ref.tenant_id')
            .on('projection.projection_key', '=', projectionKey)
        )
        .leftJoin(
          // Resolve the page's jobs through the existing tenant/object index instead of
          // aggregating every job for the tenant. DESC NULLS LAST has MAX(updated_at) semantics.
          sql<{ last_job_at: Date | null }>`LATERAL (
            SELECT job.updated_at AS last_job_at
            FROM object_enrichment_job AS job
            WHERE job.tenant_id = ${tenantId}
              AND job.object_ref_id = ref.id
            ORDER BY job.updated_at DESC NULLS LAST
            LIMIT 1
          )`.as('jobs'),
          (join) => join.onTrue()
        )
        .select([
          'ref.id as object_ref_id',
          'ref.object_type',
          'ref.object_id',
          'ref.source_kind',
          'ref.source_hash',
          'ref.no_ai_usage',
          'ref.ai_enrichment_state',
          'ref.updated_at as object_updated_at',
          canonicalTitle.as('canonical_title'),
          'metadata.title as metadata_title',
          'metadata.processing_status as metadata_processing_status',
          'metadata.source_hash as metadata_source_hash',
          'metadata.expires_at as metadata_expires_at',
          'metadata.detail_required as metadata_detail_required',
          'metadata.safe_to_answer_from_overview',
          'metadata.confidence_score as metadata_confidence_score',
          'projection.projection_payload',
          'projection.status as projection_status',
          'projection.source_hash as projection_source_hash',
          'projection.updated_at as projection_updated_at',
          'jobs.last_job_at',
        ])
        .where('ref.tenant_id', '=', tenantId)
        .where('ref.deleted_at', 'is', null)

      if (filters.objectType) query = query.where('ref.object_type', '=', filters.objectType)
      return query
    }

    const context = getDatabaseTenantContext()
    const connectorOwner = context?.tenantId === tenantId ? (context.userId ?? null) : null
    const sameConnectorPrincipal =
      mailboxAccess && connectorOwner === mailboxAccess.mailboxOwnerUserId

    const mapRows = (rows: Awaited<ReturnType<ReturnType<typeof queryForPage>['execute']>>) =>
      rows.map((row) => {
        const policyBlocked = row.no_ai_usage === true
        const metadataExpired = Boolean(
          row.metadata_expires_at && new Date(row.metadata_expires_at).getTime() <= Date.now()
        )
        const contentCurrent = Boolean(
          !policyBlocked &&
          row.metadata_source_hash === row.source_hash &&
          row.projection_source_hash === row.source_hash &&
          row.metadata_processing_status !== 'stale' &&
          row.metadata_processing_status !== 'blocked_by_policy' &&
          row.projection_status === 'active' &&
          !metadataExpired
        )
        const payload = contentCurrent ? asObject(row.projection_payload) : {}
        const answerability = asObject(payload.answerability)
        const recommendedNextToolCalls = asToolCallArray(payload.recommended_next_tool_calls)
        const missingTools = missingToolMappings(recommendedNextToolCalls)
        const detailRequired =
          policyBlocked ||
          nestedBoolean(payload, 'detail_required') ||
          row.metadata_detail_required === true
        const rawSourceRequired = nestedBoolean(payload, 'raw_source_required')
        const safeToAnswer =
          contentCurrent &&
          (asBoolean(answerability.safe_to_answer_from_metadata) ||
            asBoolean(payload.safe_to_answer_from_metadata) ||
            row.safe_to_answer_from_overview === true) &&
          !detailRequired &&
          !rawSourceRequired
        const blockingUnknowns = uniqueStrings([
          ...asArray(answerability.blocking_unknowns),
          ...asArray(payload.blocking_unknowns),
        ])
        const metadataStale =
          !contentCurrent ||
          row.metadata_source_hash !== row.source_hash ||
          row.projection_source_hash !== row.source_hash ||
          metadataExpired
        const metadataStatus = policyBlocked
          ? 'blocked_by_policy'
          : summarizeMetadataStatus({
              metadataPresent: Boolean(row.metadata_processing_status),
              projectionPresent: Boolean(row.projection_payload),
              metadataStale,
              detailRequired,
              rawSourceRequired,
              blockingUnknowns,
              payloadStatus: firstText(answerability.metadata_status, payload.metadata_status),
              metadataProcessingStatus: row.metadata_processing_status ?? null,
            })

        return {
          object_ref_id: row.object_ref_id,
          object_type: row.object_type,
          object_id: row.object_id,
          source_kind: row.source_kind,
          title: policyBlocked
            ? null
            : !contentCurrent
              ? textOrNull(row.canonical_title)
              : firstText(
                  row.metadata_title,
                  payload.title,
                  payload.summary_short,
                  payload.status_text,
                  payload.digest_text,
                  row.canonical_title
                ),
          safe_to_answer_from_metadata: safeToAnswer,
          detail_required: detailRequired,
          raw_source_required: rawSourceRequired,
          metadata_status: metadataStatus,
          ai_enrichment_state: row.ai_enrichment_state,
          confidence_score: !contentCurrent
            ? 0
            : asNumber(
                answerability.confidence_score ??
                  payload.confidence_score ??
                  row.metadata_confidence_score,
                0
              ),
          missing_tool: missingTools.length > 0,
          missing_tool_mappings: missingTools,
          last_job_at: row.last_job_at ?? null,
          updated_at: row.projection_updated_at ?? row.object_updated_at,
        }
      })

    const matchesFilters = (row: ReturnType<typeof mapRows>[number]) => {
      if (filters.metadataStatus && row.metadata_status !== filters.metadataStatus) return false
      if (filters.detailRequired !== null && filters.detailRequired !== undefined) {
        if (row.detail_required !== filters.detailRequired) return false
      }
      if (filters.rawSourceRequired !== null && filters.rawSourceRequired !== undefined) {
        if (row.raw_source_required !== filters.rawSourceRequired) return false
      }
      if (filters.missingTool !== null && filters.missingTool !== undefined) {
        if (row.missing_tool !== filters.missingTool) return false
      }
      return true
    }

    const objects: ReturnType<typeof mapRows> = []
    const candidateLimit = Math.max(limit + 1, 50)
    let skippedVisible = 0
    let cursor: { id: string; cursor_updated_at: string } | undefined
    while (objects.length <= limit) {
      signal?.throwIfAborted()
      let pageQuery = candidates
      if (cursor) {
        pageQuery = pageQuery.where(sql<boolean>`
          (candidate.updated_at, candidate.id) <
          (${cursor.cursor_updated_at}::timestamptz, ${cursor.id}::uuid)
        `)
      }
      const page = await pageQuery
        .orderBy('candidate.updated_at', 'desc')
        .orderBy('candidate.id', 'desc')
        .limit(candidateLimit)
        .execute()
      if (!page.length) break

      signal?.throwIfAborted()
      const pageTypes = [...new Set(page.map((candidate) => candidate.object_type))]
      const pageSourceProviders = page.map((candidate) => candidate.source_provider)
      const knownLocalSources = pageSourceProviders.every(
        (provider) => (provider === null || typeof provider === 'string') && provider !== 'uconnector'
      )
      const nonMailboxPage = pageTypes.every(
        (type) => !isPersonalPreparedObjectType(type)
      )
      let authorizedPage = queryForPage(pageTypes)
        .where('ref.object_type', 'in', pageTypes)
        .where('ref.id', 'in', page.map((candidate) => candidate.id))
      if (knownLocalSources) {
        authorizedPage = authorizedPage.where(
          sql<boolean>`ref.source_provider IS DISTINCT FROM 'uconnector'`
        )
      }
      // The canonical mailbox helper includes connector/contact checks for the same actor.
      // Preserve both gates for differing actors; specialize only to this bounded page's types.
      if (!mailboxAccess || !sameConnectorPrincipal || nonMailboxPage) {
        authorizedPage = authorizedPage.where(
          this.connectorSourcePredicate(tenantId, 'ref', {
            sourceProviders: pageSourceProviders,
            objectTypes: pageTypes,
          })
        )
      }
      if (mailboxAccess && (!sameConnectorPrincipal || !nonMailboxPage)) {
        authorizedPage = authorizedPage.where(
          preparedObjectMailboxAccessPredicate(
            {
              tenantId: 'ref.tenant_id',
              objectType: 'ref.object_type',
              objectId: 'ref.object_id',
              objectRefId: 'ref.id',
              ...(knownLocalSources ? {} : { sourceProvider: 'ref.source_provider' }),
            },
            mailboxAccess,
            pageTypes
          )
        )
      }
      const rows = await authorizedPage
        .orderBy('ref.updated_at', 'desc')
        .orderBy('ref.id', 'desc')
        .execute()
      signal?.throwIfAborted()
      for (const row of mapRows(rows)) {
        if (!matchesFilters(row)) continue
        if (skippedVisible < offset) {
          skippedVisible += 1
          continue
        }
        objects.push(row)
        if (objects.length > limit) break
      }
      if (page.length < candidateLimit) break
      cursor = page[page.length - 1]!
    }

    return {
      status: 'ok',
      objects: objects.slice(0, limit),
      paging: {
        limit,
        offset,
        has_more: objects.length > limit,
      },
      generated_at: new Date().toISOString(),
    }
  }

  async getWorkbenchInspector(
    tenantId: string,
    selector: PreparedObjectSelector,
    mailboxAccess?: PreparedObjectMailboxAccess
  ) {
    const object = await this.lookupOne(tenantId, selector, {
      projectionKey: 'agent_context_v1',
      includeQuestions: true,
      includeItems: true,
      includeEvidence: false,
      limit: 50,
      mailboxAccess,
    })
    if (!object) return null
    const assetDocumentText =
      object.object_ref.object_type === 'asset'
        ? await this.getAssetDocumentText(tenantId, object.object_ref.object_id)
        : null

    return {
      ...object,
      asset_document_text: assetDocumentText,
      evidence_refs:
        object.object_ref.no_ai_usage || object.status.metadata_stale
          ? []
          : await this.listEvidenceRefs(tenantId, object.object_ref.id, 50),
      evidence: [],
    }
  }

  async getAssetDocumentText(tenantId: string, assetId: string) {
    const asset = await this.db
      .selectFrom('assets as asset')
      .where('asset.work_capture_id', 'is', null)
      .leftJoin('asset_versions as version', (join) =>
        join
          .onRef('version.asset_id', '=', 'asset.id')
          .onRef('version.version_number', '=', 'asset.current_version')
          .on('version.deleted_at', 'is', null)
      )
      .leftJoin('asset_text as text', 'text.asset_version_id', 'version.id')
      .select([
        'asset.id as asset_id',
        'asset.no_ai_usage',
        'version.id as asset_version_id',
        'version.version_number',
        'version.filename',
        'version.mime',
        'version.status as version_status',
        'text.text_plain',
        'text.text_source',
        'text.confidence',
        'text.created_at as text_created_at',
        'text.updated_at as text_updated_at',
        sql<number>`length(regexp_replace(trim(coalesce(text.text_plain, '')), '\\s+', ' ', 'g'))`.as(
          'normalized_char_count'
        ),
      ])
      .where('asset.tenant_id', '=', tenantId)
      .where('asset.id', '=', assetId)
      .where('asset.deleted_at', 'is', null)
      .where(artifactRenderBackingExclusionPredicate('asset.id'))
      .executeTakeFirst()

    if (!asset?.asset_version_id) return null

    const attempts = await this.db
      .selectFrom('asset_text_extraction_attempt')
      .select([
        'id',
        'source',
        'status',
        'quality_state',
        'normalized_char_count',
        'page_count',
        'warnings_json',
        'errors_json',
        'created_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('asset_version_id', '=', asset.asset_version_id)
      .orderBy('created_at', 'desc')
      .limit(5)
      .execute()

    const textPlain =
      !asset.no_ai_usage && typeof asset.text_plain === 'string' ? asset.text_plain : ''
    const normalizedCharCount = Number(asset.normalized_char_count ?? 0) || 0
    const textExists = Boolean(textOrNull(textPlain))

    return {
      asset_id: asset.asset_id,
      asset_version_id: asset.asset_version_id,
      version_number: asset.version_number,
      filename: asset.filename,
      mime: asset.mime,
      version_status: asset.version_status,
      text_exists: textExists,
      readable_for_ai: textExists && !asset.no_ai_usage,
      text_plain: textPlain,
      text_source: asset.text_source ?? null,
      confidence: asset.confidence ?? null,
      normalized_char_count: normalizedCharCount,
      text_created_at: asset.text_created_at ?? null,
      text_updated_at: asset.text_updated_at ?? null,
      extraction_attempts: attempts,
    }
  }

  async getToolMappingSummary(tenantId: string) {
    const mappings = listPreparedObjectDetailToolMappings()
    const projectionRows = await this.db
      .selectFrom('prepared_object_projection as projection')
      .innerJoin('object_ref as ref', 'ref.id', 'projection.object_ref_id')
      .select(['projection.projection_payload', 'ref.object_type'])
      .where('projection.tenant_id', '=', tenantId)
      .where('projection.projection_key', '=', 'agent_context_v1')
      .where('projection.status', '=', 'active')
      .where('ref.deleted_at', 'is', null)
      .where(this.connectorSourcePredicate(tenantId, 'ref'))
      .where('ref.no_ai_usage', '=', false)
      .whereRef('projection.source_hash', '=', 'ref.source_hash')
      .execute()

    const missingCounts = new Map<string, number>()
    for (const row of projectionRows) {
      const payload = asObject(row.projection_payload)
      const calls = asToolCallArray(payload.recommended_next_tool_calls)
      for (const missing of missingToolMappings(calls)) {
        const key = missing.missing_tool ?? `${missing.object_type ?? row.object_type}_lookup_one`
        missingCounts.set(key, (missingCounts.get(key) ?? 0) + 1)
      }
    }

    return {
      status: 'ok',
      mappings: mappings.map((mapping) => ({
        ...mapping,
        missing_projection_count: missingCounts.get(mapping.requested_tool) ?? 0,
      })),
      missing_tool_count: Array.from(missingCounts.values()).reduce((sum, count) => sum + count, 0),
      generated_at: new Date().toISOString(),
    }
  }

  async lookupOne(
    tenantId: string,
    selector: PreparedObjectSelector,
    options: PreparedObjectReadOptions = {}
  ) {
    const objectRef = await this.resolveObjectRef(tenantId, selector, options.mailboxAccess)
    if (!objectRef) return null

    const projectionKey = options.projectionKey || 'agent_context_v1'
    // A user- or model-facing read of an asset says whether it is the reader's private mail
    // attachment or a workspace document, so the owner sees an explicit state rather than an
    // attachment that silently is not there for a colleague. The resolving statement selected the
    // flag; internal tenant-wide reads carry none and omit the marker.
    const assetVisibility =
      options.mailboxAccess && typeof objectRef.mail_attachment_asset === 'boolean'
        ? assetMailVisibility(objectRef.mail_attachment_asset)
        : null
    const [loadedMetadata, loadedProjection, preparationReadiness] = await Promise.all([
      this.db
        .selectFrom('prepared_object_metadata')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', objectRef.id)
        .executeTakeFirst(),
      this.db
        .selectFrom('prepared_object_projection')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', objectRef.id)
        .where('projection_key', '=', projectionKey)
        .executeTakeFirst(),
      new PreparedObjectReadinessService(this.db).evaluate({
        tenantId,
        objectRefId: objectRef.id,
        profile: 'metadata',
      }),
    ])
    const preparedGenerationCurrent =
      !preparationReadiness.tracked || preparationReadiness.status === 'ready'
    const loadedMetadataCurrent = Boolean(
      loadedMetadata &&
      loadedMetadata.source_hash === objectRef.source_hash &&
      loadedMetadata.processing_status !== 'stale' &&
      loadedMetadata.processing_status !== 'blocked_by_policy' &&
      (!loadedMetadata.expires_at || loadedMetadata.expires_at.getTime() > Date.now())
    )
    const loadedProjectionCurrent = Boolean(
      loadedProjection &&
      loadedProjection.source_hash === objectRef.source_hash &&
      loadedProjection.status === 'active'
    )
    const preparedContentCurrent = Boolean(
      !objectRef.no_ai_usage &&
      preparedGenerationCurrent &&
      loadedMetadataCurrent &&
      loadedProjectionCurrent
    )
    const metadata = preparedContentCurrent ? loadedMetadata : undefined
    const projection = preparedContentCurrent ? loadedProjection : undefined
    const metadataStale = Boolean(
      !objectRef.no_ai_usage && (loadedMetadata || loadedProjection) && !preparedContentCurrent
    )

    const payload = asObject(projection?.projection_payload)
    const answerabilityPayload = asObject(payload.answerability)
    const metadataFlags = {
      missing_context_flags: asArray(metadata?.missing_context_flags),
      ambiguity_flags: asArray(metadata?.ambiguity_flags),
      risk_flags: asArray(metadata?.risk_flags),
    }
    const payloadFlags = {
      missing_context_flags: asArray(payload.missing_context_flags),
      ambiguity_flags: asArray(payload.ambiguity_flags),
      risk_flags: asArray(payload.risk_flags),
    }
    const missingContextFlags = uniqueStrings([
      ...metadataFlags.missing_context_flags,
      ...payloadFlags.missing_context_flags,
      ...(!metadata
        ? [metadataStale ? 'prepared_metadata_stale' : 'prepared_metadata_missing']
        : []),
      ...(!projection
        ? [metadataStale ? 'prepared_projection_stale' : 'prepared_projection_missing']
        : []),
      ...(objectRef.no_ai_usage ? ['blocked_by_policy:no_ai_usage'] : []),
    ])
    const ambiguityFlags = uniqueStrings([
      ...metadataFlags.ambiguity_flags,
      ...payloadFlags.ambiguity_flags,
    ])
    const riskFlags = uniqueStrings([...metadataFlags.risk_flags, ...payloadFlags.risk_flags])
    const detailRequired =
      asBoolean(answerabilityPayload.detail_required) ||
      asBoolean(payload.detail_required) ||
      metadata?.detail_required === true ||
      !metadata
    const rawSourceRequired =
      asBoolean(answerabilityPayload.raw_source_required) ||
      asBoolean(payload.raw_source_required) ||
      missingContextFlags.includes('raw_source_required') ||
      ambiguityFlags.includes('raw_source_required')
    const projectionSafeToAnswerFromOverview = asBoolean(payload.safe_to_answer_from_overview)
    const metadataSafeToAnswerFromOverview = metadata?.safe_to_answer_from_overview === true
    const safeToAnswerFromOverview =
      projectionSafeToAnswerFromOverview && metadataSafeToAnswerFromOverview
    const answerabilitySafeToAnswer =
      asBoolean(answerabilityPayload.safe_to_answer_from_metadata) ||
      asBoolean(payload.safe_to_answer_from_metadata)
    const safeToAnswerFromMetadata = Boolean(
      !objectRef.no_ai_usage &&
      (!preparationReadiness.tracked || preparationReadiness.status === 'ready') &&
      metadata &&
      projection &&
      (safeToAnswerFromOverview || answerabilitySafeToAnswer) &&
      !detailRequired &&
      !rawSourceRequired
    )
    const blockingUnknowns = uniqueStrings([
      ...(detailRequired ? missingContextFlags : []),
      ...(rawSourceRequired ? ['raw_source_required'] : []),
      ...asArray(answerabilityPayload.blocking_unknowns),
      ...asArray(payload.blocking_unknowns),
      ...ambiguityFlags,
      ...riskFlags,
    ])
    const payloadMetadataStatus =
      textOrNull(answerabilityPayload.metadata_status) || textOrNull(payload.metadata_status)
    const metadataStatus = objectRef.no_ai_usage
      ? 'blocked_by_policy'
      : summarizeMetadataStatus({
          metadataPresent: Boolean(loadedMetadata),
          projectionPresent: Boolean(loadedProjection),
          metadataStale,
          detailRequired,
          rawSourceRequired,
          blockingUnknowns,
          payloadStatus: payloadMetadataStatus,
          metadataProcessingStatus: loadedMetadata?.processing_status ?? null,
        })
    const confidenceScore = asNumber(
      answerabilityPayload.confidence_score ??
        payload.confidence_score ??
        metadata?.confidence_score,
      0
    )
    const recommendedNextToolCalls = dedupeToolCalls([
      ...asToolCallArray(metadata?.recommended_next_tool_calls),
      ...asToolCallArray(payload.recommended_next_tool_calls),
    ])
    const answerability = {
      safe_to_answer_from_metadata: safeToAnswerFromMetadata,
      detail_required: detailRequired,
      raw_source_required: rawSourceRequired,
      blocking_unknowns: blockingUnknowns,
      confidence_score: confidenceScore,
      metadata_status: metadataStatus,
    }
    const limit = clampLimit(options.limit, 20, 100)
    const [questions, items, evidence, relationCandidates, memoryCandidates] = await Promise.all([
      options.includeQuestions && preparedContentCurrent
        ? this.listQuestions(tenantId, objectRef.id, limit)
        : [],
      options.includeItems && preparedContentCurrent
        ? this.listItems(tenantId, objectRef.id, limit)
        : [],
      options.includeEvidence && preparedContentCurrent
        ? this.listEvidence(tenantId, objectRef.id, limit)
        : [],
      preparedContentCurrent
        ? this.listRelationCandidates(tenantId, objectRef.id, limit, options.mailboxAccess)
        : [],
      preparedContentCurrent ? this.listMemoryCandidates(tenantId, objectRef.id, limit) : [],
    ])

    return {
      source_policy: SOURCE_POLICY,
      object_ref: {
        id: objectRef.id,
        object_type: objectRef.object_type,
        object_id: objectRef.object_id,
        source_kind: objectRef.source_kind,
        source_provider: objectRef.source_provider,
        source_version: objectRef.source_version,
        ai_enrichment_state: objectRef.ai_enrichment_state,
        no_ai_usage: objectRef.no_ai_usage,
        last_enriched_at: objectRef.last_enriched_at,
        next_enrichment_after: objectRef.next_enrichment_after,
        updated_at: objectRef.updated_at,
      },
      ...(assetVisibility ? { visibility: assetVisibility } : {}),
      status: {
        ai_enrichment_state: objectRef.ai_enrichment_state,
        metadata_present: Boolean(metadata),
        projection_present: Boolean(projection),
        metadata_processing_status: metadata?.processing_status ?? null,
        metadata_enrichment_level: metadata?.enrichment_level ?? null,
        projection_status: projection?.status ?? null,
        prepared_at: metadata?.prepared_at ?? null,
        metadata_stale: metadataStale,
        metadata_status: metadataStatus,
        preparation_readiness: preparationReadiness,
      },
      answerability,
      safety: {
        safe_to_answer_from_metadata: safeToAnswerFromMetadata,
        safe_to_answer_from_overview: safeToAnswerFromOverview,
        detail_required: detailRequired,
        detail_reason:
          textOrNull(payload.detail_reason) ||
          metadata?.detail_reason ||
          (!metadata ? 'Prepared metadata missing.' : null),
        raw_source_required: rawSourceRequired,
        blocking_unknowns: blockingUnknowns,
        confidence_score: confidenceScore,
        metadata_status: metadataStatus,
      },
      recommended_next_tool_calls: recommendedNextToolCalls,
      missing_tool_mappings: missingToolMappings(recommendedNextToolCalls),
      metadata: metadata
        ? {
            metadata_version: metadata.metadata_version,
            processing_status: metadata.processing_status,
            enrichment_level: metadata.enrichment_level,
            title: metadata.title,
            short_summary: metadata.short_summary,
            agentic_summary: metadata.agentic_summary,
            semantic_type: metadata.semantic_type,
            intent_level: metadata.intent_level,
            urgency_level: metadata.urgency_level,
            importance_level: metadata.importance_level,
            extracted_people: metadata.extracted_people,
            extracted_companies: metadata.extracted_companies,
            extracted_topics: metadata.extracted_topics,
            extracted_dates: metadata.extracted_dates,
            extracted_locations: metadata.extracted_locations,
            missing_context_flags: missingContextFlags,
            ambiguity_flags: ambiguityFlags,
            risk_flags: riskFlags,
            recommended_next_tool_calls: metadata.recommended_next_tool_calls,
            agentic_reasoning_hints: metadata.agentic_reasoning_hints,
            confidence_score: asNumber(metadata.confidence_score, 0),
            full_enrichment_eligible: metadata.full_enrichment_eligible,
            evidence_count: metadata.evidence_count,
            relation_candidate_count: metadata.relation_candidate_count,
            memory_candidate_count: metadata.memory_candidate_count,
            prepared_at: metadata.prepared_at,
            expires_at: metadata.expires_at,
          }
        : null,
      projection: projection
        ? {
            projection_key: projection.projection_key,
            status: projection.status,
            projection_payload: payload,
            updated_at: projection.updated_at,
          }
        : null,
      questions,
      items,
      evidence,
      evidence_refs: evidence.map((row) => ({
        id: row.id,
        evidence_type: row.evidence_type,
        source_field: row.source_field,
        source_ref: row.source_ref,
        confidence_score: row.confidence_score,
      })),
      relation_candidates: relationCandidates,
      memory_candidates: memoryCandidates,
    }
  }

  async lookupMany(
    tenantId: string,
    selectors: PreparedObjectSelector[],
    options: PreparedObjectReadOptions = {}
  ) {
    const limit = clampLimit(options.limit, 20, 100)
    const selected = selectors.slice(0, limit)
    const refusal = options.mailboxAccess
      ? preparedObjectMailboxRefusal(options.mailboxAccess)
      : null
    const results = await Promise.all(
      selected.map(async (selector, index) => {
        // A selector that names an email-derived type the run cannot read is answered without SQL.
        if (refusal && isEmailDerivedPreparedObjectType(selector.objectType)) {
          return {
            index,
            selector,
            status:
              refusal === 'no_acting_user' ? ('policy_denied' as const) : ('insufficient' as const),
            refusal_reason: refusal,
            prepared_object: null,
          }
        }
        const preparedObject = await this.lookupOne(tenantId, selector, options)
        return {
          index,
          selector,
          status: preparedObject ? ('success' as const) : ('not_found' as const),
          prepared_object: preparedObject,
        }
      })
    )

    return {
      status: 'ok',
      count: results.length,
      results,
      ...(refusal ? { limitations: [preparedObjectMailboxRefusalLimitation(refusal)] } : {}),
    }
  }

  async contextBundle(
    tenantId: string,
    selectors: PreparedObjectSelector[],
    options: PreparedObjectReadOptions = {}
  ) {
    const lookup = await this.lookupMany(tenantId, selectors, {
      projectionKey: options.projectionKey,
      includeQuestions: options.includeQuestions ?? true,
      includeItems: options.includeItems ?? true,
      includeEvidence: options.includeEvidence ?? false,
      limit: options.limit,
      mailboxAccess: options.mailboxAccess,
    })
    const objects = lookup.results
      .map((result) => result.prepared_object)
      .filter((object): object is NonNullable<typeof object> => Boolean(object))
    const recommendedNextToolCalls = dedupeToolCalls(
      objects.flatMap((object) => object.recommended_next_tool_calls)
    )

    return {
      status: 'ok',
      generated_at: new Date().toISOString(),
      source_policy: SOURCE_POLICY,
      object_count: objects.length,
      safe_to_answer_from_metadata:
        objects.length > 0 &&
        objects.every((object) => object.answerability.safe_to_answer_from_metadata),
      detail_required: objects.some((object) => object.answerability.detail_required),
      raw_source_required: objects.some((object) => object.answerability.raw_source_required),
      blocking_unknowns: uniqueStrings(
        objects.flatMap((object) => object.answerability.blocking_unknowns)
      ),
      confidence_score: objects.length
        ? Math.min(...objects.map((object) => object.answerability.confidence_score))
        : 0,
      metadata_status: aggregateMetadataStatus(
        objects.map((object) => object.answerability.metadata_status)
      ),
      answerability: {
        safe_to_answer_from_metadata:
          objects.length > 0 &&
          objects.every((object) => object.answerability.safe_to_answer_from_metadata),
        detail_required: objects.some((object) => object.answerability.detail_required),
        raw_source_required: objects.some((object) => object.answerability.raw_source_required),
        blocking_unknowns: uniqueStrings(
          objects.flatMap((object) => object.answerability.blocking_unknowns)
        ),
        confidence_score: objects.length
          ? Math.min(...objects.map((object) => object.answerability.confidence_score))
          : 0,
        metadata_status: aggregateMetadataStatus(
          objects.map((object) => object.answerability.metadata_status)
        ),
      },
      recommended_next_tool_calls: recommendedNextToolCalls,
      missing_tool_mappings: missingToolMappings(recommendedNextToolCalls),
      objects,
      not_found: lookup.results
        .filter((result) => result.status === 'not_found')
        .map((result) => ({ index: result.index, selector: result.selector })),
      ...(lookup.limitations
        ? {
            not_read: lookup.results
              .filter(
                (result) => result.status === 'policy_denied' || result.status === 'insufficient'
              )
              .map((result) => ({
                index: result.index,
                selector: result.selector,
                status: result.status,
                refusal_reason: 'refusal_reason' in result ? result.refusal_reason : null,
              })),
            limitations: lookup.limitations,
          }
        : {}),
    }
  }

  async getStatus(
    tenantId: string,
    selector: PreparedObjectSelector,
    mailboxAccess?: PreparedObjectMailboxAccess
  ) {
    const object = await this.lookupOne(tenantId, selector, { mailboxAccess })
    return object
      ? {
          source_policy: object.source_policy,
          object_ref: object.object_ref,
          status: object.status,
          answerability: object.answerability,
          safety: object.safety,
          metadata: object.metadata,
        }
      : null
  }

  async getProjection(
    tenantId: string,
    selector: PreparedObjectSelector,
    projectionKey = 'agent_context_v1',
    mailboxAccess?: PreparedObjectMailboxAccess
  ) {
    const object = await this.lookupOne(tenantId, selector, { projectionKey, mailboxAccess })
    return object
      ? {
          source_policy: object.source_policy,
          object_ref: object.object_ref,
          status: object.status,
          answerability: object.answerability,
          safety: object.safety,
          projection: object.projection,
        }
      : null
  }

  async listQuestions(tenantId: string, objectRefId: string, limit = 20) {
    const safeLimit = clampLimit(limit, 20, 100)
    return this.db
      .selectFrom('prepared_object_question')
      .select([
        'id',
        'question_text',
        'question_type',
        'answer_status',
        'confidence_score',
        'evidence',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where(this.visibleSourceObjectRef(tenantId, 'object_ref_id'))
      .orderBy('created_at', 'desc')
      .limit(safeLimit)
      .execute()
  }

  async listItems(tenantId: string, objectRefId: string, limit = 20) {
    const safeLimit = clampLimit(limit, 20, 100)
    return this.db
      .selectFrom('prepared_object_item')
      .select([
        'id',
        'item_type',
        'item_status',
        'label',
        'payload',
        'confidence_score',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where(this.visibleSourceObjectRef(tenantId, 'object_ref_id'))
      .orderBy('created_at', 'desc')
      .limit(safeLimit)
      .execute()
  }

  async listEvidence(tenantId: string, objectRefId: string, limit = 20) {
    const safeLimit = clampLimit(limit, 20, 100)
    const rows = await this.db
      .selectFrom('prepared_object_evidence')
      .select([
        'id',
        'evidence_type',
        'source_field',
        'source_ref',
        'excerpt',
        'payload',
        'confidence_score',
        'created_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where(this.visibleSourceObjectRef(tenantId, 'object_ref_id'))
      .orderBy('created_at', 'desc')
      .limit(safeLimit)
      .execute()

    return rows.map((row) => ({
      ...row,
      excerpt: truncateText(row.excerpt, 500),
    }))
  }

  async listEvidenceRefs(tenantId: string, objectRefId: string, limit = 20) {
    const safeLimit = clampLimit(limit, 20, 100)
    return this.db
      .selectFrom('prepared_object_evidence')
      .select([
        'id',
        'evidence_type',
        'source_field',
        'source_ref',
        'confidence_score',
        'created_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where(this.visibleSourceObjectRef(tenantId, 'object_ref_id'))
      .orderBy('created_at', 'desc')
      .limit(safeLimit)
      .execute()
  }

  async listRelationCandidates(
    tenantId: string,
    objectRefId: string,
    limit = 20,
    mailboxAccess?: PreparedObjectMailboxAccess
  ) {
    const safeLimit = clampLimit(limit, 20, 100)
    let query = this.db
      .selectFrom('prepared_object_relation_candidate')
      .select([
        'id',
        'target_object_ref_id',
        'target_object_type',
        'target_object_id',
        'relation_type',
        'relation_label',
        'confidence_score',
        'candidate_status',
        'candidate_source',
        'evidence',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('source_object_ref_id', '=', objectRefId)
      .where(this.visibleSourceObjectRef(tenantId, 'source_object_ref_id'))
      .where(this.visibleGenericTargetIfPresent(tenantId, 'target_object_ref_id'))
      .where(sql<boolean>`(
        target_object_type IS DISTINCT FROM 'contact'
        OR ${connectorContactAiVisibilityPredicate({
          tenantIdColumn: 'tenant_id',
          contactIdColumn: 'target_object_id',
        })}
      )`)
    if (this.forAi) query = query.where(openObjectReference({ tenantId: 'prepared_object_relation_candidate.tenant_id',
      objectType: 'prepared_object_relation_candidate.target_object_type', objectId: 'prepared_object_relation_candidate.target_object_id' }))
    if (mailboxAccess) {
      query = query.where(
        preparedRelationCandidateTargetAccessPredicate(
          'prepared_object_relation_candidate',
          mailboxAccess
        )
      )
    }
    return query
      .orderBy('confidence_score', 'desc')
      .orderBy('created_at', 'desc')
      .limit(safeLimit)
      .execute()
  }

  async listMemoryCandidates(tenantId: string, objectRefId: string, limit = 20) {
    const safeLimit = clampLimit(limit, 20, 100)
    const rows = await this.db
      .selectFrom('prepared_memory_candidate')
      .select([
        'id',
        'memory_type',
        'memory_text',
        'confidence_score',
        'candidate_status',
        'candidate_source',
        'evidence',
        'ai_knowledge_record_id',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where(this.visibleSourceObjectRef(tenantId, 'object_ref_id'))
      .orderBy('confidence_score', 'desc')
      .orderBy('created_at', 'desc')
      .limit(safeLimit)
      .execute()

    return rows.map((row) => ({
      ...row,
      memory_text: truncateText(row.memory_text, 500),
    }))
  }

  /**
   * The object a selector names, or undefined. Under `mailboxAccess` an email-derived object
   * resolves only from the acting user's owned or explicitly granted active mailboxes; a foreign one reads as missing, and
   * a selector naming an email-derived type the run cannot read at all issues no statement. The row
   * carries `mail_attachment_asset`: under `mailboxAccess`, whether an asset or asset version is a
   * mail attachment (NULL for other object types); without it, always NULL.
   */
  async resolveObjectRef(
    tenantId: string,
    selector: PreparedObjectSelector,
    mailboxAccess?: PreparedObjectMailboxAccess
  ) {
    const hasObjectRefId = Boolean(selector.objectRefId)
    if (!hasObjectRefId && !(selector.objectType && selector.objectId)) {
      throw new Error('VALIDATION_ERROR: Provide objectRefId or objectType plus objectId.')
    }
    if (
      mailboxAccess &&
      !hasObjectRefId &&
      isEmailDerivedPreparedObjectType(selector.objectType) &&
      preparedObjectMailboxRefusal(mailboxAccess)
    ) {
      return undefined
    }

    let query = this.db
      .selectFrom('object_ref as ref')
      .selectAll('ref')
      .select(
        (mailboxAccess
          ? objectMailAttachmentAssetFlag(
              { objectType: 'ref.object_type', objectId: 'ref.object_id' },
              mailboxAccess.tenantId
            )
          : sql<boolean | null>`NULL::boolean`
        ).as('mail_attachment_asset')
      )
      .where('ref.tenant_id', '=', tenantId)
      .where('ref.deleted_at', 'is', null)
      .where(this.connectorSourcePredicate(tenantId, 'ref'))
    query = hasObjectRefId
      ? query.where('ref.id', '=', selector.objectRefId as string)
      : query
          .where('ref.object_type', '=', selector.objectType as string)
          .where('ref.object_id', '=', selector.objectId as string)
    if (this.forAi) query = query.where(openObjectReference({ tenantId: 'ref.tenant_id', objectType: 'ref.object_type', objectId: 'ref.object_id' }))
    if (mailboxAccess) {
      query = query.where(
        preparedObjectMailboxAccessPredicate(
          {
            tenantId: 'ref.tenant_id',
            objectType: 'ref.object_type',
            objectId: 'ref.object_id',
            objectRefId: 'ref.id',
            sourceProvider: 'ref.source_provider',
          },
          mailboxAccess
        )
      )
    }
    return query.executeTakeFirst()
  }
}

export const preparedObjectReadService = new PreparedObjectReadService()
