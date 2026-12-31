import { type Kysely, sql, type Transaction } from 'kysely'
import type { BoardQueryCellToken } from '@sara/contracts'

import type { Database } from '../config/database'
import type { BoardQueryProjectionField } from './BoardQueryCompiler'

type Executor = Kysely<Database> | Transaction<Database>

/**
 * BRD6 per-cell compare-and-set tokens for one projected Board query page.
 *
 * The inline cell write (`EntityValueService.writeCellValue`) takes `{value_id, value_revision}`
 * — or `null` for an observed absence — and refuses any token that is not the row's current one.
 * This module reads exactly those tokens for exactly the page the row path already returned, in
 * the caller's repeatable-read transaction, so a token is never newer or older than the cell value
 * it travels with.
 *
 * Boundaries, all of them deliberate:
 *
 * - It never widens what the row path can see. The row path decides which objects are on the page
 *   and which Board membership made each one visible; this reads value rows only for those
 *   `object_ref_id`s and membership ids, only for the projected value-row fields, on the same
 *   unique keys the row path's projection joins use — tenant first (`entity_field_value`: tenant +
 *   object + field; `board_membership_field_value`: tenant + Board + membership + field). It never
 *   reads `board_membership` itself: the membership ids are the row statement's own `bm` join.
 * - It never mentions `value_revision` unless the caller's fence has passed for this request. On a
 *   database without the revision migration that column does not exist and naming it fails the
 *   statement with 42703; `fence` is how the caller proves it is there first.
 * - It never fails the rows. Everything it runs — the fence included — runs inside a SAVEPOINT of
 *   the caller's transaction and is rolled back to it on any error, so the transaction the rows
 *   were read in stays usable and the page is returned without tokens.
 *
 * Identifiers are fixed literals of this file; the only request-derived inputs are UUIDs, and they
 * reach SQL as bound parameters.
 */

const SAVEPOINT = sql.raw('board_query_cell_tokens')

/** Kept in step with the cell-write route's `expected.value_revision` rule and the contract. */
const VALUE_REVISION_PATTERN = /^[1-9][0-9]{0,17}$/

export interface BoardQueryCellTokenInput {
  readonly tenantId: string
  /** Board-local values need a Board; a query without one reads object-scoped tokens only. */
  readonly boardId: string | null
  /** The server-resolved projected fields. Native (`is_system`) fields carry no value row. */
  readonly fields: readonly BoardQueryProjectionField[]
  /** Every row the row path returned, in page order, with its membership from the row join. */
  readonly rows: readonly BoardQueryCellTokenRow[]
}

export interface BoardQueryCellTokenRow {
  readonly object_ref_id: string
  /** `null` only for a query without a Board, which has no Board-local slot to read. */
  readonly board_membership_id: string | null
}

/** `object_ref_id` → field id → token (`null`: no value row was observed for that cell). */
export type BoardQueryCellTokenMap = ReadonlyMap<
  string,
  Readonly<Record<string, BoardQueryCellToken | null>>
>

export type BoardQueryCellTokenRead =
  | { readonly state: 'read'; readonly tokens: BoardQueryCellTokenMap }
  | { readonly state: 'fence_failed' }
  | { readonly state: 'failed'; readonly undefinedColumn: boolean; readonly error: unknown }

export interface ExecuteBoardQueryCellTokensOptions {
  /**
   * The value-revision storage fence, run inside the savepoint before any statement names
   * `value_revision`. `null` means the caller already holds a passing answer for this request.
   */
  readonly fence: ((executor: Executor) => Promise<boolean>) | null
}

/** The projected fields whose value lives in a value row, i.e. the ones a cell token exists for. */
export function boardQueryTokenFields(
  fields: readonly BoardQueryProjectionField[]
): readonly BoardQueryProjectionField[] {
  const seen = new Set<string>()
  return fields.filter((field) => {
    if (field.is_system || seen.has(field.id)) return false
    seen.add(field.id)
    return true
  })
}

function isUndefinedColumn(error: unknown): boolean {
  return (
    error !== null && typeof error === 'object' && (error as { code?: unknown }).code === '42703'
  )
}

interface TokenRow {
  /** Exactly one of the two subject columns is set, by which statement produced the row. */
  readonly object_ref_id?: string
  readonly board_membership_id?: string
  readonly field_definition_id: string
  readonly value_id: string
  readonly value_revision: string
}

/** Compile the (at most two) token statements. Exposed so the committed suite can read the SQL. */
export function compileBoardQueryCellTokens(db: Executor, input: BoardQueryCellTokenInput) {
  const tokenFields = boardQueryTokenFields(input.fields)
  const objectRefIds = [...new Set(input.rows.map((row) => row.object_ref_id))]
  const membershipIds = [
    ...new Set(
      input.rows.map((row) => row.board_membership_id).filter((id): id is string => id !== null)
    ),
  ]
  const objectFieldIds = tokenFields.filter((f) => f.scope === 'object').map((f) => f.id)
  const membershipFieldIds = tokenFields
    .filter((f) => f.scope === 'board_membership')
    .map((f) => f.id)

  const objectStatement =
    objectRefIds.length === 0 || objectFieldIds.length === 0
      ? null
      : db
          .selectFrom('entity_field_value as efv')
          .select([
            'efv.object_ref_id as object_ref_id',
            'efv.field_definition_id as field_definition_id',
            'efv.id as value_id',
            sql<string>`efv.value_revision::text`.as('value_revision'),
          ])
          .where('efv.tenant_id', '=', input.tenantId)
          .where('efv.object_ref_id', 'in', objectRefIds)
          .where('efv.field_definition_id', 'in', objectFieldIds)

  const boardId = input.boardId
  const membershipStatement =
    membershipIds.length === 0 || membershipFieldIds.length === 0 || boardId === null
      ? null
      : db
          .selectFrom('board_membership_field_value as bmfv')
          .select([
            'bmfv.board_membership_id as board_membership_id',
            'bmfv.field_definition_id as field_definition_id',
            'bmfv.id as value_id',
            sql<string>`bmfv.value_revision::text`.as('value_revision'),
          ])
          .where('bmfv.tenant_id', '=', input.tenantId)
          .where('bmfv.board_id', '=', boardId)
          .where('bmfv.board_membership_id', 'in', membershipIds)
          .where('bmfv.field_definition_id', 'in', membershipFieldIds)

  return { tokenFields, objectStatement, membershipStatement }
}

/**
 * Fence, then read the tokens, all inside one savepoint of the caller's transaction. Every failure
 * — the savepoint itself, the fence, a statement, a malformed revision, the savepoint cleanup — is
 * an answer (`fence_failed` / `failed`), never a throw.
 *
 * The cleanup is tracked step by step (`created`, `rolledBack`, `released`) so a failure path never
 * repeats a step that was already issued: a second `rollback to savepoint` on a savepoint that is already
 * released raises 3B001 and would abort the caller's read-only transaction, taking the rows with it.
 */
export async function executeBoardQueryCellTokens(
  db: Executor,
  input: BoardQueryCellTokenInput,
  options: ExecuteBoardQueryCellTokensOptions
): Promise<BoardQueryCellTokenRead> {
  const compiled = compileBoardQueryCellTokens(db, input)
  const step = { created: false, rolledBack: false, released: false }
  // Read-only work: rolling back discards nothing, and restores a clean transaction either way.
  // Each step is marked before it is issued, so a step whose outcome is unknown (it threw) is never
  // issued twice: a repeated `release` or `rollback to` on a savepoint the server already released
  // is exactly the 3B001 that would abort the caller's transaction.
  const close = async (): Promise<void> => {
    if (step.created && !step.rolledBack) {
      step.rolledBack = true
      await sql`rollback to savepoint ${SAVEPOINT}`.execute(db)
    }
    if (step.created && !step.released) {
      step.released = true
      await sql`release savepoint ${SAVEPOINT}`.execute(db)
    }
  }

  let rows: TokenRow[]
  try {
    await sql`savepoint ${SAVEPOINT}`.execute(db)
    step.created = true
    if (options.fence !== null && !(await options.fence(db))) {
      await close()
      return { state: 'fence_failed' }
    }
    rows = [
      ...((compiled.objectStatement === null
        ? []
        : await compiled.objectStatement.execute()) as TokenRow[]),
      ...((compiled.membershipStatement === null
        ? []
        : await compiled.membershipStatement.execute()) as TokenRow[]),
    ]
    for (const row of rows) {
      if (!VALUE_REVISION_PATTERN.test(String(row.value_revision))) {
        throw new Error('Board query read a value_revision outside the token contract.')
      }
    }
    await close()
  } catch (error) {
    // Best effort, and only the steps that have not run: whatever state the savepoint is in, the
    // answer is "no tokens", and the caller's rows were read before any of this began.
    try {
      await close()
    } catch {
      // Nothing further is safe to issue; the failure below is the answer.
    }
    return { state: 'failed', undefinedColumn: isUndefinedColumn(error), error }
  }

  // Keyed by subject kind, so an object id and a membership id can never be confused.
  const found = new Map<string, BoardQueryCellToken>()
  for (const row of rows) {
    const subject =
      row.board_membership_id === undefined
        ? `object:${String(row.object_ref_id)}`
        : `membership:${String(row.board_membership_id)}`
    found.set(`${subject}:${row.field_definition_id}`, {
      value_id: String(row.value_id),
      value_revision: String(row.value_revision),
    })
  }
  const tokens = new Map<string, Record<string, BoardQueryCellToken | null>>()
  for (const pageRow of input.rows) {
    const cells: Record<string, BoardQueryCellToken | null> = {}
    for (const field of compiled.tokenFields) {
      if (field.scope === 'object') {
        cells[field.id] = found.get(`object:${pageRow.object_ref_id}:${field.id}`) ?? null
        continue
      }
      // A Board-local field without a Board or a membership has no readable slot, hence no key.
      if (input.boardId === null || pageRow.board_membership_id === null) continue
      cells[field.id] = found.get(`membership:${pageRow.board_membership_id}:${field.id}`) ?? null
    }
    tokens.set(pageRow.object_ref_id, cells)
  }
  return { state: 'read', tokens }
}
