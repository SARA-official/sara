import { describe, expect, it, vi } from 'vitest'
import { operationEffectFingerprint, operationEffectAuthorizationSnapshot } from './recordUtils'
import type { UconnectorResourceOperation } from './types'
import {
  UniversalConnectorService,
  resolveGovernedWriteExternalRef,
} from './UniversalConnectorService'

describe('UniversalConnectorService controlled-write boundary', () => {
  it('revalidates exact operation opt-in, fingerprint and revision without any provider write', async () => {
    const operation: UconnectorResourceOperation = { method: 'POST', path: '/invoices/{id}/finalize',
      documentation: { source_url: 'https://example.test/docs', retrieved_at: '2026-10-27T00:00:00.000Z',
        excerpt: 'Finalizes the invoice irreversibly.' } }
    operation.effect_assessment = { schema: 'sara.uconnector.operation_effect.v1',
      id: '11111111-1111-4111-8111-111111111111', operation_fingerprint: operationEffectFingerprint(operation),
      effects: ['irreversible'], explanation: 'Schreibt die Rechnung unumkehrbar fest.',
      evidence_quotes: ['Finalizes the invoice irreversibly.'], source_url: 'https://example.test/docs',
      source_retrieved_at: '2026-10-27T00:00:00.000Z', classified_at: '2026-10-27T00:00:00.000Z',
      provider: 'fixture', model: 'fixture',
      authorization: { enabled: false, revision: 0, enabled_at: null, enabled_by: null } }
    const query: any = { selectFrom: vi.fn(() => query), selectAll: vi.fn(() => query),
      where: vi.fn(() => query), forUpdate: vi.fn(() => query),
      executeTakeFirstOrThrow: vi.fn(async () => ({ operations_json: [operation] })) }
    const http = { requestPath: vi.fn(), fetchPath: vi.fn() }
    const service = new UniversalConnectorService(query, {} as any, http as any) as any
    service.getResourceRow = vi.fn(async () => ({ id: 'resource-1' }))
    const binding = { method: 'POST', path_template: operation.path }
    const check = (expected?: any) => service.assertOperationWriteAuthorized('tenant-1', 'connection-1', 'invoices', binding, expected)
    await expect(check()).rejects.toMatchObject({ code: 'OPERATION_EFFECT_DISABLED' })
    operation.effect_assessment.authorization = { enabled: true, revision: 1,
      enabled_by: '22222222-2222-4222-8222-222222222222', enabled_at: '2026-10-27T00:00:00.000Z' }
    const snapshot = operationEffectAuthorizationSnapshot(operation)!
    await expect(check(snapshot)).resolves.toEqual(snapshot)
    operation.effect_assessment.authorization.revision = 2
    await expect(check(snapshot)).rejects.toMatchObject({ code: 'OPERATION_EFFECT_REVISION_CONFLICT' })
    operation.summary = 'Changed provider documentation'
    await expect(check(snapshot)).rejects.toMatchObject({ code: 'OPERATION_EFFECT_DISABLED' })
    expect(query.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-1')
    expect(query.where).toHaveBeenCalledWith('connection_id', '=', 'connection-1')
    expect(query.forUpdate).toHaveBeenCalled()
    expect(http.requestPath).not.toHaveBeenCalled()
    expect(http.fetchPath).not.toHaveBeenCalled()
  })

  it.each([
    ['agenda-42', 'agenda-42'],
    [42, '42'],
  ])('accepts a scalar provider create id %p', (providerResponse, expected) => {
    expect(resolveGovernedWriteExternalRef(null, providerResponse, 'id')).toBe(expected)
  })

  it('keeps object-path extraction for provider create responses', () => {
    expect(resolveGovernedWriteExternalRef(null, { data: { id: 42 } }, 'data.id')).toBe('42')
  })
  it('requires explicit connection write authorization before governed mechanics are prepared', () => {
    const service = new UniversalConnectorService({} as any, {} as any, {} as any) as any

    expect(() =>
      service.assertConnectionWriteAuthorized({
        id: '22222222-2222-4222-8222-222222222222',
        writes_enabled: false,
        write_authorization_revision: 3,
      })
    ).toThrow(/CONNECTION_WRITE_ACCESS_DISABLED/)
    expect(() => service.assertConnectionWriteAuthorized({ writes_enabled: true })).not.toThrow()
  })

  it('rejects the legacy direct external mutation path before any database access', async () => {
    const service = new UniversalConnectorService({} as any, {} as any, {} as any)
    await expect(
      service.executeWriteRequest(
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222'
      )
    ).rejects.toThrow(/DIRECT_UCONNECTOR_WRITE_DISABLED/)
  })

  it('prepares an exact-target delete proposal without provider payload fields', async () => {
    const service = new UniversalConnectorService({} as any, {} as any, {} as any)
    const subject = service as any
    subject.getConnectionRow = async () => ({ writes_enabled: true })
    subject.assertOperationWriteAuthorized = async () => ({})
    subject.getActivationRow = async () => ({
      id: '33333333-3333-4333-8333-333333333333',
      external_id_path: 'id',
    })
    subject.getActivationBundle = async () => ({
      operation_bindings: [
        {
          operation_role: 'delete',
          method: 'DELETE',
          path_template: '/deals/{id}',
          enabled: true,
        },
      ],
      field_maps: [],
    })

    await expect(
      service.proposeWritePayload(
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
        'deals',
        {
          operation_role: 'delete',
          intent: 'Delete the exact remote deal after confirmation.',
          target_external_id: 'deal-42',
          known_fields: {},
        }
      )
    ).resolves.toMatchObject({
      proposal_only: true,
      operation_role: 'delete',
      payload_json: {},
      missing_fields: [],
      field_map_evidence: [],
      can_preview: true,
      target_external_id: 'deal-42',
      binding: { method: 'DELETE', path_template: '/deals/{id}' },
      risk: { level: 'high' },
    })
  })

  it('refuses to preview delete without an exact target', async () => {
    const service = new UniversalConnectorService({} as any, {} as any, {} as any)
    const subject = service as any
    subject.getConnectionRow = async () => ({ writes_enabled: true })
    subject.assertOperationWriteAuthorized = async () => ({})
    subject.getActivationRow = async () => ({
      id: '33333333-3333-4333-8333-333333333333',
      external_id_path: 'id',
    })
    subject.getActivationBundle = async () => ({
      operation_bindings: [
        {
          operation_role: 'delete',
          method: 'DELETE',
          path_template: '/deals/{id}',
          enabled: true,
        },
      ],
      field_maps: [],
    })

    const result = await service.proposeWritePayload(
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      'deals',
      {
        operation_role: 'delete',
        intent: 'Delete a deal.',
        known_fields: {},
      }
    )

    expect(result.can_preview).toBe(false)
    expect(result.missing_fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ field_key: 'target_external_id' })])
    )
  })

  it('rejects delete on the legacy write-request path before any database access', async () => {
    const service = new UniversalConnectorService({} as any, {} as any, {} as any)
    await expect(
      service.createWriteRequest(
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
        '33333333-3333-4333-8333-333333333333',
        'deals',
        {
          operation_role: 'delete',
          target_external_id: 'deal-42',
          payload_json: {},
        }
      )
    ).rejects.toThrow(/DIRECT_UCONNECTOR_DELETE_DISABLED/)
  })
})
