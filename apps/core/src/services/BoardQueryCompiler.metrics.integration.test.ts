import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  BoardQueryResultResponseSchema,
  type BoardQuery,
  type BoardQueryFilter,
  type BoardQueryMetric,
  type BoardQueryMetricsSection,
  type BoardQueryMetricResult,
} from '@sara/contracts'

import type { Database } from '../config/database'
import {
  BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS,
  compileBoardQuery,
  executeBoardQueryMetrics,
  isBoardQueryAllowedIdentifier,
} from './BoardQueryCompiler'
import { BoardQueryService } from './BoardQueryService'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from '../tests/boards/brd3-native-entity-type-seed-fake-db'

/**
 * CB-METRICS against real PostgreSQL, end to end through `BoardQueryService.runQuery`.
 *
 * Run on a disposable database only:
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 -- pnpm --filter @sara/core
 * test:integration -- src/services/BoardQueryCompiler.metrics.integration.test.ts`.
 *
 * Schema: `--mode schema-v1` already applies every file in `database/migrations/` through Flyway,
 * BRD3, the query epoch and saved views included, so this file does NOT re-apply the BRD3 files
 * through `applyBrd3RehearsalSchema` (that re-application is what currently fails the sibling
 * suites' `beforeAll` with pending trigger events). It asserts the relations exist instead.
 *
 * The expected numbers are not hand-typed: they come from the plan's reference oracle
 * (`examples/core/aggregates.ts`, plan `boards` rev0001, sha256 3b7022bd…), reproduced verbatim
 * below, run over the complete authorized fixture this file seeds. PostgreSQL has to agree with it
 * for every operation, globally and per group, on every page.
 */

// ---------------------------------------------------------------------------------------------
// Reference oracle — examples/core/aggregates.ts + examples/core/numeric.ts (test oracle ONLY)
// ---------------------------------------------------------------------------------------------

type Scalar = string | boolean | null
type MetricOp = BoardQueryMetric['operation']
interface AuthorizedFixtureRow {
  object_ref_id: string
  values: Readonly<Record<string, Scalar>>
}
interface Aggregate {
  state: 'complete'
  value: string | null
  empty: boolean
  population_count: string
  value_count: string
}
class ContractError extends Error {
  constructor(
    public readonly code: string,
    detail: string
  ) {
    super(detail)
  }
}
function integer(value: string): bigint {
  if (!/^-?(0|[1-9]\d*)$/.test(value)) throw new ContractError('INVALID_INTEGER', value)
  return BigInt(value)
}
function roundDivide(n: bigint, d: bigint): bigint {
  if (d === 0n) throw new ContractError('DIVISION_BY_ZERO', 'Denominator is zero.')
  const negative = n < 0n !== d < 0n
  const a = n < 0n ? -n : n,
    b = d < 0n ? -d : d
  const q = a / b,
    rounded = q + (2n * (a % b) >= b ? 1n : 0n)
  return negative ? -rounded : rounded
}
function formatFixed(value: string, scale: number): string {
  const n = integer(value),
    sign = n < 0n ? '-' : '',
    a = n < 0n ? -n : n
  if (scale === 0) return sign + a.toString()
  const digits = a.toString().padStart(scale + 1, '0')
  return sign + digits.slice(0, -scale) + '.' + digits.slice(-scale)
}
function exactAverage(values: readonly string[], decimals = 4): string | null {
  if (!values.length) return null
  const sum = values.reduce((a, v) => a + integer(v), 0n)
  return formatFixed(
    roundDivide(sum * 10n ** BigInt(decimals), BigInt(values.length)).toString(),
    decimals
  )
}
function aggregateFixture(
  rows: readonly AuthorizedFixtureRow[],
  op: MetricOp,
  fieldKey?: string,
  unit?: unknown
): Aggregate {
  const distinct = new Map<string, AuthorizedFixtureRow>()
  for (const row of rows) {
    const prior = distinct.get(row.object_ref_id)
    if (prior && JSON.stringify(prior.values) !== JSON.stringify(row.values))
      throw new ContractError('INCONSISTENT_DUPLICATE', row.object_ref_id)
    distinct.set(row.object_ref_id, row)
  }
  const population = [...distinct.values()]
  if (op !== 'count_all' && !fieldKey) throw new ContractError('METRIC_FIELD', 'Field required.')
  const values = population
    .map((r) => (fieldKey ? (r.values[fieldKey] ?? null) : null))
    .filter((v) => v !== null)
  let value: string | null
  switch (op) {
    case 'count_all':
      value = String(population.length)
      break
    case 'count_values':
      value = String(values.length)
      break
    case 'count_empty':
      value = String(population.length - values.length)
      break
    case 'count_distinct':
      value = String(new Set(values.map((v) => typeof v + ':' + String(v))).size)
      break
    default: {
      if (!['sum', 'average', 'min', 'max'].includes(op)) throw new ContractError('METRIC_OP', op)
      if (!unit)
        throw new ContractError('NUMERIC_UNIT_REQUIRED', 'The oracle numeric branch needs units.')
      const ints = values.map((v) => {
        if (typeof v !== 'string')
          throw new ContractError('NUMERIC_VALUE', 'Expected exact integer string.')
        return integer(v)
      })
      if (!ints.length) {
        value = null
        break
      }
      if (op === 'sum') value = ints.reduce((a, b) => a + b, 0n).toString()
      else if (op === 'average') value = exactAverage(ints.map((v) => v.toString()))
      else
        value = ints.reduce((a, b) => (op === 'min' ? (a < b ? a : b) : a > b ? a : b)).toString()
    }
  }
  return {
    state: 'complete',
    value,
    empty: op === 'count_all' ? population.length === 0 : values.length === 0,
    population_count: String(population.length),
    value_count: String(values.length),
  }
}

// ---------------------------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------------------------

const ids = {
  tenant: randomUUID(),
  otherTenant: randomUUID(),
  hat: randomUUID(),
  otherHat: randomUUID(),
  board: randomUUID(),
  otherBoard: randomUUID(),
  otherTenantBoard: randomUUID(),
  entityType: randomUUID(),
  otherEntityType: randomUUID(),
  customEntityType: randomUUID(),
  statusField: randomUUID(),
  dueField: randomUUID(),
  amountField: randomUUID(),
  codeField: randomUUID(),
  doneField: randomUUID(),
  stageField: randomUUID(),
  otherBoardStageField: randomUUID(),
  tagsField: randomUUID(),
  brokenUnitField: randomUUID(),
  archivedField: randomUUID(),
  otherTenantAmountField: randomUUID(),
  relationField: randomUUID(),
  otherTenantRelationField: randomUUID(),
  stageLead: randomUUID(),
  stageWon: randomUUID(),
  stageBacklog: randomUUID(),
  otherStageLead: randomUUID(),
  tagA: randomUUID(),
  tagB: randomUUID(),
}

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 }),
  }),
})

const secret = Buffer.alloc(32, 7)
const PRINCIPAL = randomUUID()
const service = new BoardQueryService(db, 'read_only', {
  now: () => Date.parse('2026-09-25T08:00:00.000Z'),
  cursorSecret: () => secret,
  nativeEntityTypes: NOOP_NATIVE_ENTITY_TYPE_ENSURER,
})

interface Seed {
  status: string
  priority?: string
  due?: string | null
  amount?: string | null
  code?: string | null
  done?: boolean | null
  stage?: 'lead' | 'won' | null
  tags?: readonly ('a' | 'b')[]
  /** included (default) | none (no membership) | unresolved | other_board */
  membership?: 'included' | 'none' | 'unresolved' | 'other_board'
  deleted?: boolean
  tenant?: 'tenant' | 'other'
}

/** Authorized objects: included on `ids.board`, not deleted, in the tenant. The oracle's input. */
const authorized: { refId: string; seed: Seed }[] = []

async function membership(
  tenantId: string,
  boardId: string,
  refId: string,
  resolve: boolean
): Promise<string> {
  const membershipId = randomUUID()
  const originId = randomUUID()
  await db
    .insertInto('board_membership')
    .values({
      id: membershipId,
      tenant_id: tenantId,
      board_id: boardId,
      object_ref_id: refId,
      is_active: false,
      resolved_effect: 'none',
    } as never)
    .execute()
  if (!resolve) return membershipId
  await db
    .insertInto('board_membership_origin')
    .values({
      id: originId,
      tenant_id: tenantId,
      board_id: boardId,
      membership_id: membershipId,
      origin_kind: 'explicit',
      effect: 'include',
      origin_key: 'explicit',
    } as never)
    .execute()
  await db
    .updateTable('board_membership')
    .set({
      is_active: true,
      resolved_effect: 'include',
      winning_origin_kind: 'explicit',
      winning_origin_id: originId,
    } as never)
    .where('id', '=', membershipId)
    .execute()
  return membershipId
}

async function objectValue(
  tenantId: string,
  refId: string,
  fieldId: string,
  fieldType: string,
  values: Record<string, unknown>
): Promise<string> {
  const id = randomUUID()
  await db
    .insertInto('entity_field_value')
    .values({
      id,
      tenant_id: tenantId,
      object_ref_id: refId,
      field_definition_id: fieldId,
      field_type: fieldType,
      field_scope: 'object',
      field_is_system: false,
      ...values,
    } as never)
    .execute()
  return id
}

async function seedTask(seed: Seed): Promise<void> {
  const other = seed.tenant === 'other'
  const tenantId = other ? ids.otherTenant : ids.tenant
  const taskId = randomUUID()
  const refId = randomUUID()
  await db
    .insertInto('task')
    .values({
      id: taskId,
      tenant_id: tenantId,
      hat_id: other ? ids.otherHat : ids.hat,
      title: `task ${taskId.slice(0, 8)}`,
      status: seed.status,
      priority: seed.priority ?? 'medium',
      due_date: seed.due ?? null,
      deleted_at: seed.deleted ? new Date('2026-09-01T00:00:00.000Z') : null,
    } as never)
    .execute()
  await db
    .insertInto('object_ref')
    .values({
      id: refId,
      tenant_id: tenantId,
      object_type: 'task',
      object_id: taskId,
      source_hash: `hash-${taskId}`,
    } as never)
    .execute()

  const amountField = other ? ids.otherTenantAmountField : ids.amountField
  if (seed.amount != null) {
    await objectValue(tenantId, refId, amountField, 'number', { value_number: seed.amount })
  }
  if (!other) {
    if (seed.code != null) {
      await objectValue(tenantId, refId, ids.codeField, 'text', { value_text: seed.code })
    }
    if (seed.done != null) {
      await objectValue(tenantId, refId, ids.doneField, 'checkbox', { value_boolean: seed.done })
    }
    if (seed.tags !== undefined) {
      const valueId = await objectValue(tenantId, refId, ids.tagsField, 'multi_select', {})
      for (const tag of seed.tags) {
        await db
          .insertInto('entity_field_value_option')
          .values({
            tenant_id: tenantId,
            value_id: valueId,
            option_id: tag === 'a' ? ids.tagA : ids.tagB,
          } as never)
          .execute()
      }
    }
  }

  const mode = seed.membership ?? 'included'
  if (mode === 'none') return
  const boardId = other ? ids.otherTenantBoard : mode === 'other_board' ? ids.otherBoard : ids.board
  const membershipId = await membership(tenantId, boardId, refId, mode !== 'unresolved')
  if (seed.stage != null && !other) {
    const onOtherBoard = boardId === ids.otherBoard
    await db
      .insertInto('board_membership_field_value')
      .values({
        tenant_id: tenantId,
        board_id: boardId,
        board_membership_id: membershipId,
        field_definition_id: onOtherBoard ? ids.otherBoardStageField : ids.stageField,
        field_type: 'status',
        field_scope: 'board_membership',
        field_board_id: boardId,
        option_id: onOtherBoard
          ? ids.otherStageLead
          : seed.stage === 'lead'
            ? ids.stageLead
            : ids.stageWon,
      } as never)
      .execute()
  }
  if (!other && !seed.deleted && mode === 'included') authorized.push({ refId, seed })
}

async function seedRelationTarget(index: number): Promise<{ refId: string; objectId: string; title: string }> {
  const objectId = randomUUID()
  const refId = randomUUID()
  const title = `relation target ${String(index).padStart(2, '0')}`
  await db
    .insertInto('task')
    .values({
      id: objectId,
      tenant_id: ids.tenant,
      hat_id: ids.hat,
      title,
      status: 'todo',
      priority: 'medium',
      deleted_at: null,
    } as never)
    .execute()
  await db
    .insertInto('object_ref')
    .values({
      id: refId,
      tenant_id: ids.tenant,
      object_type: 'task',
      object_id: objectId,
      source_hash: `relation-${objectId}`,
    } as never)
    .execute()
  return { refId, objectId, title }
}

async function addRelation(sourceRefId: string, targetRefId: string, fieldId = ids.relationField) {
  const source = await db
    .selectFrom('object_ref')
    .select(['object_type', 'object_id'])
    .where('id', '=', sourceRefId)
    .where('tenant_id', '=', ids.tenant)
    .executeTakeFirstOrThrow()
  const evidenceRef = {
    object: {
      tenant_id: ids.tenant,
      object_type: source.object_type,
      object_id: source.object_id,
    },
    locator: { type: 'whole_object' },
    role: 'contextual',
    visibility_scope: 'tenant',
    sensitivity: 'normal',
    trust_tier: 'tenant_internal',
    allowed_use: ['context'],
  }
  await db
    .insertInto('object_relationship')
    .values({
      id: randomUUID(),
      tenant_id: ids.tenant,
      source_object_ref_id: sourceRefId,
      target_object_ref_id: targetRefId,
      relationship_type: 'board_field_relation',
      relationship_label: 'Related records',
      direction: 'outbound',
      source_method: 'user_created',
      confidence: 'high',
      confidence_score: 100,
      evidence_refs: sql<unknown[]>`${JSON.stringify([evidenceRef])}::jsonb`,
      verified_snippet_ids: [],
      is_active: true,
      valid_from: new Date('2026-09-25T08:00:00.000Z'),
      valid_to: null,
      entity_field_definition_id: fieldId,
    } as never)
    .execute()
}

// The authorized population. Equal amounts on distinct records (100, 100), a real zero, a
// negative, missing values, an empty string, false, and a multi-valued tag set.
const AUTHORIZED: Seed[] = [
  {
    status: 'todo',
    priority: 'high',
    due: '2026-03-01T09:30:00.000Z',
    amount: '100',
    code: 'X',
    done: true,
    stage: 'lead',
    tags: ['a', 'b'],
  },
  {
    status: 'todo',
    due: '2026-01-15T00:00:00.000Z',
    amount: '100',
    code: '',
    done: false,
    stage: 'lead',
    tags: ['a'],
  },
  { status: 'done', amount: null, code: 'Y', done: null, stage: 'won', tags: [] },
  {
    status: 'done',
    due: '2026-05-05T12:00:00.000Z',
    amount: '0',
    code: 'X',
    done: false,
    stage: null,
    tags: ['b'],
  },
  { status: 'todo', priority: 'high', amount: '-50', stage: 'won' },
  ...Array.from({ length: 8 }, () => ({ status: 'todo', amount: '7', stage: 'lead' as const })),
]

// Everything the caller may not count. Each carries a large amount, so a leak moves every sum.
const DENIED: Seed[] = [
  { status: 'todo', amount: '100000', stage: 'lead', membership: 'unresolved' },
  { status: 'todo', amount: '100000', stage: 'lead', deleted: true },
  { status: 'todo', amount: '100000', membership: 'none' },
  { status: 'todo', amount: '100000', stage: 'lead', membership: 'other_board' },
  { status: 'todo', amount: '100000', tenant: 'other' },
]

function oracleRow(entry: { refId: string; seed: Seed }): AuthorizedFixtureRow {
  const { seed } = entry
  return {
    object_ref_id: entry.refId,
    values: {
      amount: seed.amount ?? null,
      // The product treats an empty text value as no value (the is_empty filter does the same).
      code: seed.code === '' ? null : (seed.code ?? null),
      done: seed.done ?? null,
      due: seed.due ?? null,
      priority: seed.priority ?? 'medium',
      status: seed.status,
    },
  }
}

const ref = (id: string, scope: 'object' | 'board_membership' = 'object') => ({
  scope,
  field_id: id,
})
const EUR = { kind: 'minor_units', currency: 'EUR', scale: 2 }

const METRICS: BoardQueryMetric[] = [
  { key: 'objects', operation: 'count_all', field: null, filter: null },
  { key: 'total', operation: 'sum', field: ref(ids.amountField), filter: null },
  { key: 'avg', operation: 'average', field: ref(ids.amountField), filter: null },
  { key: 'lowest', operation: 'min', field: ref(ids.amountField), filter: null },
  { key: 'highest', operation: 'max', field: ref(ids.amountField), filter: null },
  { key: 'no_amount', operation: 'count_empty', field: ref(ids.amountField), filter: null },
]
const COUNT_METRICS: BoardQueryMetric[] = [
  { key: 'with_amount', operation: 'count_values', field: ref(ids.amountField), filter: null },
  { key: 'codes', operation: 'count_distinct', field: ref(ids.codeField), filter: null },
  { key: 'done_known', operation: 'count_values', field: ref(ids.doneField), filter: null },
  { key: 'no_code', operation: 'count_empty', field: ref(ids.codeField), filter: null },
  {
    key: 'high',
    operation: 'count_all',
    field: null,
    filter: {
      kind: 'condition',
      field_key: 'priority',
      field_type: 'text',
      operator: 'eq',
      value: 'high',
    },
  },
  { key: 'latest_due', operation: 'max', field: ref(ids.dueField), filter: null },
]

const ORACLE_FIELD: Record<string, string | undefined> = {
  [ids.amountField]: 'amount',
  [ids.codeField]: 'code',
  [ids.doneField]: 'done',
  [ids.dueField]: 'due',
}

function query(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: ids.board },
    filter: null,
    sort: [],
    ...overrides,
  }
}

function run(
  q: BoardQuery,
  options: { limit?: number; cursor?: string | null; tenantId?: string } = {}
) {
  return service.runQuery({
    tenantId: options.tenantId ?? ids.tenant,
    // One principal throughout: the signed cursor is bound to it.
    principal: { id: PRINCIPAL, tenantRole: 'user', isPlatformAdmin: false },
    query: q,
    page: { limit: options.limit ?? 50, cursor: options.cursor ?? null },
  })
}

function relationFilter(
  operator: 'contains' | 'does_not_contain',
  target: { readonly entity_type_key: string; readonly object_id: string }
): BoardQueryFilter
function relationFilter(operator: 'is_empty'): BoardQueryFilter
function relationFilter(
  operator: 'contains' | 'does_not_contain' | 'is_empty',
  target?: { readonly entity_type_key: string; readonly object_id: string }
): BoardQueryFilter {
  const condition = {
    kind: 'condition' as const,
    field_key: 'related_records',
    field_type: 'relation' as const,
  }
  if (operator === 'is_empty') return { ...condition, operator }
  return { ...condition, operator, value: target! }
}

function metricsOf(response: unknown): BoardQueryMetricsSection {
  const section = (response as { metrics?: BoardQueryMetricsSection }).metrics
  if (section === undefined) throw new Error('response carried no metrics section')
  return section
}

/** Compare one wire result against the oracle, including the datetime max the oracle cannot do. */
function expectOracle(
  result: BoardQueryMetricResult | undefined,
  metric: BoardQueryMetric,
  rows: readonly AuthorizedFixtureRow[]
) {
  expect(result?.state).toBe('complete')
  if (result?.state !== 'complete') return
  const filtered =
    metric.filter === null ? rows : rows.filter((row) => row.values.priority === 'high') // the only metric filter used here
  const fieldKey = metric.field === null ? undefined : ORACLE_FIELD[metric.field.field_id]
  if (fieldKey === 'due') {
    // Oracle's numeric branch is integer-only; datetime max is checked against the fixture directly.
    const values = filtered.map((row) => row.values.due).filter((v): v is string => v !== null)
    expect(result.value).toBe(values.length === 0 ? null : values.sort().at(-1))
    return
  }
  const expected = aggregateFixture(filtered, metric.operation, fieldKey, EUR)
  expect({
    value: result.value,
    empty: result.empty,
    population_count: result.population_count,
    value_count: result.value_count,
  }).toEqual({
    value: expected.value,
    empty: expected.empty,
    population_count: expected.population_count,
    value_count: expected.value_count,
  })
  expect(result.missing_count).toBe(
    metric.operation === 'count_all'
      ? '0'
      : (BigInt(expected.population_count) - BigInt(expected.value_count)).toString()
  )
}

describe('CB-METRICS full-set metrics against real PostgreSQL', () => {
  beforeAll(async () => {
    const present = await sql<{ name: string | null }>`
      select to_regclass('public.entity_field_value_option')::text as name
      union all select to_regclass('public.board_query_epoch')::text`.execute(db)
    if (present.rows.some((row) => row.name === null)) {
      throw new Error(
        'Run on `pnpm test-db run --mode schema-v1`: BRD3/epoch relations are absent.'
      )
    }

    await db
      .insertInto('tenant')
      .values([
        { id: ids.tenant, name: `metrics-${ids.tenant.slice(0, 8)}` },
        { id: ids.otherTenant, name: `metrics-${ids.otherTenant.slice(0, 8)}` },
      ] as never)
      .execute()
    await db
      .insertInto('hats')
      .values([
        { id: ids.hat, tenant_id: ids.tenant, name: 'metrics' },
        { id: ids.otherHat, tenant_id: ids.otherTenant, name: 'metrics other' },
      ] as never)
      .execute()
    await db
      .insertInto('task_board')
      .values([
        { id: ids.board, tenant_id: ids.tenant, name: 'Metrics board', owner_type: 'none' },
        { id: ids.otherBoard, tenant_id: ids.tenant, name: 'Other board', owner_type: 'none' },
        {
          id: ids.otherTenantBoard,
          tenant_id: ids.otherTenant,
          name: 'Other tenant board',
          owner_type: 'none',
        },
      ] as never)
      .execute()
    const entityType = (id: string, tenantId: string) => ({
      id,
      tenant_id: tenantId,
      key: 'task',
      name_singular: 'Task',
      name_plural: 'Tasks',
      entity_kind: 'system',
      backing_type: 'native_table',
      backing_object_type: 'task',
      backing_table: 'task',
    })
    await db
      .insertInto('entity_type_definition')
      .values([
        entityType(ids.entityType, ids.tenant),
        entityType(ids.otherEntityType, ids.otherTenant),
        {
          id: ids.customEntityType,
          tenant_id: ids.tenant,
          key: 'project',
          name_singular: 'Project',
          name_plural: 'Projects',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        },
      ] as never)
      .execute()
    const def = (
      id: string,
      key: string,
      fieldType: string,
      extra: Record<string, unknown> = {}
    ) => ({
      id,
      tenant_id: ids.tenant,
      entity_type_id: ids.entityType,
      board_id: null,
      key,
      name: key,
      field_type: fieldType,
      scope: 'object',
      is_system: false,
      ...extra,
    })
    await db
      .insertInto('entity_field_definition')
      .values([
        def(ids.statusField, 'status', 'text', { is_system: true, native_column: 'status' }),
        def(ids.dueField, 'due_date', 'datetime', { is_system: true, native_column: 'due_date' }),
        def(ids.amountField, 'amount', 'number', { config_json: { numeric_unit: EUR } }),
        def(ids.relationField, 'related_records', 'relation', {
          config_json: { target_entity_type_keys: ['task', 'project'] },
        }),
        def(ids.codeField, 'code', 'text'),
        def(ids.doneField, 'done', 'checkbox'),
        def(ids.tagsField, 'tags', 'multi_select'),
        def(ids.brokenUnitField, 'broken_unit', 'number', { config_json: { numeric_unit: 'EUR' } }),
        def(ids.archivedField, 'archived_amount', 'number', {
          archived_at: new Date(),
          retired_in_schema_version: 2,
        }),
        def(ids.stageField, 'stage', 'status', { scope: 'board_membership', board_id: ids.board }),
        def(ids.otherBoardStageField, 'stage', 'status', {
          scope: 'board_membership',
          board_id: ids.otherBoard,
        }),
        {
          ...def(ids.otherTenantAmountField, 'amount', 'number'),
          tenant_id: ids.otherTenant,
          entity_type_id: ids.otherEntityType,
        },
        {
          ...def(ids.otherTenantRelationField, 'related_records', 'relation', {
            config_json: { target_entity_type_keys: ['task'] },
          }),
          tenant_id: ids.otherTenant,
          entity_type_id: ids.otherEntityType,
        },
      ] as never)
      .execute()
    const option = (id: string, fieldId: string, key: string, sort_order: number) => ({
      id,
      tenant_id: ids.tenant,
      field_definition_id: fieldId,
      key,
      label: key,
      sort_order,
    })
    await db
      .insertInto('entity_field_option')
      .values([
        option(ids.stageLead, ids.stageField, 'lead', 0),
        option(ids.stageWon, ids.stageField, 'won', 1),
        option(ids.stageBacklog, ids.stageField, 'backlog', 2),
        option(ids.otherStageLead, ids.otherBoardStageField, 'lead', 0),
        option(ids.tagA, ids.tagsField, 'a', 0),
        option(ids.tagB, ids.tagsField, 'b', 1),
      ] as never)
      .execute()

    for (const seed of [...AUTHORIZED, ...DENIED]) await seedTask(seed)
    // The tenant insert trigger initializes each tenant's query epoch and the source triggers
    // advance it; the service reads it as-is.
  })

  afterAll(async () => {
    const tenants = [ids.tenant, ids.otherTenant]
    await db.deleteFrom('object_relationship').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership_origin').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership_field_value').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_value_option').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_value').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_option').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_definition').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('custom_entity_record').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('task').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('task_board').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('object_ref').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_type_definition').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('hats').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_query_epoch').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('tenant').where('id', 'in', tenants).execute()
    await db.destroy()
  })

  it('matches the reference oracle globally for all eight operations', async () => {
    const rows = authorized.map(oracleRow)
    expect(rows).toHaveLength(13)
    for (const metrics of [METRICS, COUNT_METRICS]) {
      const section = metricsOf(await run(query({ metrics })))
      expect(section.state).toBe('complete')
      expect(section.global.population_count).toBe('13')
      metrics.forEach((metric, index) => expectOracle(section.global.results[index], metric, rows))
    }
  })

  it('groups projected Board rows by active native and custom relation targets without changing page size', async () => {
    const source = authorized[0]!
    const taskTargetA = await seedRelationTarget(1)
    const taskTargetB = await seedRelationTarget(2)
    const inactiveTarget = await seedRelationTarget(99)
    await db
      .updateTable('object_ref')
      .set({ deleted_at: new Date('2026-09-01T00:00:00.000Z') })
      .where('id', '=', inactiveTarget.refId)
      .execute()
    await addRelation(authorized[1]!.refId, inactiveTarget.refId)
    const foreignTarget = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', ids.otherTenant)
      .where('object_type', '=', 'task')
      .executeTakeFirstOrThrow()
    await expect(addRelation(source.refId, foreignTarget.id)).rejects.toMatchObject({ code: '23514' })
    const unlistedTargetRef = randomUUID()
    const unlistedTargetObjectId = randomUUID()
    await db
      .insertInto('object_ref')
      .values({
        id: unlistedTargetRef,
        tenant_id: ids.tenant,
        object_type: 'unlisted_relation_target',
        object_id: unlistedTargetObjectId,
        source_hash: `unlisted-${unlistedTargetRef}`,
      } as never)
      .execute()
    await addRelation(source.refId, unlistedTargetRef)
    const customRecordId = randomUUID()
    await db
      .insertInto('custom_entity_record')
      .values({
        id: customRecordId,
        tenant_id: ids.tenant,
        entity_type_id: ids.customEntityType,
        entity_kind: 'custom',
        title: 'Project Mercury',
        created_by_type: 'system',
        created_by_id: null,
      } as never)
      .execute()
    const customTarget = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', ids.tenant)
      .where('object_type', '=', 'custom_entity_record')
      .where('object_id', '=', customRecordId)
      .executeTakeFirstOrThrow()
    for (const target of [taskTargetA, taskTargetB]) await addRelation(source.refId, target.refId)
    await addRelation(source.refId, customTarget.id)

    const projection = {
      row_mode: 'projected' as const,
      fields: [{ scope: 'object' as const, field_id: ids.statusField }],
      relation_grouping: { scope: 'object' as const, field_id: ids.relationField },
    }
    const firstRead = BoardQueryResultResponseSchema.parse(
      await run(query({ projection }), { limit: 50 })
    )
    if (firstRead.row_mode !== 'projected' || !firstRead.relation_grouping) {
      throw new Error('Expected the projected relation grouping response.')
    }
    const sourceRow = firstRead.rows.find((row) => row.object_ref_id === source.refId)
    expect(firstRead.page_size).toBe(50)
    expect(firstRead.rows).toHaveLength(authorized.length)
    expect(sourceRow?.relation_group_keys).toEqual(
      expect.arrayContaining([
        JSON.stringify(['task', taskTargetA.objectId]),
        JSON.stringify(['task', taskTargetB.objectId]),
        JSON.stringify(['custom_entity_record', customRecordId]),
      ])
    )
    expect(sourceRow?.relation_group_keys).not.toContain(
      JSON.stringify(['unlisted_relation_target', unlistedTargetObjectId])
    )
    const groupLabels = new Map(
      firstRead.relation_grouping.groups.map((group) => [group.key, group.label])
    )
    expect(groupLabels.get(JSON.stringify(['task', taskTargetA.objectId]))).toBe(taskTargetA.title)
    expect(groupLabels.get(JSON.stringify(['task', taskTargetB.objectId]))).toBe(taskTargetB.title)
    expect(groupLabels.get(JSON.stringify(['custom_entity_record', customRecordId]))).toBe(
      'Project Mercury'
    )
    expect(groupLabels.get(null)).toBe('Unassigned')
    const unassignedRow = firstRead.rows.find((row) => row.object_ref_id === authorized[1]!.refId)
    expect(unassignedRow?.relation_group_keys).toEqual([null])
    expect(firstRead.relation_grouping.group_total).toBe('4')

    const overflowTargets = await Promise.all(
      Array.from({ length: 50 }, (_, index) => seedRelationTarget(index + 3))
    )
    for (const target of overflowTargets) await addRelation(source.refId, target.refId)
    const overflowRead = BoardQueryResultResponseSchema.parse(
      await run(query({ projection }), { limit: 50 })
    )
    if (overflowRead.row_mode !== 'projected' || !overflowRead.relation_grouping) {
      throw new Error('Expected the projected relation overflow response.')
    }
    expect(overflowRead.page_size).toBe(50)
    expect(overflowRead.relation_grouping.groups).toHaveLength(50)
    expect(overflowRead.relation_grouping.group_total).toBe('54')
    expect(overflowRead.relation_grouping.groups_has_more).toBe(true)
    const overflowGroup = overflowRead.relation_grouping.groups.find(
      (group) => group.kind === 'overflow'
    )
    expect(overflowGroup).toMatchObject({ kind: 'overflow', key: '__board_relation_overflow__' })
    expect(
      overflowRead.rows.find((row) => row.object_ref_id === source.refId)?.relation_group_keys
    ).toContain(overflowGroup?.key)
    expect(
      BoardQueryResultResponseSchema.safeParse(overflowRead).success
    ).toBe(true)

    await expect(
      run(
        query({
          projection: {
            ...projection,
            relation_grouping: {
              scope: 'object',
              field_id: ids.otherTenantRelationField,
            },
          },
        })
      )
    ).rejects.toMatchObject({ code: 'unknown_field' })
    await expect(
      run(
        query({
          projection: {
            ...projection,
            relation_grouping: { scope: 'object', field_id: ids.statusField },
          },
        })
      )
    ).rejects.toMatchObject({ code: 'field_type_mismatch' })
  })

  it('filters only actor-visible relation targets and keeps hidden targets indistinguishable from absent ones', async () => {
    const visibleSource = authorized[6]!
    const hiddenSource = authorized[7]!
    const customSource = authorized[8]!
    const absentSource = authorized[10]!
    const visibleTarget = await seedRelationTarget(201)
    await db
      .updateTable('object_ref')
      .set({ visibility_scope: 'scope', owner_user_id: PRINCIPAL } as never)
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', visibleTarget.refId)
      .execute()
    await addRelation(visibleSource.refId, visibleTarget.refId)

    const customTargetId = randomUUID()
    await db
      .insertInto('custom_entity_record')
      .values({
        id: customTargetId,
        tenant_id: ids.tenant,
        entity_type_id: ids.customEntityType,
        entity_kind: 'custom',
        title: 'Relation custom target',
        created_by_type: 'system',
        created_by_id: null,
      } as never)
      .execute()
    const customTargetRef = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', ids.tenant)
      .where('object_type', '=', 'custom_entity_record')
      .where('object_id', '=', customTargetId)
      .executeTakeFirstOrThrow()
    await addRelation(customSource.refId, customTargetRef.id)

    const hiddenTarget = await seedRelationTarget(202)
    await db
      .updateTable('object_ref')
      .set({ visibility_scope: 'scope', owner_user_id: randomUUID() } as never)
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', hiddenTarget.refId)
      .execute()
    await addRelation(hiddenSource.refId, hiddenTarget.refId)

    const taskIdForRef = async (objectRefId: string): Promise<string> => {
      const target = await db
        .selectFrom('object_ref')
        .select('object_id')
        .where('tenant_id', '=', ids.tenant)
        .where('id', '=', objectRefId)
        .executeTakeFirstOrThrow()
      return target.object_id
    }
    const taskIds = async (filter: BoardQueryFilter): Promise<string[]> =>
      (await run(query({ filter }))).rows.map((row) => String(row.id)).sort()
    const compiledEmptyFilter = compileBoardQuery(db, {
      tenantId: ids.tenant,
      principalId: PRINCIPAL,
      query: query({ filter: relationFilter('is_empty') }),
      customFields: [
        {
          id: ids.relationField,
          key: 'related_records',
          field_type: 'relation',
          scope: 'object',
          config_json: { target_entity_type_keys: ['task', 'project'] },
        },
      ],
      page: { limit: 50, page_state: null },
    })
    const compiledEmptyStatement = compiledEmptyFilter.statement.compile()
    const compiledSql = compiledEmptyStatement.sql
    const emittedIdentifiers = [...compiledSql.matchAll(/"((?:[^"]|"")*)"/g)].map((match) =>
      (match[1] ?? '').replace(/""/g, '"')
    )
    expect(emittedIdentifiers.length).toBeGreaterThan(0)
    for (const identifier of emittedIdentifiers) {
      expect(isBoardQueryAllowedIdentifier(identifier)).toBe(true)
    }
    expect(compiledSql).toContain('"brf_record"."status"')
    expect(compiledSql).toContain('"brf_record"."sync_state"')
    expect(compiledEmptyStatement.parameters).toContain('deleted')
    expect(compiledEmptyStatement.parameters).toContain('tombstoned')
    const requestTargetId = randomUUID()
    const compiledContainsFilter = compileBoardQuery(db, {
      tenantId: ids.tenant,
      principalId: PRINCIPAL,
      query: query({
        filter: relationFilter('contains', {
          entity_type_key: 'project',
          object_id: requestTargetId,
        }),
      }),
      customFields: [
        {
          id: ids.relationField,
          key: 'related_records',
          field_type: 'relation',
          scope: 'object',
          config_json: { target_entity_type_keys: ['task', 'project'] },
        },
      ],
      page: { limit: 50, page_state: null },
    }).statement.compile()
    expect(compiledContainsFilter.parameters).toContain(requestTargetId)
    expect(compiledContainsFilter.parameters).toContain('project')
    expect(compiledContainsFilter.sql).not.toContain(requestTargetId)

    const containsVisible = await run(
      query({
        filter: relationFilter('contains', {
          entity_type_key: 'task',
          object_id: visibleTarget.objectId,
        }),
      })
    )
    expect(containsVisible.rows.map((row) => String(row.id))).toEqual([
      await taskIdForRef(visibleSource.refId),
    ])
    expect(JSON.stringify(containsVisible)).not.toContain(visibleTarget.objectId)
    expect(JSON.stringify(containsVisible)).not.toContain(visibleTarget.refId)
    expect(JSON.stringify(containsVisible)).not.toContain(visibleTarget.title)
    for (const row of containsVisible.rows) {
      expect(row).not.toHaveProperty('target_object_id')
      expect(row).not.toHaveProperty('target_object_type')
      expect(row).not.toHaveProperty('object_type')
    }
    const ownerVisibleMetric = await run(
      query({
        metrics: [
          {
            key: 'owner_visible_relation_target',
            operation: 'count_all',
            field: null,
            filter: relationFilter('contains', {
              entity_type_key: 'task',
              object_id: visibleTarget.objectId,
            }),
          },
        ],
      })
    )
    expect(
      metricsOf(ownerVisibleMetric).global.results.find(
        (result) => result.key === 'owner_visible_relation_target'
      )?.value
    ).toBe('1')

    const customContainsIds = await taskIds(
      relationFilter('contains', {
        entity_type_key: 'project',
        object_id: customTargetId,
      })
    )
    expect(customContainsIds).toEqual([await taskIdForRef(customSource.refId)])
    const customDoesNotContainIds = await taskIds(
      relationFilter('does_not_contain', {
        entity_type_key: 'project',
        object_id: customTargetId,
      })
    )
    expect(customDoesNotContainIds).not.toContain(await taskIdForRef(customSource.refId))
    expect(customDoesNotContainIds).toContain(await taskIdForRef(hiddenSource.refId))

    const hiddenContains = relationFilter('contains', {
      entity_type_key: 'task',
      object_id: hiddenTarget.objectId,
    })
    const absentContains = relationFilter('contains', {
      entity_type_key: 'task',
      object_id: randomUUID(),
    })
    expect(await taskIds(hiddenContains)).toEqual(await taskIds(absentContains))
    const absentNegative = relationFilter('does_not_contain', {
      entity_type_key: 'task',
      object_id: randomUUID(),
    })

    const unallowedContains = relationFilter('contains', {
      entity_type_key: 'contact',
      object_id: visibleTarget.objectId,
    })
    const unallowedNegative = relationFilter('does_not_contain', {
      entity_type_key: 'contact',
      object_id: visibleTarget.objectId,
    })
    expect(await taskIds(unallowedContains)).toEqual(await taskIds(absentContains))
    expect(await taskIds(unallowedNegative)).toEqual(await taskIds(absentNegative))

    const wrongTypeContains = relationFilter('contains', {
      entity_type_key: 'project',
      object_id: visibleTarget.objectId,
    })
    const wrongTypeNegative = relationFilter('does_not_contain', {
      entity_type_key: 'project',
      object_id: visibleTarget.objectId,
    })
    expect(await taskIds(wrongTypeContains)).toEqual(await taskIds(absentContains))
    expect(await taskIds(wrongTypeNegative)).toEqual(await taskIds(absentNegative))

    const foreignTarget = await db
      .selectFrom('object_ref')
      .select('object_id')
      .where('tenant_id', '=', ids.otherTenant)
      .where('object_type', '=', 'task')
      .executeTakeFirstOrThrow()
    const foreignContains = relationFilter('contains', {
      entity_type_key: 'task',
      object_id: foreignTarget.object_id,
    })
    const foreignNegative = relationFilter('does_not_contain', {
      entity_type_key: 'task',
      object_id: foreignTarget.object_id,
    })
    expect(await taskIds(foreignContains)).toEqual(await taskIds(absentContains))
    expect(await taskIds(foreignNegative)).toEqual(await taskIds(absentNegative))

    const hiddenNegative = relationFilter('does_not_contain', {
      entity_type_key: 'task',
      object_id: hiddenTarget.objectId,
    })
    const hiddenNegativeIds = await taskIds(hiddenNegative)
    expect(hiddenNegativeIds).toEqual(await taskIds(absentNegative))
    expect(hiddenNegativeIds).toContain(await taskIdForRef(hiddenSource.refId))
    expect(hiddenNegativeIds).toContain(await taskIdForRef(absentSource.refId))

    const hiddenEmptyIds = await taskIds(relationFilter('is_empty'))
    expect(hiddenEmptyIds).toContain(await taskIdForRef(hiddenSource.refId))
    expect(hiddenEmptyIds).toContain(await taskIdForRef(absentSource.refId))
    expect(hiddenEmptyIds).not.toContain(await taskIdForRef(visibleSource.refId))

    const deletedSource = authorized[9]!
    const deletedTarget = await seedRelationTarget(203)
    await addRelation(deletedSource.refId, deletedTarget.refId)
    await db
      .updateTable('object_ref')
      .set({ deleted_at: new Date('2026-09-29T00:00:00.000Z') })
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', deletedTarget.refId)
      .execute()
    const deletedContains = relationFilter('contains', {
      entity_type_key: 'task',
      object_id: deletedTarget.objectId,
    })
    const deletedNegative = relationFilter('does_not_contain', {
      entity_type_key: 'task',
      object_id: deletedTarget.objectId,
    })
    expect(await taskIds(deletedContains)).toEqual(await taskIds(absentContains))
    const deletedNegativeIds = await taskIds(deletedNegative)
    expect(deletedNegativeIds).toEqual(await taskIds(absentNegative))
    expect(deletedNegativeIds).toContain(await taskIdForRef(deletedSource.refId))
    expect(await taskIds(relationFilter('is_empty'))).toContain(await taskIdForRef(deletedSource.refId))
  })

  it('counts equal amounts on distinct records twice and a zero as a value', async () => {
    const section = metricsOf(await run(query({ metrics: METRICS })))
    const byKey = Object.fromEntries(section.global.results.map((r) => [r.key, r]))
    // 100 + 100 + 0 - 50 + 8 * 7; SUM(DISTINCT) would give 106.
    expect(byKey.total).toMatchObject({ value: '206', value_count: '12', missing_count: '1' })
    expect(byKey.lowest).toMatchObject({ value: '-50' })
    expect(section.descriptors.find((d) => d.key === 'total')?.unit).toEqual(EUR)
  })

  it('continues a cursor minted with metrics without them, and the reverse, on the same rows', async () => {
    const sort = [
      {
        field_key: 'priority',
        field_type: 'text' as const,
        direction: 'asc' as const,
        nulls: null,
      },
    ]
    const plain = query({ sort })
    const grouped = query({
      sort,
      metrics: METRICS,
      grouping: {
        field: ref(ids.stageField, 'board_membership'),
        mode: 'single',
        hidden_group_keys: [],
      },
    })

    const collect = async (first: BoardQuery, rest: BoardQuery) => {
      const ids: unknown[] = []
      let page = await run(first, { limit: 3 })
      ids.push(...page.rows.map((row) => (row as { id?: unknown }).id))
      while (page.next_cursor !== null) {
        page = await run(rest, { limit: 3, cursor: page.next_cursor })
        ids.push(...page.rows.map((row) => (row as { id?: unknown }).id))
        expect('metrics' in page).toBe(rest.metrics !== undefined)
      }
      return ids
    }

    const baseline = await collect(plain, plain)
    expect(baseline).toHaveLength(13)
    expect(new Set(baseline).size).toBe(13)
    // Cursor minted with metrics, continued without them.
    expect(await collect(grouped, plain)).toEqual(baseline)
    // Cursor minted without metrics, continued with them.
    expect(await collect(plain, grouped)).toEqual(baseline)
  })

  it('keeps metrics identical on every page and independent of the page size', async () => {
    const q = query({ metrics: METRICS })
    const first = await run(q, { limit: 2 })
    const expected = metricsOf(first)
    let cursor = first.next_cursor
    let rowCount = first.rows.length
    while (cursor !== null) {
      const page = await run(q, { limit: 2, cursor })
      expect(metricsOf(page).global).toEqual(expected.global)
      rowCount += page.rows.length
      cursor = page.next_cursor
    }
    expect(rowCount).toBe(13)
    expect(metricsOf(await run(q, { limit: 200 })).global).toEqual(expected.global)
  })

  it('computes lane metrics per Board-local stage over the full bucket, with an empty bucket', async () => {
    const rows = authorized.map(oracleRow)
    const section = metricsOf(
      await run(
        query({
          metrics: METRICS,
          grouping: {
            field: ref(ids.stageField, 'board_membership'),
            mode: 'single',
            hidden_group_keys: [],
          },
        }),
        { limit: 1 }
      )
    )
    expect(section.groups.map((g) => g.key)).toEqual(['lead', 'won', null])
    expect(section.groups_are_additive).toBe(true)
    for (const group of section.groups) {
      const bucket = authorized
        .filter((entry) => (entry.seed.stage ?? null) === group.key)
        .map(oracleRow)
      expect(group.population_count).toBe(String(bucket.length))
      METRICS.forEach((metric, index) => expectOracle(group.results[index], metric, bucket))
    }
    // Additive single-valued groups sum to the global count.
    const sum = section.groups.reduce((acc, g) => acc + BigInt(g.population_count), 0n)
    expect(sum.toString()).toBe(section.global.population_count)
    expect(rows).toHaveLength(13)
  })

  it('returns nested subgroup metrics and finite empty option groups in saved order', async () => {
    const nested = metricsOf(
      await run(
        query({
          metrics: [METRICS[0]!],
          grouping: {
            field: ref(ids.stageField, 'board_membership'),
            mode: 'single',
            hidden_group_keys: [],
            subgroup: { field: ref(ids.doneField), mode: 'single' },
            group_order: 'option',
          },
        })
      )
    )
    expect(nested.groups.map((group) => group.key)).toEqual(['lead', 'won', null])
    const lead = nested.groups[0]!
    const leadCount = authorized.filter((entry) => entry.seed.stage === 'lead').length
    expect(lead.population_count).toBe(String(leadCount))
    expect(lead.subgroups?.map((group) => group.key)).toEqual(['false', 'true', null])
    for (const subgroup of lead.subgroups ?? []) {
      const count = authorized.filter(
        (entry) =>
          entry.seed.stage === 'lead' &&
          (entry.seed.done === undefined ? null : entry.seed.done) ===
            (subgroup.key === 'true' ? true : subgroup.key === 'false' ? false : null)
      ).length
      expect(subgroup.population_count).toBe(String(count))
      expect(subgroup.results[0]?.value).toBe(String(count))
    }

    const withEmpty = metricsOf(
      await run(
        query({
          metrics: [METRICS[0]!],
          grouping: {
            field: ref(ids.stageField, 'board_membership'),
            mode: 'single',
            hidden_group_keys: [],
            group_order: 'option',
            show_empty_groups: true,
          },
        })
      )
    )
    expect(withEmpty.groups.map((group) => group.key)).toEqual(['lead', 'won', 'backlog', null])
    expect(withEmpty.groups.find((group) => group.key === 'backlog')).toMatchObject({
      population_count: '0',
      results: [expect.objectContaining({ value: '0', empty_reason: 'no_objects' })],
    })
  })

  it('computes Kanban lanes by the native task status column against the oracle', async () => {
    const section = metricsOf(
      await run(
        query({
          metrics: METRICS,
          grouping: { field: ref(ids.statusField), mode: 'single', hidden_group_keys: [] },
        })
      )
    )
    expect(section.grouping).toMatchObject({ field_key: 'status', field_type: 'text' })
    expect(section.groups.map((g) => g.key)).toEqual(['done', 'todo'])
    expect(section.groups_are_additive).toBe(true)
    for (const group of section.groups) {
      const bucket = authorized.filter((entry) => entry.seed.status === group.key).map(oracleRow)
      expect(group.population_count).toBe(String(bucket.length))
      METRICS.forEach((metric, index) => expectOracle(group.results[index], metric, bucket))
    }
  })

  it('returns typed grouping_invalid for option order on a number field through BoardQueryService', async () => {
    await expect(
      run(
        query({
          metrics: [METRICS[0]!],
          grouping: {
            field: ref(ids.amountField),
            mode: 'single',
            hidden_group_keys: [],
            group_order: 'option',
          },
        })
      )
    ).rejects.toMatchObject({ code: 'grouping_invalid' })
  })

  it('keeps hidden lanes in the global totals and discloses how many were hidden', async () => {
    const visible = metricsOf(
      await run(
        query({
          metrics: METRICS,
          grouping: {
            field: ref(ids.stageField, 'board_membership'),
            mode: 'single',
            hidden_group_keys: [],
          },
        })
      )
    )
    const hidden = metricsOf(
      await run(
        query({
          metrics: METRICS,
          grouping: {
            field: ref(ids.stageField, 'board_membership'),
            mode: 'single',
            hidden_group_keys: ['won', null],
          },
        })
      )
    )
    expect(hidden.groups.map((g) => g.key)).toEqual(['lead'])
    expect(hidden.hidden_group_count).toBe('2')
    expect(hidden.group_total).toBe('3')
    expect(hidden.groups_has_more).toBe(false)
    expect(hidden.global).toEqual(visible.global)
  })

  it('explodes a multi-valued field: one object per bucket, non-additive groups, distinct totals', async () => {
    const section = metricsOf(
      await run(
        query({
          metrics: METRICS,
          grouping: { field: ref(ids.tagsField), mode: 'explode', hidden_group_keys: [] },
        })
      )
    )
    expect(section.groups_are_additive).toBe(false)
    expect(section.groups.map((g) => g.key)).toEqual(['a', 'b', null])
    for (const group of section.groups) {
      const bucket = authorized
        .filter((entry) => {
          const tags = entry.seed.tags ?? []
          return group.key === null ? tags.length === 0 : tags.includes(group.key as 'a' | 'b')
        })
        .map(oracleRow)
      METRICS.forEach((metric, index) => expectOracle(group.results[index], metric, bucket))
    }
    const bucketTotal = section.groups.reduce((acc, g) => acc + BigInt(g.population_count), 0n)
    expect(bucketTotal).toBeGreaterThan(13n)
    expect(section.global.population_count).toBe('13')
    expect(section.global.results[1]).toMatchObject({ value: '206' })
  })

  it('reads the same global section from the one grouped statement as without grouping', async () => {
    const groupings = [
      { field: ref(ids.stageField, 'board_membership'), mode: 'single' as const },
      { field: ref(ids.statusField), mode: 'single' as const },
      { field: ref(ids.tagsField), mode: 'explode' as const },
    ]
    const nothing = {
      kind: 'condition' as const,
      field_key: 'title',
      field_type: 'text' as const,
      operator: 'eq' as const,
      value: 'no task has this title',
    }
    for (const filter of [null, nothing]) {
      const plain = metricsOf(await run(query({ filter, metrics: METRICS })))
      for (const grouping of groupings) {
        const grouped = metricsOf(
          await run(
            query({ filter, metrics: METRICS, grouping: { ...grouping, hidden_group_keys: [] } })
          )
        )
        // Exactly the ungrouped answer, for a full population and for an empty one alike.
        expect(grouped.global).toEqual(plain.global)
        expect(grouped.state).toBe(plain.state)
        if (filter !== null) {
          expect(grouped.groups).toEqual([])
          expect(grouped.group_total).toBe('0')
        }
      }
    }
  })

  it('applies the query filter to rows and metrics alike', async () => {
    const q = query({
      filter: {
        kind: 'condition',
        field_key: 'status',
        field_type: 'text',
        operator: 'eq',
        value: 'todo',
      },
      metrics: METRICS,
    })
    const response = await run(q)
    const open = authorized.filter((entry) => entry.seed.status === 'todo').map(oracleRow)
    expect(response.rows).toHaveLength(open.length)
    const section = metricsOf(response)
    METRICS.forEach((metric, index) => expectOracle(section.global.results[index], metric, open))
  })

  it('evaluates custom-field query and metric filters on the full set exactly as the rows do', async () => {
    // Same-field leaves under OR, a negative leaf that must match a missing value, a checkbox, and a
    // metric filter over another custom field: the full-set statement reads these from one pivot
    // join, the row statement from correlated EXISTS. Both must agree with the oracle.
    const cond = (
      field_key: string,
      field_type: 'text' | 'number' | 'checkbox',
      operator: string,
      value?: unknown
    ) =>
      ({
        kind: 'condition',
        field_key,
        field_type,
        operator,
        ...(value === undefined ? {} : { value }),
      }) as BoardQueryFilter
    const q = query({
      filter: {
        kind: 'group',
        operator: 'or',
        filters: [
          {
            kind: 'group',
            operator: 'and',
            filters: [
              {
                kind: 'group',
                operator: 'or',
                filters: [cond('code', 'text', 'is_not_empty'), cond('code', 'text', 'eq', 'zz')],
              },
              { kind: 'not', filter: cond('done', 'checkbox', 'eq', true) },
            ],
          },
          cond('amount', 'number', 'is_empty'),
        ],
      },
      metrics: [
        ...METRICS.slice(0, 5),
        {
          key: 'no_code',
          operation: 'count_all',
          field: null,
          filter: { kind: 'not', filter: cond('code', 'text', 'is_not_empty') },
        },
      ],
    })
    const hasCode = (seed: Seed) => seed.code != null && seed.code !== ''
    const matching = authorized.filter(
      ({ seed }) => (hasCode(seed) && seed.done !== true) || seed.amount == null
    )
    expect(matching.length).toBeGreaterThan(0)
    expect(matching.length).toBeLessThan(authorized.length)
    const response = await run(q, { limit: 200 })
    expect(response.rows).toHaveLength(matching.length)
    const section = metricsOf(response)
    expect(section.state).toBe('complete')
    const rows = matching.map(oracleRow)
    METRICS.slice(0, 5).forEach((metric, index) =>
      expectOracle(section.global.results[index], metric, rows)
    )
    expect(section.global.results[5]).toMatchObject({
      key: 'no_code',
      value: String(matching.filter(({ seed }) => !hasCode(seed)).length),
    })
  })

  it('reads a projected page and its metrics from one statement exactly as the separate statements do', async () => {
    // The projected page with metrics runs as ONE statement over one eligible set. Its pages must be
    // the projected page's without metrics (the separate row statement), cursor walk included, and its
    // section the rows-only query's (the separate metrics statement), for a filter over custom fields,
    // a native-then-custom sort, and single and exploded groupings.
    const cond = (field_key: string, field_type: 'text' | 'number', operator: string) =>
      ({ kind: 'condition', field_key, field_type, operator }) as BoardQueryFilter
    const shared = {
      filter: {
        kind: 'group',
        operator: 'or',
        filters: [cond('code', 'text', 'is_not_empty'), cond('amount', 'number', 'is_empty')],
      } as BoardQueryFilter,
      sort: [
        { field_key: 'status', field_type: 'text', direction: 'asc', nulls: null },
        { field_key: 'amount', field_type: 'number', direction: 'desc', nulls: 'last' },
      ] as BoardQuery['sort'],
    }
    const projection = {
      row_mode: 'projected' as const,
      fields: [
        ref(ids.statusField),
        ref(ids.amountField),
        ref(ids.codeField),
        ref(ids.stageField, 'board_membership'),
      ],
      include_membership: true,
    }
    const walk = async (q: BoardQuery) => {
      const pages = [await run(q, { limit: 1 })]
      while (pages.at(-1)!.next_cursor !== null) {
        pages.push(await run(q, { limit: 1, cursor: pages.at(-1)!.next_cursor }))
      }
      return pages
    }
    const plain = await walk(query({ ...shared, projection }))
    expect(plain.length).toBeGreaterThan(1)
    for (const grouping of [
      { field: ref(ids.stageField, 'board_membership'), mode: 'single' as const },
      { field: ref(ids.tagsField), mode: 'explode' as const },
    ]) {
      const metrics = { grouping: { ...grouping, hidden_group_keys: [] }, metrics: METRICS }
      const combined = await walk(query({ ...shared, projection, ...metrics }))
      const strip = (page: (typeof plain)[number]) => ({
        rows: page.rows,
        has_more: page.has_more,
        page_size: page.page_size,
        fields: 'fields' in page ? page.fields : null,
      })
      expect(combined.map(strip)).toEqual(plain.map(strip))
      const separate = metricsOf(await run(query({ ...shared, ...metrics })))
      expect(separate.state).toBe('complete')
      for (const page of combined) expect(metricsOf(page)).toEqual(separate)
    }
  })

  it('leaves the rows-only response byte-identical when no metrics are requested', async () => {
    const plain = await run(query(), { limit: 50 })
    expect(Object.keys(plain).sort()).toEqual(
      [
        'board_id',
        'entity_type_key',
        'has_more',
        'mode',
        'next_cursor',
        'page_size',
        'rows',
        'storage_present',
      ].sort()
    )
    const withMetrics = await run(query({ metrics: METRICS }), { limit: 50 })
    expect(JSON.stringify(withMetrics.rows)).toBe(JSON.stringify(plain.rows))
    expect(BoardQueryResultResponseSchema.safeParse(withMetrics).success).toBe(true)
  })

  it('marks a metric over an unreadable unit unavailable and the section partial', async () => {
    const section = metricsOf(
      await run(
        query({
          metrics: [
            { key: 'n', operation: 'count_all', field: null, filter: null },
            { key: 'broken', operation: 'sum', field: ref(ids.brokenUnitField), filter: null },
          ],
        })
      )
    )
    expect(section.state).toBe('partial')
    expect(section.global.results[0]).toMatchObject({ state: 'complete', value: '13' })
    expect(section.global.results[1]).toEqual({
      key: 'broken',
      state: 'unavailable',
      value: null,
      unavailable_reason: 'numeric_unit_invalid',
    })
  })

  describe('privilege negatives', () => {
    it.each([
      ['a foreign-tenant field', () => ref(ids.otherTenantAmountField)],
      ['an archived field', () => ref(ids.archivedField)],
      ['another Board’s local field', () => ref(ids.otherBoardStageField, 'board_membership')],
      ['a field id that does not exist', () => ref(randomUUID())],
    ])('refuses %s as unknown_field, never as an empty value', async (_label, field) => {
      await expect(
        run(
          query({ metrics: [{ key: 'x', operation: 'count_empty', field: field(), filter: null }] })
        )
      ).rejects.toMatchObject({ code: 'unknown_field' })
    })

    it('shows another tenant nothing of this Board: zero population, not a leak', async () => {
      const response = await run(query({ metrics: [METRICS[0] as BoardQueryMetric] }), {
        tenantId: ids.otherTenant,
      })
      expect(response.rows).toEqual([])
      expect(metricsOf(response).global.population_count).toBe('0')
    })

    it('never counts unresolved, deleted, off-Board or other-Board objects', async () => {
      // Every denied seed carries 100000; the authorized total is 206.
      const section = metricsOf(await run(query({ metrics: METRICS })))
      expect(section.global.results[1]).toMatchObject({ value: '206' })
      expect(section.global.results[4]).toMatchObject({ value: '100' })
    })
  })

  it('bounds the metric pass with its statement timeout and keeps the transaction usable', async () => {
    // A second session holds ACCESS EXCLUSIVE on entity_field_value, so the metric pass — and only
    // it — blocks. No lock_timeout is set: the metric pass's own statement timeout must end it.
    let release: () => void = () => undefined
    const released = new Promise<void>((resolve) => (release = resolve))
    let locked: () => void = () => undefined
    const isLocked = new Promise<void>((resolve) => (locked = resolve))
    const holder = db.transaction().execute(async (transaction) => {
      await sql`lock table public.entity_field_value in access exclusive mode`.execute(transaction)
      locked()
      await released
    })
    await isLocked
    try {
      const started = Date.now()
      const outcome = await db.transaction().execute(async (transaction) => {
        let failure: unknown = null
        const section = await executeBoardQueryMetrics(
          transaction,
          {
            tenantId: ids.tenant,
            query: query({ metrics: [METRICS[1] as BoardQueryMetric] }),
            metricFields: [
              {
                id: ids.amountField,
                key: 'amount',
                name: 'amount',
                field_type: 'number',
                scope: 'object',
                is_system: false,
                native_column: null,
                config_json: { numeric_unit: EUR },
              },
            ],
          },
          { isolateFailure: true, onFailure: (error) => (failure = error) }
        )
        const after = await sql<{ one: number; timeout: string }>`
          select 1 as one, current_setting('statement_timeout') as timeout`.execute(transaction)
        return { section, failure, after: after.rows[0] }
      })
      const elapsed = Date.now() - started
      expect(outcome.section.state).toBe('unavailable')
      expect(outcome.section.global.results[0]).toMatchObject({
        state: 'unavailable',
        value: null,
        unavailable_reason: 'metric_query_failed',
      })
      expect((outcome.failure as { code?: string } | null)?.code).toBe('57014')
      expect(elapsed).toBeGreaterThanOrEqual(BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS - 250)
      expect(elapsed).toBeLessThan(BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS + 10_000)
      // The transaction is usable and the local timeout did not leak past the savepoint.
      expect(outcome.after?.one).toBe(1)
      expect(outcome.after?.timeout).not.toBe(`${BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS}ms`)
    } finally {
      release()
      await holder
    }
  })
})
