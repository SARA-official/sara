/**
 * `task-boards.ts` used to throw a bare `Error` on a failed command, which left every board
 * command surface with nothing but an English sentence to render — no code, no way to tell a
 * denial from a fault. It now throws `TaskApiRequestError`, the same envelope-carrying error type
 * `tasks.ts` throws, so `toTaskAppError` can resolve it to the backend's own code instead of
 * `errors.UNKNOWN`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { UNKNOWN_ERROR_CODE } from '@sara/contracts'

import { toTaskAppError } from '@/features/tasks/data/api-errors'

import { TaskApiRequestError } from '../tasks'
import { archiveTaskBoard, createTaskBoard, updateTaskBoard } from '../task-boards'

/* Verbatim in shape from `auth-utils.getAuthHeaders`, which sets `Content-Type` on every request
   whether or not one is sending a body. Leaving it out here would make the header assertions below
   pass against the very bug they exist to catch. */
vi.mock('../../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({
    'Content-Type': 'application/json',
    Authorization: 'Bearer test-token',
  })),
}))

vi.mock('../../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: 'Forbidden',
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('Task board API client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('throws TaskApiRequestError with the envelope on a rejected create', async () => {
    const envelope = {
      error: {
        code: 'TASK_BOARD_FORBIDDEN',
        message: 'You cannot create a Board for this hat.',
        retryable: false,
      },
    }
    fetchMock.mockResolvedValueOnce(jsonResponse(envelope, 403))

    const error = await createTaskBoard({ name: 'Delivery' }).catch((caught) => caught)

    expect(error).toBeInstanceOf(TaskApiRequestError)
    expect(error).toBeInstanceOf(Error)
    expect(error.status).toBe(403)
    expect(error.payload).toEqual(envelope)
    expect(error.message).toBe('You cannot create a Board for this hat.')

    const appError = toTaskAppError(error)
    expect(appError.code).toBe('TASK_BOARD_FORBIDDEN')
    expect(appError.code).not.toBe(UNKNOWN_ERROR_CODE)
  })

  it('throws TaskApiRequestError with the envelope on a rejected rename', async () => {
    const envelope = {
      error: {
        code: 'TASK_BOARD_NAME_TAKEN',
        message: 'A Board with this name already exists.',
        retryable: false,
      },
    }
    fetchMock.mockResolvedValueOnce(jsonResponse(envelope, 409))

    const error = await updateTaskBoard('board-1', { name: 'Delivery' }).catch((caught) => caught)

    expect(error).toBeInstanceOf(TaskApiRequestError)
    expect(error.status).toBe(409)
    expect(error.payload).toEqual(envelope)
    expect(error.message).toBe('A Board with this name already exists.')

    const appError = toTaskAppError(error)
    expect(appError.code).toBe('TASK_BOARD_NAME_TAKEN')
    expect(appError.code).not.toBe(UNKNOWN_ERROR_CODE)
  })

  it('throws TaskApiRequestError with the envelope on a rejected archive', async () => {
    const envelope = {
      error: {
        code: 'TASK_BOARD_FORBIDDEN',
        message: 'You cannot archive this Board.',
        retryable: false,
      },
    }
    fetchMock.mockResolvedValueOnce(jsonResponse(envelope, 403))

    const error = await archiveTaskBoard('board-1').catch((caught) => caught)

    expect(error).toBeInstanceOf(TaskApiRequestError)
    expect(error.status).toBe(403)
    expect(error.payload).toEqual(envelope)
    expect(error.message).toBe('You cannot archive this Board.')

    const appError = toTaskAppError(error)
    expect(appError.code).toBe('TASK_BOARD_FORBIDDEN')
    expect(appError.code).not.toBe(UNKNOWN_ERROR_CODE)
  })

  it('falls back to the fallback sentence and statusText when the body carries no message', async () => {
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 500, statusText: 'Boom' }))

    const error = await createTaskBoard({ name: 'Delivery' }).catch((caught) => caught)

    expect(error).toBeInstanceOf(TaskApiRequestError)
    expect(error.status).toBe(500)
    expect(error.payload).toBeNull()
    expect(error.message).toBe('Task board request failed: Boom')
  })
  /*
   * Archiving a Board sends no body, and used to send `Content-Type: application/json` anyway.
   * Fastify believed the header, looked for the body it promised, and answered 400
   * `FST_ERR_CTP_EMPTY_JSON_BODY` — so the confirmation closed and the Board stayed put, every
   * time. The request has to stop claiming to carry what it does not.
   */
  it('sends the archive command without claiming a JSON body it does not carry', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'board-1', name: 'Delivery' }))

    await archiveTaskBoard('board-1')

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://core.test/api/task-boards/board-1/archive')
    expect(init.method).toBe('POST')
    expect(init.body).toBeUndefined()
    expect(init.headers['Content-Type']).toBeUndefined()
    // The rest of the headers are untouched: this drops one claim, it does not drop auth.
    expect(init.headers.Authorization).toBe('Bearer test-token')
  })

  it('still declares JSON on the commands that do send a body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'board-1', name: 'Delivery' }))

    await createTaskBoard({ name: 'Delivery' })

    const [, init] = fetchMock.mock.calls[0]!
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.body).toBe(JSON.stringify({ name: 'Delivery' }))
  })
})
