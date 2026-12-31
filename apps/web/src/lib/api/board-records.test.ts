import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  archiveBoardRecord,
  BoardRecordApiRequestError,
  createBoardRecord,
  createBoardRecordComment,
  listBoardRecordAssets,
  listBoardRecordComments,
  readBoardRecord,
  restoreBoardRecord,
  searchBoardRelationTargets,
  setBoardRelationTargets,
  setBoardRecordAssetLink,
  updateBoardRecord,
} from './board-records'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))
vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'http://core.test' }))

const BOARD = '33333333-3333-4333-8333-333333333333'
const RECORD = '55555555-5555-4555-8555-555555555555'
const ASSET = '99999999-9999-4999-8999-999999999999'
const COMMENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const FIELD = '88888888-8888-4888-8888-888888888888'
const TARGET_REF = '99999999-9999-4999-8999-999999999998'
const detail = {
  record: {
    id: RECORD,
    entity_type_id: '44444444-4444-4444-8444-444444444444',
    title: 'Invoice 1',
    canonical_key: 'invoice_1',
    created_by_type: 'user',
    created_by_id: '22222222-2222-4222-8222-222222222222',
    record_version: '1',
    archived_at: null,
  },
  board_id: BOARD,
  board_membership_id: '77777777-7777-4777-8777-777777777777',
  object_ref_present: true,
  object_ref_id: '66666666-6666-4666-8666-666666666666',
  storage_present: true,
  mode: 'schema',
}
const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Board record detail transport', () => {
  it('requests bounded history explicitly and rejects missing or unsafe history data', async () => {
    const history = {
      entries: [
        {
          id: '99999999-9999-4999-8999-999999999999',
          kind: 'field_set',
          actor: 'agent',
          occurred_at: '2026-09-28T18:00:00.000Z',
          field_label: 'Status',
        },
      ],
      next_cursor: null,
    }
    fetchMock.mockResolvedValueOnce(response({ ...detail, history }))
    await expect(readBoardRecord(BOARD, RECORD, { includeHistory: true })).resolves.toMatchObject({
      history,
    })
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}?include_history=true`
    )
    fetchMock.mockResolvedValueOnce(response(detail))
    await expect(readBoardRecord(BOARD, RECORD, { includeHistory: true })).rejects.toMatchObject({
      kind: 'contract_invalid',
    })
    fetchMock.mockResolvedValueOnce(
      response({
        ...detail,
        history: {
          ...history,
          entries: [{ ...history.entries[0], actor: 'foreign_actor' }],
        },
      })
    )
    await expect(readBoardRecord(BOARD, RECORD, { includeHistory: true })).rejects.toMatchObject({
      kind: 'contract_invalid',
    })
  })

  it('keeps scoped native relation metadata and rejects malformed targets', async () => {
    const relation_targets = [
      {
        field_id: FIELD,
        targets: [
          {
            object_ref_id: TARGET_REF,
            object_type: 'contact',
            object_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            label: 'Alice Example',
          },
        ],
      },
    ]
    fetchMock.mockResolvedValueOnce(response({ ...detail, relation_targets }))
    await expect(readBoardRecord(BOARD, RECORD)).resolves.toMatchObject({ relation_targets })
    fetchMock.mockResolvedValueOnce(
      response({
        ...detail,
        relation_targets: [
          {
            ...relation_targets[0],
            targets: [{ object_type: 'external', object_id: 'not-an-id' }],
          },
        ],
      })
    )
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toMatchObject({ kind: 'contract_invalid' })
  })

  it('keeps a custom relation title and rejects a missing custom type key', async () => {
    const target = { object_ref_id: TARGET_REF, object_type: 'custom_entity_record',
      object_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', entity_type_key: 'test_destination',
      label: 'TEST linked custom record' }
    fetchMock.mockResolvedValueOnce(response({ ...detail,
      relation_targets: [{ field_id: FIELD, targets: [target], unresolved_target_count: 1 }] }))
    await expect(readBoardRecord(BOARD, RECORD)).resolves.toMatchObject({
      relation_targets: [{ field_id: FIELD, targets: [target], unresolved_target_count: 1 }],
    })
    const { entity_type_key: _key, ...missingKey } = target
    fetchMock.mockResolvedValueOnce(response({ ...detail,
      relation_targets: [{ field_id: FIELD, targets: [missingKey] }] }))
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toMatchObject({ kind: 'contract_invalid' })
  })

  it('GETs the Board-scoped URL with auth, no cache, and validates the returned identity', async () => {
    fetchMock.mockResolvedValueOnce(response(detail))
    await expect(readBoardRecord(BOARD, RECORD)).resolves.toEqual(detail)
    expect(fetchMock).toHaveBeenCalledWith(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}`,
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer test-token' },
        cache: 'no-store',
      })
    )
  })

  it('accepts a scoped value and CAS token, including an observed empty cell', async () => {
    const cells = [
      {
        field_id: '88888888-8888-4888-8888-888888888888',
        scope: 'object',
        field_type: 'text',
        value: { text: 'Observed together' },
        token: {
          value_id: '99999999-9999-4999-8999-999999999999',
          value_revision: '2',
        },
      },
      {
        field_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        scope: 'board_membership',
        field_type: 'checkbox',
        value: null,
        token: null,
      },
    ]
    fetchMock.mockResolvedValueOnce(response({ ...detail, editable_cells: cells }))
    await expect(readBoardRecord(BOARD, RECORD)).resolves.toMatchObject({ editable_cells: cells })
    fetchMock.mockResolvedValueOnce(
      response({
        ...detail,
        editable_cells: [{ ...cells[0], token: { ...cells[0]!.token, value_revision: '0' } }],
      })
    )
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toMatchObject({
      kind: 'contract_invalid',
    })
  })

  it('requires an explicit recovery read for archived metadata', async () => {
    const archived = {
      ...detail,
      record: { ...detail.record, record_version: '3', archived_at: '2026-09-28T13:00:00.000Z' },
    }
    fetchMock.mockResolvedValueOnce(response(archived))
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toMatchObject({
      kind: 'contract_invalid',
    })
    fetchMock.mockResolvedValueOnce(response(archived))
    await expect(readBoardRecord(BOARD, RECORD, { includeArchived: true })).resolves.toEqual(
      archived
    )
    fetchMock.mockResolvedValueOnce(response({ ...archived, editable_cells: [] }))
    await expect(readBoardRecord(BOARD, RECORD, { includeArchived: true })).rejects.toMatchObject({
      kind: 'contract_invalid',
    })
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}?include_archived=true`
    )
  })

  it('preserves a typed not-found error and rejects a malformed success body', async () => {
    fetchMock.mockResolvedValueOnce(
      response({ error: { code: 'NOT_FOUND', message: 'Missing' } }, 404)
    )
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toMatchObject({
      kind: 'not_found',
      status: 404,
      code: 'NOT_FOUND',
      message: 'Missing',
    })
    fetchMock.mockResolvedValueOnce(response({ ...detail, object_ref_id: null }))
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toMatchObject({
      kind: 'contract_invalid',
      code: 'CONTRACT_INVALID',
    })
    fetchMock.mockResolvedValueOnce(
      response({ ...detail, board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
    )
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toMatchObject({
      kind: 'contract_invalid',
      code: 'CONTRACT_INVALID',
    })
  })

  it('distinguishes unavailable storage, network errors, and caller cancellation', async () => {
    fetchMock.mockResolvedValueOnce(response({ error: { code: 'SCHEMA_STORAGE_ABSENT' } }, 503))
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'SCHEMA_STORAGE_ABSENT',
    })
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    await expect(readBoardRecord(BOARD, RECORD)).rejects.toBeInstanceOf(BoardRecordApiRequestError)
    const controller = new AbortController()
    controller.abort()
    fetchMock.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'))
    await expect(
      readBoardRecord(BOARD, RECORD, { signal: controller.signal })
    ).rejects.toMatchObject({
      name: 'AbortError',
    })
  })
})

describe('Board relation transport', () => {
  it('searches a typed field and writes the complete CAS-fenced target set', async () => {
    const choice = {
      object_ref_id: TARGET_REF,
      entity_type_key: 'contact',
      object_type: 'contact',
      object_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      label: 'Alice Example',
    }
    fetchMock.mockResolvedValueOnce(response({ targets: [choice] }))
    await expect(
      searchBoardRelationTargets(BOARD, RECORD, FIELD, 'Alice Example')
    ).resolves.toEqual([choice])
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}/relations/${FIELD}/targets?q=Alice%20Example`
    )

    const reread = {
      ...detail,
      relation_targets: [
        {
          field_id: FIELD,
          targets: [
            {
              object_ref_id: choice.object_ref_id,
              object_type: choice.object_type,
              object_id: choice.object_id,
              label: choice.label,
            },
          ],
        },
      ],
    }
    fetchMock.mockResolvedValueOnce(
      response({
        relation: {
          field_id: FIELD,
          source_object_ref_id: detail.object_ref_id,
          target_object_ref_ids: [TARGET_REF],
        },
        detail: reread,
      })
    )
    await expect(
      setBoardRelationTargets(
        BOARD,
        RECORD,
        FIELD,
        {
          target_object_ref_ids: [TARGET_REF],
          expected_target_object_ref_ids: [],
        },
        { idempotencyKey: 'relation-write-1' }
      )
    ).resolves.toEqual(reread)
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ 'Idempotency-Key': 'relation-write-1' }),
      body: JSON.stringify({
        target_object_ref_ids: [TARGET_REF],
        expected_target_object_ref_ids: [],
      }),
    })
  })

  it('surfaces missing targets and stale CAS writes as explicit typed failures', async () => {
    fetchMock.mockResolvedValueOnce(
      response({ error: { code: 'NOT_FOUND', message: 'Target missing' } }, 404)
    )
    await expect(
      setBoardRelationTargets(BOARD, RECORD, FIELD, {
        target_object_ref_ids: [TARGET_REF],
        expected_target_object_ref_ids: [],
      })
    ).rejects.toMatchObject({ kind: 'not_found', code: 'NOT_FOUND' })

    fetchMock.mockResolvedValueOnce(
      response({ error: { code: 'BOARD_RELATION_CONFLICT', message: 'Stale relation' } }, 409)
    )
    await expect(
      setBoardRelationTargets(BOARD, RECORD, FIELD, {
        target_object_ref_ids: [],
        expected_target_object_ref_ids: [TARGET_REF],
      })
    ).rejects.toMatchObject({ kind: 'conflict', code: 'BOARD_RELATION_CONFLICT' })
  })
})

describe('Board record versioned write transport', () => {
  const written = {
    record: { ...detail.record, title: 'Updated', record_version: '2' },
    object_ref_present: true,
    object_ref_id: detail.object_ref_id,
    storage_present: true,
    mode: 'schema',
  }

  it('sends a Board-scoped expected-version edit with auth and returns the new decimal token', async () => {
    fetchMock.mockResolvedValueOnce(response(written))
    await expect(
      updateBoardRecord(
        BOARD,
        RECORD,
        { expected_record_version: '1', title: 'Updated' },
        { idempotencyKey: 'record-edit-0001' }
      )
    ).resolves.toEqual(written)
    expect(fetchMock).toHaveBeenCalledWith(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}`,
      expect.objectContaining({
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'record-edit-0001',
        },
        body: JSON.stringify({ expected_record_version: '1', title: 'Updated' }),
      })
    )
  })

  it('keeps a typed 409 and the current version so a draft can be preserved', async () => {
    fetchMock.mockResolvedValueOnce(
      response(
        {
          error: { code: 'BOARD_RECORD_VERSION_CONFLICT', message: 'Board record changed' },
          current_record_version: '3',
        },
        409
      )
    )
    await expect(
      updateBoardRecord(BOARD, RECORD, { expected_record_version: '1', title: 'My draft' })
    ).rejects.toMatchObject({
      kind: 'conflict',
      status: 409,
      code: 'BOARD_RECORD_VERSION_CONFLICT',
      currentRecordVersion: '3',
    })
  })

  it('uses separate archive and restore paths with a required version', async () => {
    const archived = {
      ...written,
      record: { ...written.record, archived_at: '2026-09-28T13:00:00.000Z' },
    }
    fetchMock.mockResolvedValueOnce(response(archived))
    await expect(archiveBoardRecord(BOARD, RECORD, '2')).resolves.toEqual(archived)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}/archive`
    )
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ expected_record_version: '2' }),
    })
    fetchMock.mockResolvedValueOnce(
      response({ ...written, record: { ...written.record, record_version: '4' } })
    )
    await expect(restoreBoardRecord(BOARD, RECORD, '3')).resolves.toMatchObject({
      record: { record_version: '4', archived_at: null },
    })
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}/restore`
    )
  })
})

describe('Board record create transport', () => {
  it('uses the existing Board create route with scoped values, relations and idempotency', async () => {
    const target = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const relationField = '88888888-8888-4888-8888-888888888888'
    const valueField = '99999999-9999-4999-8999-999999999999'
    fetchMock.mockResolvedValueOnce(
      response(
        { record: { id: RECORD, title: 'Acme launch' }, initial: { values: [], relations: [] } },
        201
      )
    )

    await expect(
      createBoardRecord(
        BOARD,
        {
          title: 'Acme launch',
          expected_schema_version: 4,
          initial_values: [
            { field: { scope: 'object', field_id: valueField }, value: { number: 1250 } },
          ],
          initial_relations: [
            {
              field: { scope: 'object', field_id: relationField },
              target_object_ref_ids: [target],
            },
          ],
        },
        { idempotencyKey: 'create-acme-launch' }
      )
    ).resolves.toEqual({ record: { id: RECORD, title: 'Acme launch' } })

    expect(fetchMock).toHaveBeenCalledWith(
      `http://core.test/api/boards/${BOARD}/records`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
          'Idempotency-Key': 'create-acme-launch',
        }),
        body: JSON.stringify({
          title: 'Acme launch',
          expected_schema_version: 4,
          initial_values: [
            { field: { scope: 'object', field_id: valueField }, value: { number: 1250 } },
          ],
          initial_relations: [
            {
              field: { scope: 'object', field_id: relationField },
              target_object_ref_ids: [target],
            },
          ],
        }),
        cache: 'no-store',
      })
    )
  })
})

describe('Board record collaboration transport', () => {
  const comment = {
    id: COMMENT,
    record_id: RECORD,
    tenant_id: '22222222-2222-4222-8222-222222222222',
    parent_comment_id: null,
    body: 'Review @Alice',
    author_type: 'user',
    author_user_profile_id: '22222222-2222-4222-8222-222222222222',
    author_agent_id: null,
    author_label: 'Alice Example',
    author_avatar_url: null,
    author_subtitle: 'Owner',
    mentions: [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        type: 'user',
        user_profile_id: '22222222-2222-4222-8222-222222222222',
        agent_id: null,
        label: 'Alice Example',
        avatar_url: null,
        subtitle: 'Owner',
      },
    ],
    created_at: '2026-09-29T12:00:00.000Z',
    updated_at: '2026-09-29T12:00:00.000Z',
  }

  it('reads comments and linked Assets through the existing Board-scoped detail API', async () => {
    const asset = {
      id: ASSET,
      title: 'Invoice.pdf',
      original_filename: 'invoice.pdf',
      mime: 'application/pdf',
      status: 'ready',
    }
    fetchMock.mockResolvedValueOnce(response({ comments: [comment] }))
    await expect(listBoardRecordComments(BOARD, RECORD)).resolves.toEqual([comment])
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}/comments`
    )
    fetchMock.mockResolvedValueOnce(response({ assets: [asset], next_cursor: null }))
    await expect(listBoardRecordAssets(BOARD, RECORD)).resolves.toEqual({
      assets: [asset],
      next_cursor: null,
    })
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}/assets`
    )
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'GET',
      headers: { Authorization: 'Bearer test-token' },
      cache: 'no-store',
    })
  })

  it('posts a comment and an Asset link only to their Board-scoped routes', async () => {
    fetchMock.mockResolvedValueOnce(response({ comment }, 201))
    await expect(
      createBoardRecordComment(
        BOARD,
        RECORD,
        { body: 'Review @Alice', parent_comment_id: null },
        { idempotencyKey: 'record-comment-0001' }
      )
    ).resolves.toEqual(comment)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}/comments`
    )
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'record-comment-0001',
      }),
      body: JSON.stringify({ body: 'Review @Alice', parent_comment_id: null }),
      cache: 'no-store',
    })

    fetchMock.mockResolvedValueOnce(
      response({ asset_id: ASSET, record_id: RECORD, operation: 'link', changed: true })
    )
    await expect(
      setBoardRecordAssetLink(
        BOARD,
        RECORD,
        { asset_id: ASSET, operation: 'link' },
        { idempotencyKey: 'record-asset-0001' }
      )
    ).resolves.toEqual({ asset_id: ASSET, record_id: RECORD, operation: 'link', changed: true })
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `http://core.test/api/boards/${BOARD}/records/${RECORD}/assets`
    )
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ asset_id: ASSET, operation: 'link' }),
    })
  })

  it('rejects a successful comment body for another record', async () => {
    fetchMock.mockResolvedValueOnce(
      response({ comment: { ...comment, record_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' } }, 201)
    )
    await expect(
      createBoardRecordComment(BOARD, RECORD, { body: 'Wrong record' })
    ).rejects.toMatchObject({
      kind: 'contract_invalid',
      code: 'CONTRACT_INVALID',
    })
  })
})
