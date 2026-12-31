import { createHash } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database, type ContactTable } from '../../../config/database'
import { recordChannelObservation } from '../provenance/channel-observation'
import { extractLegacyChannels } from './legacy'

/** The legacy JSON backfill pass: one checkpoint per tenant for this source and version. */
export const LEGACY_SOURCE_REF = 'legacy_contacts_json'
export const LEGACY_SOURCE_VERSION = 'w02-v1'
const SOURCE_REF = LEGACY_SOURCE_REF
const SOURCE_VERSION = LEGACY_SOURCE_VERSION
export const MAX_BACKFILL_BATCH = 500

export function legacySourceVersion(person: Pick<ContactTable, 'contacts' | 'metadata'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        person.contacts ?? null,
        Object.hasOwn(person.metadata ?? {}, 'website'),
        person.metadata?.website ?? null,
      ])
    )
    .digest('hex')
}

/**
 * What one pass read and wrote (or, planned, would write). `*_new` are rows that did not exist
 * before; every write is `ON CONFLICT DO NOTHING`, so a repeated pass counts zero of them.
 */
export interface BackfillCounts {
  persons: number
  persons_with_values: number
  channels: number
  addresses: number
  points_new: number
  links_new: number
  primary_links_new: number
  addresses_new: number
  primary_addresses_new: number
  observations_new: number
  review: number
  review_reasons: Record<string, number>
}

export function emptyBackfillCounts(): BackfillCounts {
  return {
    persons: 0,
    persons_with_values: 0,
    channels: 0,
    addresses: 0,
    points_new: 0,
    links_new: 0,
    primary_links_new: 0,
    addresses_new: 0,
    primary_addresses_new: 0,
    observations_new: 0,
    review: 0,
    review_reasons: {},
  }
}

const COUNT_KEYS = [
  'persons',
  'persons_with_values',
  'channels',
  'addresses',
  'points_new',
  'links_new',
  'primary_links_new',
  'addresses_new',
  'primary_addresses_new',
  'observations_new',
  'review',
] as const satisfies ReadonlyArray<Exclude<keyof BackfillCounts, 'review_reasons'>>

export function addBackfillCounts(target: BackfillCounts, source: BackfillCounts): BackfillCounts {
  for (const key of COUNT_KEYS) target[key] += source[key]
  for (const [reason, count] of Object.entries(source.review_reasons))
    target.review_reasons[reason] = (target.review_reasons[reason] ?? 0) + count
  return target
}

function affected(result: { numAffectedRows?: bigint }): number {
  return Number(result.numAffectedRows ?? 0n)
}

function countExtraction(person: ContactTable, counts: BackfillCounts) {
  const extraction = extractLegacyChannels(person)
  counts.persons += 1
  counts.channels += extraction.channels.length
  counts.addresses += extraction.addresses.length
  if (extraction.channels.length || extraction.addresses.length) counts.persons_with_values += 1
  counts.review += extraction.review.length
  for (const item of extraction.review)
    counts.review_reasons[item.reason] = (counts.review_reasons[item.reason] ?? 0) + 1
  return extraction
}

/**
 * Idempotent for one person; no person-to-person matching occurs. Returns the rows it inserted
 * (field observations are counted per batch by the caller, see `backfillLegacyChannelBatch`).
 */
export async function backfillContactChannels(
  trx: Transaction<Database>,
  person: ContactTable
): Promise<BackfillCounts> {
  const counts = emptyBackfillCounts()
  const extraction = countExtraction(person, counts)
  const version = legacySourceVersion(person)
  for (const channel of extraction.channels) {
    counts.points_new += affected(
      await sql`
      INSERT INTO public.contact_point (tenant_id, type, value_norm, value_raw)
      VALUES (${person.tenant_id}::uuid, ${channel.type}, ${channel.normalized}, ${channel.raw})
      ON CONFLICT (tenant_id, type, value_norm) DO NOTHING
    `.execute(trx)
    )
    const point = await sql<{ id: string }>`
      SELECT id FROM public.contact_point
      WHERE tenant_id = ${person.tenant_id}::uuid AND type = ${channel.type}
        AND value_norm = ${channel.normalized}
    `.execute(trx)
    const pointId = point.rows[0]?.id
    if (!pointId) throw new Error('Contact point not visible after insert')
    const primary =
      channel.primary &&
      !(
        await sql<{ present: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM public.contact_channel_link
        WHERE tenant_id = ${person.tenant_id}::uuid AND person_id = ${person.id}::uuid
          AND type = ${channel.type} AND is_primary AND valid_to IS NULL
      ) AS present
    `.execute(trx)
      ).rows[0]?.present
    const inserted = affected(
      await sql`
      INSERT INTO public.contact_channel_link
        (tenant_id, person_id, contact_point_id, type, value_raw, label, is_primary)
      VALUES (${person.tenant_id}::uuid, ${person.id}::uuid, ${pointId}::uuid,
        ${channel.type}, ${channel.raw}, ${channel.label}, ${primary})
      ON CONFLICT (tenant_id, person_id, contact_point_id) WHERE valid_to IS NULL DO NOTHING
    `.execute(trx)
    )
    counts.links_new += inserted
    if (inserted && primary) counts.primary_links_new += 1
    const link = await sql<{ id: string }>`
      SELECT id FROM public.contact_channel_link
      WHERE tenant_id = ${person.tenant_id}::uuid AND person_id = ${person.id}::uuid
        AND contact_point_id = ${pointId}::uuid AND valid_to IS NULL
    `.execute(trx)
    const original =
      extraction.fields.find((field) => field.fieldPath === channel.fieldPath)?.valueRaw ??
      channel.raw
    await recordChannelObservation(trx, {
      tenantId: person.tenant_id,
      contactId: person.id,
      channelLinkId: link.rows[0]?.id ?? null,
      fieldPath: channel.fieldPath,
      sourceType: 'legacy_import',
      sourceRef: SOURCE_REF,
      sourceVersion: version,
      presence: 'value',
      valueRaw: original,
      valueNorm: channel.normalized,
      authority: 'unknown',
      confirmation: 'unknown',
    })
  }
  for (const address of extraction.addresses) {
    const primary =
      address.primary &&
      !(
        await sql<{ present: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM public.contact_postal_address
        WHERE tenant_id = ${person.tenant_id}::uuid AND person_id = ${person.id}::uuid
          AND is_primary AND valid_to IS NULL
      ) AS present
    `.execute(trx)
      ).rows[0]?.present
    const inserted = affected(
      await sql`
      INSERT INTO public.contact_postal_address
        (tenant_id, person_id, value_raw, line_1, line_2, locality, region,
         postal_code, country_code, label, is_primary)
      VALUES (${person.tenant_id}::uuid, ${person.id}::uuid, ${address.raw},
        ${address.line1}, ${address.line2}, ${address.locality}, ${address.region},
        ${address.postalCode}, ${address.countryCode}, ${address.label}, ${primary})
      ON CONFLICT (tenant_id, person_id, value_raw) WHERE valid_to IS NULL DO NOTHING
    `.execute(trx)
    )
    counts.addresses_new += inserted
    if (inserted && primary) counts.primary_addresses_new += 1
    const row = await sql<{ id: string }>`
      SELECT id FROM public.contact_postal_address
      WHERE tenant_id = ${person.tenant_id}::uuid AND person_id = ${person.id}::uuid
        AND value_raw = ${address.raw} AND valid_to IS NULL
    `.execute(trx)
    const original =
      extraction.fields.find((field) => field.fieldPath === address.fieldPath)?.valueRaw ??
      address.raw
    await recordChannelObservation(trx, {
      tenantId: person.tenant_id,
      contactId: person.id,
      postalAddressId: row.rows[0]?.id ?? null,
      fieldPath: address.fieldPath,
      sourceType: 'legacy_import',
      sourceRef: SOURCE_REF,
      sourceVersion: version,
      presence: 'value',
      valueRaw: original,
      valueNorm: address.raw.trim(),
      authority: 'unknown',
      confirmation: 'unknown',
    })
  }
  for (const field of extraction.fields) {
    await recordChannelObservation(trx, {
      tenantId: person.tenant_id,
      contactId: person.id,
      fieldPath: field.fieldPath,
      sourceType: 'legacy_import',
      sourceRef: SOURCE_REF,
      sourceVersion: version,
      presence: field.presence,
      valueRaw: field.valueRaw,
      valueNorm: field.valueNorm,
      authority: 'unknown',
      confirmation: 'unknown',
    })
  }
  return counts
}

/**
 * What already exists for the persons being planned, keyed exactly like the conflict targets of
 * the writes in `backfillContactChannels`. A plan adds what it would insert, so later persons in
 * the same pass see the points earlier ones would have created.
 */
export interface ExistingCanonicalState {
  /** `type:value_norm` — tenant-wide address registry. */
  points: Set<string>
  /** `person|type:value_norm` — active links. */
  links: Set<string>
  /** `person|type` — an active primary link of that type. */
  primaryLinks: Set<string>
  /** `person|value_raw` — active postal addresses. */
  addresses: Set<string>
  /** `person` — an active primary postal address. */
  primaryAddresses: Set<string>
  /** `person|field_path|source_version` — legacy observations of this source. */
  observations: Set<string>
}

export function emptyCanonicalState(): ExistingCanonicalState {
  return {
    points: new Set(),
    links: new Set(),
    primaryLinks: new Set(),
    addresses: new Set(),
    primaryAddresses: new Set(),
    observations: new Set(),
  }
}

/** Pure: the rows `backfillContactChannels` would insert for this person, given `state`. */
export function planContactBackfill(
  person: ContactTable,
  state: ExistingCanonicalState
): BackfillCounts {
  const counts = emptyBackfillCounts()
  const extraction = countExtraction(person, counts)
  const version = legacySourceVersion(person)
  const observe = (fieldPath: string) => {
    const key = `${person.id}|${fieldPath}|${version}`
    if (state.observations.has(key)) return
    state.observations.add(key)
    counts.observations_new += 1
  }
  for (const channel of extraction.channels) {
    const value = `${channel.type}:${channel.normalized}`
    if (!state.points.has(value)) {
      state.points.add(value)
      counts.points_new += 1
    }
    const primaryKey = `${person.id}|${channel.type}`
    const primary = channel.primary && !state.primaryLinks.has(primaryKey)
    const linkKey = `${person.id}|${value}`
    if (!state.links.has(linkKey)) {
      state.links.add(linkKey)
      counts.links_new += 1
      if (primary) {
        state.primaryLinks.add(primaryKey)
        counts.primary_links_new += 1
      }
    }
    observe(channel.fieldPath)
  }
  for (const address of extraction.addresses) {
    const primary = address.primary && !state.primaryAddresses.has(person.id)
    const key = `${person.id}|${address.raw}`
    if (!state.addresses.has(key)) {
      state.addresses.add(key)
      counts.addresses_new += 1
      if (primary) {
        state.primaryAddresses.add(person.id)
        counts.primary_addresses_new += 1
      }
    }
    observe(address.fieldPath)
  }
  for (const field of extraction.fields) observe(field.fieldPath)
  return counts
}

/** Loads the existing canonical rows a plan for these persons needs, into `state`. */
export async function loadCanonicalState(
  executor: Kysely<Database>,
  tenantId: string,
  persons: readonly ContactTable[],
  state: ExistingCanonicalState
): Promise<void> {
  if (!persons.length) return
  const ids = persons.map((person) => person.id)
  const values = new Map<string, { type: string; value: string }>()
  for (const person of persons)
    for (const channel of extractLegacyChannels(person).channels)
      values.set(`${channel.type}:${channel.normalized}`, {
        type: channel.type,
        value: channel.normalized,
      })
  const [points, links, addresses, observations] = await Promise.all([
    values.size
      ? sql<{ type: string; value_norm: string }>`
          SELECT type, value_norm FROM public.contact_point
          WHERE tenant_id = ${tenantId}::uuid
            AND (type, value_norm) IN (${sql.join(
              [...values.values()].map((entry) => sql`(${entry.type}::text, ${entry.value}::text)`)
            )})
        `.execute(executor)
      : Promise.resolve({ rows: [] as Array<{ type: string; value_norm: string }> }),
    sql<{ person_id: string; type: string; value_norm: string; is_primary: boolean }>`
      SELECT l.person_id, l.type, p.value_norm, l.is_primary
      FROM public.contact_channel_link l
      JOIN public.contact_point p ON p.id = l.contact_point_id AND p.tenant_id = l.tenant_id
      WHERE l.tenant_id = ${tenantId}::uuid AND l.person_id = ANY(${ids}::uuid[])
        AND l.valid_to IS NULL
    `.execute(executor),
    sql<{ person_id: string; value_raw: string; is_primary: boolean }>`
      SELECT person_id, value_raw, is_primary FROM public.contact_postal_address
      WHERE tenant_id = ${tenantId}::uuid AND person_id = ANY(${ids}::uuid[])
        AND valid_to IS NULL
    `.execute(executor),
    sql<{ person_id: string; field_path: string; source_version: string }>`
      SELECT person_id, field_path, source_version FROM public.contact_field_observation
      WHERE tenant_id = ${tenantId}::uuid AND person_id = ANY(${ids}::uuid[])
        AND source_type = 'legacy_import' AND source_ref = ${SOURCE_REF}
    `.execute(executor),
  ])
  for (const row of points.rows) state.points.add(`${row.type}:${row.value_norm}`)
  for (const row of links.rows) {
    state.links.add(`${row.person_id}|${row.type}:${row.value_norm}`)
    if (row.is_primary) state.primaryLinks.add(`${row.person_id}|${row.type}`)
  }
  for (const row of addresses.rows) {
    state.addresses.add(`${row.person_id}|${row.value_raw}`)
    if (row.is_primary) state.primaryAddresses.add(row.person_id)
  }
  for (const row of observations.rows)
    state.observations.add(`${row.person_id}|${row.field_path}|${row.source_version}`)
}

export interface BackfillCheckpoint {
  cursor_person_id: string | null
  completed_at: Date | null
  scanned_count: number
  review_count: number
  updated_at: Date | null
}

/** The tenant's checkpoint for this pass, or `null` when no pass has started. */
export async function readLegacyChannelCheckpoint(
  executor: Kysely<Database>,
  tenantId: string
): Promise<BackfillCheckpoint | null> {
  const row = (
    await sql<{
      cursor_person_id: string | null
      completed_at: Date | null
      scanned_count: string | number
      review_count: string | number
      updated_at: Date | null
    }>`
      SELECT cursor_person_id, completed_at, scanned_count, review_count, updated_at
      FROM public.contact_channel_backfill_checkpoint
      WHERE tenant_id = ${tenantId}::uuid AND source_ref = ${SOURCE_REF}
        AND source_version = ${SOURCE_VERSION}
    `.execute(executor)
  ).rows[0]
  return row
    ? {
        cursor_person_id: row.cursor_person_id,
        completed_at: row.completed_at,
        scanned_count: Number(row.scanned_count),
        review_count: Number(row.review_count),
        updated_at: row.updated_at,
      }
    : null
}

function validLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BACKFILL_BATCH)
    throw new Error('Invalid backfill batch limit')
}

async function personsAfter(
  executor: Kysely<Database>,
  tenantId: string,
  cursor: string | null,
  limit: number
): Promise<ContactTable[]> {
  return (
    await sql<ContactTable>`
      SELECT * FROM public.contact
      WHERE tenant_id = ${tenantId}::uuid AND (${cursor}::uuid IS NULL OR id > ${cursor}::uuid)
      ORDER BY id LIMIT ${limit}
    `.execute(executor)
  ).rows
}

/**
 * Plans one batch without writing: the same persons the next `backfillLegacyChannelBatch` call
 * would take from `cursor`, and the rows it would insert. `state` carries across batches.
 */
export async function planLegacyChannelBatch(
  executor: Kysely<Database>,
  tenantId: string,
  cursor: string | null,
  limit: number,
  state: ExistingCanonicalState
): Promise<{ scanned: number; cursor: string | null; complete: boolean; counts: BackfillCounts }> {
  validLimit(limit)
  const persons = await personsAfter(executor, tenantId, cursor, limit)
  await loadCanonicalState(executor, tenantId, persons, state)
  const counts = emptyBackfillCounts()
  for (const person of persons) addBackfillCounts(counts, planContactBackfill(person, state))
  return {
    scanned: persons.length,
    cursor: persons.at(-1)?.id ?? cursor,
    complete: persons.length < limit,
    counts,
  }
}

/**
 * Starts the pass over from the first person while keeping the previous completion time, so a
 * finished tenant stays reported as backfilled while a re-scan picks up persons the first pass
 * could not see. Every write is idempotent, so a re-scan only adds what is missing.
 */
export async function restartLegacyChannelBackfill(
  tenantId: string,
  db: Kysely<Database> = getDatabase()
): Promise<void> {
  await sql`
    INSERT INTO public.contact_channel_backfill_checkpoint (tenant_id, source_ref, source_version)
    VALUES (${tenantId}::uuid, ${SOURCE_REF}, ${SOURCE_VERSION})
    ON CONFLICT (tenant_id, source_ref, source_version) DO UPDATE
    SET cursor_person_id = NULL, scanned_count = 0, review_count = 0, updated_at = now()
  `.execute(db)
}

/**
 * One batch in one transaction: the checkpoint row is locked, the persons after its cursor are
 * written, and the cursor advances in the same transaction as the last person. A failure rolls
 * all of it back, so the next call resumes at the same cursor and repeats nothing twice.
 */
export async function backfillLegacyChannelBatch(
  tenantId: string,
  limit = 100,
  db: Kysely<Database> = getDatabase()
): Promise<{
  scanned: number
  review: number
  cursor: string | null
  complete: boolean
  counts: BackfillCounts
}> {
  validLimit(limit)
  return db.transaction().execute(async (trx) => {
    await sql`
      INSERT INTO public.contact_channel_backfill_checkpoint (tenant_id, source_ref, source_version)
      VALUES (${tenantId}::uuid, ${SOURCE_REF}, ${SOURCE_VERSION})
      ON CONFLICT (tenant_id, source_ref, source_version) DO NOTHING
    `.execute(trx)
    const state = await sql<{ cursor_person_id: string | null }>`
      SELECT cursor_person_id FROM public.contact_channel_backfill_checkpoint
      WHERE tenant_id = ${tenantId}::uuid AND source_ref = ${SOURCE_REF}
        AND source_version = ${SOURCE_VERSION} FOR UPDATE
    `.execute(trx)
    const cursor = state.rows[0]?.cursor_person_id ?? null
    const rows = await personsAfter(trx, tenantId, cursor, limit)
    const ids = rows.map((person) => person.id)
    const observed = async () =>
      ids.length
        ? Number(
            (
              await sql<{ count: string }>`
              SELECT count(*)::text AS count FROM public.contact_field_observation
              WHERE tenant_id = ${tenantId}::uuid AND person_id = ANY(${ids}::uuid[])
                AND source_type = 'legacy_import' AND source_ref = ${SOURCE_REF}
            `.execute(trx)
            ).rows[0]?.count ?? 0
          )
        : 0
    const before = await observed()
    const counts = emptyBackfillCounts()
    for (const person of rows) addBackfillCounts(counts, await backfillContactChannels(trx, person))
    counts.observations_new = (await observed()) - before
    const next = rows.at(-1)?.id ?? cursor
    const complete = rows.length < limit
    // A re-scan keeps the earlier completion until it finishes itself (see restart).
    await sql`
      UPDATE public.contact_channel_backfill_checkpoint
      SET cursor_person_id = ${next}::uuid,
          completed_at = CASE WHEN ${complete} THEN now() ELSE completed_at END,
          scanned_count = scanned_count + ${rows.length}, review_count = review_count + ${counts.review},
          updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND source_ref = ${SOURCE_REF}
        AND source_version = ${SOURCE_VERSION}
    `.execute(trx)
    return { scanned: rows.length, review: counts.review, cursor: next, complete, counts }
  })
}
