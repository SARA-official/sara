import { describe, expect, it, vi } from 'vitest'

import { formatToolBrokerError } from '../../ai-employees/canonical/tools/executor/toolBrokerTools'
import { ConnectorReadBindingNotAdmittedError } from '../../connectors/ConnectorDefinitionCompiler'
import { UniversalConnectorService } from '../../services/uconnector/UniversalConnectorService'
import { ToolBrokerError, normalizeToolBrokerError } from './ToolBrokerError'

it('persists the upload quota key while exposing a German failure without internal quota names', () => {
  const limitKey = 'tool_broker.backing.concurrent_requests'
  const failure = Object.assign(new Error(`Upload rejected because ${limitKey} would be exceeded.`), {
    code: 'UPLOAD_RESOURCE_QUOTA_EXCEEDED', limitKey,
  })
  const normalized = normalizeToolBrokerError(failure, { provider: 'sara_internal', entity: 'workspace' })
  const persisted = normalized.toJSON()
  expect(persisted).toMatchObject({
    code: 'PROVIDER_REQUEST_FAILED', error_class: failure.code,
    runtime_retryable: true, safe_details: { limit_key: limitKey },
  })
  const replayed = ToolBrokerError.fromEnvelope(JSON.parse(JSON.stringify(persisted)))
  expect(replayed.safe_details).toEqual({ limit_key: limitKey })
  const formatted = JSON.parse(formatToolBrokerError(replayed))
  expect(formatted.message).toBe('Das Dateikontingent für diesen Abruf ist erreicht. Der Abruf wurde nicht abgeschlossen.')
  expect(formatted.detected.safe_details).toBeNull()
  expect(JSON.stringify(formatted)).not.toContain(limitKey)
  expect(JSON.stringify(formatted)).not.toContain('limit_key')
  expect(JSON.stringify(formatted)).not.toContain('Upload rejected')
})

function connectorFailure(upstreamDetail?: string) {
  const error = new Error('PROVIDER_REQUEST_FAILED: Provider returned HTTP 503.') as Error & {
    code: string
    status: number
    safeDetails: Record<string, unknown>
  }
  error.code = 'PROVIDER_REQUEST_FAILED'
  error.status = 503
  error.safeDetails = {
    status: 503,
    ...(upstreamDetail ? { upstream_detail: upstreamDetail } : {}),
  }
  return error
}

function buildFailingConnectorService(responseData: unknown) {
  const fetchPath = vi.fn(async () => ({ ok: false, status: 503, data: responseData }))
  const service = new UniversalConnectorService({} as any, {} as any, { fetchPath } as any)
  const instance = service as any
  instance.getConnectionRow = vi.fn(async () => ({
    id: 'connection-1',
    tenant_id: 'tenant-1',
    base_url: 'https://erp.example',
    display_name: 'Dolibarr',
    status: 'active',
    credential_api_key_id: null,
  }))
  instance.assertConnectionUsable = vi.fn()
  instance.getResourceRow = vi.fn(async () => ({ resource_key: 'invoices' }))
  instance.resolveAuth = vi.fn(async () => ({}))
  instance.resolveStaticHeaders = vi.fn(() => ({}))
  instance.recordProviderReadFailure = vi.fn(async () => {})
  instance.recordProviderReadSuccess = vi.fn(async () => {})
  return service
}

function readConnectorInvoices(service: UniversalConnectorService) {
  return service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
    operation: { method: 'GET', path: '/invoices' } as any,
    query_params: {},
    response_root_path: null,
  })
}

describe('Tool Broker upstream detail projection', () => {
  it('preserves a sanitized 503 detail in model-facing safe details, not raw_message', () => {
    const detail = 'APIs are not allowed from the IP 192.0.2.42'
    const normalized = normalizeToolBrokerError(connectorFailure(detail), {
      provider: 'dolibarr',
    })

    expect(normalized.safe_details).toEqual({ status: 503, upstream_detail: detail })
    const modelResult = JSON.parse(formatToolBrokerError(normalized))
    expect(modelResult.detected.safe_details).toEqual({ status: 503, upstream_detail: detail })
    expect(modelResult).not.toHaveProperty('raw_message')
    expect(JSON.stringify(modelResult)).not.toContain(
      'PROVIDER_REQUEST_FAILED: Provider returned HTTP 503.'
    )
  })

  it('keeps secret and URL-query values removed by upstream sanitization out of model projection', async () => {
    const service = buildFailingConnectorService({
      message:
        'Denied DOLAPIKEY=super-secret-key Bearer long-lived-bearer-secret at https://erp.example/api?api_token=query-secret&customer_id=77',
    })
    const caught = await readConnectorInvoices(service).catch((error) => error)
    const normalized = normalizeToolBrokerError(caught, { provider: 'dolibarr' })
    const modelResult = JSON.parse(formatToolBrokerError(normalized))
    const serialized = JSON.stringify(modelResult)

    expect(modelResult.detected.safe_details.upstream_detail).toContain('Denied')
    expect(modelResult.detected.safe_details.upstream_detail).toContain('https://erp.example/api')
    expect(serialized).not.toMatch(
      /super-secret-key|long-lived-bearer-secret|query-secret|customer_id=77|api_token=|\?/i
    )
    expect(serialized).not.toContain('raw_message')
  })

  it('explains a local read admission failure to SARA without exposing raw diagnostics', () => {
    const error = new ConnectorReadBindingNotAdmittedError({
      capability_id: 'crm.contact.search', capability_version: '1.0.0',
    })
    const normalized = normalizeToolBrokerError(error, { provider: 'pipedrive' })
    const output = JSON.parse(formatToolBrokerError(normalized))

    expect(normalized.code).toBe('INTERNAL_REQUEST_BUILD_FAILED')
    expect(normalized.runtime_retryable).toBe(false)
    expect(normalized.planner_retryable).toBe(false)
    expect(output.message).toContain('before contacting the provider')
    expect(output.detected.safe_details).toEqual({
      fault_origin: 'our_code',
      stored_reason: 'requested_connector_read_binding_not_admitted',
      provider_request_sent: false,
    })
    expect(JSON.stringify(output)).not.toContain('raw_message')
    expect(JSON.stringify(output)).not.toContain(error.message)
  })

  it('keeps the existing status-only shape when no upstream detail is present', () => {
    const normalized = normalizeToolBrokerError(connectorFailure(), {
      provider: 'dolibarr',
    })

    expect(normalized.safe_details).toEqual({ status: 503 })
    expect(JSON.parse(formatToolBrokerError(normalized)).detected.safe_details).toEqual({
      status: 503,
    })
  })
})

it('keeps local authorization denial distinct from provider credentials and nonretryable', () => {
  const error = new ToolBrokerError({
    code: 'AUTHORIZATION_DENIED',
    message: 'Asset AI use is disabled.',
    retryable: true,
  })
  expect(error.model_error_code).toBe('PERMISSION_DENIED')
  expect(error.runtime_retryable).toBe(false)
  expect(error.planner_retryable).toBe(false)
  expect(error.recovery?.strategy).toBe('inform_the_human')
  const output = JSON.parse(formatToolBrokerError(error))
  expect(output.error_code).toBe('PERMISSION_DENIED')
  expect(JSON.stringify(output)).not.toContain('refresh_connection_credential')
})


it('keeps missing readable asset text distinct from absence and permission denial through replay and model projection', () => {
  const error = new ToolBrokerError({ code: 'ASSET_TEXT_UNAVAILABLE',
    message: 'test.json: no readable text for this file (generated document / render output) - content not searchable',
    retryable: false })
  const replayed = ToolBrokerError.fromEnvelope(JSON.parse(JSON.stringify(error.toJSON())))
  const result = JSON.parse(formatToolBrokerError(replayed))
  expect(result).toMatchObject({ error_code: 'ASSET_TEXT_UNAVAILABLE',
    runtime_retryable: false, planner_retryable: false })
  expect(result.message).toContain('test.json')
  expect(result.message).toContain('content not searchable')
  expect(replayed.recovery.strategy).toBe('inform_the_human')
})
