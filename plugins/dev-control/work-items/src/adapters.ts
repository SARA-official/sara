import { createHash } from 'node:crypto'

import type { WorkItemObservation, WorkItemSource } from './index.js'

/**
 * The source adapters that turn what a system says into observations the work-item domain can take.
 *
 * Every adapter answers the same three-way question, and keeping the three apart is the whole point:
 * **what could be read**, **what could not be read and why**, and **whether the source could be read
 * at all**. A source that returned nothing and a source that could not be reached are different
 * facts, and an import that reports them as the same empty list tells an operator the fleet is in
 * sync when nobody looked.
 *
 * Two rules follow from failures rather than taste:
 *
 * - **A record that cannot be mapped is skipped with a reason, never dropped.** Silent dropping
 *   makes a partial import look complete, and the missing rows are invisible precisely because they
 *   are missing.
 * - **An adapter never invents an external id.** A record without a stable identity is skipped,
 *   because a synthesised id turns the next sync into a duplicate — and the duplicate looks like new
 *   work rather than like a bug.
 *
 * Adapters are pure: they map a payload someone else fetched. Nothing here opens a connection, so a
 * mapping can be tested against a captured payload without a network or a token.
 */

export interface SkippedRecord {
  /** Whatever identity the payload did carry, for finding the row again. Empty when it had none. */
  readonly hint: string
  readonly reason: string
}

export interface AdaptedObservation extends WorkItemObservation {
  /** Stable source-scoped identity. It never depends on row order or observation time. */
  readonly sourceKey: string
  /** Hash of the source-owned identity, title and raw status. */
  readonly contentSha256: string
}

export interface AdapterConflict {
  readonly sourceKey: string
  readonly externalId: string
  readonly contentSha256: readonly string[]
  readonly reason: 'DUPLICATE_SOURCE_KEY'
}

/** JSON-safe cursor for one complete source snapshot. */
export interface AdapterCursor {
  readonly schemaVersion: 1
  readonly source: WorkItemSource
  readonly snapshotSha256: string
  readonly recordCount: number
}

export type AdapterResult =
  | {
      readonly ok: true
      readonly observations: readonly AdaptedObservation[]
      readonly skipped: readonly SkippedRecord[]
      readonly conflicts: readonly AdapterConflict[]
      readonly cursor: AdapterCursor
    }
  /** The source itself could not be read. Distinct from reading it and finding nothing. */
  | { readonly ok: false; readonly reason: string }

export interface SourceAdapter<TPayload> {
  readonly source: WorkItemSource
  readonly toObservations: (payload: TPayload, observedAtMs: number) => AdapterResult
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value : null

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

/** Reads a dotted path, so a custom source can be configured rather than coded. */
export const readPath = (value: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((current, segment) => record(current)?.[segment], value)

export interface MappingRule {
  readonly idPath: string
  readonly titlePath: string
  readonly statusPath: string
  readonly numericId?: boolean
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

/** Length-framing prevents delimiter ambiguity while keeping the source identity inspectable. */
export const sourceRecordKey = (source: WorkItemSource, externalId: string): string =>
  `${source}:${Buffer.byteLength(externalId, 'utf8')}:${externalId}`

export const observationContentSha256 = (
  observation: Pick<WorkItemObservation, 'ref' | 'title' | 'rawStatus'>
): string =>
  sha256(
    JSON.stringify([
      observation.ref.source,
      observation.ref.externalId,
      observation.title,
      observation.rawStatus,
    ])
  )

const cursorFor = (
  source: WorkItemSource,
  observations: readonly AdaptedObservation[]
): AdapterCursor => ({
  schemaVersion: 1,
  source,
  snapshotSha256: sha256(
    JSON.stringify(
      observations
        .map(({ sourceKey, contentSha256 }) => [sourceKey, contentSha256] as const)
        .sort(([left], [right]) => left.localeCompare(right, 'en'))
    )
  ),
  recordCount: observations.length,
})

const externalIdentity = (value: unknown, numeric: boolean): string | null => {
  const asText = text(value)
  if (asText !== null) return asText
  return numeric && Number.isSafeInteger(value) && Number(value) >= 0 ? String(value) : null
}

const mapWith = (
  source: WorkItemSource,
  rule: MappingRule,
  payload: unknown,
  observedAtMs: number
): AdapterResult => {
  const rows = Array.isArray(payload) ? payload : null
  if (rows === null) {
    return { ok: false, reason: `${source} payload is not a list of records` }
  }
  const candidates: AdaptedObservation[] = []
  const skipped: SkippedRecord[] = []
  for (const row of rows) {
    const externalId = externalIdentity(readPath(row, rule.idPath), rule.numericId === true)
    const title = text(readPath(row, rule.titlePath))
    const rawStatus = text(readPath(row, rule.statusPath))
    if (externalId === null) {
      skipped.push({
        hint: text(readPath(row, rule.titlePath)) ?? '',
        reason: `no value at ${rule.idPath}; an adapter does not invent an identity`,
      })
      continue
    }
    if (title === null || rawStatus === null) {
      skipped.push({
        hint: externalId,
        reason: title === null ? `no value at ${rule.titlePath}` : `no value at ${rule.statusPath}`,
      })
      continue
    }
    const observation: WorkItemObservation = {
      ref: { source, externalId },
      title,
      rawStatus,
      observedAtMs,
    }
    candidates.push({
      ...observation,
      sourceKey: sourceRecordKey(source, externalId),
      contentSha256: observationContentSha256(observation),
    })
  }

  const byKey = new Map<string, AdaptedObservation[]>()
  for (const candidate of candidates) {
    const matches = byKey.get(candidate.sourceKey) ?? []
    matches.push(candidate)
    byKey.set(candidate.sourceKey, matches)
  }
  const observations: AdaptedObservation[] = []
  const conflicts: AdapterConflict[] = []
  for (const [sourceKey, matches] of byKey) {
    const hashes = [...new Set(matches.map(({ contentSha256 }) => contentSha256))].sort()
    if (hashes.length > 1) {
      conflicts.push({
        sourceKey,
        externalId: matches[0]!.ref.externalId,
        contentSha256: hashes,
        reason: 'DUPLICATE_SOURCE_KEY',
      })
      continue
    }
    observations.push(matches[0]!)
  }
  observations.sort((left, right) => left.sourceKey.localeCompare(right.sourceKey, 'en'))
  conflicts.sort((left, right) => left.sourceKey.localeCompare(right.sourceKey, 'en'))
  return { ok: true, observations, skipped, conflicts, cursor: cursorFor(source, observations) }
}

/** GitHub issues, as the REST payload names them. */
export const githubAdapter: SourceAdapter<unknown> = {
  source: 'github',
  toObservations: (payload, observedAtMs) =>
    mapWith(
      'github',
      { idPath: 'number', titlePath: 'title', statusPath: 'state', numericId: true },
      payload,
      observedAtMs
    ),
}

/** SARA's own items. */
export const saraAdapter: SourceAdapter<unknown> = {
  source: 'sara',
  toObservations: (payload, observedAtMs) =>
    mapWith(
      'sara',
      { idPath: 'key', titlePath: 'title', statusPath: 'status' },
      payload,
      observedAtMs
    ),
}

/**
 * Manually entered items.
 *
 * Held to exactly the same rules as an automated source. A manual import that accepted a row with no
 * identity would be the one place duplicates are created by design.
 */
export const manualAdapter: SourceAdapter<unknown> = {
  source: 'manual',
  toObservations: (payload, observedAtMs) =>
    mapWith(
      'manual',
      { idPath: 'id', titlePath: 'title', statusPath: 'status' },
      payload,
      observedAtMs
    ),
}

/**
 * A custom source, configured rather than coded.
 *
 * The paths are supplied by whoever connects the source. A configured path that is absent from a
 * record is a skip naming that path — not a default value, because a default here would be this
 * module inventing content for a system it knows nothing about.
 */
export const customAdapter = (rule: MappingRule): SourceAdapter<unknown> => ({
  source: 'custom',
  toObservations: (payload, observedAtMs) => mapWith('custom', rule, payload, observedAtMs),
})

export interface ImportReport {
  readonly bySource: ReadonlyMap<
    WorkItemSource,
    | {
        readonly ok: true
        readonly imported: number
        readonly skipped: readonly SkippedRecord[]
        readonly conflicts: readonly AdapterConflict[]
        readonly cursor: AdapterCursor
      }
    | { readonly ok: false; readonly reason: string }
  >
  readonly observations: readonly AdaptedObservation[]
  /** True when every adapter could be read — says nothing about how much each one returned. */
  readonly allSourcesRead: boolean
}

/**
 * Runs several adapters over their payloads and reports each one separately.
 *
 * The observations are pooled for the domain to upsert, but the report is kept per source, because
 * "GitHub failed and SARA returned forty" must not average into "forty imported".
 */
export const runAdapters = (
  runs: readonly { readonly adapter: SourceAdapter<unknown>; readonly payload: unknown }[],
  observedAtMs: number
): ImportReport => {
  const bySource = new Map<
    WorkItemSource,
    ImportReport['bySource'] extends ReadonlyMap<WorkItemSource, infer TValue> ? TValue : never
  >()
  const observations: AdaptedObservation[] = []
  for (const run of runs) {
    const result = run.adapter.toObservations(run.payload, observedAtMs)
    if (!result.ok) {
      bySource.set(run.adapter.source, { ok: false, reason: result.reason })
      continue
    }
    observations.push(...result.observations)
    bySource.set(run.adapter.source, {
      ok: true,
      imported: result.observations.length,
      skipped: result.skipped,
      conflicts: result.conflicts,
      cursor: result.cursor,
    })
  }
  return {
    bySource,
    observations,
    allSourcesRead: [...bySource.values()].every((entry) => entry.ok),
  }
}
