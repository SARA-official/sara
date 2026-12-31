import { sql, type Kysely, type Transaction } from 'kysely'
import {
  ContactsChannelWriteResultSchema,
  type ContactsChannelWriteResult,
} from '@sara/contracts/src/contacts/channels'
import { getDatabase, type Database, type ContactTable } from '../../../config/database'
import { OperationError } from '../../../utils/errors'
import { auditLogService } from '../../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import { preparedObjectRegistrationService } from '../../prepared-metadata/PreparedObjectRegistrationService'
import {
  ContactLifecycleService,
  deletedAddressError,
  deletedAddressMessage,
} from '../lifecycle/service'
import { recordChannelObservation } from '../provenance/channel-observation'
import { backfillContactChannels } from './backfill'
import { extractLegacyChannels } from './legacy'
import {
  legacyRecord,
  mirrorAddresses,
  mirrorChannels,
  type LegacyRecord,
  type MirrorAddress,
  type MirrorChannel,
} from './legacy-mirror'
import { normalizeChannel, type ChannelType } from './normalize'
import { ChannelWriteError, type UndoRefusal } from './errors'
import { channelUndoReady } from './undo-schema'

export { ChannelWriteError, CHANNEL_ERROR_STATUS, type UndoRefusal } from './errors'

/**
 * The one writer for a contact's channels (email, phone, URL/profile) and postal addresses.
 *
 * Every write runs in one transaction that locks the contact row, refuses a contact in the trash
 * or merged away, checks the contact's `record_version`, first adopts any value the legacy record
 * carries that has no canonical row yet (the backfill for this one contact), then changes the
 * canonical rows (`contact_channel_link`, `contact_postal_address`) under row locks, writes the
 * result through to the legacy JSON (`person.contacts`, `metadata.website`) so every older reader
 * stays correct, records a `manual` field observation per change and an audit entry with the rows
 * before and after.
 *
 * Nothing is overwritten: ending a value sets `valid_to` and keeps the row as history (an ended
 * address still resolves the mail it was used in). Only a value a user typed in by mistake can be
 * removed for good (`undo`): every observation of it is a `manual` one written by a user
 * (`source_ref` `user:…`), so no import, provider, backfill or mail candidate ever reported it,
 * and — for channels — no other contact carries the same value. The database enforces the same
 * rule (V20260919230400); until that migration exists no undo is offered or performed.
 */

export interface ChannelWriteContext {
  tenantId: string
  principalId: string
  actor: RequestActorContext
  /** Server-only automated origin; private source evidence stays in the contact audit. */
  observationOrigin?: { sourceRef: string; authority: 'unknown'; confirmation: 'unknown' }
}

interface LockedContact {
  id: string
  tenant_id: string
  record_version: number
  contacts: ContactTable['contacts'] | null
  metadata: ContactTable['metadata'] | null
  deleted_at: Date | null
  merged_into: string | null
}

interface LinkRow {
  id: string
  point_id: string
  type: ChannelType
  value_raw: string
  value_norm: string
  label: string | null
  is_primary: boolean
  verified: boolean | null
  ambiguous: boolean
  valid_from: Date
  valid_to: Date | null
}

interface AddressRow {
  id: string
  value_raw: string
  line_1: string | null
  line_2: string | null
  locality: string | null
  region: string | null
  postal_code: string | null
  country_code: string | null
  label: string | null
  is_primary: boolean
  valid_from: Date
  valid_to: Date | null
}

interface Rows {
  links: LinkRow[]
  addresses: AddressRow[]
}

interface ObservationDraft {
  channelLinkId?: string | null
  postalAddressId?: string | null
  fieldPath: string
  presence: 'value' | 'empty' | 'missing'
  valueRaw: unknown
  valueNorm?: string | null
  confirmation?: 'confirmed' | 'rejected'
}

type AuditRevision = Parameters<typeof auditLogService.logMutation>[2]['revisions'][number]

interface ChannelChange {
  record: LegacyRecord
  drafts: ObservationDraft[]
  revisions: AuditRevision[]
  id: string | null
  state: ContactsChannelWriteResult['state']
  replacedId?: string | null
}

/** What the identity PATCH hands back to its own person update and audit entry. */
export interface IdentityChannelChange {
  contacts: NonNullable<ContactTable['contacts']>
  drafts: ObservationDraft[]
  revisions: AuditRevision[]
}

export interface ChannelAddInput {
  type: ChannelType
  value_raw: string
  label?: string | null
  primary?: boolean
  verified?: boolean | null
  ambiguous?: boolean
  confirm_deleted_address?: boolean
  expected_version: number
}

export interface ChannelUpdateInput {
  label?: string | null
  primary?: true
  verified?: boolean | null
  expected_version: number
}

type AddressParts = Pick<
  AddressRow,
  'line_1' | 'line_2' | 'locality' | 'region' | 'postal_code' | 'country_code'
>
const ADDRESS_PARTS = [
  'line_1',
  'line_2',
  'locality',
  'region',
  'postal_code',
  'country_code',
] as const

export interface AddressAddInput extends Partial<AddressParts> {
  value_raw?: string
  label?: string | null
  primary?: boolean
  expected_version: number
}

export interface AddressUpdateInput extends Partial<AddressParts> {
  value_raw?: string
  label?: string | null
  primary?: true
  expected_version: number
}

// ── Pure helpers ──────────────────────────────────────────────────────────────────────────────

/** A label as stored: trimmed, blank = none. */
export function storedLabel(label: string | null | undefined): string | null {
  return label?.trim() ? label.trim() : null
}

function part(value: string | null | undefined): string | null {
  return value?.trim() ? value.trim() : null
}

/** The address as one text, from what the user typed or composed line by line from its parts. */
export function composeAddress(input: { value_raw?: string | null } & Partial<AddressParts>) {
  const typed = input.value_raw?.trim()
  if (typed) return typed
  const cityLine = [part(input.postal_code), part(input.locality)].filter(Boolean).join(' ')
  return [
    part(input.line_1),
    part(input.line_2),
    cityLine,
    part(input.region),
    part(input.country_code),
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n')
}

const INVALID_VALUE: Record<ChannelType, string> = {
  email: 'This is not a valid email address',
  phone: 'The phone number is empty',
  url: 'Only http and https links without a user name or password can be saved',
}

const isActive = (row: { valid_to: Date | null }) => row.valid_to === null
const mirrorChannel = (row: LinkRow): MirrorChannel => ({
  raw: row.value_raw,
  norm: row.value_norm,
  label: row.label,
  primary: row.is_primary,
})
const mirrorAddress = (row: AddressRow): MirrorAddress => ({
  raw: row.value_raw,
  label: row.label,
  primary: row.is_primary,
  line_1: row.line_1,
  line_2: row.line_2,
  locality: row.locality,
  region: row.region,
  postal_code: row.postal_code,
  country_code: row.country_code,
})
const linkAudit = (row: LinkRow) => ({
  contact_point_id: row.point_id,
  type: row.type,
  value_raw: row.value_raw,
  label: row.label,
  is_primary: row.is_primary,
  verified: row.verified,
  ambiguous: row.ambiguous,
  valid_from: row.valid_from,
  valid_to: row.valid_to,
})
const addressAudit = (row: AddressRow) => ({
  value_raw: row.value_raw,
  line_1: row.line_1,
  line_2: row.line_2,
  locality: row.locality,
  region: row.region,
  postal_code: row.postal_code,
  country_code: row.country_code,
  label: row.label,
  is_primary: row.is_primary,
  valid_from: row.valid_from,
  valid_to: row.valid_to,
})

function replace<T extends { id: string }>(rows: readonly T[], next: T): T[] {
  return rows.map((row) => (row.id === next.id ? next : row))
}

// ── Statements ────────────────────────────────────────────────────────────────────────────────

const LINK_COLUMNS = sql`l.id, l.contact_point_id AS point_id, l.type, l.value_raw, p.value_norm,
  l.label, l.is_primary, l.verified, l.ambiguous, l.valid_from, l.valid_to`
const ADDRESS_COLUMNS = sql`id, value_raw, line_1, line_2, locality, region, postal_code,
  country_code, label, is_primary, valid_from, valid_to`

/** Locks the contact row; refuses a missing, trashed, merged or changed contact. */
async function lockContact(
  trx: Transaction<Database>,
  tenantId: string,
  contactId: string,
  expectedVersion: number
): Promise<LockedContact> {
  const person = (
    await sql<LockedContact>`
      SELECT p.id, p.tenant_id, p.record_version, p.contacts, p.metadata, p.deleted_at,
        (SELECT r.target_id FROM public.contact_merge_redirect r
          WHERE r.tenant_id = p.tenant_id AND r.source_id = p.id LIMIT 1) AS merged_into
      FROM public.contact p
      WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${contactId}::uuid
      FOR UPDATE OF p
    `.execute(trx)
  ).rows[0]
  if (!person) throw new ChannelWriteError('not_found', 'Contact not found')
  if (person.merged_into) {
    const target = await new ContactLifecycleService(trx).resolveContact(
      tenantId,
      person.merged_into,
      trx
    )
    throw new ChannelWriteError(
      'contact_merged',
      'This contact was merged into another contact; change the channels there',
      { contact_id: target.id }
    )
  }
  if (person.deleted_at)
    throw new ChannelWriteError(
      'CONTACT_IN_TRASH',
      'This contact is in the trash; restore it before changing its channels',
      { contact_id: person.id }
    )
  if (person.record_version !== expectedVersion)
    throw new ChannelWriteError('stale', 'The contact changed since it was read')
  return person
}

async function loadRows(
  trx: Transaction<Database>,
  tenantId: string,
  contactId: string
): Promise<Rows> {
  const links = await sql<LinkRow>`
    SELECT ${LINK_COLUMNS}
    FROM public.contact_channel_link l
    JOIN public.contact_point p ON p.id = l.contact_point_id
    WHERE l.tenant_id = ${tenantId}::uuid AND l.person_id = ${contactId}::uuid
    ORDER BY l.valid_to NULLS FIRST, l.created_at, l.id
    FOR UPDATE OF l
  `.execute(trx)
  const addresses = await sql<AddressRow>`
    SELECT ${ADDRESS_COLUMNS}
    FROM public.contact_postal_address
    WHERE tenant_id = ${tenantId}::uuid AND person_id = ${contactId}::uuid
    ORDER BY valid_to NULLS FIRST, created_at, id
    FOR UPDATE
  `.execute(trx)
  return { links: links.rows, addresses: addresses.rows }
}

/**
 * The canonical rows, after adopting every value the legacy record carries without a current
 * canonical row (written by an older JSON-only path since the backfill): exactly what the
 * backfill does for this contact, so each value shown can be edited or ended.
 */
async function reconcile(trx: Transaction<Database>, person: LockedContact): Promise<Rows> {
  const rows = await loadRows(trx, person.tenant_id, person.id)
  const extraction = extractLegacyChannels({
    id: person.id,
    contacts: person.contacts ?? undefined,
    metadata: person.metadata ?? undefined,
  })
  const links = new Set(rows.links.filter(isActive).map((row) => `${row.type}:${row.value_norm}`))
  const addresses = new Set(rows.addresses.filter(isActive).map((row) => row.value_raw))
  const missing =
    extraction.channels.some((item) => !links.has(`${item.type}:${item.normalized}`)) ||
    extraction.addresses.some((item) => !addresses.has(item.raw))
  if (!missing) return rows
  await backfillContactChannels(trx, person as unknown as ContactTable)
  return loadRows(trx, person.tenant_id, person.id)
}

/** A channel of this contact by its link id, or by the legacy-bridge id the channel read gave. */
function resolveLink(rows: Rows, person: LockedContact, channelId: string): LinkRow | null {
  const direct = rows.links.find((row) => row.id === channelId)
  if (direct) return direct
  const legacy = extractLegacyChannels({
    id: person.id,
    contacts: person.contacts ?? undefined,
    metadata: person.metadata ?? undefined,
  }).channels.find((item) => item.id === channelId)
  if (!legacy) return null
  return (
    rows.links.find(
      (row) => isActive(row) && row.type === legacy.type && row.value_norm === legacy.normalized
    ) ?? null
  )
}

function resolveAddress(rows: Rows, person: LockedContact, addressId: string): AddressRow | null {
  const direct = rows.addresses.find((row) => row.id === addressId)
  if (direct) return direct
  const legacy = extractLegacyChannels({
    id: person.id,
    contacts: person.contacts ?? undefined,
    metadata: person.metadata ?? undefined,
  }).addresses.find((item) => item.id === addressId)
  if (!legacy) return null
  return rows.addresses.find((row) => isActive(row) && row.value_raw === legacy.raw) ?? null
}

export async function upsertPoint(
  trx: Transaction<Database>,
  tenantId: string,
  type: ChannelType,
  norm: string,
  raw: string
): Promise<string> {
  await sql`
    INSERT INTO public.contact_point (tenant_id, type, value_norm, value_raw)
    VALUES (${tenantId}::uuid, ${type}, ${norm}, ${raw})
    ON CONFLICT (tenant_id, type, value_norm) DO NOTHING
  `.execute(trx)
  const point = (
    await sql<{ id: string }>`
      SELECT id FROM public.contact_point
      WHERE tenant_id = ${tenantId}::uuid AND type = ${type} AND value_norm = ${norm}
    `.execute(trx)
  ).rows[0]
  if (!point) throw new Error('Contact point not visible after insert')
  return point.id
}

async function insertLink(
  trx: Transaction<Database>,
  person: LockedContact,
  input: {
    pointId: string
    type: ChannelType
    raw: string
    norm: string
    label: string | null
    primary: boolean
    verified: boolean | null
    ambiguous: boolean
  }
): Promise<LinkRow> {
  const row = (
    await sql<Omit<LinkRow, 'value_norm'>>`
      INSERT INTO public.contact_channel_link
        (tenant_id, person_id, contact_point_id, type, value_raw, label, is_primary, verified,
         ambiguous)
      VALUES (${person.tenant_id}::uuid, ${person.id}::uuid, ${input.pointId}::uuid, ${input.type},
        ${input.raw}, ${input.label}, ${input.primary}, ${input.verified}, ${input.ambiguous})
      RETURNING id, contact_point_id AS point_id, type, value_raw, label, is_primary, verified,
        ambiguous, valid_from, valid_to
    `.execute(trx)
  ).rows[0]
  if (!row) throw new Error('Channel link not visible after insert')
  return { ...row, value_norm: input.norm }
}

async function updateLink(
  trx: Transaction<Database>,
  tenantId: string,
  row: LinkRow
): Promise<void> {
  await sql`
    UPDATE public.contact_channel_link
    SET label = ${row.label}, is_primary = ${row.is_primary}, verified = ${row.verified},
      updated_at = now()
    WHERE tenant_id = ${tenantId}::uuid AND id = ${row.id}::uuid
  `.execute(trx)
}

/** The end is taken from the statement clock, after the row began even when adopted just now. */
async function endLink(trx: Transaction<Database>, tenantId: string, id: string): Promise<Date> {
  const row = (
    await sql<{ valid_to: Date }>`
      UPDATE public.contact_channel_link
      SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond'),
        updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid AND valid_to IS NULL
      RETURNING valid_to
    `.execute(trx)
  ).rows[0]
  if (!row) throw new ChannelWriteError('channel_ended', 'This channel has already ended')
  return row.valid_to
}

async function endAddressRow(
  trx: Transaction<Database>,
  tenantId: string,
  id: string
): Promise<Date> {
  const row = (
    await sql<{ valid_to: Date }>`
      UPDATE public.contact_postal_address
      SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond')
      WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid AND valid_to IS NULL
      RETURNING valid_to
    `.execute(trx)
  ).rows[0]
  if (!row) throw new ChannelWriteError('channel_ended', 'This address has already ended')
  return row.valid_to
}

async function insertAddress(
  trx: Transaction<Database>,
  person: LockedContact,
  input: AddressParts & { raw: string; label: string | null; primary: boolean }
): Promise<AddressRow> {
  const row = (
    await sql<AddressRow>`
      INSERT INTO public.contact_postal_address
        (tenant_id, person_id, value_raw, line_1, line_2, locality, region, postal_code,
         country_code, label, is_primary)
      VALUES (${person.tenant_id}::uuid, ${person.id}::uuid, ${input.raw}, ${input.line_1},
        ${input.line_2}, ${input.locality}, ${input.region}, ${input.postal_code},
        ${input.country_code}, ${input.label}, ${input.primary})
      RETURNING ${ADDRESS_COLUMNS}
    `.execute(trx)
  ).rows[0]
  if (!row) throw new Error('Postal address not visible after insert')
  return row
}

async function updateAddressRow(
  trx: Transaction<Database>,
  tenantId: string,
  row: AddressRow
): Promise<void> {
  await sql`
    UPDATE public.contact_postal_address
    SET label = ${row.label}, is_primary = ${row.is_primary}
    WHERE tenant_id = ${tenantId}::uuid AND id = ${row.id}::uuid
  `.execute(trx)
}

/** The lifecycle refusal every contact creator gives for an address of a deleted contact. */
async function deletedOwner(
  trx: Transaction<Database>,
  tenantId: string,
  contactId: string,
  norm: string
) {
  const found = await new ContactLifecycleService(trx).deletedAddresses(tenantId, [norm], trx)
  const entry = found.get(norm)
  return entry && entry.contact_id !== contactId ? entry : null
}

/** Why a hand-added value cannot be removed for good, or `null` when it can. */
async function undoRefusal(
  trx: Transaction<Database>,
  tenantId: string,
  contactId: string,
  target: { channelLinkId: string; pointId: string } | { postalAddressId: string }
): Promise<UndoRefusal | null> {
  const column = 'channelLinkId' in target ? sql`channel_link_id` : sql`postal_address_id`
  const id = 'channelLinkId' in target ? target.channelLinkId : target.postalAddressId
  const evidence = (
    await sql<{ total: number; foreign: number }>`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE NOT (source_type = 'manual' AND source_ref LIKE 'user:%'))::int
          AS foreign
      FROM public.contact_field_observation
      WHERE tenant_id = ${tenantId}::uuid AND person_id = ${contactId}::uuid
        AND ${column} = ${id}::uuid
    `.execute(trx)
  ).rows[0]
  if (!evidence || evidence.total === 0 || evidence.foreign > 0) return 'not_hand_added'
  if ('channelLinkId' in target) {
    const shared = (
      await sql<{ shared: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM public.contact_channel_link
          WHERE tenant_id = ${tenantId}::uuid AND contact_point_id = ${target.pointId}::uuid
            AND person_id <> ${contactId}::uuid
        ) AS shared
      `.execute(trx)
    ).rows[0]
    if (shared?.shared) return 'shared_value'
  }
  return null
}

const UNDO_MESSAGE: Record<UndoRefusal, string> = {
  not_hand_added:
    'Only a value added here by hand, and reported by no other source, can be removed; end it instead',
  shared_value: 'Another contact carries the same value, so it is not removed; end it instead',
  schema_pending: 'Removing a value for good is not available yet; end it instead',
}

async function recordDrafts(
  trx: Transaction<Database>,
  ctx: ChannelWriteContext,
  contactId: string,
  recordVersion: number,
  drafts: readonly ObservationDraft[]
): Promise<void> {
  for (const draft of drafts)
    await recordChannelObservation(trx, {
      tenantId: ctx.tenantId,
      contactId,
      channelLinkId: draft.channelLinkId ?? null,
      postalAddressId: draft.postalAddressId ?? null,
      fieldPath: draft.fieldPath,
      sourceType: 'manual',
      sourceRef: ctx.observationOrigin?.sourceRef ?? `user:${ctx.principalId}`,
      sourceVersion: String(recordVersion),
      presence: draft.presence,
      valueRaw: draft.presence === 'missing' ? null : draft.valueRaw,
      valueNorm: draft.valueNorm ?? null,
      confidence: 1,
      authority: ctx.observationOrigin?.authority ?? 'user_confirmed',
      confirmation: draft.confirmation ?? ctx.observationOrigin?.confirmation ?? 'confirmed',
    })
}

/** Writes the record through, bumps the contact version, records observations and the audit. */
async function commit(
  trx: Transaction<Database>,
  ctx: ChannelWriteContext,
  person: LockedContact,
  change: ChannelChange
): Promise<number> {
  const before = legacyRecord(person)
  const contactsChanged = JSON.stringify(before.contacts) !== JSON.stringify(change.record.contacts)
  const metadataChanged = JSON.stringify(before.metadata) !== JSON.stringify(change.record.metadata)
  const updated = (
    await sql<{ record_version: number }>`
      UPDATE public.contact SET
        ${contactsChanged ? sql`contacts = ${JSON.stringify(change.record.contacts)}::jsonb,` : sql``}
        ${metadataChanged ? sql`metadata = ${JSON.stringify(change.record.metadata)}::jsonb,` : sql``}
        updated_at = now()
      WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ${person.id}::uuid
      RETURNING record_version
    `.execute(trx)
  ).rows[0]
  if (!updated) throw new ChannelWriteError('not_found', 'Contact not found')
  await recordDrafts(trx, ctx, person.id, updated.record_version, change.drafts)
  const recordRevision: AuditRevision[] =
    contactsChanged || metadataChanged
      ? [
          {
            tableName: 'contact',
            recordPk: person.id,
            op: 'U',
            before: {
              ...(contactsChanged ? { contacts: before.contacts } : {}),
              ...(metadataChanged ? { metadata: before.metadata } : {}),
              record_version: person.record_version,
            },
            after: {
              ...(contactsChanged ? { contacts: change.record.contacts } : {}),
              ...(metadataChanged ? { metadata: change.record.metadata } : {}),
              record_version: updated.record_version,
            },
          },
        ]
      : []
  await auditLogService.logMutation(
    trx,
    resolveMutationContext(ctx.tenantId, {
      ...ctx.actor,
      actorType: ctx.observationOrigin ? ctx.actor.actorType : 'user',
      actorId: ctx.observationOrigin ? ctx.actor.actorId : ctx.principalId,
    }),
    {
      action: 'update',
      entityType: 'contact',
      entityId: person.id,
      revisions: [...change.revisions, ...recordRevision],
    }
  )
  return updated.record_version
}

// ── The writer ────────────────────────────────────────────────────────────────────────────────

export class ContactChannelWriter {
  /** The caller owns commit and the existing post-commit contact registration hooks. */
  constructor(private readonly executor?: Transaction<Database>) {}

  private async run(
    ctx: ChannelWriteContext,
    contactId: string,
    expectedVersion: number,
    op: (trx: Transaction<Database>, person: LockedContact, rows: Rows) => Promise<ChannelChange>
  ): Promise<ContactsChannelWriteResult> {
    const run = async (trx: Transaction<Database>) => {
      const person = await lockContact(trx, ctx.tenantId, contactId, expectedVersion)
      const rows = await reconcile(trx, person)
      const change = await op(trx, person, rows)
      const recordVersion =
        change.state === 'unchanged'
          ? person.record_version
          : await commit(trx, ctx, person, change)
      return {
        contact_id: person.id,
        record_version: recordVersion,
        id: change.id,
        state: change.state,
        ...(change.replacedId ? { replaced_id: change.replacedId } : {}),
      }
    }
    const result = this.executor ? await run(this.executor) : await getDatabase().transaction().execute(run)
    if (!this.executor && result.state !== 'unchanged')
      await preparedObjectRegistrationService
        .registerContactById(ctx.tenantId, contactId)
        .catch(() => undefined)
    return ContactsChannelWriteResultSchema.parse(result)
  }

  // ── Channels ──

  async addChannel(
    ctx: ChannelWriteContext,
    contactId: string,
    input: ChannelAddInput
  ): Promise<ContactsChannelWriteResult> {
    const raw = input.value_raw.trim()
    const norm = normalizeChannel(input.type, raw)
    if (!norm) throw new ChannelWriteError('invalid_value', INVALID_VALUE[input.type])
    const result = await this.run(ctx, contactId, input.expected_version, async (trx, person, rows) => {
      const active = rows.links.filter(isActive)
      const existing = active.find((row) => row.type === input.type && row.value_norm === norm)
      if (existing)
        throw new ChannelWriteError('already_linked', 'This contact already has this value', {
          channel_id: existing.id,
        })
      if (input.type === 'email') {
        const owner = await deletedOwner(trx, ctx.tenantId, person.id, norm)
        if (owner && !(owner.state === 'purged' && input.confirm_deleted_address))
          throw new ChannelWriteError(
            owner.state === 'trash' ? 'CONTACT_IN_TRASH' : 'ADDRESS_SUPPRESSED',
            deletedAddressMessage(owner),
            owner.state === 'trash' ? { contact_id: owner.contact_id } : {}
          )
      }
      const drafts: ObservationDraft[] = []
      const revisions: AuditRevision[] = []
      let links = rows.links
      const currentPrimary = active.find((row) => row.type === input.type && row.is_primary)
      const primary = input.primary ?? !currentPrimary
      const pointId = await upsertPoint(trx, ctx.tenantId, input.type, norm, raw)
      if (primary && currentPrimary) {
        const demoted = { ...currentPrimary, is_primary: false }
        await updateLink(trx, ctx.tenantId, demoted)
        links = replace(links, demoted)
        drafts.push({
          channelLinkId: demoted.id,
          fieldPath: `channels.${demoted.id}.primary`,
          presence: 'value',
          valueRaw: false,
        })
        revisions.push({
          tableName: 'contact_channel_link',
          recordPk: demoted.id,
          op: 'U',
          before: { is_primary: true },
          after: { is_primary: false },
        })
      }
      const added = await insertLink(trx, person, {
        pointId,
        type: input.type,
        raw,
        norm,
        label: storedLabel(input.label),
        primary,
        verified: input.verified ?? null,
        ambiguous: input.ambiguous ?? false,
      })
      links = [...links, added]
      drafts.push({
        channelLinkId: added.id,
        fieldPath: `channels.${added.id}`,
        presence: 'value',
        valueRaw: raw,
        valueNorm: norm,
      })
      revisions.push({
        tableName: 'contact_channel_link',
        recordPk: added.id,
        op: 'I',
        after: linkAudit(added),
      })
      return {
        record: mirrorChannels(legacyRecord(person), input.type, {
          current: links
            .filter((row) => isActive(row) && row.type === input.type)
            .map(mirrorChannel),
          relabel: norm,
        }),
        drafts,
        revisions,
        id: added.id,
        state: 'added',
      }
    })
    return result
  }

  updateChannel(
    ctx: ChannelWriteContext,
    contactId: string,
    channelId: string,
    input: ChannelUpdateInput
  ): Promise<ContactsChannelWriteResult> {
    return this.run(ctx, contactId, input.expected_version, async (trx, person, rows) => {
      const link = resolveLink(rows, person, channelId)
      if (!link)
        throw new ChannelWriteError('channel_not_found', 'This channel is not one of this contact')
      if (!isActive(link))
        throw new ChannelWriteError('channel_ended', 'This channel has ended; it is history now')
      const drafts: ObservationDraft[] = []
      const revisions: AuditRevision[] = []
      let links = rows.links
      const next = { ...link }
      if (input.label !== undefined && storedLabel(input.label) !== link.label) {
        next.label = storedLabel(input.label)
        drafts.push({
          channelLinkId: link.id,
          fieldPath: `channels.${link.id}.label`,
          presence: next.label === null ? 'empty' : 'value',
          valueRaw: next.label,
        })
      }
      if (input.verified !== undefined && input.verified !== link.verified) {
        next.verified = input.verified
        drafts.push({
          channelLinkId: link.id,
          fieldPath: `channels.${link.id}.verified`,
          presence: next.verified === null ? 'empty' : 'value',
          valueRaw: next.verified,
        })
      }
      if (input.primary && !link.is_primary) {
        const currentPrimary = links.find(
          (row) => isActive(row) && row.type === link.type && row.is_primary
        )
        if (currentPrimary) {
          const demoted = { ...currentPrimary, is_primary: false }
          await updateLink(trx, ctx.tenantId, demoted)
          links = replace(links, demoted)
          drafts.push({
            channelLinkId: demoted.id,
            fieldPath: `channels.${demoted.id}.primary`,
            presence: 'value',
            valueRaw: false,
          })
          revisions.push({
            tableName: 'contact_channel_link',
            recordPk: demoted.id,
            op: 'U',
            before: { is_primary: true },
            after: { is_primary: false },
          })
        }
        next.is_primary = true
        drafts.push({
          channelLinkId: link.id,
          fieldPath: `channels.${link.id}.primary`,
          presence: 'value',
          valueRaw: true,
        })
      }
      if (!drafts.length)
        return { record: legacyRecord(person), drafts, revisions, id: link.id, state: 'unchanged' }
      await updateLink(trx, ctx.tenantId, next)
      links = replace(links, next)
      revisions.push({
        tableName: 'contact_channel_link',
        recordPk: link.id,
        op: 'U',
        before: linkAudit(link),
        after: linkAudit(next),
      })
      return {
        record: mirrorChannels(legacyRecord(person), link.type, {
          current: links
            .filter((row) => isActive(row) && row.type === link.type)
            .map(mirrorChannel),
          ...(next.label !== link.label ? { relabel: link.value_norm } : {}),
        }),
        drafts,
        revisions,
        id: link.id,
        state: 'updated',
      }
    })
  }

  endChannel(
    ctx: ChannelWriteContext,
    contactId: string,
    channelId: string,
    expectedVersion: number
  ): Promise<ContactsChannelWriteResult> {
    return this.run(ctx, contactId, expectedVersion, async (trx, person, rows) => {
      const link = resolveLink(rows, person, channelId)
      if (!link)
        throw new ChannelWriteError('channel_not_found', 'This channel is not one of this contact')
      if (!isActive(link))
        throw new ChannelWriteError('channel_ended', 'This channel has already ended')
      const validTo = await endLink(trx, ctx.tenantId, link.id)
      const ended = { ...link, valid_to: validTo }
      const links = replace(rows.links, ended)
      return {
        record: mirrorChannels(legacyRecord(person), link.type, {
          current: links
            .filter((row) => isActive(row) && row.type === link.type)
            .map(mirrorChannel),
          removed: [link.value_norm],
        }),
        drafts: [
          {
            channelLinkId: link.id,
            fieldPath: `channels.${link.id}.valid_to`,
            presence: 'value',
            valueRaw: validTo.toISOString(),
          },
        ],
        revisions: [
          {
            tableName: 'contact_channel_link',
            recordPk: link.id,
            op: 'U',
            before: linkAudit(link),
            after: linkAudit(ended),
          },
        ],
        id: link.id,
        state: 'ended',
      }
    })
  }

  undoChannel(
    ctx: ChannelWriteContext,
    contactId: string,
    channelId: string,
    expectedVersion: number
  ): Promise<ContactsChannelWriteResult> {
    return this.run(ctx, contactId, expectedVersion, async (trx, person, rows) => {
      const link = resolveLink(rows, person, channelId)
      if (!link)
        throw new ChannelWriteError('channel_not_found', 'This channel is not one of this contact')
      if (!(await channelUndoReady(trx)))
        throw new ChannelWriteError('undo_not_allowed', UNDO_MESSAGE.schema_pending, {
          reason: 'schema_pending',
        })
      const refusal = await undoRefusal(trx, ctx.tenantId, person.id, {
        channelLinkId: link.id,
        pointId: link.point_id,
      })
      if (refusal)
        throw new ChannelWriteError('undo_not_allowed', UNDO_MESSAGE[refusal], { reason: refusal })
      const observations = await sql<Record<string, unknown> & { id: string }>`
        DELETE FROM public.contact_field_observation
        WHERE tenant_id = ${ctx.tenantId}::uuid AND person_id = ${person.id}::uuid
          AND channel_link_id = ${link.id}::uuid
        RETURNING id, field_path, source_type, source_ref, source_version, presence, value_raw,
          captured_at
      `.execute(trx)
      const removed = await sql<{ id: string }>`
        DELETE FROM public.contact_channel_link
        WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ${link.id}::uuid
        RETURNING id
      `.execute(trx)
      // The database policy refuses what the check above let through only if evidence arrived
      // in between; the whole write rolls back then.
      if (!removed.rows[0])
        throw new ChannelWriteError('undo_not_allowed', UNDO_MESSAGE.not_hand_added, {
          reason: 'not_hand_added',
        })
      const links = rows.links.filter((row) => row.id !== link.id)
      return {
        record: mirrorChannels(legacyRecord(person), link.type, {
          current: links
            .filter((row) => isActive(row) && row.type === link.type)
            .map(mirrorChannel),
          removed: [link.value_norm],
        }),
        drafts: [
          {
            fieldPath: `channels.${link.id}`,
            presence: 'missing',
            valueRaw: null,
            confirmation: 'rejected',
          },
        ],
        revisions: [
          {
            tableName: 'contact_channel_link',
            recordPk: link.id,
            op: 'D',
            before: linkAudit(link),
          },
          ...observations.rows.map(
            (row): AuditRevision => ({
              tableName: 'contact_field_observation',
              recordPk: row.id,
              op: 'D',
              before: row,
            })
          ),
        ],
        id: null,
        state: 'removed',
      }
    })
  }

  // ── Postal addresses ──

  async addAddress(
    ctx: ChannelWriteContext,
    contactId: string,
    input: AddressAddInput
  ): Promise<ContactsChannelWriteResult> {
    const raw = composeAddress(input)
    if (!raw) throw new ChannelWriteError('invalid_value', 'The address is empty')
    return this.run(ctx, contactId, input.expected_version, async (trx, person, rows) => {
      const active = rows.addresses.filter(isActive)
      const existing = active.find((row) => row.value_raw.trim() === raw)
      if (existing)
        throw new ChannelWriteError('already_linked', 'This contact already has this address', {
          channel_id: existing.id,
        })
      const drafts: ObservationDraft[] = []
      const revisions: AuditRevision[] = []
      let addresses = rows.addresses
      const currentPrimary = active.find((row) => row.is_primary)
      const primary = input.primary ?? !currentPrimary
      if (primary && currentPrimary) {
        const demoted = { ...currentPrimary, is_primary: false }
        await updateAddressRow(trx, ctx.tenantId, demoted)
        addresses = replace(addresses, demoted)
        drafts.push({
          postalAddressId: demoted.id,
          fieldPath: `postal_addresses.${demoted.id}.primary`,
          presence: 'value',
          valueRaw: false,
        })
        revisions.push({
          tableName: 'contact_postal_address',
          recordPk: demoted.id,
          op: 'U',
          before: { is_primary: true },
          after: { is_primary: false },
        })
      }
      const added = await insertAddress(trx, person, {
        raw,
        line_1: part(input.line_1),
        line_2: part(input.line_2),
        locality: part(input.locality),
        region: part(input.region),
        postal_code: part(input.postal_code),
        country_code: part(input.country_code),
        label: storedLabel(input.label),
        primary,
      })
      addresses = [...addresses, added]
      drafts.push({
        postalAddressId: added.id,
        fieldPath: `postal_addresses.${added.id}`,
        presence: 'value',
        valueRaw: raw,
        valueNorm: raw,
      })
      revisions.push({
        tableName: 'contact_postal_address',
        recordPk: added.id,
        op: 'I',
        after: addressAudit(added),
      })
      return {
        record: mirrorAddresses(legacyRecord(person), {
          current: addresses.filter(isActive).map(mirrorAddress),
          relabel: raw,
        }),
        drafts,
        revisions,
        id: added.id,
        state: 'added',
      }
    })
  }

  updateAddress(
    ctx: ChannelWriteContext,
    contactId: string,
    addressId: string,
    input: AddressUpdateInput
  ): Promise<ContactsChannelWriteResult> {
    return this.run(ctx, contactId, input.expected_version, async (trx, person, rows) => {
      const address = resolveAddress(rows, person, addressId)
      if (!address)
        throw new ChannelWriteError('channel_not_found', 'This address is not one of this contact')
      if (!isActive(address))
        throw new ChannelWriteError('channel_ended', 'This address has ended; it is history now')
      const drafts: ObservationDraft[] = []
      const revisions: AuditRevision[] = []
      let addresses = rows.addresses
      const parts: AddressParts = {
        line_1: input.line_1 !== undefined ? part(input.line_1) : address.line_1,
        line_2: input.line_2 !== undefined ? part(input.line_2) : address.line_2,
        locality: input.locality !== undefined ? part(input.locality) : address.locality,
        region: input.region !== undefined ? part(input.region) : address.region,
        postal_code:
          input.postal_code !== undefined ? part(input.postal_code) : address.postal_code,
        country_code:
          input.country_code !== undefined ? part(input.country_code) : address.country_code,
      }
      const partsChanged = ADDRESS_PARTS.some((key) => parts[key] !== address[key])
      const raw =
        input.value_raw !== undefined
          ? composeAddress({ value_raw: input.value_raw, ...parts })
          : partsChanged
            ? composeAddress(parts)
            : address.value_raw
      if (!raw) throw new ChannelWriteError('invalid_value', 'The address is empty')
      const label = input.label !== undefined ? storedLabel(input.label) : address.label
      const primary = input.primary ? true : address.is_primary
      if (input.primary && !address.is_primary) {
        const currentPrimary = addresses.find((row) => isActive(row) && row.is_primary)
        if (currentPrimary) {
          const demoted = { ...currentPrimary, is_primary: false }
          await updateAddressRow(trx, ctx.tenantId, demoted)
          addresses = replace(addresses, demoted)
          drafts.push({
            postalAddressId: demoted.id,
            fieldPath: `postal_addresses.${demoted.id}.primary`,
            presence: 'value',
            valueRaw: false,
          })
          revisions.push({
            tableName: 'contact_postal_address',
            recordPk: demoted.id,
            op: 'U',
            before: { is_primary: true },
            after: { is_primary: false },
          })
        }
      }
      if (raw.trim() !== address.value_raw.trim() || partsChanged) {
        // A corrected address: the old row ends and stays as history, the new one takes over.
        const duplicate = addresses.find(
          (row) => isActive(row) && row.id !== address.id && row.value_raw.trim() === raw
        )
        if (duplicate)
          throw new ChannelWriteError('already_linked', 'This contact already has this address', {
            channel_id: duplicate.id,
          })
        const validTo = await endAddressRow(trx, ctx.tenantId, address.id)
        const ended = { ...address, valid_to: validTo }
        const added = await insertAddress(trx, person, { raw, ...parts, label, primary })
        addresses = [...replace(addresses, ended), added]
        drafts.push(
          {
            postalAddressId: address.id,
            fieldPath: `postal_addresses.${address.id}.valid_to`,
            presence: 'value',
            valueRaw: validTo.toISOString(),
          },
          {
            postalAddressId: added.id,
            fieldPath: `postal_addresses.${added.id}`,
            presence: 'value',
            valueRaw: raw,
            valueNorm: raw,
          }
        )
        revisions.push(
          {
            tableName: 'contact_postal_address',
            recordPk: address.id,
            op: 'U',
            before: addressAudit(address),
            after: addressAudit(ended),
          },
          {
            tableName: 'contact_postal_address',
            recordPk: added.id,
            op: 'I',
            after: addressAudit(added),
          }
        )
        return {
          record: mirrorAddresses(legacyRecord(person), {
            current: addresses.filter(isActive).map(mirrorAddress),
            removed: [address.value_raw],
            relabel: raw,
          }),
          drafts,
          revisions,
          id: added.id,
          state: 'updated',
          replacedId: address.id,
        }
      }
      const next = { ...address, label, is_primary: primary }
      if (next.label !== address.label)
        drafts.push({
          postalAddressId: address.id,
          fieldPath: `postal_addresses.${address.id}.label`,
          presence: next.label === null ? 'empty' : 'value',
          valueRaw: next.label,
        })
      if (next.is_primary !== address.is_primary)
        drafts.push({
          postalAddressId: address.id,
          fieldPath: `postal_addresses.${address.id}.primary`,
          presence: 'value',
          valueRaw: true,
        })
      if (!drafts.length)
        return {
          record: legacyRecord(person),
          drafts,
          revisions,
          id: address.id,
          state: 'unchanged',
        }
      await updateAddressRow(trx, ctx.tenantId, next)
      addresses = replace(addresses, next)
      revisions.push({
        tableName: 'contact_postal_address',
        recordPk: address.id,
        op: 'U',
        before: addressAudit(address),
        after: addressAudit(next),
      })
      return {
        record: mirrorAddresses(legacyRecord(person), {
          current: addresses.filter(isActive).map(mirrorAddress),
          ...(next.label !== address.label ? { relabel: address.value_raw } : {}),
        }),
        drafts,
        revisions,
        id: address.id,
        state: 'updated',
      }
    })
  }

  endAddress(
    ctx: ChannelWriteContext,
    contactId: string,
    addressId: string,
    expectedVersion: number
  ): Promise<ContactsChannelWriteResult> {
    return this.run(ctx, contactId, expectedVersion, async (trx, person, rows) => {
      const address = resolveAddress(rows, person, addressId)
      if (!address)
        throw new ChannelWriteError('channel_not_found', 'This address is not one of this contact')
      if (!isActive(address))
        throw new ChannelWriteError('channel_ended', 'This address has already ended')
      const validTo = await endAddressRow(trx, ctx.tenantId, address.id)
      const ended = { ...address, valid_to: validTo }
      const addresses = replace(rows.addresses, ended)
      return {
        record: mirrorAddresses(legacyRecord(person), {
          current: addresses.filter(isActive).map(mirrorAddress),
          removed: [address.value_raw],
        }),
        drafts: [
          {
            postalAddressId: address.id,
            fieldPath: `postal_addresses.${address.id}.valid_to`,
            presence: 'value',
            valueRaw: validTo.toISOString(),
          },
        ],
        revisions: [
          {
            tableName: 'contact_postal_address',
            recordPk: address.id,
            op: 'U',
            before: addressAudit(address),
            after: addressAudit(ended),
          },
        ],
        id: address.id,
        state: 'ended',
      }
    })
  }

  undoAddress(
    ctx: ChannelWriteContext,
    contactId: string,
    addressId: string,
    expectedVersion: number
  ): Promise<ContactsChannelWriteResult> {
    return this.run(ctx, contactId, expectedVersion, async (trx, person, rows) => {
      const address = resolveAddress(rows, person, addressId)
      if (!address)
        throw new ChannelWriteError('channel_not_found', 'This address is not one of this contact')
      if (!(await channelUndoReady(trx)))
        throw new ChannelWriteError('undo_not_allowed', UNDO_MESSAGE.schema_pending, {
          reason: 'schema_pending',
        })
      const refusal = await undoRefusal(trx, ctx.tenantId, person.id, {
        postalAddressId: address.id,
      })
      if (refusal)
        throw new ChannelWriteError('undo_not_allowed', UNDO_MESSAGE[refusal], { reason: refusal })
      const observations = await sql<Record<string, unknown> & { id: string }>`
        DELETE FROM public.contact_field_observation
        WHERE tenant_id = ${ctx.tenantId}::uuid AND person_id = ${person.id}::uuid
          AND postal_address_id = ${address.id}::uuid
        RETURNING id, field_path, source_type, source_ref, source_version, presence, value_raw,
          captured_at
      `.execute(trx)
      const removed = await sql<{ id: string }>`
        DELETE FROM public.contact_postal_address
        WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ${address.id}::uuid
        RETURNING id
      `.execute(trx)
      if (!removed.rows[0])
        throw new ChannelWriteError('undo_not_allowed', UNDO_MESSAGE.not_hand_added, {
          reason: 'not_hand_added',
        })
      const addresses = rows.addresses.filter((row) => row.id !== address.id)
      return {
        record: mirrorAddresses(legacyRecord(person), {
          current: addresses.filter(isActive).map(mirrorAddress),
          removed: [address.value_raw],
        }),
        drafts: [
          {
            fieldPath: `postal_addresses.${address.id}`,
            presence: 'missing',
            valueRaw: null,
            confirmation: 'rejected',
          },
        ],
        revisions: [
          {
            tableName: 'contact_postal_address',
            recordPk: address.id,
            op: 'D',
            before: addressAudit(address),
          },
          ...observations.rows.map(
            (row): AuditRevision => ({
              tableName: 'contact_field_observation',
              recordPk: row.id,
              op: 'D',
              before: row,
            })
          ),
        ],
        id: null,
        state: 'removed',
      }
    })
  }

  // ── Identity PATCH (v2 editor) ──

  /**
   * The identity PATCH's `email` / `phone`: the primary of that type, through the same rows.
   * The previous primary ends (the record replaced it; it stays as history and keeps resolving
   * its mail); a value the contact already carries becomes the primary, a new one is added as
   * the primary; `null` or blank ends the primary. Runs inside the PATCH's transaction on its
   * locked row; the caller writes `contacts` with its own update and then calls
   * `recordIdentityChanges` with the new version. Errors are the PATCH's own codes.
   */
  async identityChanges(
    trx: Transaction<Database>,
    ctx: ChannelWriteContext,
    person: Pick<ContactTable, 'id' | 'tenant_id' | 'contacts' | 'metadata'>,
    changes: { email?: string | null; phone?: string | null },
    replacementFields?: readonly string[]
  ): Promise<IdentityChannelChange> {
    const locked: LockedContact = {
      id: person.id,
      tenant_id: person.tenant_id,
      record_version: 0,
      contacts: person.contacts ?? null,
      metadata: person.metadata ?? null,
      deleted_at: null,
      merged_into: null,
    }
    const rows = await reconcile(trx, locked)
    let links = rows.links
    let record = legacyRecord(locked)
    const drafts: ObservationDraft[] = []
    const revisions: AuditRevision[] = []
    // Check the complete channel patch before ending or inserting any channel. The outer
    // identity transaction rolls back reconciliation too when any field is refused.
    if (replacementFields !== undefined) {
      for (const type of ['email', 'phone'] as const) {
        if (!Object.hasOwn(changes, type) || changes[type] === undefined) continue
        const raw = changes[type]?.trim() ?? ''
        const norm = raw ? normalizeChannel(type, raw) : null
        const primary = links.find((row) => isActive(row) && row.type === type && row.is_primary)
        if (primary && primary.value_norm !== norm && !replacementFields.includes(type)) {
          throw new OperationError(
            `Replacing filled contact field ${type} requires explicit replacement intent in the current user request. Preserve the existing primary channel; use an additive channel action when requested. No contact change was made.`,
            'CONTACT_REPLACEMENT_INTENT_REQUIRED', 403
          )
        }
      }
    }
    for (const type of ['email', 'phone'] as const) {
      if (!Object.hasOwn(changes, type) || changes[type] === undefined) continue
      const raw = changes[type]?.trim() ?? ''
      const norm = raw ? normalizeChannel(type, raw) : null
      if (raw && !norm) throw new OperationError(INVALID_VALUE[type], 'INVALID_QUERY', 400)
      const active = links.filter((row) => isActive(row) && row.type === type)
      const primary = active.find((row) => row.is_primary)
      if (norm && primary?.value_norm === norm) continue
      const existing = norm ? active.find((row) => row.value_norm === norm) : undefined
      if (type === 'email' && norm && !existing) {
        const owner = await deletedOwner(trx, ctx.tenantId, person.id, norm)
        if (owner) throw deletedAddressError(owner)
      }
      const removed: string[] = []
      if (primary) {
        const validTo = await endLink(trx, ctx.tenantId, primary.id)
        const ended = { ...primary, valid_to: validTo }
        links = replace(links, ended)
        removed.push(primary.value_norm)
        drafts.push({
          channelLinkId: primary.id,
          fieldPath: `channels.${primary.id}.valid_to`,
          presence: 'value',
          valueRaw: validTo.toISOString(),
        })
        revisions.push({
          tableName: 'contact_channel_link',
          recordPk: primary.id,
          op: 'U',
          before: linkAudit(primary),
          after: linkAudit(ended),
        })
      }
      if (existing && norm) {
        const promoted = { ...existing, is_primary: true }
        await updateLink(trx, ctx.tenantId, promoted)
        links = replace(links, promoted)
        drafts.push({
          channelLinkId: existing.id,
          fieldPath: `channels.${existing.id}.primary`,
          presence: 'value',
          valueRaw: true,
        })
        revisions.push({
          tableName: 'contact_channel_link',
          recordPk: existing.id,
          op: 'U',
          before: linkAudit(existing),
          after: linkAudit(promoted),
        })
      } else if (norm) {
        const pointId = await upsertPoint(trx, ctx.tenantId, type, norm, raw)
        const added = await insertLink(trx, locked, {
          pointId,
          type,
          raw,
          norm,
          label: null,
          primary: true,
          verified: null,
          ambiguous: false,
        })
        links = [...links, added]
        drafts.push({
          channelLinkId: added.id,
          fieldPath: `channels.${added.id}`,
          presence: 'value',
          valueRaw: raw,
          valueNorm: norm,
        })
        revisions.push({
          tableName: 'contact_channel_link',
          recordPk: added.id,
          op: 'I',
          after: linkAudit(added),
        })
      }
      record = mirrorChannels(record, type, {
        current: links.filter((row) => isActive(row) && row.type === type).map(mirrorChannel),
        removed,
      })
    }
    return { contacts: record.contacts as NonNullable<ContactTable['contacts']>, drafts, revisions }
  }

  /** Records the identity PATCH's channel observations under the version its update produced. */
  async recordIdentityChanges(
    trx: Transaction<Database>,
    ctx: ChannelWriteContext,
    contactId: string,
    recordVersion: number,
    change: IdentityChannelChange
  ): Promise<void> {
    await recordDrafts(trx, ctx, contactId, recordVersion, change.drafts)
  }
}

export const contactChannelWriter = new ContactChannelWriter()
