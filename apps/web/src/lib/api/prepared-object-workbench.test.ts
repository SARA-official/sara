import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  listPreparedObjectTypes,
  listPreparedObjectWorkbenchObjects,
} from './prepared-object-workbench'

vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://core.example.test' }))
const getAuthHeadersMock = vi.hoisted(() => vi.fn(async () => ({ Authorization: 'Bearer test' })))
vi.mock('../auth-utils', () => ({ getAuthHeaders: getAuthHeadersMock }))

function row(objectType: string, objectId: string) {
  return {
    object_ref_id: `ref-${objectId}`,
    object_type: objectType,
    object_id: objectId,
    source_kind: 'test',
    title: `${objectType} title`,
    safe_to_answer_from_metadata: true,
    detail_required: false,
    raw_source_required: false,
    metadata_status: 'complete',
    ai_enrichment_state: 'completed',
    confidence_score: 0.9,
    missing_tool: false,
    missing_tool_mappings: [],
    last_job_at: null,
    updated_at: '2026-09-07T10:00:00.000Z',
  }
}

function page(objects: unknown[], offset: number, hasMore: boolean) {
  return {
    status: 'ok',
    objects,
    paging: { limit: 200, offset, has_more: hasMore },
    generated_at: '2026-09-07T10:00:00.000Z',
  }
}

function objectTypes(objectTypes: unknown[]) {
  return {
    status: 'ok',
    object_types: objectTypes,
    generated_at: '2026-09-07T10:00:00.000Z',
  }
}

describe('prepared object workbench API client', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    getAuthHeadersMock.mockReset()
    getAuthHeadersMock.mockResolvedValue({ Authorization: 'Bearer test' })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('passes the measured workbench filters and returns server-owned rows', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify(page([row('contact', 'contact-1')], 0, false)))
      )

    await expect(
      listPreparedObjectWorkbenchObjects({
        objectType: 'contact',
        query: 'Ada',
        limit: 50,
        offset: 0,
      })
    ).resolves.toMatchObject({ objects: [{ object_type: 'contact', object_id: 'contact-1' }] })

    const requestUrl = String(fetchMock.mock.calls[0][0])
    expect(requestUrl).toContain('/api/prepared-objects/admin/workbench/objects?')
    expect(requestUrl).toContain('object_type=contact')
    expect(requestUrl).toContain('q=Ada')
    expect(requestUrl).toContain('limit=50')
    expect(requestUrl).toContain('offset=0')
  })

  it('fails with an explicit contract error instead of returning null or an empty result', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok', objects: null }), { status: 200 })
    )

    await expect(listPreparedObjectWorkbenchObjects()).rejects.toMatchObject({
      code: 'INVALID_WORKBENCH_RESPONSE',
      status: 502,
    })
  })

  it('turns unauthorized and forbidden responses into distinct user-facing errors', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized - No token provided' }), { status: 401 })
    )
    await expect(listPreparedObjectWorkbenchObjects()).rejects.toMatchObject({
      code: 'WORKBENCH_UNAUTHORIZED',
      status: 401,
      message: 'Bitte melde dich erneut an, um die Objekte zu laden.',
    })

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })
    )
    await expect(listPreparedObjectWorkbenchObjects()).rejects.toMatchObject({
      code: 'WORKBENCH_FORBIDDEN',
      status: 403,
      message: 'Du hast keine Berechtigung, diese Objekte zu laden.',
    })
  })

  it('turns a hanging workbench request into an explicit timeout error', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () =>
            reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })),
          { once: true }
        )
      })
    })

    const pending = listPreparedObjectWorkbenchObjects()
    const timeout = expect(pending).rejects.toMatchObject({
      code: 'WORKBENCH_CLIENT_TIMEOUT',
      status: 0,
      message: 'Suche läuft noch. Es liegt noch kein Ergebnis vor. Bitte versuche es erneut.',
    })
    await vi.advanceTimersByTimeAsync(5_000)

    await timeout
  })

  it('bounds the auth preflight and reports a client deadline instead of hanging', async () => {
    vi.useFakeTimers()
    getAuthHeadersMock.mockImplementationOnce(() => new Promise(() => undefined))

    const pending = listPreparedObjectWorkbenchObjects()
    const timeout = expect(pending).rejects.toMatchObject({
      code: 'WORKBENCH_CLIENT_TIMEOUT',
      status: 0,
      message: 'Suche läuft noch. Es liegt noch kein Ergebnis vor. Bitte versuche es erneut.',
    })
    await vi.advanceTimersByTimeAsync(5_000)

    await timeout
  })

  it('keeps a pre-response abort distinct from a client deadline', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
    )

    await expect(listPreparedObjectWorkbenchObjects()).rejects.toMatchObject({
      code: 'WORKBENCH_CLIENT_ABORTED',
      status: 0,
      message: 'Die Anfrage wurde abgebrochen. Bitte versuche es erneut.',
    })
  })

  it('forwards caller cancellation to fetch and keeps it distinct from the deadline', async () => {
    const controller = new AbortController()
    let requestSignal: AbortSignal | undefined
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      requestSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener(
          'abort',
          () => {
            reject(new DOMException('Cancelled', 'AbortError'))
          },
          { once: true }
        )
      })
    })
    const pending = listPreparedObjectWorkbenchObjects(
      { query: 'Lucas' },
      { signal: controller.signal }
    )
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'WORKBENCH_CLIENT_ABORTED',
      status: 0,
    })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    controller.abort()
    await rejected
    expect(requestSignal?.aborted).toBe(true)
  })

  it('loads all object types from the dedicated server endpoint rather than a client enum', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify(objectTypes(['note', 'contact', 'initiative'])))
      )

    await expect(listPreparedObjectTypes()).resolves.toEqual(['contact', 'initiative', 'note'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'https://core.example.test/api/prepared-objects/admin/workbench/object-types'
    )
  })

  it('keeps type endpoint auth, empty, invalid, and timeout failures explicit', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    )
    await expect(listPreparedObjectTypes()).rejects.toMatchObject({
      code: 'WORKBENCH_UNAUTHORIZED',
      status: 401,
    })

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })
    )
    await expect(listPreparedObjectTypes()).rejects.toMatchObject({
      code: 'WORKBENCH_FORBIDDEN',
      status: 403,
    })

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(objectTypes([]))))
    await expect(listPreparedObjectTypes()).resolves.toEqual([])

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'ok', object_types: null }), { status: 200 })
    )
    await expect(listPreparedObjectTypes()).rejects.toMatchObject({
      code: 'INVALID_WORKBENCH_TYPE_RESPONSE',
      status: 502,
    })

    vi.useFakeTimers()
    fetchMock.mockImplementationOnce((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () =>
            reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })),
          { once: true }
        )
      })
    })
    const pending = listPreparedObjectTypes()
    const timeout = expect(pending).rejects.toMatchObject({
      code: 'WORKBENCH_CLIENT_TIMEOUT',
      status: 0,
      message: 'Die Objekttypen konnten noch nicht geladen werden. Bitte versuche es erneut.',
    })
    await vi.advanceTimersByTimeAsync(5_000)
    await timeout
  })
})
