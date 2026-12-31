import { randomUUID } from 'crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import {
  executeCanonicalAgentTool,
  type CanonicalAgentToolReferenceStore,
} from '../../../ai-employees/canonical/tools/executor'
import { UniversalConnectorService } from '../../../services/uconnector/UniversalConnectorService'
import { createTestDb, ensureTenant } from '../../heartbeat/test-fixtures'

const db = createTestDb()
const tenantId = randomUUID()
const agentId = randomUUID()

function createReferenceStore(): CanonicalAgentToolReferenceStore {
  return {
    calendarEventRefsById: new Map(),
    calendarEventIdsByRef: new Map(),
    calendarRefsById: new Map(),
    calendarIdsByRef: new Map(),
    calendarSeriesRefsByKey: new Map(),
    calendarSeriesKeysByRef: new Map(),
    webSources: [],
    workspaceSources: [],
    currentTurnWebSources: [],
    currentTurnWorkspaceSources: [],
    latestEvidenceResearch: null,
  }
}

function createFakeHttpClient(records: Array<Record<string, unknown>>) {
  return {
    async fetchPath() {
      return {
        ok: true,
        status: 200,
        url: 'https://api.pipedrive.example.test/deals',
        data: { data: records },
      }
    },
    async requestPath() {
      throw new Error('External writeback should not execute from this chat tool test')
    },
  }
}

function createPathFakeHttpClient(routes: Record<string, unknown>) {
  return {
    async fetchPath(_baseUrl: string, path: string) {
      const normalizedPath = path.split('?')[0] || path
      if (!(normalizedPath in routes)) {
        throw new Error(`Unexpected fake path ${normalizedPath}`)
      }
      return {
        ok: true,
        status: 200,
        url: `https://api.example.test${normalizedPath}`,
        contentType: 'application/json',
        data: routes[normalizedPath],
      }
    },
    async requestPath() {
      throw new Error('External writeback should not execute from this chat tool test')
    },
  }
}

function mockPathFetch(routes: Record<string, unknown>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    )
    const data = routes[url.pathname]
    if (!data) {
      return new Response(JSON.stringify({ error: `Unexpected path ${url.pathname}` }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
}

async function cleanupUconnectorTenantData(testDb: Kysely<Database>): Promise<void> {
  await testDb.transaction().execute(async (trx) => {
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    await (trx as any)
      .deleteFrom('uconnector_write_request')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_record_field_index')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_record_version')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any).deleteFrom('uconnector_record').where('tenant_id', '=', tenantId).execute()
    await (trx as any).deleteFrom('uconnector_sync_run').where('tenant_id', '=', tenantId).execute()
    await (trx as any)
      .deleteFrom('uconnector_sync_profile')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_field_map')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_operation_binding')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_resource_activation')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any).deleteFrom('uconnector_resource').where('tenant_id', '=', tenantId).execute()
    await (trx as any)
      .deleteFrom('uconnector_discovery_run')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_hat_assignment')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_connection')
      .where('tenant_id', '=', tenantId)
      .execute()
    await (trx as any)
      .deleteFrom('object_ref')
      .where('tenant_id', '=', tenantId)
      .where('source_provider', '=', 'uconnector')
      .execute()
    await (trx as any)
      .deleteFrom('tenant_api_keys')
      .where('tenant_id', '=', tenantId)
      .where('provider_type', '=', 'uconnector')
      .execute()
    await (trx as any).deleteFrom('tenant').where('id', '=', tenantId).execute()
  })
}

async function seedSyncedDeals() {
  const fakeRecords = [
    {
      id: 'deal-1',
      title: 'Alpha rollout',
      value: 1200,
      status: 'open',
    },
    {
      id: 'deal-2',
      title: 'Beta renewal',
      value: 500,
      status: 'won',
    },
  ]
  const setupService = new UniversalConnectorService(
    db as any,
    undefined as any,
    createFakeHttpClient(fakeRecords) as any
  )

  const connection = await setupService.createConnection(tenantId, null, {
    display_name: 'Pipedrive test',
    base_url: 'https://api.pipedrive.com',
    auth_mode: 'api_key_query',
    auth_query_param_name: 'api_token',
  })

  await (db as any)
    .updateTable('uconnector_connection')
    .set({ status: 'connected' })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', connection.id)
    .execute()

  await (db as any)
    .insertInto('uconnector_resource')
    .values({
      tenant_id: tenantId,
      connection_id: connection.id,
      resource_key: 'deals',
      display_name: 'Deals',
      source_type: 'manual',
      operations_json: JSON.stringify([
        { method: 'GET', path: '/deals', summary: 'List deals' },
        { method: 'PATCH', path: '/deals/{id}', summary: 'Update deal' },
      ]),
      schema_json: JSON.stringify({}),
      raw_json: JSON.stringify({}),
    })
    .execute()

  await setupService.activateResource(tenantId, null, connection.id, 'deals', {
    external_id_path: 'id',
    display_path: 'title',
    object_type: 'uconnector.test.deal',
    operations: {
      list: {
        method: 'GET',
        path_template: '/deals',
        response_root_path: 'data',
      },
      update: {
        method: 'PATCH',
        path_template: '/deals/{id}',
      },
    },
    field_maps: [
      {
        field_key: 'title',
        external_path: 'title',
        value_type: 'string',
        direction: 'read',
      },
      {
        field_key: 'value',
        external_path: 'value',
        value_type: 'number',
        direction: 'read',
      },
      {
        field_key: 'status',
        external_path: 'status',
        value_type: 'string',
        direction: 'both',
      },
    ],
    sync_profile: {
      response_root_path: 'data',
      max_pages: 1,
      page_size: 50,
    },
  })

  const sync = await setupService.syncResource(tenantId, null, connection.id, 'deals', {
    max_pages: 1,
  })
  const alphaRecord = sync.records.find((record) => record.external_id === 'deal-1')
  if (!alphaRecord) throw new Error('Expected seeded Alpha deal record')
  return { connection, alphaRecord }
}

async function seedGenericNotesWithComments() {
  const setupService = new UniversalConnectorService(
    db as any,
    undefined as any,
    createPathFakeHttpClient({
      '/notes': {
        data: [
          {
            id: 'note-1',
            title: 'First discussion',
            body: 'Fabian is mentioned in this parent note.',
            deal_id: 'deal-112',
          },
          {
            id: '306',
            title: 'Muster GmbH',
            body: '@Erika Muster Ms. Example hätte gerne Infos vorab per Mail',
            deal_id: '112',
            add_time: '2026-07-06 10:15:00',
          },
          { id: 'note-2', title: 'Second discussion' },
        ],
      },
      '/notes/note-1': {
        data: {
          id: 'note-1',
          title: 'First discussion',
          body: 'Fabian is mentioned in this parent note.',
          deal_id: 'deal-112',
        },
      },
      '/notes/306': {
        data: {
          id: '306',
          title: 'Muster GmbH',
          body: '@Erika Muster Ms. Example hätte gerne Infos vorab per Mail',
          deal_id: '112',
          add_time: '2026-07-06 10:15:00',
        },
      },
      '/notes/note-1/comments': {
        data: [
          { id: 'comment-1', body: 'Fabian mentioned the contract status.' },
          { id: 'comment-2', body: 'No relevant name here.' },
        ],
      },
      '/notes/note-2/comments': {
        data: [{ id: 'comment-3', body: 'Another internal update.' }],
      },
      '/notes/note-empty/comments': {
        success: true,
        data: null,
      },
      '/deals/deal-112/flow': {
        data: [
          {
            object: 'activity',
            timestamp: '2026-07-06 08:02:13',
            data: {
              id: 'activity-1',
              subject: 'Kontakt - Muster GmbH',
              note: 'Customer requested information by email before the team meeting.',
            },
          },
        ],
      },
      '/deals/112/flow': {
        data: [
          {
            object: 'note',
            timestamp: '2026-07-06 10:15:00',
            data: {
              id: 'flow-306',
              note: '@Erika Muster Ms. Example hätte gerne Infos vorab per Mail',
            },
          },
        ],
      },
    }) as any
  )

  const connection = await setupService.createConnection(tenantId, null, {
    display_name: 'Generic CRM',
    base_url: 'https://example.com',
    auth_mode: 'api_key_query',
    auth_query_param_name: 'api_token',
  })

  await (db as any)
    .updateTable('uconnector_connection')
    .set({ status: 'connected' })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', connection.id)
    .execute()

  await (db as any)
    .insertInto('uconnector_resource')
    .values([
      {
        tenant_id: tenantId,
        connection_id: connection.id,
        resource_key: 'notes',
        display_name: 'Notes',
        source_type: 'manual',
        operations_json: JSON.stringify([
          { method: 'GET', path: '/notes', operation_id: 'listNotes', summary: 'List notes' },
          {
            method: 'GET',
            path: '/notes/{id}',
            operation_id: 'getNote',
            summary: 'Get one note',
          },
          {
            method: 'GET',
            path: '/notes/{id}/comments',
            operation_id: 'getNoteComments',
            summary: 'List comments for a note',
          },
          {
            method: 'POST',
            path: '/notes/{id}/comments',
            operation_id: 'addNoteComment',
            summary: 'Add a comment to a note',
          },
        ]),
        schema_json: JSON.stringify({}),
        raw_json: JSON.stringify({}),
      },
      {
        tenant_id: tenantId,
        connection_id: connection.id,
        resource_key: 'deals',
        display_name: 'Deals',
        source_type: 'manual',
        operations_json: JSON.stringify([
          {
            method: 'GET',
            path: '/deals/{id}/flow',
            operation_id: 'getDealUpdates',
            summary: 'List updates about a deal',
          },
        ]),
        schema_json: JSON.stringify({}),
        raw_json: JSON.stringify({}),
      },
    ])
    .execute()

  return { connection }
}

async function seedPagedFabianNotes() {
  const researchNotes = [
    {
      id: 'research-intervet',
      title: 'INTERVET GesmbH',
      content: 'Cybersecurity-Lücken: schwache-csp, veraltete-axios, fehlender-clickjacking-schutz',
      user: { name: 'Erika Muster', email: 'fixture336@example.invalid' },
    },
    {
      id: 'research-bachmann',
      title: 'Bachmann Visutec GmbH',
      content: 'Cybersecurity-Lücken: fehlende-hsts, fehlende-csp, fehlender-clickjacking-schutz',
      user: { name: 'Erika Muster', email: 'fixture336@example.invalid' },
    },
  ]
  const mentionNotes = Array.from({ length: 50 }, (_, index) => ({
    id: `mention-${index + 1}`,
    title: `Mention ${index + 1}`,
    content: '@Erika Muster bitte einen Text per E-Mail vorbereiten.',
    user: { name: 'Alex Example', email: 'fixture321@example.invalid' },
  }))
  const records = [...researchNotes, ...mentionNotes]
  const setupService = new UniversalConnectorService(
    db as any,
    undefined as any,
    createPathFakeHttpClient({
      '/notes': { data: records },
    }) as any
  )

  const connection = await setupService.createConnection(tenantId, null, {
    display_name: 'Pipedrive paged notes',
    base_url: 'https://api.pipedrive.com',
    auth_mode: 'api_key_query',
    auth_query_param_name: 'api_token',
  })

  await (db as any)
    .updateTable('uconnector_connection')
    .set({ status: 'connected' })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', connection.id)
    .execute()

  await (db as any)
    .insertInto('uconnector_resource')
    .values({
      tenant_id: tenantId,
      connection_id: connection.id,
      resource_key: 'notes',
      display_name: 'Notes',
      source_type: 'manual',
      operations_json: JSON.stringify([
        { method: 'GET', path: '/notes', operation_id: 'getNotes', summary: 'Get all notes' },
      ]),
      schema_json: JSON.stringify({}),
      raw_json: JSON.stringify({}),
    })
    .execute()

  await setupService.activateResource(tenantId, null, connection.id, 'notes', {
    external_id_path: 'id',
    display_path: 'content',
    object_type: 'uconnector.test.note',
    operations: {
      list: {
        method: 'GET',
        path_template: '/notes',
        response_root_path: 'data',
      },
    },
    field_maps: [
      {
        field_key: 'title',
        external_path: 'title',
        value_type: 'string',
        direction: 'read',
      },
      {
        field_key: 'content',
        external_path: 'content',
        value_type: 'string',
        direction: 'read',
      },
      {
        field_key: 'user_name',
        external_path: 'user.name',
        value_type: 'string',
        direction: 'read',
      },
    ],
    sync_profile: {
      response_root_path: 'data',
      max_pages: 1,
      page_size: 100,
    },
  })

  await setupService.syncResource(tenantId, null, connection.id, 'notes', {
    max_pages: 1,
    page_size: 100,
  })

  return { connection }
}

describe('Canonical agent runtime uConnector chat tool executor', () => {
  beforeEach(async () => {
    await cleanupUconnectorTenantData(db)
    await ensureTenant(db, tenantId)
  }, 30_000)

  afterAll(async () => {
    await cleanupUconnectorTenantData(db)
    await db.destroy()
  }, 30_000)

  it('queries synced records by dynamic connection/resource keywords and records sources', async () => {
    await seedSyncedDeals()
    const referenceStore = createReferenceStore()
    const fetchSpy = mockPathFetch({
      '/deals': {
        data: [
          {
            id: 'deal-1',
            title: 'Alpha rollout',
            value: 1200,
            status: 'open',
          },
          {
            id: 'deal-2',
            title: 'Beta renewal',
            value: 500,
            status: 'won',
          },
        ],
      },
    })

    try {
      const resultText = await executeCanonicalAgentTool(
        {
          tenantId,
          userId: null,
          agentId,
          toolName: 'uconnector_connection_action',
          payload: {
            action: 'query_records',
            connection_keyword: 'pipedrive',
            resource_keyword: 'deals',
            search: 'Alpha',
            limit: 10_000,
          },
          referenceStore,
        },
        db as any
      )
      const result = JSON.parse(resultText)

      expect(result.source_mode).toBe('refreshed_records')
      expect(result.freshness).toMatchObject({
        status: 'synced',
        records_synced: 2,
      })
      expect(result.records.map((record: any) => record.display_name)).toEqual(['Alpha rollout'])
      expect(result.applied_runtime_limits.limit).toMatchObject({
        requested: 10_000,
        applied: 500,
        capped: true,
      })
      expect(referenceStore.workspaceSources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            tool: 'uconnector_connection_action',
            kind: 'uconnector_connection',
          }),
          expect.objectContaining({
            tool: 'uconnector_connection_action',
            kind: 'uconnector_resource',
          }),
        ])
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('marks full uConnector record pages as incomplete and recommends continuation', async () => {
    const { connection } = await seedPagedFabianNotes()
    const resultText = await executeCanonicalAgentTool(
      {
        tenantId,
        userId: null,
        agentId,
        toolName: 'uconnector_connection_action',
        payload: {
          action: 'query_records',
          connection_id: connection.id,
          resource_key: 'notes',
          search: 'Erika Muster',
          limit: 50,
        },
        referenceStore: createReferenceStore(),
      },
      db as any
    )
    const result = JSON.parse(resultText)

    expect(result.records).toHaveLength(50)
    expect(result.records.map((record: any) => record.external_id)).not.toContain(
      'research-intervet'
    )
    expect(result.page_info).toMatchObject({
      returned_count: 50,
      requested_page_size: 50,
      offset: 0,
      has_more: true,
      next_offset: 50,
      result_scope: 'page',
      negative_claim_allowed: false,
    })
    expect(result.resource.activation).toMatchObject({
      status: 'active',
      object_type: 'uconnector.test.note',
    })
    expect(result.recommended_next_tool_calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            action: 'query_records',
            resource_key: 'notes',
            offset: 50,
          }),
        }),
      ])
    )
  }, 30_000)

  it('paginates broad uConnector record searches so second-page research notes are not missed', async () => {
    const { connection } = await seedPagedFabianNotes()
    const resultText = await executeCanonicalAgentTool(
      {
        tenantId,
        userId: null,
        agentId,
        toolName: 'uconnector_connection_action',
        payload: {
          action: 'query_records_all',
          connection_id: connection.id,
          resource_key: 'notes',
          search: 'Erika Muster',
          page_size: 50,
          max_pages: 2,
        },
        referenceStore: createReferenceStore(),
      },
      db as any
    )
    const result = JSON.parse(resultText)
    const ids = result.records.map((record: any) => record.external_id)

    expect(ids).toContain('research-intervet')
    expect(ids).toContain('research-bachmann')
    expect(result.page_info).toMatchObject({
      matched_record_count: 52,
      returned_count: 52,
      pages_read: 2,
      has_more: false,
      next_offset: null,
      result_scope: 'page',
      negative_claim_allowed: false,
    })
    expect(result.coverage).toMatchObject({
      mode: 'partial',
      cached_record_count: 52,
    })
    expect(result.records_omitted_count).toBe(0)
  }, 30_000)

  it('returns resource-selection guidance instead of an error when a read action omits resource selectors', async () => {
    const { connection } = await seedSyncedDeals()
    await (db as any)
      .insertInto('uconnector_resource')
      .values({
        tenant_id: tenantId,
        connection_id: connection.id,
        resource_key: 'notes',
        display_name: 'Notes',
        source_type: 'manual',
        operations_json: JSON.stringify([
          { method: 'GET', path: '/notes', operation_id: 'listNotes', summary: 'List notes' },
        ]),
        schema_json: JSON.stringify({}),
        raw_json: JSON.stringify({}),
      })
      .execute()

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId,
        userId: null,
        agentId,
        toolName: 'uconnector_connection_action',
        payload: {
          action: 'query_records',
          connection_keyword: 'pipedrive',
          search: 'Fabian',
        },
        referenceStore: createReferenceStore(),
      },
      db as any
    )
    const result = JSON.parse(resultText)

    expect(result.source_mode).toBe('capability_discovery')
    expect(result.selection_required).toBe('resource')
    expect(result.message).toContain('Choose a uConnector resource')
    expect(result.resource_candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resource_key: 'deals',
          operation_count: 2,
        }),
      ])
    )
    expect(resultText).not.toContain('SCHEMA_VALIDATION_FAILED')
    expect(resultText).not.toContain('Provide resource_key or resource_keyword')
  })

  it('creates only a prepared write request and never executes an external write', async () => {
    const { alphaRecord } = await seedSyncedDeals()

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId,
        userId: null,
        agentId,
        toolName: 'uconnector_connection_action',
        payload: {
          action: 'create_write_request',
          connection_keyword: 'pipedrive',
          resource_keyword: 'deals',
          operation_role: 'update',
          record_id: alphaRecord.id,
          payload_json: {
            id: 'deal-1',
            title: 'Alpha rollout',
            value: 1500,
            status: 'won',
          },
          idempotency_key: `update-${alphaRecord.id}`,
        },
        referenceStore: createReferenceStore(),
      },
      db as any
    )
    const result = JSON.parse(resultText)

    expect(result.external_write_executed).toBe(false)
    expect(result.write_request.status).toBe('previewed')
    expect(result.suggested_sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'uconnector_write_request',
          purpose: 'result',
        }),
      ])
    )
  })

  it('discovers capabilities from generic operation metadata', async () => {
    await seedGenericNotesWithComments()

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId,
        userId: null,
        agentId,
        toolName: 'uconnector_connection_action',
        payload: {
          action: 'search_capabilities',
          connection_keyword: 'generic crm',
          search: 'comments',
        },
        referenceStore: createReferenceStore(),
      },
      db as any
    )
    const result = JSON.parse(resultText)

    expect(result.source_mode).toBe('capability_discovery')
    expect(result.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resource_key: 'notes',
          operation: expect.objectContaining({
            method: 'GET',
            path: '/notes/{id}/comments',
            operation_id: 'getNoteComments',
          }),
          safe_to_execute_from_chat: true,
        }),
      ])
    )
  })

  it('returns linked timeline candidates from object reads with related ids', async () => {
    await seedGenericNotesWithComments()
    const fetchSpy = mockPathFetch({
      '/notes/note-1': {
        data: {
          id: 'note-1',
          title: 'First discussion',
          body: 'Fabian is mentioned in this parent note.',
          deal_id: 'deal-112',
        },
      },
    })

    try {
      const resultText = await executeCanonicalAgentTool(
        {
          tenantId,
          userId: null,
          agentId,
          toolName: 'uconnector_connection_action',
          payload: {
            action: 'execute_read_operation',
            connection_keyword: 'generic crm',
            resource_key: 'notes',
            operation_id: 'getNote',
            path_params: { id: 'note-1' },
          },
          referenceStore: createReferenceStore(),
        },
        db as any
      )
      const result = JSON.parse(resultText)

      expect(result.source_mode).toBe('live_read_operation')
      expect(result.read.record_count).toBe(1)
      expect(result.linked_entity_candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source_field: 'deal_id',
            external_id: 'deal-112',
            resource_key: 'deals',
            recommended_for_history_or_detail: true,
            operations: expect.arrayContaining([
              expect.objectContaining({
                operation_id: 'getDealUpdates',
                intent: 'timeline',
                next_tool_call: expect.objectContaining({
                  tool_name: 'uconnector_connection_action',
                  payload: expect.objectContaining({
                    action: 'execute_read_operation',
                    resource_key: 'deals',
                    operation_id: 'getDealUpdates',
                    path_params: { id: 'deal-112' },
                  }),
                }),
              }),
            ]),
          }),
        ])
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('resolves external #id rows through exact candidate resources before broad search', async () => {
    await seedGenericNotesWithComments()
    const fetchSpy = mockPathFetch({
      '/notes/306': {
        data: {
          id: '306',
          title: 'Muster GmbH',
          body: '@Erika Muster Ms. Example hätte gerne Infos vorab per Mail',
          deal_id: '112',
          add_time: '2026-07-06 10:15:00',
        },
      },
    })

    try {
      const resultText = await executeCanonicalAgentTool(
        {
          tenantId,
          userId: null,
          agentId,
          toolName: 'uconnector_connection_action',
          payload: {
            action: 'resolve_reference',
            connection_keyword: 'generic crm',
            target_external_id: '306',
            search:
              'Hol den kompletten Verlauf von "#306 06.07.2026 Muster GmbH @Erika Muster Ms. Example hätte gerne Infos vorab per Mail"',
          },
          referenceStore: createReferenceStore(),
        },
        db as any
      )
      const result = JSON.parse(resultText)

      expect(result.source_mode).toBe('external_reference_resolution')
      expect(result.target_external_id).toBe('306')
      expect(result.resolved_reference).toBe(true)
      expect(result.matches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            resource: expect.objectContaining({ resource_key: 'notes' }),
            linked_entity_candidates: expect.arrayContaining([
              expect.objectContaining({
                source_field: 'deal_id',
                external_id: '112',
                resource_key: 'deals',
                recommended_for_history_or_detail: true,
                operations: expect.arrayContaining([
                  expect.objectContaining({
                    operation_id: 'getDealUpdates',
                    intent: 'timeline',
                    next_tool_call: expect.objectContaining({
                      payload: expect.objectContaining({
                        action: 'execute_read_operation',
                        resource_key: 'deals',
                        path_params: { id: '112' },
                      }),
                    }),
                  }),
                ]),
              }),
            ]),
          }),
        ])
      )
      expect(result.next_tool_calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            payload: expect.objectContaining({
              action: 'execute_read_operation',
              resource_key: 'deals',
              operation_id: 'getDealUpdates',
              path_params: { id: '112' },
            }),
          }),
        ])
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('resolves strong external row clues without a #id and reads linked context', async () => {
    await seedGenericNotesWithComments()
    const fetchSpy = mockPathFetch({
      '/notes': {
        data: [
          {
            id: 'note-1',
            title: 'First discussion',
            body: 'Fabian is mentioned in this parent note.',
            deal_id: 'deal-112',
          },
          {
            id: '306',
            title: 'Muster GmbH',
            body: '@Erika Muster Ms. Example hätte gerne Infos vorab per Mail',
            deal_id: '112',
            add_time: '2026-07-06 10:15:00',
          },
        ],
      },
      '/deals/112/flow': {
        data: [
          {
            object: 'note',
            timestamp: '2026-07-06 10:15:00',
            data: {
              id: 'flow-306',
              note: '@Erika Muster Ms. Example hätte gerne Infos vorab per Mail',
            },
          },
        ],
      },
    })

    try {
      const resultText = await executeCanonicalAgentTool(
        {
          tenantId,
          userId: null,
          agentId,
          toolName: 'uconnector_connection_action',
          payload: {
            action: 'resolve_reference',
            connection_keyword: 'generic crm',
            search:
              '06.07.2026 Muster GmbH @Erika Muster Ms. Example hätte gerne Infos vorab per Mail',
          },
          referenceStore: createReferenceStore(),
        },
        db as any
      )
      const result = JSON.parse(resultText)

      expect(result.source_mode).toBe('external_reference_resolution')
      expect(result.resolution_mode).toBe('clue_search')
      expect(result.target_external_id).toBeNull()
      expect(result.resolved_reference).toBe(true)
      expect(result.selected_match).toEqual(
        expect.objectContaining({
          resource: expect.objectContaining({ resource_key: 'notes' }),
          matched_record: expect.objectContaining({
            id: '306',
            title: 'Muster GmbH',
            deal_id: '112',
          }),
          linked_entity_candidates: expect.arrayContaining([
            expect.objectContaining({
              source_field: 'deal_id',
              external_id: '112',
              resource_key: 'deals',
            }),
          ]),
        })
      )
      expect(result.linked_context).toEqual(
        expect.objectContaining({
          section_count: 1,
          sections: expect.arrayContaining([
            expect.objectContaining({
              external_id: '112',
              resource: expect.objectContaining({ resource_key: 'deals' }),
              operation: expect.objectContaining({ operation_id: 'getDealUpdates' }),
              read: expect.objectContaining({
                matched_record_count: 1,
                records: expect.arrayContaining([
                  expect.objectContaining({
                    object: 'note',
                  }),
                ]),
              }),
            }),
          ]),
        })
      )
      expect(result.next_tool_calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            payload: expect.objectContaining({
              action: 'execute_read_operation',
              resource_key: 'deals',
              operation_id: 'getDealUpdates',
              path_params: { id: '112' },
            }),
          }),
        ])
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('does not count empty API envelopes as comment records', async () => {
    await seedGenericNotesWithComments()
    const fetchSpy = mockPathFetch({
      '/notes/note-empty/comments': {
        success: true,
        data: null,
      },
    })

    try {
      const resultText = await executeCanonicalAgentTool(
        {
          tenantId,
          userId: null,
          agentId,
          toolName: 'uconnector_connection_action',
          payload: {
            action: 'execute_read_operation',
            connection_keyword: 'generic crm',
            resource_key: 'notes',
            operation_id: 'getNoteComments',
            path_params: { id: 'note-empty' },
          },
          referenceStore: createReferenceStore(),
        },
        db as any
      )
      const result = JSON.parse(resultText)

      expect(result.read.record_count).toBe(0)
      expect(result.read.matched_record_count).toBe(0)
      expect(result.read.records).toEqual([])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('requires activation before query_records can auto-refresh and search persisted records', async () => {
    await seedGenericNotesWithComments()
    const resultText = await executeCanonicalAgentTool(
      {
        tenantId,
        userId: null,
        agentId,
        toolName: 'uconnector_connection_action',
        payload: {
          action: 'query_records',
          connection_keyword: 'generic crm',
          resource_keyword: 'notes',
          search: 'Fabian',
          limit: 50,
        },
        referenceStore: createReferenceStore(),
      },
      db as any
    )
    const result = JSON.parse(resultText)

    expect(result.source_mode).toBe('setup_required')
    expect(result.freshness).toMatchObject({
      status: 'setup_required',
    })
    expect(result.message).toContain('must be activated')
  })

  it('auto-refreshes an activated resource before query_records and persists provider records', async () => {
    const { connection } = await seedGenericNotesWithComments()
    const setupService = new UniversalConnectorService(db as any)
    await setupService.activateResource(tenantId, null, connection.id, 'notes', {
      external_id_path: 'id',
      display_path: 'title',
      object_type: 'uconnector.test.note',
      operations: {
        list: {
          method: 'GET',
          path_template: '/notes',
          response_root_path: 'data',
        },
      },
      field_maps: [
        {
          field_key: 'title',
          external_path: 'title',
          value_type: 'string',
          direction: 'read',
        },
        {
          field_key: 'body',
          external_path: 'body',
          value_type: 'string',
          direction: 'read',
        },
      ],
      sync_profile: {
        response_root_path: 'data',
        max_pages: 1,
        page_size: 50,
      },
    })
    const fetchSpy = mockPathFetch({
      '/notes': {
        data: [
          {
            id: 'note-1',
            title: 'First discussion',
            body: 'Fabian is mentioned in this parent note.',
          },
          { id: 'note-2', title: 'Second discussion' },
        ],
      },
    })

    try {
      const resultText = await executeCanonicalAgentTool(
        {
          tenantId,
          userId: null,
          agentId,
          toolName: 'uconnector_connection_action',
          payload: {
            action: 'query_records',
            connection_keyword: 'generic crm',
            resource_keyword: 'notes',
            search: 'Fabian',
            limit: 50,
          },
          referenceStore: createReferenceStore(),
        },
        db as any
      )
      const result = JSON.parse(resultText)

      expect(result.source_mode).toBe('refreshed_records')
      expect(result.freshness).toMatchObject({
        status: 'synced',
        records_synced: 2,
      })
      expect(result.records).toEqual([
        expect.objectContaining({
          display_name: 'First discussion',
          external_id: 'note-1',
        }),
      ])

      const cached = await setupService.queryRecords(tenantId, connection.id, 'notes', {
        search: 'Fabian',
      })
      expect(cached.records.map((record) => record.external_id)).toEqual(['note-1'])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('executes generic parent-child read traversal without provider-specific logic', async () => {
    await seedGenericNotesWithComments()
    const progressEvents: Array<{ label: string; progressKey?: string }> = []
    const routes: Record<string, unknown> = {
      '/notes': {
        data: [
          { id: 'note-1', title: 'First discussion' },
          { id: 'note-2', title: 'Second discussion' },
        ],
      },
      '/notes/note-1/comments': {
        data: [
          { id: 'comment-1', body: 'Fabian mentioned the contract status.' },
          { id: 'comment-2', body: 'No relevant name here.' },
        ],
      },
      '/notes/note-2/comments': {
        data: [{ id: 'comment-3', body: 'Another internal update.' }],
      },
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      )
      const data = routes[url.pathname]
      if (!data) {
        return new Response(JSON.stringify({ error: `Unexpected path ${url.pathname}` }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    try {
      const resultText = await executeCanonicalAgentTool(
        {
          tenantId,
          userId: null,
          agentId,
          toolName: 'uconnector_connection_action',
          payload: {
            action: 'execute_read_traversal',
            connection_keyword: 'generic crm',
            parent_resource_keyword: 'notes',
            child_operation_keyword: 'comments',
            search: 'Fabian',
            parent_id_path: 'id',
            parent_limit: 10_000,
            child_limit: 10_000,
          },
          referenceStore: createReferenceStore(),
          progress: async (event) => {
            progressEvents.push(event)
          },
        },
        db as any
      )
      const result = JSON.parse(resultText)

      expect(result.source_mode, resultText).toBe('live_read_traversal')
      expect(result.traversal.matches).toHaveLength(1)
      expect(result.traversal.matches[0].child_records).toEqual([
        expect.objectContaining({
          id: 'comment-1',
          body: 'Fabian mentioned the contract status.',
        }),
      ])
      expect(result.applied_runtime_limits.parent_limit).toMatchObject({
        requested: 10_000,
        applied: 500,
        capped: true,
      })
      expect(result.applied_runtime_limits.child_limit).toMatchObject({
        requested: 10_000,
        applied: 500,
        capped: true,
      })
      expect(progressEvents.map((event) => event.progressKey)).toEqual(
        expect.arrayContaining(['uconnector.parent_read', 'uconnector.child_read'])
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
