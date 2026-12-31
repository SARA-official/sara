import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('../auth-utils', () => ({ getAuthHeaders: async () => ({ Authorization: 'Bearer t' }) }))
const uploadDirect = vi.hoisted(() => vi.fn())
vi.mock('./assets', () => ({ assetsAPI: { uploadDirect } }))

import { OUTBOUND_OPEN_STATES, outboundApi, OutboundHttpError } from './outbound'

const fetchMock = vi.fn()

function respond(status: number, body: unknown) {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })
}

describe('outbound client', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('asks Core for capabilities instead of assuming the user may compose', async () => {
    respond(200, { can_compose: false, compose_reason_code: 'contact_in_trash' })
    const read = await outboundApi.capabilities({ contactId: 'c1', draftId: null })
    expect(read.can_compose).toBe(false)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://core.test/api/outbound/capabilities?contact_id=c1',
      expect.objectContaining({ cache: 'no-store' })
    )
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain('integrations/status')
  })

  it('reads one send status by id and lists drafts and sends of a contact', async () => {
    respond(200, { id: 's1', state: 'queued' })
    await outboundApi.sendStatus('s1')
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://core.test/api/outbound/send/s1')
    respond(200, { items: [], total: 0 })
    await outboundApi.drafts({ contactId: 'c1', limit: 40 })
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://core.test/api/outbound/drafts?contact_id=c1&limit=40'
    )
    respond(200, { items: [], total: 0 })
    await outboundApi.sends('c1')
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      'https://core.test/api/outbound/send?contact_id=c1&limit=20'
    )
  })

  it('asks Core for the unfinished sends of a contact page by page', async () => {
    respond(200, { items: [], total: 0, counts: {}, next_cursor: null })
    await outboundApi.sends('c1', 10, { states: OUTBOUND_OPEN_STATES, cursor: '10' })
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(url.pathname).toBe('/api/outbound/send')
    expect(url.searchParams.get('contact_id')).toBe('c1')
    expect(url.searchParams.get('limit')).toBe('10')
    expect(url.searchParams.get('states')).toBe('queued,sending,failed,delivery_unknown')
    expect(url.searchParams.get('cursor')).toBe('10')
  })

  it('sends the duplicate-risk acknowledgement only when given', async () => {
    respond(200, { id: 's1', state: 'queued' })
    await outboundApi.retrySend('s1', true)
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ acknowledge_duplicate_risk: true }),
    })
    respond(200, { id: 's1', state: 'queued' })
    await outboundApi.retrySend('s1', false)
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ body: '{}' })
  })

  it('carries Core error code and reason code to the caller', async () => {
    respond(409, {
      error: {
        code: 'CANCEL_NOT_AVAILABLE',
        message: 'Not yet',
        reason_code: 'schema_pending',
      },
    })
    const error = await outboundApi.cancelSend('s1').catch((cause) => cause)
    expect(error).toBeInstanceOf(OutboundHttpError)
    expect(error).toMatchObject({
      status: 409,
      code: 'CANCEL_NOT_AVAILABLE',
      reasonCode: 'schema_pending',
      message: 'Not yet',
    })
  })

  it('uploads into the DAM and attaches the uploaded version', async () => {
    uploadDirect.mockResolvedValue({
      id: 'asset-1',
      current_version: 1,
      original_filename: 'offer.pdf',
    })
    const file = new File(['x'], 'offer.pdf', { type: 'application/pdf' })
    expect(await outboundApi.uploadAttachment(file)).toEqual({
      asset_id: 'asset-1',
      version: 1,
      filename: 'offer.pdf',
    })
    expect(uploadDirect).toHaveBeenCalledWith(file, { usage: 'dam' })
  })
})
