import { sql, type Kysely, type Transaction } from 'kysely'
import type {
  ContactsChannelRowAction,
  ContactsChannelRead,
} from '@sara/contracts/src/contacts/channels'
import { getDatabase, type Database, type ContactTable } from '../../../config/database'
import { connectorGenericRecordVisibilityPredicate } from '../../../connectors/ConnectorSourceAuthorization'
import { OperationError } from '../../../utils/errors'
import { recordChannelObservation } from '../provenance/channel-observation'
import { LEGACY_SOURCE_REF, LEGACY_SOURCE_VERSION, legacySourceVersion } from './backfill'
import { extractLegacyChannels, type LegacyExtraction } from './legacy'
import { normalizeChannel, type ChannelType } from './normalize'
import { channelUndoReady } from './undo-schema'
import {
  readContactSourceLinks,
  writeContactSourceLink,
  undoContactSourceLink,
  type ContactSourceLinkContext,
  type ContactSourceLinkInput,
} from './source-link-writes'

interface ChannelRow {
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
  /** Every observation of it is a user's own (`manual`, `user:…`): it was typed in here. */
  hand_added: boolean
  /** Another contact carries (or carried) the same value. */
  shared_elsewhere: boolean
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
  hand_added: boolean
}
interface ObservationRow {
  id: string
  field_path: string
  source_type: 'manual' | 'legacy_import' | 'provider'
  source_ref: string
  source_version: string
  presence: 'value' | 'empty' | 'missing'
  value_raw: unknown | null
  value_norm: string | null
  confidence: number | null
  authority: 'unknown' | 'imported' | 'user_confirmed'
  confirmation: 'unknown' | 'confirmed' | 'rejected'
  extraction_locator: string | null
  captured_at: Date
  valid_at: Date | null
  channel_link_id: string | null
  postal_address_id: string | null
}
interface SourceRow {
  id: string
  external_contact_id: string | null
  uconnector_record_id: string | null
  source_account_id: string
  source_object_id: string
  source_provider: string
  sync_state: string
  ingested_at: Date
  ai_error: unknown | null
  name_quality: string
}

/** Everything one channel read is built from, read once. */
interface LoadedChannels {
  person: Pick<ContactTable, 'id' | 'contacts' | 'metadata'> & {
    record_version: number
    deleted_at: Date | null
    merged_into: string | null
  }
  links: ChannelRow[]
  addresses: AddressRow[]
  observations: ObservationRow[]
  sources: SourceRow[]
  checkpointCompleted: boolean
  restricted: boolean
}

/**
 * How a canonical row came to exist, from its first recorded observation: the legacy backfill,
 * a person's own edit, or a provider. `unrecorded` = no visible observation says.
 */
export type CanonicalOrigin = 'legacy_import' | 'manual' | 'provider' | 'unrecorded'

/** The contact's current canonical channels, for readers that present them (e.g. the detail). */
export interface CurrentChannelState {
  quality: 'complete' | 'partial'
  reason_codes: string[]
  links: Array<{
    id: string
    point_id: string
    type: ChannelType
    value_raw: string
    value_norm: string
    label: string | null
    primary: boolean
    verified: boolean | null
    /** Stored ambiguity, or the address is currently linked to more than one contact. */
    ambiguous: boolean
    origin: CanonicalOrigin
    /** The legacy JSON path the backfill read it from, when it came from there. */
    legacy_field_path: string | null
  }>
  addresses: Array<{
    id: string
    value_raw: string
    primary: boolean
    origin: CanonicalOrigin
  }>
}

const date = (value: Date | null) => value?.toISOString() ?? null
const observationDto = (row: ObservationRow) => ({
  id: row.id,
  field_path: row.field_path,
  source_type: row.source_type,
  source_ref: row.source_ref,
  source_version: row.source_version,
  presence: row.presence,
  value_raw: row.value_raw,
  value_norm: row.value_norm,
  confidence: row.confidence === null ? null : Number(row.confidence),
  authority: row.authority,
  confirmation: row.confirmation,
  extraction_locator: row.extraction_locator,
  captured_at: date(row.captured_at)!,
  valid_at: date(row.valid_at),
})

function originOf(observations: readonly ObservationRow[]): {
  origin: CanonicalOrigin
  fieldPath: string | null
} {
  const first = [...observations].sort(
    (a, b) => a.captured_at.getTime() - b.captured_at.getTime() || a.id.localeCompare(b.id)
  )[0]
  if (!first) return { origin: 'unrecorded', fieldPath: null }
  return {
    origin: first.source_type,
    fieldPath: first.source_type === 'legacy_import' ? first.field_path : null,
  }
}

/**
 * The canonical rows are complete only when the tenant's backfill finished, no legacy value is
 * still waiting outside the canonical rows, the legacy record is known to match them — its
 * current version was observed by the backfill, or it carries exactly the current canonical
 * values (what the channel writer leaves behind after every write) — and no source is hidden
 * from this principal.
 */
function channelCoverage(
  loaded: LoadedChannels,
  legacy: LegacyExtraction
): {
  quality: 'complete' | 'partial'
  reason_codes: string[]
  bridge: LegacyExtraction['channels']
  addressBridge: LegacyExtraction['addresses']
} {
  const canonicalKeys = new Set(
    loaded.links
      .filter((row) => row.valid_to === null)
      .map((row) => `${row.type}:${row.value_norm}`)
  )
  const bridge = legacy.channels.filter(
    (entry) => !canonicalKeys.has(`${entry.type}:${entry.normalized}`)
  )
  const canonicalAddresses = new Set(
    loaded.addresses.filter((row) => row.valid_to === null).map((row) => row.value_raw)
  )
  const addressBridge = legacy.addresses.filter((entry) => !canonicalAddresses.has(entry.raw))
  const currentVersion = legacySourceVersion(loaded.person)
  const currentLegacyObserved = loaded.observations.some(
    (row) => row.source_type === 'legacy_import' && row.source_version === currentVersion
  )
  const legacyKeys = new Set(legacy.channels.map((entry) => `${entry.type}:${entry.normalized}`))
  const legacyAddresses = new Set(legacy.addresses.map((entry) => entry.raw))
  const recordCarriesCanonical =
    loaded.links
      .filter((row) => row.valid_to === null)
      .every((row) => legacyKeys.has(`${row.type}:${row.value_norm}`)) &&
    loaded.addresses
      .filter((row) => row.valid_to === null)
      .every((row) => legacyAddresses.has(row.value_raw))
  const incomplete =
    !loaded.checkpointCompleted ||
    !(currentLegacyObserved || recordCarriesCanonical) ||
    bridge.length > 0 ||
    addressBridge.length > 0
  const reason_codes = [
    ...(incomplete ? ['legacy_backfill_incomplete'] : []),
    ...(loaded.restricted ? ['source_visibility_limited'] : []),
  ]
  return {
    quality: reason_codes.length ? 'partial' : 'complete',
    reason_codes,
    bridge,
    addressBridge,
  }
}

/** Why the principal may not change this contact's channels, or `null` when they may. */
export function channelWriteReason(
  person: { deleted_at: Date | null; merged_into: string | null },
  canWrite: boolean
): NonNullable<ContactsChannelRead['write_reason_code']> | null {
  if (!canWrite) return 'role_read_only'
  if (person.merged_into) return 'contact_merged'
  if (person.deleted_at) return 'contact_in_trash'
  return null
}

/**
 * What the principal may do with one row. A current row can be edited, made primary, ended; a
 * value only the contact record holds so far (`bridge`) is adopted by the writer on its first
 * change, so the same holds for it. Only a hand-added value is offered `undo`, and only once the
 * database allows it (`undoReady`); an ended row offers nothing else.
 */
export function channelRowActions(input: {
  writable: boolean
  ended: boolean
  primary: boolean
  undoable: boolean
}): ContactsChannelRowAction[] {
  if (!input.writable) return []
  if (input.ended) return input.undoable ? ['undo'] : []
  return [
    'edit',
    ...(input.primary ? [] : (['primary'] as const)),
    'end',
    ...(input.undoable ? (['undo'] as const) : []),
  ]
}

export class ContactChannelService {
  readSourceLinks(
    tenantId: string,
    principalId: string,
    contactId: string,
    cursor?: string,
    limit?: number
  ) {
    return readContactSourceLinks(getDatabase(), tenantId, principalId, contactId, cursor, limit)
  }

  async changeSourceLink(
    ctx: ContactSourceLinkContext,
    contactId: string,
    input: ContactSourceLinkInput
  ) {
    const result = await getDatabase()
      .transaction()
      .execute((trx) =>
        writeContactSourceLink(trx, ctx, contactId, input, async () => {
          if (!input.source)
            throw new OperationError('An exact source is required', 'INVALID_QUERY', 400)
          return input.source.kind === 'uconnector_record'
            ? (
                await this.linkGenericRecord(
                  { tenantId: ctx.tenantId, contactId, recordId: input.source.id },
                  trx
                )
              ).id
            : this.linkExternalSource(
                ctx.tenantId,
                contactId,
                ctx.principalId,
                input.source.id,
                trx
              )
        })
      )
    if (result.state === 'changed') await this.refreshLinkedContact(ctx.tenantId, contactId)
    return result
  }

  async undoSourceLink(
    ctx: ContactSourceLinkContext,
    contactId: string,
    linkId: string,
    historyId: string
  ) {
    const result = await getDatabase()
      .transaction()
      .execute((trx) => undoContactSourceLink(trx, ctx, contactId, linkId, historyId))
    if (result.state === 'changed') await this.refreshLinkedContact(ctx.tenantId, contactId)
    return result
  }

  private async refreshLinkedContact(tenantId: string, contactId: string) {
    const { preparedObjectRegistrationService } = await import('../../prepared-metadata')
    await preparedObjectRegistrationService
      .registerContactById(tenantId, contactId)
      .catch(() => undefined)
  }
  private async load(
    tenantId: string,
    contactId: string,
    principalId: string,
    db: Kysely<Database> = getDatabase()
  ): Promise<LoadedChannels> {
    const contactResult = await sql<LoadedChannels['person']>`
      SELECT p.id, p.contacts, p.metadata, p.record_version, p.deleted_at,
        (SELECT r.target_id FROM public.contact_merge_redirect r
          WHERE r.tenant_id = p.tenant_id AND r.source_id = p.id LIMIT 1) AS merged_into
      FROM public.contact p
      WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${contactId}::uuid
    `.execute(db)
    const person = contactResult.rows[0]
    if (!person) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
    // One after another: a detail read runs this on every open, and six parallel statements
    // would hold six pooled connections for one request.
    const linkResult = await sql<ChannelRow>`
      SELECT l.id, l.contact_point_id AS point_id, l.type, l.value_raw,
        p.value_norm, l.label, l.is_primary, l.verified,
        (l.ambiguous OR (SELECT count(DISTINCT x.person_id) > 1
          FROM public.contact_channel_link x WHERE x.tenant_id = l.tenant_id
            AND x.contact_point_id = l.contact_point_id AND x.valid_to IS NULL)) AS ambiguous,
        l.valid_from, l.valid_to,
        (EXISTS (SELECT 1 FROM public.contact_field_observation o
            WHERE o.tenant_id = l.tenant_id AND o.person_id = l.person_id
              AND o.channel_link_id = l.id)
          AND NOT EXISTS (SELECT 1 FROM public.contact_field_observation o
            WHERE o.tenant_id = l.tenant_id AND o.person_id = l.person_id
              AND o.channel_link_id = l.id
              AND NOT (o.source_type = 'manual' AND o.source_ref LIKE 'user:%'))) AS hand_added,
        EXISTS (SELECT 1 FROM public.contact_channel_link x WHERE x.tenant_id = l.tenant_id
          AND x.contact_point_id = l.contact_point_id AND x.person_id <> l.person_id)
          AS shared_elsewhere
      FROM public.contact_channel_link l JOIN public.contact_point p ON p.id = l.contact_point_id
      WHERE l.tenant_id = ${tenantId}::uuid AND l.person_id = ${contactId}::uuid
      ORDER BY l.valid_to NULLS FIRST, l.is_primary DESC, l.created_at, l.id
    `.execute(db)
    const addressResult = await sql<AddressRow>`
      SELECT a.id, a.value_raw, a.line_1, a.line_2, a.locality, a.region, a.postal_code,
        a.country_code, a.label, a.is_primary, a.valid_from, a.valid_to,
        (EXISTS (SELECT 1 FROM public.contact_field_observation o
            WHERE o.tenant_id = a.tenant_id AND o.person_id = a.person_id
              AND o.postal_address_id = a.id)
          AND NOT EXISTS (SELECT 1 FROM public.contact_field_observation o
            WHERE o.tenant_id = a.tenant_id AND o.person_id = a.person_id
              AND o.postal_address_id = a.id
              AND NOT (o.source_type = 'manual' AND o.source_ref LIKE 'user:%'))) AS hand_added
      FROM public.contact_postal_address a
      WHERE a.tenant_id = ${tenantId}::uuid AND a.person_id = ${contactId}::uuid
      ORDER BY a.valid_to NULLS FIRST, a.is_primary DESC, a.created_at, a.id
    `.execute(db)
    const observationResult = await sql<ObservationRow>`
      SELECT o.id, o.field_path, o.source_type, o.source_ref, o.source_version,
        o.presence, o.value_raw, o.value_norm, o.confidence, o.authority,
        o.confirmation, o.extraction_locator, o.captured_at, o.valid_at, o.channel_link_id,
        o.postal_address_id
      FROM public.contact_field_observation o
      LEFT JOIN public.contact_source_link s ON s.id = o.source_link_id
      LEFT JOIN public.external_contact e ON e.id = s.external_contact_id
      WHERE o.tenant_id = ${tenantId}::uuid AND o.person_id = ${contactId}::uuid
        AND (o.source_link_id IS NULL OR (s.unlinked_at IS NULL AND s.person_id=o.person_id AND (e.user_id = ${principalId}::uuid
          OR ${connectorGenericRecordVisibilityPredicate({
            recordIdColumn: 's.uconnector_record_id',
            tenantIdColumn: 's.tenant_id',
            ownerUserId: principalId,
          })})))
      ORDER BY o.captured_at, o.id
    `.execute(db)
    const sourceResult = await sql<SourceRow>`
      SELECT s.id, s.external_contact_id, s.uconnector_record_id,
        COALESCE(e.source_account_id, generic_account.id) AS source_account_id,
        COALESCE(e.source_object_id, generic_record.external_id) AS source_object_id,
        COALESCE(e.source_provider::text, generic_account.connector_key, s.source_provider) AS source_provider,
        COALESCE(e.sync_state::text, 'unknown') AS sync_state,
        COALESCE(e.ingested_at, generic_record.last_synced_at) AS ingested_at,
        e.ai_error, s.name_quality
      FROM public.contact_source_link s
      LEFT JOIN public.external_contact e ON e.id = s.external_contact_id
      LEFT JOIN public.integration_account native_account ON native_account.id = e.source_account_id
      LEFT JOIN public.uconnector_record generic_record
        ON generic_record.id = s.uconnector_record_id AND generic_record.tenant_id = s.tenant_id
      LEFT JOIN public.uconnector_connection generic_legacy
        ON generic_legacy.id = generic_record.connection_id
       AND generic_legacy.tenant_id = generic_record.tenant_id
      LEFT JOIN public.integration_account generic_account
        ON generic_account.id = generic_legacy.canonical_account_id
       AND generic_account.tenant_id = generic_legacy.tenant_id
      WHERE s.tenant_id = ${tenantId}::uuid AND s.person_id = ${contactId}::uuid
        AND s.unlinked_at IS NULL
        AND (
          (e.id IS NOT NULL AND e.tenant_id = ${tenantId}::uuid
            AND e.user_id = ${principalId}::uuid
            AND native_account.tenant_id = ${tenantId}::uuid
            AND native_account.user_id = ${principalId}::uuid
            AND native_account.provider = e.source_provider::text)
          OR ${connectorGenericRecordVisibilityPredicate({
            recordIdColumn: 's.uconnector_record_id',
            tenantIdColumn: 's.tenant_id',
            ownerUserId: principalId,
          })}
        )
      ORDER BY s.linked_at, s.id
    `.execute(db)
    const checkpointResult = await sql<{ completed_at: Date | null }>`
      SELECT completed_at FROM public.contact_channel_backfill_checkpoint
      WHERE tenant_id = ${tenantId}::uuid AND source_ref = ${LEGACY_SOURCE_REF}
        AND source_version = ${LEGACY_SOURCE_VERSION}
    `.execute(db)
    const visibilityResult = await sql<{ restricted: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM public.contact_source_link s
        JOIN public.external_contact e ON e.id = s.external_contact_id
        WHERE s.tenant_id = ${tenantId}::uuid AND s.person_id = ${contactId}::uuid
          AND s.unlinked_at IS NULL
          AND e.tenant_id = ${tenantId}::uuid AND e.user_id <> ${principalId}::uuid
      ) OR EXISTS (
        SELECT 1 FROM public.contact_source_link s
        WHERE s.tenant_id = ${tenantId}::uuid AND s.person_id = ${contactId}::uuid
          AND s.unlinked_at IS NULL
          AND s.uconnector_record_id IS NOT NULL
          AND NOT ${connectorGenericRecordVisibilityPredicate({
            recordIdColumn: 's.uconnector_record_id',
            tenantIdColumn: 's.tenant_id',
            ownerUserId: principalId,
          })}
      ) AS restricted
    `.execute(db)
    return {
      person,
      links: linkResult.rows,
      addresses: addressResult.rows,
      observations: observationResult.rows,
      sources: sourceResult.rows,
      checkpointCompleted: !!checkpointResult.rows[0]?.completed_at,
      restricted: visibilityResult.rows[0]?.restricted ?? false,
    }
  }

  /**
   * Canonical rows and an honest bridge for JSON values not yet backfilled, with what the
   * principal may do: `access.canWrite` is the role rule (`canWriteContacts`); the contact's
   * lifecycle and merge state and each row decide the rest. Without `access` no action is
   * evaluated and the fields are left out.
   */
  async read(
    tenantId: string,
    contactId: string,
    principalId: string,
    access?: { canWrite: boolean }
  ) {
    const db = getDatabase()
    const loaded = await this.load(tenantId, contactId, principalId, db)
    const legacy = extractLegacyChannels(loaded.person)
    const coverage = channelCoverage(loaded, legacy)
    const { bridge, addressBridge } = coverage
    const writeReason = access ? channelWriteReason(loaded.person, access.canWrite) : null
    const writable = Boolean(access) && writeReason === null
    const undoReady = writable ? await channelUndoReady(db) : false
    const rowActions = (row: {
      valid_to: Date | null
      primary: boolean
      undoable: boolean
    }): { actions?: ContactsChannelRowAction[] } =>
      access
        ? {
            actions: channelRowActions({
              writable,
              ended: row.valid_to !== null,
              primary: row.primary,
              undoable: undoReady && row.undoable,
            }),
          }
        : {}
    const primaryTypes = new Set(
      loaded.links.filter((row) => row.valid_to === null && row.is_primary).map((row) => row.type)
    )
    // A value waiting for the backfill may already be in the tenant's address registry: its
    // `contact_point` id is then a real filter key (Communication accepts any registered value
    // this contact carries), even before the contact's own link row exists.
    const registered = new Map<string, string>()
    if (bridge.length) {
      const points = await sql<{ id: string; type: ChannelType; value_norm: string }>`
        SELECT id, type, value_norm FROM public.contact_point
        WHERE tenant_id = ${tenantId}::uuid
          AND (type, value_norm) IN (${sql.join(
            bridge.map((entry) => sql`(${entry.type}::text, ${entry.normalized}::text)`)
          )})
      `.execute(db)
      for (const point of points.rows) registered.set(`${point.type}:${point.value_norm}`, point.id)
    }
    const observations = loaded.observations.map(observationDto)
    const observedValues = new Map<string, Set<string>>()
    for (const row of loaded.observations) {
      if (row.presence !== 'value' || row.value_norm === null) continue
      const values = observedValues.get(row.field_path) ?? new Set<string>()
      values.add(row.value_norm)
      observedValues.set(row.field_path, values)
    }
    const review = [
      ...legacy.review,
      ...[...observedValues]
        .filter(([, values]) => values.size > 1)
        .map(([field_path]) => ({ field_path, reason: 'source_conflict' })),
    ]
    const channels = [
      ...loaded.links.map((row) => ({
        id: row.id,
        point_id: row.point_id,
        type: row.type,
        value_raw: row.value_raw,
        value_norm: row.value_norm,
        label: row.label,
        primary: row.is_primary,
        verified: row.verified,
        ambiguous: row.ambiguous,
        valid_from: date(row.valid_from),
        valid_to: date(row.valid_to),
        provenance: 'canonical' as const,
        observations: loaded.observations
          .filter((item) => item.channel_link_id === row.id)
          .map(observationDto),
        origin: originOf(loaded.observations.filter((item) => item.channel_link_id === row.id))
          .origin,
        ...rowActions({
          valid_to: row.valid_to,
          primary: row.is_primary,
          undoable: row.hand_added && !row.shared_elsewhere,
        }),
      })),
      ...bridge.map((row) => ({
        id: row.id,
        point_id: registered.get(`${row.type}:${row.normalized}`) ?? null,
        type: row.type,
        value_raw: row.raw,
        value_norm: row.normalized,
        label: row.label,
        primary: row.primary && !primaryTypes.has(row.type),
        verified: null,
        ambiguous: false,
        valid_from: null,
        valid_to: null,
        provenance: 'legacy_bridge' as const,
        observations: [],
        origin: null,
        ...rowActions({
          valid_to: null,
          primary: row.primary && !primaryTypes.has(row.type),
          undoable: false,
        }),
      })),
    ]
    const postalAddresses = [
      ...loaded.addresses.map((row) => ({
        id: row.id,
        value_raw: row.value_raw,
        line_1: row.line_1,
        line_2: row.line_2,
        locality: row.locality,
        region: row.region,
        postal_code: row.postal_code,
        country_code: row.country_code,
        label: row.label,
        primary: row.is_primary,
        valid_from: date(row.valid_from),
        valid_to: date(row.valid_to),
        provenance: 'canonical' as const,
        origin: originOf(loaded.observations.filter((item) => item.postal_address_id === row.id))
          .origin,
        ...rowActions({
          valid_to: row.valid_to,
          primary: row.is_primary,
          undoable: row.hand_added,
        }),
      })),
      ...addressBridge.map((row) => ({
        id: row.id,
        value_raw: row.raw,
        line_1: row.line1,
        line_2: row.line2,
        locality: row.locality,
        region: row.region,
        postal_code: row.postalCode,
        country_code: row.countryCode,
        label: row.label,
        primary:
          row.primary &&
          !loaded.addresses.some((item) => item.is_primary && item.valid_to === null),
        valid_from: null,
        valid_to: null,
        provenance: 'legacy_bridge' as const,
        origin: null,
        ...rowActions({
          valid_to: null,
          primary:
            row.primary &&
            !loaded.addresses.some((item) => item.is_primary && item.valid_to === null),
          undoable: false,
        }),
      })),
    ]
    return {
      contact_id: contactId,
      quality: coverage.quality,
      reason_codes: coverage.reason_codes,
      channels,
      postal_addresses: postalAddresses,
      sources: loaded.sources.map((row) => ({
        id: row.id,
        external_contact_id: row.external_contact_id,
        uconnector_record_id: row.uconnector_record_id,
        source_account_id: row.source_account_id,
        source_object_id: row.source_object_id,
        source_provider: row.source_provider,
        sync_state: row.sync_state,
        last_read_at: date(row.ingested_at),
        error: row.ai_error ? 'source_error' : null,
        name_quality: row.name_quality,
      })),
      field_observations: observations,
      review,
      record_version: loaded.person.record_version,
      ...(access
        ? {
            actions: writable ? (['channel.add', 'postal_address.add'] as const).slice() : [],
            write_reason_code: writeReason,
          }
        : {}),
    }
  }

  /**
   * The contact's current canonical rows with their origin, for presenters that merge them with
   * the legacy record: only rows without an end date, each with where it first came from.
   */
  async current(
    tenantId: string,
    contactId: string,
    principalId: string,
    db: Kysely<Database> = getDatabase()
  ): Promise<CurrentChannelState> {
    const loaded = await this.load(tenantId, contactId, principalId, db)
    const coverage = channelCoverage(loaded, extractLegacyChannels(loaded.person))
    return {
      quality: coverage.quality,
      reason_codes: coverage.reason_codes,
      links: loaded.links
        .filter((row) => row.valid_to === null)
        .map((row) => {
          const { origin, fieldPath } = originOf(
            loaded.observations.filter((item) => item.channel_link_id === row.id)
          )
          return {
            id: row.id,
            point_id: row.point_id,
            type: row.type,
            value_raw: row.value_raw,
            value_norm: row.value_norm,
            label: row.label,
            primary: row.is_primary,
            verified: row.verified,
            ambiguous: row.ambiguous,
            origin,
            legacy_field_path: fieldPath,
          }
        }),
      addresses: loaded.addresses
        .filter((row) => row.valid_to === null)
        .map((row) => ({
          id: row.id,
          value_raw: row.value_raw,
          primary: row.is_primary,
          origin: originOf(loaded.observations.filter((item) => item.postal_address_id === row.id))
            .origin,
        })),
    }
  }

  async linkExternalSource(
    tenantId: string,
    contactId: string,
    principalId: string,
    externalContactId: string,
    executor?: Kysely<Database> | Transaction<Database>
  ): Promise<string> {
    const db = executor ?? getDatabase()
    const result = await sql<{ id: string }>`
      INSERT INTO public.contact_source_link
        (tenant_id, person_id, external_contact_id, source_account_id,
         source_object_id, source_provider)
      SELECT e.tenant_id, ${contactId}::uuid, e.id, e.source_account_id,
        e.source_object_id, e.source_provider::text
      FROM public.external_contact e
      JOIN public.contact p ON p.id = ${contactId}::uuid AND p.tenant_id = e.tenant_id
      JOIN public.integration_account a ON a.id = e.source_account_id
        AND a.tenant_id = e.tenant_id AND a.user_id = e.user_id
        AND a.provider = e.source_provider::text
      WHERE e.id = ${externalContactId}::uuid AND e.tenant_id = ${tenantId}::uuid
        AND e.user_id = ${principalId}::uuid
      ON CONFLICT (tenant_id, person_id, external_contact_id)
      DO UPDATE SET source_object_id = EXCLUDED.source_object_id
      WHERE contact_source_link.unlinked_at IS NULL
      RETURNING id
    `.execute(db)
    if (!result.rows[0])
      throw new OperationError('Source not found or not accessible', 'NOT_FOUND', 404)
    return result.rows[0].id
  }

  /** Link an explicitly imported workspace contact to one live generic source record. */
  async linkGenericRecord(
    input: { tenantId: string; contactId: string; recordId: string },
    executor?: Kysely<Database> | Transaction<Database>
  ): Promise<{ id: string; sourceRef: string; sourceVersion: string }> {
    const run = async (db: Kysely<Database> | Transaction<Database>) => {
      const contact = await sql<{ id: string }>`
        SELECT id FROM public.contact
        WHERE tenant_id = ${input.tenantId}::uuid AND id = ${input.contactId}::uuid
          AND deleted_at IS NULL FOR UPDATE
      `.execute(db)
      if (!contact.rows[0]) throw new OperationError('Contact not found', 'NOT_FOUND', 404)

      const source = await sql<{
        record_id: string
        external_id: string
        resource_key: string
        payload_hash: string
        account_id: string
        connector_key: string | null
        source_object_ref_id: string | null
      }>`
        SELECT record.id AS record_id, record.external_id, record.resource_key,
          record.payload_hash, account.id AS account_id, account.connector_key,
          record.object_ref_id::text AS source_object_ref_id
        FROM public.uconnector_record record
        JOIN public.uconnector_connection legacy
          ON legacy.tenant_id = record.tenant_id AND legacy.id = record.connection_id
          AND legacy.status = 'connected'
        JOIN public.uconnector_resource_activation activation
          ON activation.tenant_id = record.tenant_id
          AND activation.connection_id = record.connection_id
          AND activation.id = record.activation_id AND activation.resource_key = record.resource_key
          AND activation.status = 'active'
        JOIN public.integration_account account
          ON account.tenant_id = legacy.tenant_id AND account.id = legacy.canonical_account_id
        WHERE record.tenant_id = ${input.tenantId}::uuid AND record.id = ${input.recordId}::uuid
          AND record.deleted_remote_at IS NULL AND account.provider IS NULL
          AND account.scope_type = 'tenant' AND account.user_id IS NULL
          AND account.status = 'active' AND account.deleted_at IS NULL
          AND ((account.connector_key = 'legacy.uconnector'
            AND account.connector_definition_revision_id IS NULL)
            OR (account.connector_key IS NOT NULL AND account.connector_key <> 'legacy.uconnector'
              AND account.connector_definition_revision_id IS NOT NULL))
        FOR UPDATE OF record
      `.execute(db)
      const row = source.rows[0]
      if (!row || !row.external_id.trim() || !row.resource_key.trim() || !row.payload_hash.trim()) {
        throw new OperationError('Source not found or not accessible', 'NOT_FOUND', 404)
      }
      const sourceObject = row.source_object_ref_id
        ? await sql<{ no_ai_usage: boolean }>`
            SELECT no_ai_usage FROM public.object_ref
            WHERE tenant_id = ${input.tenantId}::uuid AND id = ${row.source_object_ref_id}::uuid
            FOR UPDATE
          `.execute(db)
        : null
      if (sourceObject?.rows[0]?.no_ai_usage === true) {
        throw new OperationError(
          'Source is opted out of AI use and cannot be imported into contacts',
          'SOURCE_NO_AI_USAGE',
          403
        )
      }

      const existing = await sql<{ id: string; person_id: string; unlinked_at: Date | null }>`
        SELECT id, person_id, unlinked_at FROM public.contact_source_link
        WHERE tenant_id = ${input.tenantId}::uuid AND uconnector_record_id = ${row.record_id}::uuid
      `.execute(db)
      if (existing.rows[0]) {
        if (existing.rows[0].unlinked_at) {
          throw new OperationError(
            'A human must restore this source link before importing it again',
            'SOURCE_LINK_UNLINKED',
            409
          )
        }
        if (existing.rows[0].person_id !== input.contactId) {
          throw new OperationError(
            'Source is already linked to another contact',
            'SOURCE_LINK_CONFLICT',
            409
          )
        }
        return {
          id: existing.rows[0].id,
          sourceRef: `connector:${row.connector_key ?? 'uconnector'}:${row.account_id}:${row.resource_key}:${row.external_id}`,
          sourceVersion: row.payload_hash,
        }
      }

      const created = await sql<{ id: string }>`
        INSERT INTO public.contact_source_link
          (tenant_id, person_id, external_contact_id, uconnector_record_id,
           source_account_id, source_object_id, source_provider)
        VALUES (${input.tenantId}::uuid, ${input.contactId}::uuid, NULL,
          ${row.record_id}::uuid, ${row.account_id}::uuid, ${row.external_id},
          ${row.connector_key ?? 'uconnector'})
        RETURNING id
      `.execute(db)
      return {
        id: created.rows[0]!.id,
        sourceRef: `connector:${row.connector_key ?? 'uconnector'}:${row.account_id}:${row.resource_key}:${row.external_id}`,
        sourceVersion: row.payload_hash,
      }
    }
    return executor ? run(executor) : getDatabase().transaction().execute(run)
  }

  /** Record only server-mapped source values; this never makes one the contact's primary. */
  async observeGenericRecordChannels(
    input: {
      tenantId: string
      contactId: string
      recordId: string
      fields: Array<{ fieldPath: string; type: ChannelType; valueRaw: string }>
    },
    executor?: Transaction<Database>
  ): Promise<void> {
    const run = async (db: Transaction<Database>) => {
      const source = await this.linkGenericRecord(
        { tenantId: input.tenantId, contactId: input.contactId, recordId: input.recordId },
        db
      )
      for (const field of input.fields) {
        if (!field.fieldPath.trim() || field.fieldPath.length > 256) {
          throw new OperationError('Invalid source field path', 'INVALID_QUERY', 400)
        }
        const normalized = normalizeChannel(field.type, field.valueRaw)
        if (!normalized) throw new OperationError('Invalid source channel', 'INVALID_QUERY', 400)

        await sql`
          UPDATE public.contact_channel_link old_link
          SET valid_to = now(), is_primary = false
          WHERE old_link.tenant_id = ${input.tenantId}::uuid
            AND old_link.person_id = ${input.contactId}::uuid
            AND old_link.type = ${field.type} AND old_link.valid_to IS NULL
            AND EXISTS (
              SELECT 1 FROM public.contact_field_observation prior
              WHERE prior.tenant_id = old_link.tenant_id AND prior.person_id = old_link.person_id
                AND prior.channel_link_id = old_link.id AND prior.source_link_id = ${source.id}::uuid
                AND prior.source_type = 'provider' AND prior.field_path = ${field.fieldPath}
                AND prior.value_norm IS DISTINCT FROM ${normalized}
            )
            AND NOT EXISTS (
              SELECT 1 FROM public.contact_field_observation manual
              WHERE manual.tenant_id = old_link.tenant_id AND manual.person_id = old_link.person_id
                AND manual.channel_link_id = old_link.id AND manual.source_type = 'manual'
            )
            AND NOT EXISTS (
              SELECT 1 FROM public.contact_field_observation other_source
              WHERE other_source.tenant_id = old_link.tenant_id AND other_source.person_id = old_link.person_id
                AND other_source.channel_link_id = old_link.id
                AND other_source.source_link_id IS DISTINCT FROM ${source.id}::uuid
                AND other_source.source_type <> 'manual'
            )
        `.execute(db)
        await sql`
          INSERT INTO public.contact_point (tenant_id, type, value_norm, value_raw)
          VALUES (${input.tenantId}::uuid, ${field.type}, ${normalized}, ${field.valueRaw})
          ON CONFLICT (tenant_id, type, value_norm) DO NOTHING
        `.execute(db)
        const point = await sql<{ id: string }>`
          SELECT id FROM public.contact_point WHERE tenant_id = ${input.tenantId}::uuid
            AND type = ${field.type} AND value_norm = ${normalized}
        `.execute(db)
        const inserted = await sql<{ id: string }>`
          INSERT INTO public.contact_channel_link
            (tenant_id, person_id, contact_point_id, type, value_raw)
          VALUES (${input.tenantId}::uuid, ${input.contactId}::uuid, ${point.rows[0]!.id}::uuid,
            ${field.type}, ${field.valueRaw})
          ON CONFLICT (tenant_id, person_id, contact_point_id) WHERE valid_to IS NULL DO NOTHING
          RETURNING id
        `.execute(db)
        const channelLinkId =
          inserted.rows[0]?.id ??
          (
            await sql<{ id: string }>`
            SELECT id FROM public.contact_channel_link WHERE tenant_id = ${input.tenantId}::uuid
              AND person_id = ${input.contactId}::uuid AND contact_point_id = ${point.rows[0]!.id}::uuid
              AND valid_to IS NULL
          `.execute(db)
          ).rows[0]?.id
        if (!channelLinkId) throw new Error('Channel link not visible after insert')
        await recordChannelObservation(db, {
          tenantId: input.tenantId,
          contactId: input.contactId,
          channelLinkId,
          sourceLinkId: source.id,
          fieldPath: field.fieldPath,
          sourceType: 'provider',
          sourceRef: source.sourceRef,
          sourceVersion: source.sourceVersion,
          presence: 'value',
          valueRaw: field.valueRaw,
          valueNorm: normalized,
          authority: 'imported',
          confirmation: 'unknown',
        })
      }
    }
    if (executor) return run(executor)
    return getDatabase().transaction().execute(run)
  }

  /** Provider evidence adds a non-primary link and never displaces a confirmed choice. */
  async observeExternalChannel(
    tenantId: string,
    contactId: string,
    principalId: string,
    input: {
      externalContactId: string
      fieldPath: string
      type: ChannelType
      valueRaw: string
      confidence?: number | null
      extractionLocator?: string | null
    }
  ): Promise<void> {
    const normalized = normalizeChannel(input.type, input.valueRaw)
    if (!normalized) throw new OperationError('Invalid source channel', 'INVALID_QUERY', 400)
    const db = getDatabase()
    await db.transaction().execute(async (trx) => {
      const person = await sql<{ id: string }>`
        SELECT id FROM public.contact WHERE tenant_id = ${tenantId}::uuid
          AND id = ${contactId}::uuid FOR UPDATE
      `.execute(trx)
      if (!person.rows[0]) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
      const source = await sql<{
        id: string
        source_account_id: string
        source_object_id: string
        source_provider: string
        source_etag: string | null
        ingested_at: Date
      }>`
        SELECT e.id, e.source_account_id, e.source_object_id, e.source_provider::text,
          e.source_etag, e.ingested_at FROM public.external_contact e
        JOIN public.integration_account a ON a.id = e.source_account_id
          AND a.tenant_id = e.tenant_id AND a.user_id = e.user_id
          AND a.provider = e.source_provider::text
        WHERE e.id = ${input.externalContactId}::uuid AND e.tenant_id = ${tenantId}::uuid
          AND e.user_id = ${principalId}::uuid AND e.deleted_at IS NULL
      `.execute(trx)
      const external = source.rows[0]
      if (!external)
        throw new OperationError('Source not found or not accessible', 'NOT_FOUND', 404)
      const sourceLink = await sql<{ id: string }>`
        INSERT INTO public.contact_source_link
          (tenant_id, person_id, external_contact_id, source_account_id,
           source_object_id, source_provider)
        VALUES (${tenantId}::uuid, ${contactId}::uuid, ${external.id}::uuid,
          ${external.source_account_id}::uuid, ${external.source_object_id}, ${external.source_provider})
        ON CONFLICT (tenant_id, person_id, external_contact_id)
        DO UPDATE SET source_object_id = EXCLUDED.source_object_id
        WHERE contact_source_link.unlinked_at IS NULL
        RETURNING id
      `.execute(trx)
      if (!sourceLink.rows[0])
        throw new OperationError(
          'A human must restore this source link before importing it again',
          'SOURCE_LINK_UNLINKED',
          409
        )
      await sql`
        INSERT INTO public.contact_point (tenant_id, type, value_norm, value_raw)
        VALUES (${tenantId}::uuid, ${input.type}, ${normalized}, ${input.valueRaw})
        ON CONFLICT (tenant_id, type, value_norm) DO NOTHING
      `.execute(trx)
      const point = await sql<{ id: string }>`
        SELECT id FROM public.contact_point WHERE tenant_id = ${tenantId}::uuid
          AND type = ${input.type} AND value_norm = ${normalized}
      `.execute(trx)
      const link = await sql<{ id: string }>`
        INSERT INTO public.contact_channel_link
          (tenant_id, person_id, contact_point_id, type, value_raw)
        VALUES (${tenantId}::uuid, ${contactId}::uuid, ${point.rows[0]!.id}::uuid,
          ${input.type}, ${input.valueRaw})
        ON CONFLICT (tenant_id, person_id, contact_point_id) WHERE valid_to IS NULL DO NOTHING
        RETURNING id
      `.execute(trx)
      const linkId =
        link.rows[0]?.id ??
        (
          await sql<{ id: string }>`
        SELECT id FROM public.contact_channel_link
        WHERE tenant_id = ${tenantId}::uuid AND person_id = ${contactId}::uuid
          AND contact_point_id = ${point.rows[0]!.id}::uuid AND valid_to IS NULL
      `.execute(trx)
        ).rows[0]?.id
      if (!linkId) throw new Error('Channel link not visible after insert')
      await recordChannelObservation(trx, {
        tenantId,
        contactId,
        channelLinkId: linkId,
        sourceLinkId: sourceLink.rows[0]!.id,
        fieldPath: input.fieldPath,
        sourceType: 'provider',
        sourceRef: `${external.source_provider}:${external.source_account_id}:${external.source_object_id}`,
        sourceVersion: external.source_etag ?? external.ingested_at.toISOString(),
        presence: 'value',
        valueRaw: input.valueRaw,
        valueNorm: normalized,
        confidence: input.confidence ?? null,
        authority: 'imported',
        confirmation: 'unknown',
        extractionLocator: input.extractionLocator ?? null,
      })
    })
  }
}

export const contactChannelService = new ContactChannelService()
