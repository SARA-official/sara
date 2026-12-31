import { afterEach, describe, expect, it, vi } from 'vitest'

import { formatToolBrokerError } from '../../ai-employees/canonical/tools/executor/toolBrokerTools'
import { normalizeToolBrokerError } from '../../toolbroker/errors/ToolBrokerError'
import { UniversalConnectorHttpClient } from './UniversalConnectorHttpClient'
import { UniversalConnectorService } from './UniversalConnectorService'

const resolver = async () => [{ address: '93.184.216.34', family: 4 }]

function buildService(http: { fetchPath: (...args: any[]) => any }) {
  const service = new UniversalConnectorService({} as any, {} as any, http as any)
  const instance = service as any
  instance.getConnectionRow = vi.fn(async () => ({
    id: 'connection-1',
    tenant_id: 'tenant-1',
    base_url: 'https://example.test',
    display_name: 'Provider',
    status: 'active',
    credential_api_key_id: null,
  }))
  instance.assertConnectionUsable = vi.fn()
  instance.getResourceRow = vi.fn(async () => ({
    resource_key: 'invoices',
    operations_json: [{ method: 'GET', path: '/invoices' }],
  }))
  instance.resolveAuth = vi.fn(async () => ({}))
  instance.resolveStaticHeaders = vi.fn(() => ({}))
  instance.recordProviderReadFailure = vi.fn(async () => {})
  instance.recordProviderReadSuccess = vi.fn(async () => {})
  return service
}

function buildFailingService(responseData: unknown) {
  const fetchPath = vi.fn(async () => ({ ok: false, status: 503, data: responseData }))
  return { service: buildService({ fetchPath }), fetchPath }
}

function readInvoices(service: UniversalConnectorService) {
  return service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
    operation: { method: 'GET', path: '/invoices' } as any,
    query_params: {},
    response_root_path: null,
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('executeReadOperation upstream error details', () => {
  it('carries the text/plain IP refusal through HTTP, service, Broker normalization, and model projection', async () => {
    const detail = 'APIs are not allowed from the IP 192.0.2.1'
    const transport = vi
      .fn()
      .mockResolvedValue(
        new Response(detail, { status: 503, headers: { 'content-type': 'text/plain' } })
      )
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const client = new UniversalConnectorHttpClient(resolver as any, transport as any)
    const fetchPath = vi.spyOn(client, 'fetchPath')
    const service = buildService(client)
    const connectorError = await readInvoices(service).catch((error) => error)

    expect(fetchPath).toHaveBeenCalledOnce()
    const fetchResultEntry = fetchPath.mock.results[0]
    expect(fetchResultEntry?.type).toBe('return')
    if (fetchResultEntry?.type !== 'return') throw new Error('Expected HTTP response result.')
    const fetchResult = await fetchResultEntry.value
    expect(fetchResult).toMatchObject({
      status: 503,
      ok: false,
      contentType: 'text/plain',
      data: detail,
    })
    expect(connectorError.safeDetails).toEqual({
      connection_id: 'connection-1',
      resource_key: 'invoices',
      status: 503,
      upstream_detail: detail,
    })

    const normalized = normalizeToolBrokerError(connectorError, { provider: 'dolibarr' })
    const modelResult = JSON.parse(formatToolBrokerError(normalized))
    const serialized = JSON.stringify(modelResult)

    expect(modelResult.detected.safe_details).toEqual({ status: 503, upstream_detail: detail })
    expect(serialized).toContain(detail)
    expect(serialized).not.toMatch(/service did not respond|dienst hat nicht geantwortet/i)
    expect(modelResult).not.toHaveProperty('raw_message')
  })

  it('propagates only the first 300 characters of a parsed upstream text detail', async () => {
    const detail = `APIs are not allowed from the IP ${'x'.repeat(340)}`
    const { service } = buildFailingService(detail)

    await expect(readInvoices(service)).rejects.toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      safeDetails: {
        connection_id: 'connection-1',
        resource_key: 'invoices',
        status: 503,
        upstream_detail: detail.slice(0, 300),
      },
    })
  })

  it('redacts credential values and removes URL query strings from a plain-text detail', async () => {
    const { service } = buildFailingService(
      'Denied DOLAPIKEY=super-secret-key Bearer long-lived-bearer-secret at https://erp.example/api?api_token=query-secret&customer_id=77'
    )
    const error = await readInvoices(service).catch((caught) => caught as any)
    const detail = error.safeDetails.upstream_detail as string

    expect(detail).toContain('Denied')
    expect(detail).toContain('https://erp.example/api')
    expect(detail).not.toMatch(
      /super-secret-key|long-lived-bearer-secret|query-secret|customer_id=77|\?/
    )
  })

  it('does not expose HTML or arbitrary provider fields as an upstream detail', async () => {
    for (const responseData of [
      '<html><body>403 denied with private-token</body></html>',
      {
        trace_id: 'private-trace',
        headers: { token: 'private-token' },
        error: { message: 'nested details are not propagated' },
        error_description: 'nonstandard detail is not propagated',
      },
    ]) {
      const { service } = buildFailingService(responseData)
      const error = await readInvoices(service).catch((caught) => caught as any)

      expect(error.safeDetails).toEqual({
        connection_id: 'connection-1',
        resource_key: 'invoices',
        status: 503,
      })
      expect(JSON.stringify(error.safeDetails)).not.toContain('private-token')
      expect(JSON.stringify(error.safeDetails)).not.toContain('nested details')
    }
  })
})
