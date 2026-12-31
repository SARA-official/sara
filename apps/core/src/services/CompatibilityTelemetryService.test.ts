import { describe, expect, it, vi } from 'vitest'

import {
  CompatibilityTelemetryService,
  CompatibilityTelemetryValidationError,
} from './CompatibilityTelemetryService'

describe('CompatibilityTelemetryService', () => {
  it('records only a registered one-hop route pair without URL content', async () => {
    const insert = vi.fn().mockResolvedValue(undefined)
    const service = new CompatibilityTelemetryService({
      insert,
      summarize: vi.fn(),
    })

    await expect(
      service.record({
        tenantId: '00000000-0000-4000-8000-000000000001',
        actorUserId: '00000000-0000-4000-8000-000000000002',
        sourceKind: 'route',
        sourceId: 'settings.processes',
        targetId: 'operations.processes',
        clientVersion: 'test-sha',
        result: 'redirected',
        requestId: 'request-1',
      })
    ).resolves.toMatch(/^[0-9a-f-]{36}$/u)
    expect(insert).toHaveBeenCalledOnce()
    expect(JSON.stringify(insert.mock.calls)).not.toMatch(/\/settings|fragment|token/iu)
  })

  it('rejects an unregistered or mismatched target', async () => {
    const service = new CompatibilityTelemetryService({
      insert: vi.fn(),
      summarize: vi.fn(),
    })
    await expect(
      service.record({
        tenantId: null,
        actorUserId: null,
        sourceKind: 'route',
        sourceId: 'settings.processes',
        targetId: 'operations.logs',
        clientVersion: 'test-sha',
        result: 'redirected',
      })
    ).rejects.toBeInstanceOf(CompatibilityTelemetryValidationError)
  })
})
