import { randomUUID } from 'node:crypto'
import type { BoardQueryFilter } from '@sara/contracts'
import Fastify from 'fastify'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { BoardTypeRule, Database } from '../../config/database'
import type { BoardRouteDependencies } from '../../routes/boards'
import type { BoardContentSource } from '../../services/BoardService'

vi.mock('../../config/env', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../config/env')>()
  return {
    ...original,
    env: {
      ...original.env,
      SARA_BOARD_MEMBERSHIP_MODE: 'membership',
      SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema',
    },
  }
})
vi.mock('../../config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/database')>()),
  getDatabase: () => db,
}))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'board-content-source' })),
}))

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 })
const tenantId = randomUUID()
const hatId = randomUUID()
const actorId = randomUUID()
const initiativeId = randomUUID()
const customTypeId = randomUUID()
const contactTypeId = randomUUID()
const taskTypeId = randomUUID()
const legacyTaskBoardId = randomUUID()
const matchingTaskId = randomUUID()
const looseTaskId = randomUUID()
const explicitRecordId = randomUUID()
const app = Fastify()

pool.on('connect', (client) => {
  void client.query('SET ROLE sara_app')
  void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [tenantId])
  void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
})

const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
let boards: typeof import('../../services/BoardService').boardService
let memberships: typeof import('../../services/BoardMembershipService').boardMembershipService
let tasks: typeof import('../../services/TaskService').taskService
let entities: typeof import('../../services/EntitySchemaService').entitySchemaService
let values: typeof import('../../services/EntityValueService').entityValueService

const route = '/api/boards'
const actor = { type: 'user', id: actorId } as const
type FilterScope = {
  scope_type: 'filter'
  mode: 'include' | 'exclude'
  filter: BoardQueryFilter
}
type BoardResponse = {
  id: string
  type_rule: BoardTypeRule
  object_count: number | null
  content_source: BoardContentSource
}

async function createBoard(
  name: string,
  typeId?: string,
  typeRule?: BoardTypeRule,
  scopes?: FilterScope[]
) {
  const response = await app.inject({
    method: 'POST',
    url: route,
    payload: { name, primary_entity_type_id: typeId, type_rule: typeRule, scopes },
  })
  expect(response.statusCode, response.body).toBe(201)
  return response.json<BoardResponse>()
}

async function changeTypeRule(id: string, typeRule?: BoardTypeRule) {
  const response = await app.inject({
    method: 'PUT',
    url: `${route}/${id}/scopes`,
    payload: { scopes: [], type_rule: typeRule },
  })
  expect(response.statusCode, response.body).toBe(200)
  return response.json<BoardResponse>()
}

function typeScopes(boardId: string) {
  return db
    .selectFrom('board_scope')
    .select('entity_type_id')
    .where('tenant_id', '=', tenantId)
    .where('board_id', '=', boardId)
    .where('scope_type', '=', 'entity_type')
    .execute()
}

async function activeObjectIds(boardId: string) {
  const rows = await db
    .selectFrom('board_membership as membership')
    .innerJoin('object_ref as ref', (join) =>
      join
        .onRef('ref.tenant_id', '=', 'membership.tenant_id')
        .onRef('ref.id', '=', 'membership.object_ref_id')
    )
    .select('ref.object_id')
    .where('membership.tenant_id', '=', tenantId)
    .where('membership.board_id', '=', boardId)
    .where('membership.is_active', '=', true)
    .orderBy('ref.object_id')
    .execute()
  return rows.map((row) => row.object_id)
}

beforeAll(async () => {
  expect(adminUrl).not.toBe('')
  await admin.query("INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Board source')", [
    tenantId,
  ])
  await admin.query("INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, 'TEST Hat')", [
    hatId,
    tenantId,
  ])
  await admin.query(
    "INSERT INTO public.initiative (id, tenant_id, hat_id, name) VALUES ($1, $2, $3, 'TEST Initiative')",
    [initiativeId, tenantId, hatId]
  )
  await admin.query(
    `INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash)
     VALUES ($1, 'initiative', $2, 'system_created', 'board-content-source')
     ON CONFLICT (tenant_id, object_type, object_id) DO NOTHING`,
    [tenantId, initiativeId]
  )
  // With no native Task type yet, the insert trigger leaves this Board's primary type unset.
  await admin.query(
    "INSERT INTO public.task_board (id, tenant_id, name) VALUES ($1, $2, 'TEST Legacy task Board')",
    [legacyTaskBoardId, tenantId]
  )
  await admin.query(
    `INSERT INTO public.entity_type_definition
       (id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type,
        backing_object_type, backing_table)
     VALUES
       ($1, $4, 'task', 'Task', 'Tasks', 'system', 'native_table', 'task', 'task'),
       ($2, $4, 'contact', 'Contact', 'Contacts', 'system', 'native_table', 'contact', 'contact'),
       ($3, $4, 'record', 'Record', 'Records', 'custom', 'generic_record', NULL, NULL)`,
    [taskTypeId, contactTypeId, customTypeId, tenantId]
  )
  await admin.query(
    `INSERT INTO public.task (id, tenant_id, hat_id, title, initiative_id)
     VALUES ($1, $3, $4, 'TEST Scoped task', $5), ($2, $3, $4, 'TEST Unscoped task', NULL)`,
    [matchingTaskId, looseTaskId, tenantId, hatId, initiativeId]
  )
  await admin.query(
    `INSERT INTO public.custom_entity_record (id, tenant_id, entity_type_id, title, created_by_type)
     VALUES ($1, $2, $3, 'TEST Explicit record', 'system'),
            ($4, $2, $3, 'TEST Second record', 'system')`,
    [explicitRecordId, tenantId, customTypeId, randomUUID()]
  )

  const { boardRoutesWithDependencies } = await import('../../routes/boards')
  const { coreIntentSchema } = await import('../../coreengine/intents/schemas')
  const { buildPlanFromIntent } = await import('../../coreengine/planner/buildPlan')
  const { actionPlanSchema } = await import('../../coreengine/planner/actionSchemas')
  const { executePlan } = await import('../../coreengine/executor/executePlan')
  boards = (await import('../../services/BoardService')).boardService
  memberships = (await import('../../services/BoardMembershipService')).boardMembershipService
  tasks = (await import('../../services/TaskService')).taskService
  entities = (await import('../../services/EntitySchemaService')).entitySchemaService
  values = (await import('../../services/EntityValueService')).entityValueService

  // Use the canonical validators, planner and executor with the isolated tenant database.
  const execute: BoardRouteDependencies['coreEngine']['execute'] = async (command) => {
    const intent = coreIntentSchema.parse(command.raw_intent)
    const plan = actionPlanSchema.parse(buildPlanFromIntent(intent))
    const traceId = 'board-content-source'
    const result = await executePlan({
      context: {
        tenant_id: command.tenant_id,
        hat_id: hatId,
        actor: { type: 'user', id: actorId },
        principal: { type: 'human', id: actorId },
      },
      plan,
      source: command.source,
      gate: 'instant',
      traceId,
    })
    return {
      status: 'success',
      action_log_id: null,
      result_json: null,
      error_json: null,
      assistant_text: '',
      gate: 'instant',
      data: result.data,
      execution: result.execution,
      anchors: { last_entity_refs: [] },
      schema_version: 'test',
      schema_hash: 'test',
      system_actions: [],
      links: result.links,
      errors: [],
      trace_id: traceId,
    }
  }
  await app.register(
    boardRoutesWithDependencies({
      boardService: boards,
      coreEngine: { execute },
      authenticate: async (request) => {
        request.tenantId = tenantId
        request.user = {
          id: actorId,
          email: 'boards@example.invalid',
          tenant_id: tenantId,
          role: 'user',
          tenant_role: 'user',
        }
      },
    }),
    { prefix: route }
  )
})

afterAll(async () => {
  await app.close()
  await db.destroy()
  await admin.end()
})

describe('Board type rules and content source on Schema V1', () => {
  it('previews all missing tasks, includes later tasks and retains home tasks when switched off', async () => {
    const board = await createBoard('TEST Task type')
    await db
      .updateTable('task')
      .set({ board_id: board.id })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', looseTaskId)
      .execute()
    await changeTypeRule(board.id)
    expect(await activeObjectIds(board.id)).toEqual([looseTaskId])

    const path = `${route}/${board.id}`
    const before = await app.inject({ method: 'GET', url: path })
    const preview = await app.inject({
      method: 'POST',
      url: `${path}/scopes/preview`,
      payload: { scopes: [], type_rule: 'on' },
    })
    expect(preview.statusCode, preview.body).toBe(200)
    expect(preview.json()).toEqual({ keep: '1', add: '1', remove: '0' })
    expect((await app.inject({ method: 'GET', url: path })).json()).toEqual(before.json())
    expect(await typeScopes(board.id)).toEqual([])
    expect(await activeObjectIds(board.id)).toEqual([looseTaskId])

    const enabled = await changeTypeRule(board.id, 'on')
    expect(enabled).toMatchObject({
      type_rule: 'on',
      object_count: 2,
      content_source: { kind: 'type', includes_all_of_type: true, manual_only_count: '0' },
    })
    expect(enabled).not.toHaveProperty('includes_all_of_type')
    expect(await typeScopes(board.id)).toEqual([{ entity_type_id: taskTypeId }])
    expect(await activeObjectIds(board.id)).toEqual([matchingTaskId, looseTaskId].sort())
    expect((await changeTypeRule(board.id)).type_rule).toBe('on')

    const later = await db
      .transaction()
      .execute((trx) =>
        tasks.createWithinTransaction(trx, { tenantId, hatId, title: 'TEST Later task' })
      )
    expect(await activeObjectIds(board.id)).toEqual([matchingTaskId, looseTaskId, later.id].sort())
    const renamed = await app.inject({
      method: 'PATCH',
      url: path,
      payload: { name: 'TEST Task type renamed' },
    })
    expect(renamed.statusCode, renamed.body).toBe(200)
    expect(renamed.json()).toMatchObject({
      type_rule: 'on',
      content_source: enabled.content_source,
    })

    expect(await changeTypeRule(board.id, 'off')).toMatchObject({
      type_rule: 'off',
      content_source: { kind: 'manual', includes_all_of_type: false, manual_only_count: '1' },
    })
    expect(await typeScopes(board.id)).toEqual([])
    expect(await activeObjectIds(board.id)).toEqual([looseTaskId])
  })

  it('accepts off on record Board creation and retains explicit membership through auto and off', async () => {
    const board = await createBoard('TEST Record type', customTypeId, 'off')
    expect(board).toMatchObject({ type_rule: 'off', object_count: 0 })
    expect(await typeScopes(board.id)).toEqual([])
    const ref = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'custom_entity_record')
      .where('object_id', '=', explicitRecordId)
      .executeTakeFirstOrThrow()
    await memberships.includeObject(tenantId, board.id, ref.id, explicitRecordId, actorId)

    expect(await changeTypeRule(board.id, 'auto')).toMatchObject({
      type_rule: 'auto',
      object_count: 2,
      content_source: { kind: 'type', includes_all_of_type: true, manual_only_count: '0' },
    })
    expect(await changeTypeRule(board.id, 'off')).toMatchObject({
      object_count: 1,
      content_source: { kind: 'manual', includes_all_of_type: false, manual_only_count: '1' },
    })
    expect(await activeObjectIds(board.id)).toEqual([explicitRecordId])
  })

  it('distinguishes manual, filter and combination from actual origins', async () => {
    const board = await createBoard('TEST Rule classification')
    expect(await boards.readContentSource(board.id, tenantId)).toEqual({
      kind: 'manual',
      includes_all_of_type: false,
      manual_only_count: '0',
    })
    await boards.replaceScopes(board.id, tenantId, [
      { scopeType: 'initiative', scopeObjectId: initiativeId, mode: 'include' },
    ])
    expect(await activeObjectIds(board.id)).toEqual([matchingTaskId])
    expect(await boards.readContentSource(board.id, tenantId)).toEqual({
      kind: 'filter',
      includes_all_of_type: false,
      manual_only_count: '0',
    })
    await memberships.setExplicit(tenantId, looseTaskId, board.id, actorId, 'include')
    expect(await boards.readContentSource(board.id, tenantId)).toEqual({
      kind: 'combination',
      includes_all_of_type: false,
      manual_only_count: '1',
    })
  })

  it('stores the on setting for a contact Board and reports that it has no type scope', async () => {
    const board = await createBoard('TEST Contact type', contactTypeId)
    expect(await changeTypeRule(board.id, 'on')).toMatchObject({
      type_rule: 'on',
      content_source: { kind: 'manual', includes_all_of_type: false, manual_only_count: '0' },
    })
    expect(await typeScopes(board.id)).toEqual([])
  })
})

function containsFilter(fieldKey: string, value: string): FilterScope {
  return {
    scope_type: 'filter',
    mode: 'include',
    filter: { kind: 'condition', field_key: fieldKey, field_type: 'text', operator: 'contains', value },
  }
}

async function createRecordType(key: string) {
  const { entity_type: type } = await entities.createEntityType(
    tenantId,
    { key, name_singular: 'TEST Filter record', name_plural: 'TEST Filter records' },
    actor
  )
  return type.id
}

async function createFilterTextField(typeId: string) {
  const { entity_type: type, fields } = await entities.createField(
    tenantId,
    {
      entity_type_id: typeId,
      key: 'content_marker',
      name: 'TEST Content marker',
      field_type: 'text',
      scope: 'object',
    },
    actor
  )
  const field = fields.find((candidate) => candidate.key === 'content_marker')
  if (!field) throw new Error('Content marker field is missing')
  return { field, schemaVersion: type.schema_version }
}

describe('Saved Board content filters on Schema V1', () => {
  it('includes matching task titles and follows task renames in both directions', async () => {
    const [matching, renamed] = await db.transaction().execute(async (trx) => {
      const first = await tasks.createWithinTransaction(trx, {
        tenantId,
        hatId,
        title: 'TEST Rechnung A',
      })
      const second = await tasks.createWithinTransaction(trx, {
        tenantId,
        hatId,
        title: 'TEST Memo B',
      })
      return [first, second]
    })
    const board = await createBoard('TEST Task filter', taskTypeId, 'off', [
      containsFilter('title', 'Rechnung'),
    ])
    expect(board).toMatchObject({ object_count: 1, content_source: { kind: 'filter' } })
    expect(await activeObjectIds(board.id)).toEqual([matching.id])

    await tasks.update(renamed.id, { title: 'TEST Rechnung B' }, undefined, tenantId)
    expect(await activeObjectIds(board.id)).toEqual([matching.id, renamed.id].sort())
    await tasks.update(renamed.id, { title: 'TEST Memo B' }, undefined, tenantId)
    expect(await activeObjectIds(board.id)).toEqual([matching.id])
  })

  it('updates a record filter after an object field write and removes the archived record', async () => {
    const typeId = await createRecordType('test_filter_record')
    const { field, schemaVersion } = await createFilterTextField(typeId)
    const board = await createBoard('TEST Record filter', typeId, 'off', [
      containsFilter(field.key, 'Rechnung'),
    ])
    const { record, object_ref_id: objectRefId } = await values.createRecord(
      tenantId,
      { entity_type_id: typeId, title: 'TEST New record' },
      actor
    )
    expect(await activeObjectIds(board.id)).toEqual([])

    await values.setObjectValue(
      tenantId,
      {
        object_ref_id: objectRefId!,
        field_id: field.id,
        value: { text: 'TEST Rechnung' },
        expected_schema_version: schemaVersion,
        expected: null,
      },
      actor
    )
    expect(await activeObjectIds(board.id)).toEqual([record.id])

    await values.archiveRecord(
      tenantId,
      { record_id: record.id, expected_record_version: record.record_version },
      actor
    )
    expect(await activeObjectIds(board.id)).toEqual([])
  })

  it('combines the type rule with an exclude filter and serializes only the editable filter', async () => {
    const typeId = await createRecordType('test_filter_exclude')
    const excluded = await values.createRecord(
      tenantId,
      { entity_type_id: typeId, title: 'TEST Rechnung' },
      actor
    )
    const retained = await values.createRecord(
      tenantId,
      { entity_type_id: typeId, title: 'TEST Memo' },
      actor
    )
    const board = await createBoard('TEST Exclude filter', typeId, 'on')
    expect(await activeObjectIds(board.id)).toEqual([excluded.record.id, retained.record.id].sort())

    const scope = { ...containsFilter('title', 'Rechnung'), mode: 'exclude' } as const
    const put = await app.inject({
      method: 'PUT',
      url: `${route}/${board.id}/scopes`,
      payload: { scopes: [scope] },
    })
    expect(put.statusCode, put.body).toBe(200)
    expect(await activeObjectIds(board.id)).toEqual([retained.record.id])
    expect(await typeScopes(board.id)).toEqual([{ entity_type_id: typeId }])

    const get = await app.inject({ method: 'GET', url: `${route}/${board.id}` })
    expect(get.statusCode, get.body).toBe(200)
    expect(get.json()).toMatchObject({
      object_count: 1,
      content_source: { kind: 'combination', includes_all_of_type: true },
      scopes: [{ ...scope, filter_error: null }],
    })
    expect(get.json().scopes).toHaveLength(1)
  })

  it('rejects duplicate filters with different key order', async () => {
    const board = await createBoard('TEST Duplicate filter', taskTypeId, 'off')
    const filter = containsFilter('title', 'Rechnung').filter
    // The route schema already normalizes key order. Preserve the different order at this seam.
    const scope = { scopeType: 'filter', scopeObjectId: null, mode: 'include' } as const
    await expect(
      boards.replaceScopes(board.id, tenantId, [
        { ...scope, filter },
        {
          ...scope,
          filter: {
            value: 'Rechnung',
            operator: 'contains',
            field_type: 'text',
            field_key: 'title',
            kind: 'condition',
          },
        },
      ])
    ).rejects.toMatchObject({ statusCode: 400, message: 'Duplicate Board scope' })
  })

  it('previews the filter population and leaves the board and memberships untouched', async () => {
    const board = await createBoard('TEST Filter preview', taskTypeId, 'off')
    const taskId = randomUUID()
    await admin.query(
      "INSERT INTO public.task (id, tenant_id, hat_id, title) VALUES ($1, $2, $3, 'TEST Preview match')",
      [taskId, tenantId, hatId]
    )
    const taskRef = () =>
      db
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('object_type', '=', 'task')
        .where('object_id', '=', taskId)
        .executeTakeFirst()
    expect(await taskRef()).toBeUndefined()

    const path = `${route}/${board.id}`
    const before = await app.inject({ method: 'GET', url: path })
    const payload = { scopes: [containsFilter('title', 'TEST Preview match')] }
    const preview = await app.inject({ method: 'POST', url: `${path}/scopes/preview`, payload })
    expect(preview.statusCode, preview.body).toBe(200)
    expect(preview.json()).toEqual({ keep: '0', add: '1', remove: '0' })
    expect((await app.inject({ method: 'GET', url: path })).json()).toEqual(before.json())
    expect(await activeObjectIds(board.id)).toEqual([])
    expect(await taskRef()).toBeUndefined()

    const put = await app.inject({ method: 'PUT', url: `${path}/scopes`, payload })
    expect(put.statusCode, put.body).toBe(200)
    expect(await activeObjectIds(board.id)).toEqual([taskId])
  })

  it('binds a legacy Task Board when saving its first filter and rolls back preview binding', async () => {
    await memberships.setExplicit(tenantId, looseTaskId, legacyTaskBoardId, actorId, 'include')
    const path = `${route}/${legacyTaskBoardId}`
    const before = await app.inject({ method: 'GET', url: path })
    expect(before.statusCode, before.body).toBe(200)
    expect(before.json()).toMatchObject({ primary_entity_type_id: null, type_rule: 'auto', scopes: [] })
    expect(await activeObjectIds(legacyTaskBoardId)).toEqual([looseTaskId])

    const payload = { scopes: [containsFilter('title', 'TEST Scoped task')] }
    const preview = await app.inject({ method: 'POST', url: `${path}/scopes/preview`, payload })
    expect(preview.statusCode, preview.body).toBe(200)
    expect(preview.json()).toEqual({ keep: '1', add: '1', remove: '0' })
    expect((await app.inject({ method: 'GET', url: path })).json()).toEqual(before.json())
    expect(await activeObjectIds(legacyTaskBoardId)).toEqual([looseTaskId])

    const put = await app.inject({ method: 'PUT', url: `${path}/scopes`, payload })
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json()).toMatchObject({
      primary_entity_type_id: taskTypeId,
      type_rule: 'auto',
      scopes: payload.scopes,
    })
    expect(await activeObjectIds(legacyTaskBoardId)).toEqual([matchingTaskId, looseTaskId].sort())
  })

  it('reports a retired field while retaining filter origins and allowing record writes', async () => {
    const typeId = await createRecordType('test_filter_retired')
    const { field, schemaVersion } = await createFilterTextField(typeId)
    const scope = containsFilter(field.key, 'Rechnung')
    const board = await createBoard('TEST Retired filter', typeId, 'off', [scope])
    const { record, object_ref_id: objectRefId } = await values.createRecord(
      tenantId,
      { entity_type_id: typeId, title: 'TEST Original record' },
      actor
    )
    await values.setObjectValue(
      tenantId,
      {
        object_ref_id: objectRefId!,
        field_id: field.id,
        value: { text: 'TEST Rechnung' },
        expected_schema_version: schemaVersion,
        expected: null,
      },
      actor
    )
    expect(await activeObjectIds(board.id)).toEqual([record.id])
    await entities.archiveField(tenantId, field.id, actor, schemaVersion)

    const renamed = await values.updateRecord(
      tenantId,
      {
        record_id: record.id,
        expected_record_version: record.record_version,
        title: 'TEST Renamed record',
      },
      actor
    )
    expect(renamed.record.title).toBe('TEST Renamed record')
    expect(await activeObjectIds(board.id)).toEqual([record.id])
    const response = await app.inject({ method: 'GET', url: `${route}/${board.id}` })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toMatchObject({
      scopes: [{ ...scope, filter_error: { code: 'unknown_field', message: expect.any(String) } }],
    })
  })
})
