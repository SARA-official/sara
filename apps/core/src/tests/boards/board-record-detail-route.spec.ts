import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/env', () => ({
  env: { SARA_BOARD_MEMBERSHIP_MODE: 'membership', SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema' },
}))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../services/TaskService', () => ({ taskService: {} }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'record-detail-route' })),
}))

import { boardRoutesWithDependencies } from '../../routes/boards'
import { EntityValueService } from '../../services/EntityValueService'
import type { BoardRecordComment } from '../../services/TaskService'
import type { PreparedObjectMailboxAccess } from '../../services/prepared-metadata/PreparedObjectReadService'
import { BRD3_TABLES, FakeDb, type FakeRow } from './brd3-entity-schema-fake-db'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const otherBoardId = '3e3e3e3e-3e3e-4e3e-8e3e-3e3e3e3e3e3e'
const typeId = '44444444-4444-4444-8444-444444444444'
const recordId = '55555555-5555-4555-8555-555555555555'
const refId = '66666666-6666-4666-8666-666666666666'
const membershipId = '77777777-7777-4777-8777-777777777777'
const assetId = '99999999-9999-4999-8999-999999999999'
const commentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function coreResult(intent: string, result: Record<string, unknown>) {
  return {
    status: 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: 'ok',
    gate: 'instant',
    data: [{ type: `${intent}.result`, ...result }],
    anchors: { last_entity_refs: [] },
    schema_version: 'test',
    schema_hash: 'test',
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: 'board-record-detail-route-test',
  } as never
}

function rows(): Record<string, FakeRow[]> {
  return {
    task_board: [
      { id: boardId, tenant_id: tenantId, primary_entity_type_id: typeId, archived_at: null },
    ],
    entity_type_definition: [
      {
        id: typeId,
        tenant_id: tenantId,
        entity_kind: 'custom',
        backing_type: 'generic_record',
        status: 'active',
        archived_at: null,
      },
    ],
    custom_entity_record: [
      {
        id: recordId,
        tenant_id: tenantId,
        entity_type_id: typeId,
        title: 'Invoice 1',
        canonical_key: 'invoice_1',
        created_by_type: 'user',
        created_by_id: userId,
        record_version: '1',
        archived_at: null,
      },
    ],
    object_ref: [
      {
        id: refId,
        tenant_id: tenantId,
        object_type: 'custom_entity_record',
        object_id: recordId,
        entity_type_definition_id: typeId,
        deleted_at: null,
      },
    ],
    board_membership: [
      {
        id: membershipId,
        tenant_id: tenantId,
        board_id: boardId,
        object_ref_id: refId,
        is_active: true,
        resolved_effect: 'include',
      },
    ],
  }
}

async function buildApp(
  options: {
    authenticated?: boolean
    tenantId?: string
    mode?: 'legacy' | 'schema'
    rows?: Record<string, FakeRow[]>
    presentTables?: readonly string[]
  } = {}
) {
  const db = new FakeDb({
    rows: options.rows ?? rows(),
    presentTables: options.presentTables ?? BRD3_TABLES,
  })
  const service = new EntityValueService(db as never, options.mode ?? 'schema')
  const mailboxAccess: PreparedObjectMailboxAccess = {
    tenantId: options.tenantId ?? tenantId,
    mailboxOwnerUserId: userId,
    hasActiveMailbox: true,
    humanAssetRead: true,
  }
  const mailboxAccessForUser = vi.fn(async () => mailboxAccess)
  const assetList = vi.fn(async () => ({
    items: [{ id: assetId, title: 'Invoice.pdf' }],
    next_cursor: null,
  }))
  const comment: BoardRecordComment = {
    id: commentId,
    record_id: recordId,
    tenant_id: tenantId,
    parent_comment_id: null,
    body: 'Review this invoice',
    author_type: 'user',
    author_user_profile_id: userId,
    author_agent_id: null,
    author_label: 'Board User',
    author_avatar_url: null,
    author_subtitle: 'Owner',
    mentions: [],
    created_at: '2026-09-29T12:00:00.000Z',
    updated_at: '2026-09-29T12:00:00.000Z',
  }
  const listBoardRecordComments = vi.fn(async (_recordId: string, _tenantId: string) => [comment])
  type CreateBoardRecordCommentInput = Parameters<
    typeof import('../../services/TaskService').taskService.createBoardRecordComment
  >[0]
  const createBoardRecordComment = vi.fn(async (input: CreateBoardRecordCommentInput) => ({
    ...comment,
    body: input.body,
  }))
  const resolveCommentMentionsFromBody = vi.fn(async () => [
    { userProfileId: userId, agentId: null },
  ])
  const coreExecute = vi.fn(async (command: { raw_intent: { intent: string } }) => {
    if (command.raw_intent.intent === 'boards.records.comments.create') {
      return coreResult(command.raw_intent.intent, { comment })
    }
    return coreResult(command.raw_intent.intent, {
      asset_id: assetId,
      record_id: recordId,
      operation: 'link',
      changed: true,
    })
  })
  const authenticate = async (request: FastifyRequest, _reply: FastifyReply) => {
    if (options.authenticated === false) return
    request.tenantId = options.tenantId ?? tenantId
    request.user = {
      id: userId,
      email: 'boards@example.invalid',
      tenant_id: request.tenantId,
      role: 'user',
      tenant_role: 'user',
    }
  }
  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => null),
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      },
      coreEngine: { execute: coreExecute as never },
      entityValueService: service,
      assetService: { list: assetList, mailboxAccessForUser },
      taskCommentService: {
        listBoardRecordComments,
        createBoardRecordComment,
        resolveCommentMentionsFromBody,
      },
      authenticate,
    }),
    { prefix: '/api/boards' }
  )
  return {
    app,
    db,
    assetList,
    mailboxAccessForUser,
    coreExecute,
    listBoardRecordComments,
    createBoardRecordComment,
    resolveCommentMentionsFromBody,
  }
}

const url = `/api/boards/${boardId}/records/${recordId}`
const recoveryUrl = `${url}?include_archived=true`

function archivedRows(): Record<string, FakeRow[]> {
  const seed = rows()
  const archivedAt = new Date('2026-09-28T12:00:00.000Z')
  seed.custom_entity_record![0]!.archived_at = archivedAt
  seed.object_ref![0]!.deleted_at = archivedAt
  return seed
}

describe('custom Board record detail GET', () => {
  it('lists linked Assets only after the tenant-scoped Board membership read gate', async () => {
    const { app, assetList, mailboxAccessForUser } = await buildApp()
    const response = await app.inject({ method: 'GET', url: `${url}/assets` })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      assets: [{ id: assetId, title: 'Invoice.pdf' }],
      next_cursor: null,
    })
    expect(mailboxAccessForUser).toHaveBeenCalledWith(tenantId, userId)
    expect(assetList).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        entity_type: 'custom_entity_record',
        entity_id: recordId,
        limit: 100,
        mailbox_access: expect.objectContaining({ tenantId, mailboxOwnerUserId: userId }),
      })
    )
    await app.close()
  })

  it('does not reach AssetService for a foreign tenant or inactive Board membership', async () => {
    const foreignTenant = await buildApp({ tenantId: otherTenantId })
    const foreignResponse = await foreignTenant.app.inject({
      method: 'GET',
      url: `${url}/assets`,
    })
    expect(foreignResponse.statusCode).toBe(404)
    expect(foreignTenant.assetList).not.toHaveBeenCalled()
    expect(foreignTenant.mailboxAccessForUser).not.toHaveBeenCalled()
    await foreignTenant.app.close()

    const seed = rows()
    seed.board_membership![0]!.is_active = false
    const inactive = await buildApp({ rows: seed })
    const inactiveResponse = await inactive.app.inject({ method: 'GET', url: `${url}/assets` })
    expect(inactiveResponse.statusCode).toBe(404)
    expect(inactive.assetList).not.toHaveBeenCalled()
    expect(inactive.mailboxAccessForUser).not.toHaveBeenCalled()
    await inactive.app.close()
  })

  it('gates Asset link writes before CoreEngine and returns the canonical result', async () => {
    const { app, coreExecute } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: `${url}/assets`,
      payload: { asset_id: assetId, operation: 'link' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      asset_id: assetId,
      record_id: recordId,
      operation: 'link',
      changed: true,
    })
    expect(coreExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        raw_intent: {
          intent: 'boards.records.assets.set',
          payload: { board_id: boardId, record_id: recordId, asset_id: assetId, operation: 'link' },
        },
      }),
      expect.any(Object)
    )
    await app.close()
  })

  it('denies Asset links and comments before their services for foreign or inactive membership', async () => {
    const foreign = await buildApp({ tenantId: otherTenantId })
    expect(
      (
        await foreign.app.inject({
          method: 'POST',
          url: `${url}/assets`,
          payload: { asset_id: assetId, operation: 'link' },
        })
      ).statusCode
    ).toBe(404)
    expect((await foreign.app.inject({ method: 'GET', url: `${url}/comments` })).statusCode).toBe(
      404
    )
    expect(foreign.coreExecute).not.toHaveBeenCalled()
    expect(foreign.assetList).not.toHaveBeenCalled()
    expect(foreign.listBoardRecordComments).not.toHaveBeenCalled()
    expect(foreign.resolveCommentMentionsFromBody).not.toHaveBeenCalled()
    await foreign.app.close()

    const seed = rows()
    seed.board_membership![0]!.is_active = false
    const inactive = await buildApp({ rows: seed })
    expect(
      (
        await inactive.app.inject({
          method: 'POST',
          url: `${url}/assets`,
          payload: { asset_id: assetId, operation: 'link' },
        })
      ).statusCode
    ).toBe(404)
    expect(
      (
        await inactive.app.inject({
          method: 'POST',
          url: `${url}/comments`,
          payload: { body: 'Hi' },
        })
      ).statusCode
    ).toBe(404)
    expect(inactive.coreExecute).not.toHaveBeenCalled()
    expect(inactive.assetList).not.toHaveBeenCalled()
    expect(inactive.createBoardRecordComment).not.toHaveBeenCalled()
    expect(inactive.resolveCommentMentionsFromBody).not.toHaveBeenCalled()
    await inactive.app.close()
  })

  it('reads comments through the Board gate and creates a governed, tenant-scoped comment intent', async () => {
    const { app, coreExecute, listBoardRecordComments, resolveCommentMentionsFromBody } =
      await buildApp()
    const listed = await app.inject({ method: 'GET', url: `${url}/comments` })
    expect(listed.statusCode).toBe(200)
    expect(listed.json()).toEqual({ comments: [expect.objectContaining({ record_id: recordId })] })
    expect(listBoardRecordComments).toHaveBeenCalledWith(recordId, tenantId)

    const created = await app.inject({
      method: 'POST',
      url: `${url}/comments`,
      payload: {
        body: 'Please review @Alice',
        parent_comment_id: null,
        mentions: [{ user_profile_id: userId, agent_id: null }],
      },
    })
    expect(created.statusCode).toBe(201)
    expect(created.json()).toEqual({ comment: expect.objectContaining({ id: commentId }) })
    expect(resolveCommentMentionsFromBody).toHaveBeenCalledWith(tenantId, 'Please review @Alice')
    expect(coreExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        raw_intent: {
          intent: 'boards.records.comments.create',
          payload: {
            board_id: boardId,
            record_id: recordId,
            body: 'Please review @Alice',
            parent_comment_id: null,
            mentions: [{ user_profile_id: userId, agent_id: null }],
          },
        },
      }),
      expect.any(Object)
    )
    await app.close()
  })

  it('checks 500 relation targets in batches while omitting deleted and foreign targets', async () => {
    const seed = rows()
    const fieldId = '88888888-8888-4888-8888-888888888888'
    const id = (index: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, '0')}`
    seed.entity_field_definition = [
      {
        id: fieldId,
        tenant_id: tenantId,
        entity_type_id: typeId,
        field_type: 'relation',
        scope: 'object',
        board_id: null,
        archived_at: null,
        retired_in_schema_version: null,
      },
    ]
    seed.object_relationship = []
    seed.task = []
    for (let index = 0; index < 500; index++) {
      const targetRefId = id(index + 1)
      const taskId = id(index + 1001)
      seed.object_ref!.push({
        id: targetRefId,
        tenant_id: index === 498 ? otherTenantId : tenantId,
        object_type: 'task',
        object_id: taskId,
        entity_type_definition_id: null,
        deleted_at: index === 499 ? new Date() : null,
      })
      seed.task.push({
        id: taskId,
        tenant_id: tenantId,
        title: `Relation target ${index}`,
        deleted_at: index === 497 ? new Date() : null,
      })
      seed.object_relationship.push({
        id: id(index + 2001),
        tenant_id: tenantId,
        source_object_ref_id: refId,
        target_object_ref_id: targetRefId,
        entity_field_definition_id: fieldId,
        relationship_type: 'board_field_relation',
        is_active: true,
      })
    }
    const { app, db } = await buildApp({ rows: seed })
    const response = await app.inject({ method: 'GET', url })
    expect(response.statusCode).toBe(200)
    const targets = response.json().relation_targets[0].targets
    expect(targets).toHaveLength(497)
    expect(targets).not.toContainEqual(expect.objectContaining({ object_id: id(1498) }))
    expect(targets).not.toContainEqual(expect.objectContaining({ object_id: id(1499) }))
    expect(targets).not.toContainEqual(expect.objectContaining({ object_id: id(1500) }))
    expect(db.reads.filter((read) => read.table === 'object_ref')).toHaveLength(2)
    expect(db.reads.filter((read) => read.table === 'task')).toHaveLength(1)
    expect(db.reads.filter((read) => read.table === 'object_relationship')).toHaveLength(1)
    await app.close()
  })

  it('returns only live native relation targets from readable fields in this tenant', async () => {
    const seed = rows()
    const fieldId = '88888888-8888-4888-8888-888888888888'
    const taskId = '99999999-9999-4999-8999-999999999999'
    const taskRefId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const foreignRefId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    seed.entity_field_definition = [
      {
        id: fieldId,
        tenant_id: tenantId,
        entity_type_id: typeId,
        field_type: 'relation',
        scope: 'object',
        board_id: null,
        archived_at: null,
        retired_in_schema_version: null,
      },
    ]
    seed.object_ref!.push(
      {
        id: taskRefId,
        tenant_id: tenantId,
        object_type: 'task',
        object_id: taskId,
        entity_type_definition_id: null,
        deleted_at: null,
      },
      {
        id: foreignRefId,
        tenant_id: otherTenantId,
        object_type: 'task',
        object_id: taskId,
        entity_type_definition_id: null,
        deleted_at: null,
      }
    )
    seed.task = [{ id: taskId, tenant_id: tenantId, title: 'Related task', deleted_at: null }]
    seed.object_relationship = [taskRefId, foreignRefId].map((target, index) => ({
      id: `cccccccc-cccc-4ccc-8ccc-ccccccccccc${index}`,
      tenant_id: tenantId,
      source_object_ref_id: refId,
      target_object_ref_id: target,
      entity_field_definition_id: fieldId,
      relationship_type: 'board_field_relation',
      is_active: true,
    }))
    const { app } = await buildApp({ rows: seed })
    const response = await app.inject({ method: 'GET', url })
    expect(response.statusCode).toBe(200)
    expect(response.json().relation_targets).toEqual([
      {
        field_id: fieldId,
        targets: [
          {
            object_ref_id: taskRefId,
            object_type: 'task',
            object_id: taskId,
            label: 'Related task',
          },
        ],
      },
    ])
    await app.close()
  })

  it('does not emit targets from retired relation fields', async () => {
    const seed = rows()
    seed.entity_field_definition = [
      {
        id: '88888888-8888-4888-8888-888888888888',
        tenant_id: tenantId,
        entity_type_id: typeId,
        field_type: 'relation',
        scope: 'object',
        board_id: null,
        archived_at: null,
        retired_in_schema_version: 2,
      },
    ]
    const { app } = await buildApp({ rows: seed })
    const response = await app.inject({ method: 'GET', url })
    expect(response.statusCode).toBe(200)
    expect(response.json().relation_targets).toEqual([])
    await app.close()
  })

  it('returns only an active, tenant-scoped record included on the requested Board', async () => {
    const { app, db } = await buildApp()
    const response = await app.inject({ method: 'GET', url })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      record: {
        id: recordId,
        entity_type_id: typeId,
        title: 'Invoice 1',
        canonical_key: 'invoice_1',
        created_by_type: 'user',
        created_by_id: userId,
        record_version: '1',
        archived_at: null,
      },
      board_id: boardId,
      board_membership_id: membershipId,
      object_ref_present: true,
      object_ref_id: refId,
      storage_present: true,
      mode: 'schema',
      relation_targets: [],
    })
    expect(db.transactionCount).toBe(1)
    expect(db.writes).toEqual([])
    expect(db.reads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'task_board',
          wheres: expect.arrayContaining([
            ['tenant_id', '=', tenantId],
            ['id', '=', boardId],
          ]),
        }),
        expect.objectContaining({
          table: 'board_membership',
          wheres: expect.arrayContaining([
            ['tenant_id', '=', tenantId],
            ['board_id', '=', boardId],
            ['object_ref_id', '=', refId],
            ['is_active', '=', true],
          ]),
        }),
      ])
    )
    await app.close()
  })

  it.each([
    ['another tenant', (seed: Record<string, FakeRow[]>) => seed, otherTenantId, url],
    [
      'another Board',
      (seed: Record<string, FakeRow[]>) => seed,
      tenantId,
      `/api/boards/${otherBoardId}/records/${recordId}`,
    ],
    [
      'archived Board',
      (seed: Record<string, FakeRow[]>) => {
        seed.task_board![0]!.archived_at = new Date()
        return seed
      },
      tenantId,
      url,
    ],
    [
      'archived type',
      (seed: Record<string, FakeRow[]>) => {
        seed.entity_type_definition![0]!.status = 'archived'
        return seed
      },
      tenantId,
      url,
    ],
    [
      'archived record',
      (seed: Record<string, FakeRow[]>) => {
        seed.custom_entity_record![0]!.archived_at = new Date()
        return seed
      },
      tenantId,
      url,
    ],
    [
      'deleted object reference',
      (seed: Record<string, FakeRow[]>) => {
        seed.object_ref![0]!.deleted_at = new Date()
        return seed
      },
      tenantId,
      url,
    ],
    [
      'inactive membership',
      (seed: Record<string, FakeRow[]>) => {
        seed.board_membership![0]!.is_active = false
        return seed
      },
      tenantId,
      url,
    ],
    [
      'excluded membership',
      (seed: Record<string, FakeRow[]>) => {
        seed.board_membership![0]!.resolved_effect = 'exclude'
        return seed
      },
      tenantId,
      url,
    ],
  ])('does not disclose a record from %s', async (_case, change, requesterTenant, requestUrl) => {
    const { app } = await buildApp({ rows: change(rows()), tenantId: requesterTenant })
    const response = await app.inject({ method: 'GET', url: requestUrl })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({
      error: { message: 'Board record not found', code: 'NOT_FOUND' },
    })
    await app.close()
  })

  it('reads archived recovery metadata only through the explicit mode and matching authority', async () => {
    const { app, db } = await buildApp({ rows: archivedRows() })
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404)
    const response = await app.inject({ method: 'GET', url: recoveryUrl })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      record: { id: recordId, record_version: '1', archived_at: '2026-09-28T12:00:00.000Z' },
      board_id: boardId,
      board_membership_id: membershipId,
      object_ref_id: refId,
    })
    expect(db.writes).toEqual([])
    await app.close()
  })

  it('hides archived recovery from another tenant or Board and from an inactive membership', async () => {
    const crossTenant = await buildApp({ rows: archivedRows(), tenantId: otherTenantId })
    expect((await crossTenant.app.inject({ method: 'GET', url: recoveryUrl })).statusCode).toBe(404)
    await crossTenant.app.close()

    const crossBoard = await buildApp({ rows: archivedRows() })
    expect(
      (
        await crossBoard.app.inject({
          method: 'GET',
          url: `/api/boards/${otherBoardId}/records/${recordId}?include_archived=true`,
        })
      ).statusCode
    ).toBe(404)
    await crossBoard.app.close()

    const seed = archivedRows()
    seed.board_membership![0]!.is_active = false
    const inactive = await buildApp({ rows: seed })
    expect((await inactive.app.inject({ method: 'GET', url: recoveryUrl })).statusCode).toBe(404)
    await inactive.app.close()
  })

  it('rejects malformed recovery query without consulting the record', async () => {
    const { app, db } = await buildApp({ rows: archivedRows() })
    expect(
      (await app.inject({ method: 'GET', url: `${url}?include_archived=maybe` })).statusCode
    ).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}?unexpected=true` })).statusCode).toBe(
      400
    )
    expect(db.reads).toEqual([])
    await app.close()
  })

  it('rejects malformed IDs, unauthenticated access, disabled mode, and absent storage', async () => {
    const { app } = await buildApp()
    expect(
      (await app.inject({ method: 'GET', url: `/api/boards/not-a-uuid/records/${recordId}` }))
        .statusCode
    ).toBe(400)
    await app.close()

    const unauthenticated = await buildApp({ authenticated: false })
    expect((await unauthenticated.app.inject({ method: 'GET', url })).statusCode).toBe(401)
    await unauthenticated.app.close()

    const disabled = await buildApp({ mode: 'legacy' })
    expect((await disabled.app.inject({ method: 'GET', url })).json().error.code).toBe(
      'FEATURE_DISABLED'
    )
    await disabled.app.close()

    const absent = await buildApp({ presentTables: [] })
    expect((await absent.app.inject({ method: 'GET', url })).json().error.code).toBe(
      'SCHEMA_STORAGE_ABSENT'
    )
    await absent.app.close()
  })
})
