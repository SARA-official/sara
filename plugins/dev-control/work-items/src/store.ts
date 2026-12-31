import {
  findByRef,
  mergeWorkItems,
  statusCoverage,
  upsertObservation,
  type MergeRefusal,
  type StatusCoverage,
  type StatusVocabulary,
  type WorkItem,
  type WorkItemLink,
  type WorkItemObservation,
  type WorkItemSource,
  type WorkItemStatus,
} from './index.js'

/**
 * DEV-603, durable slice: work items kept in the installation's own schema through the storage
 * capability (`storage.query.v1` / `storage.transaction.v1`), migration
 * `sql/0003_dev_control_work_items.sql`.
 *
 * The domain in `index.ts` stays the only place that decides anything -- identity by
 * `(source, externalId)`, manual edits win over automated observations, an unmapped status stays
 * `unknown` with its raw string kept. This module only loads the items a decision needs, hands them
 * to the domain, and writes back what the domain returned:
 *
 *   - An item is stored whole (the domain's JSON value) with a revision; each of its source
 *     references is a row of `dev_control_work_item_ref`, whose primary key makes one reference
 *     name at most one item at the database level.
 *   - A write is conditional on the revision the decision was computed from. A concurrent writer
 *     makes the write refuse (`WorkItemConflictError`) instead of silently overwriting what the
 *     other writer decided -- which would be exactly the "sync reverts a person's edit" failure the
 *     domain exists to prevent.
 *
 * The storage port is structural so the module is testable without a runner; the plugin backend
 * adapts it to `context.capabilities.call`. `tenantId` is the invocation's tenant: the database
 * CHECK added by Core's installation service refuses any other value, so it is not a choice.
 */
export type StorageParameter = string | number | boolean | null

export interface StorageStatement {
  readonly sql: string
  readonly parameters?: readonly StorageParameter[]
  readonly max_rows?: number
}

export interface StorageStatementResult {
  readonly rows: readonly Readonly<Record<string, unknown>>[]
  readonly row_count: number
  readonly truncated: boolean
}

export interface WorkItemStoragePort {
  query(statement: StorageStatement): Promise<StorageStatementResult>
  transaction(
    statements: readonly StorageStatement[]
  ): Promise<{ readonly statements: readonly StorageStatementResult[] }>
}

export interface WorkItemStoreContext {
  readonly tenantId: string
  readonly vocabulary: StatusVocabulary
  readonly newId: () => string
}

export class WorkItemConflictError extends Error {
  readonly name = 'WorkItemConflictError'
}

export class WorkItemStorageShapeError extends Error {
  readonly name = 'WorkItemStorageShapeError'
}

/** The vocabulary the plugin ships with. Anything else a source reports stays `unknown`. */
const PERSON_STATUSES: Readonly<Record<string, WorkItemStatus>> = {
  open: 'open',
  in_progress: 'in_progress',
  blocked: 'blocked',
  done: 'done',
}
const VOCABULARY: StatusVocabulary = {
  bySource: {
    manual: PERSON_STATUSES,
    sara: PERSON_STATUSES,
    github: { open: 'open', closed: 'done' },
    custom: {},
  },
}
export const DEV_CONTROL_STATUS_VOCABULARY: StatusVocabulary = Object.freeze(VOCABULARY)

export const WORK_ITEM_LIST_LIMIT = 1_000

const SELECT_BY_REF = `SELECT item.item_id, item.revision::integer AS revision, item.item
  FROM dev_control_work_item_ref AS ref
  JOIN dev_control_work_item AS item
    ON item.tenant_id = ref.tenant_id AND item.item_id = ref.item_id
 WHERE ref.source = $1 AND ref.external_id = $2`

const SELECT_BY_IDS = `SELECT item_id, revision::integer AS revision, item
  FROM dev_control_work_item
 WHERE item_id = $1 OR item_id = $2`

const SELECT_ALL = `SELECT item_id, revision::integer AS revision, item
  FROM dev_control_work_item
 ORDER BY created_at, item_id`

const INSERT_ITEM = `INSERT INTO dev_control_work_item (tenant_id, item_id, revision, item)
VALUES ($1, $2, 1, $3::jsonb)
RETURNING revision::integer AS revision`

const INSERT_REF = `INSERT INTO dev_control_work_item_ref (tenant_id, source, external_id, item_id)
VALUES ($1, $2, $3, $4)`

const UPDATE_ITEM = `UPDATE dev_control_work_item
   SET item = $3::jsonb, revision = revision + 1, updated_at = now()
 WHERE item_id = $1 AND revision = $2
RETURNING revision::integer AS revision`

/** Division by zero -- and so a rolled-back transaction -- unless both rows are still current. */
const ASSERT_BOTH_CURRENT = `SELECT 1 / (count(*) / 2)::integer AS still_current
  FROM dev_control_work_item
 WHERE (item_id = $1 AND revision = $2) OR (item_id = $3 AND revision = $4)`

const REPOINT_REFS = `UPDATE dev_control_work_item_ref SET item_id = $1 WHERE item_id = $2`

const DELETE_ITEM = `DELETE FROM dev_control_work_item WHERE item_id = $1 AND revision = $2`

interface StoredWorkItem {
  readonly item: WorkItem
  readonly revision: number
}

const SOURCES: readonly WorkItemSource[] = ['manual', 'sara', 'github', 'custom']

const storedOf = (row: Readonly<Record<string, unknown>>): StoredWorkItem => {
  const { item, revision, item_id: itemId } = row
  if (
    typeof itemId !== 'string' ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof item !== 'object' ||
    item === null ||
    (item as { id?: unknown }).id !== itemId ||
    !Array.isArray((item as { refs?: unknown }).refs)
  ) {
    throw new WorkItemStorageShapeError('a stored work item does not have the expected shape')
  }
  return { item: item as WorkItem, revision }
}

export interface UpsertOutcome {
  readonly item: WorkItem
  readonly revision: number
  readonly created: boolean
}

export const upsertStoredObservation = async (
  storage: WorkItemStoragePort,
  context: WorkItemStoreContext,
  observation: WorkItemObservation
): Promise<UpsertOutcome> => {
  const found = await storage.query({
    sql: SELECT_BY_REF,
    parameters: [observation.ref.source, observation.ref.externalId],
  })
  if (found.row_count > 1) {
    throw new WorkItemStorageShapeError('one source reference resolved to more than one item')
  }
  const current = found.rows.map(storedOf)
  const next = upsertObservation(
    current.map((stored) => stored.item),
    observation,
    context.vocabulary,
    context.newId
  )
  const item = findByRef(next, observation.ref)
  if (item === undefined) throw new WorkItemStorageShapeError('the domain lost the observed item')

  const existing = current[0]
  if (existing === undefined) {
    const written = await storage.transaction([
      { sql: INSERT_ITEM, parameters: [context.tenantId, item.id, JSON.stringify(item)] },
      ...item.refs.map((ref) => ({
        sql: INSERT_REF,
        parameters: [context.tenantId, ref.source, ref.externalId, item.id],
      })),
    ])
    return { item, revision: Number(written.statements[0]?.rows[0]?.revision ?? 1), created: true }
  }
  const written = await storage.transaction([
    { sql: UPDATE_ITEM, parameters: [item.id, existing.revision, JSON.stringify(item)] },
  ])
  const updated = written.statements[0]
  if (updated === undefined || updated.row_count !== 1) {
    throw new WorkItemConflictError(
      `work item ${item.id} changed since revision ${existing.revision}; nothing was written`
    )
  }
  return { item, revision: Number(updated.rows[0]?.revision), created: false }
}

export type MergeOutcome =
  | { readonly merged: true; readonly item: WorkItem; readonly revision: number }
  | { readonly merged: false; readonly refusal: MergeRefusal }

export const mergeStoredWorkItems = async (
  storage: WorkItemStoragePort,
  keepId: string,
  mergeId: string
): Promise<MergeOutcome> => {
  const found = await storage.query({ sql: SELECT_BY_IDS, parameters: [keepId, mergeId] })
  const stored = found.rows.map(storedOf)
  const result = mergeWorkItems(
    stored.map((entry) => entry.item),
    keepId,
    mergeId
  )
  if (!Array.isArray(result)) return { merged: false, refusal: result as MergeRefusal }
  const keep = stored.find((entry) => entry.item.id === keepId)!
  const merged = stored.find((entry) => entry.item.id === mergeId)!
  const item = (result as readonly WorkItem[]).find((candidate) => candidate.id === keepId)!
  const written = await storage.transaction([
    {
      sql: ASSERT_BOTH_CURRENT,
      parameters: [keepId, keep.revision, mergeId, merged.revision],
    },
    { sql: REPOINT_REFS, parameters: [keepId, mergeId] },
    { sql: UPDATE_ITEM, parameters: [keepId, keep.revision, JSON.stringify(item)] },
    { sql: DELETE_ITEM, parameters: [mergeId, merged.revision] },
  ])
  return { merged: true, item, revision: Number(written.statements[2]?.rows[0]?.revision) }
}

export interface ListOutcome {
  readonly items: readonly WorkItem[]
  readonly coverage: StatusCoverage
  readonly truncated: boolean
}

export const listStoredWorkItems = async (storage: WorkItemStoragePort): Promise<ListOutcome> => {
  const found = await storage.query({ sql: SELECT_ALL, max_rows: WORK_ITEM_LIST_LIMIT })
  const items = found.rows.map((row) => storedOf(row).item)
  return { items, coverage: statusCoverage(items), truncated: found.truncated }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const boundedString = (value: unknown, maximum: number, allowEmpty = false): value is string =>
  typeof value === 'string' && value.length <= maximum && (allowEmpty || value.length > 0)

const optionalRaw = (value: unknown): boolean => value === undefined || boundedString(value, 200)

const isLink = (value: unknown): value is WorkItemLink =>
  isRecord(value) &&
  boundedString(value.url, 2048) &&
  boundedString(value.label, 500, true) &&
  SOURCES.includes(value.source as WorkItemSource)

/** Parses untrusted handler input into an observation, or returns null. */
export const parseWorkItemObservation = (value: unknown): WorkItemObservation | null => {
  if (!isRecord(value) || !isRecord(value.ref)) return null
  const { ref } = value
  if (!SOURCES.includes(ref.source as WorkItemSource) || !boundedString(ref.externalId, 200)) {
    return null
  }
  if (!boundedString(value.title, 500, true) || !boundedString(value.rawStatus, 200, true)) {
    return null
  }
  if (typeof value.observedAtMs !== 'number' || !Number.isSafeInteger(value.observedAtMs)) {
    return null
  }
  if (!optionalRaw(value.rawType) || !optionalRaw(value.rawSeverity)) return null
  if (!optionalRaw(value.rawPriority)) return null
  if (value.links !== undefined && (!Array.isArray(value.links) || !value.links.every(isLink))) {
    return null
  }
  return {
    ref: { source: ref.source as WorkItemSource, externalId: ref.externalId as string },
    title: value.title,
    rawStatus: value.rawStatus,
    observedAtMs: value.observedAtMs,
    ...(value.rawType === undefined ? {} : { rawType: value.rawType as string }),
    ...(value.rawSeverity === undefined ? {} : { rawSeverity: value.rawSeverity as string }),
    ...(value.rawPriority === undefined ? {} : { rawPriority: value.rawPriority as string }),
    ...(value.links === undefined ? {} : { links: value.links as WorkItemLink[] }),
  }
}
