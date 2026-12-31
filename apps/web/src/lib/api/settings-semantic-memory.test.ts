import { beforeEach, describe, expect, it, vi } from 'vitest'

import { authFetch } from '@/lib/auth-utils'
import {
  getSemanticMemorySettings,
  getSourceStatus,
  getSourceStatusPerFamily,
  isForbidden,
  SemanticMemorySettingsRequestError,
  updateSemanticMemorySettings,
  type SemanticMemoryEffectiveSettingsResponse,
  type SemanticMemorySourceStatusEntry,
} from './settings-semantic-memory'

vi.mock('@/lib/api-config', () => ({
  getApiBaseUrl: () => 'https://core.example.test',
}))
vi.mock('@/lib/auth-utils', () => ({
  authFetch: vi.fn(),
}))

const validResponse: SemanticMemoryEffectiveSettingsResponse = {
  schema: 'sara.semantic-memory-effective-settings.v1',
  key: 'semantic_memory.sources.v1',
  definition_version: 1,
  source: 'product_default',
  revision: null,
  editable: false,
  effective_settings: {
    schema: 'sara.semantic-memory-source-settings.v1',
    enabled: true,
    scope: {
      effectiveKind: 'tenant',
      preparedKinds: ['workspace', 'user', 'user_workspace'],
    },
    chat: {
      enabled: true,
      postTerminalProcessing: true,
      nextTurnWaitMs: 2_000,
    },
    email: {
      enabled: false,
      defaultHistoryStartAt: null,
      includeThreadContext: true,
      includeAttachments: true,
      defaultProcessingPolicy: 'remote_allowed',
      defaultExcludedContainers: ['spam', 'trash', 'junk'],
    },
    processing: {
      autoReprocessOnMaterialProfileChange: true,
      retryFailedRetryable: true,
    },
  },
  runtime_activation: { state: 'inactive', reason_code: 'release_gate_not_passed' },
  scope_modes: [
    {
      kind: 'tenant',
      status: 'effective',
      label: 'Tenant-wide',
      mutation_available: false,
      reason_code: 'tenant_scope_effective',
    },
    {
      kind: 'workspace',
      status: 'prepared_inactive',
      label: 'Workspace',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
    {
      kind: 'user',
      status: 'prepared_inactive',
      label: 'User',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
    {
      kind: 'user_workspace',
      status: 'prepared_inactive',
      label: 'User within workspace',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
  ],
}

describe('Semantic Memory settings API client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses authenticated no-store retrieval', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => validResponse,
    } as Response)

    await expect(getSemanticMemorySettings()).resolves.toEqual(validResponse)
    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/settings/semantic-memory',
      expect.objectContaining({ cache: 'no-store' })
    )
  })

  it('extracts only bounded safe server errors', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({
        code: 'SEMANTIC_MEMORY_SETTINGS_UNAVAILABLE',
        error: 'x'.repeat(1_000),
        detail: 'secret',
      }),
    } as Response)

    const error = await getSemanticMemorySettings().catch((caught) => caught)
    expect(error).toBeInstanceOf(SemanticMemorySettingsRequestError)
    expect(error.message).toHaveLength(240)
    expect(error.message).not.toContain('secret')
  })

  it('fails closed for an invalid success envelope', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ editable: true }),
    } as Response)

    await expect(getSemanticMemorySettings()).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_SEMANTIC_MEMORY_SETTINGS_RESPONSE',
    })
  })

  it('fails closed for a malformed nested success envelope', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ...validResponse, scope_modes: [] }),
    } as Response)

    await expect(getSemanticMemorySettings()).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_SEMANTIC_MEMORY_SETTINGS_RESPONSE',
    })
  })

  it('uses an optimistic idempotent replacement request and validates the response', async () => {
    const updated: SemanticMemoryEffectiveSettingsResponse = {
      ...validResponse,
      source: 'tenant_override',
      revision: 1,
      editable: true,
      scope_modes: [
        { ...validResponse.scope_modes[0], mutation_available: true },
        validResponse.scope_modes[1],
        validResponse.scope_modes[2],
        validResponse.scope_modes[3],
      ],
    }
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => updated,
    } as Response)

    await expect(
      updateSemanticMemorySettings({
        expectedRevision: 0,
        value: validResponse.effective_settings,
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
      })
    ).resolves.toEqual(updated)
    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/settings/semantic-memory',
      expect.objectContaining({
        method: 'PUT',
        cache: 'no-store',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'Idempotency-Key': '11111111-1111-4111-8111-111111111111',
        }),
      })
    )
    const request = vi.mocked(authFetch).mock.calls[0]?.[1]
    expect(JSON.parse(String(request?.body))).toMatchObject({
      schema: 'sara.semantic-memory-settings-mutation.v1',
      expected_revision: 0,
    })
  })

  it('round-trips requested_settings when the server sends the raw tenant override', async () => {
    const withRequested: SemanticMemoryEffectiveSettingsResponse = {
      ...validResponse,
      source: 'tenant_override',
      revision: 1,
      requested_settings: validResponse.effective_settings,
    }
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => withRequested,
    } as Response)

    await expect(getSemanticMemorySettings()).resolves.toEqual(withRequested)
  })

  it('accepts requested_settings: null when defaults apply', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ...validResponse, requested_settings: null }),
    } as Response)

    await expect(getSemanticMemorySettings()).resolves.toMatchObject({
      requested_settings: null,
    })
  })

  it('returns a bounded stale-update error', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({
        code: 'STALE_SETTING_REVISION',
        error: 'Semantic Memory settings changed; refresh before saving',
      }),
    } as Response)

    await expect(
      updateSemanticMemorySettings({
        expectedRevision: 0,
        value: validResponse.effective_settings,
        idempotencyKey: '22222222-2222-4222-8222-222222222222',
      })
    ).rejects.toMatchObject({ status: 409, code: 'STALE_SETTING_REVISION' })
  })
})

const statusEntry: SemanticMemorySourceStatusEntry = {
  source_family: 'email_message',
  adapter_state: 'registered',
  admission_enabled: true,
  coverage_state: 'scanning',
  control_state: 'active',
  limitation_codes: ['SOURCE_COVERAGE_SCANNING'],
  history_start_at: '2026-08-01T00:00:00.000Z',
  history_end_at: null,
  updated_at: '2026-08-13T10:00:00.000Z',
  admission_revision: 3,
}

describe('Semantic Memory source-status API client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reads the aggregate status with authenticated no-store retrieval', async () => {
    const aggregate = {
      force_partial: true,
      stale: false,
      limitations: ['SOURCE_COVERAGE_PARTIAL'],
    }
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => aggregate,
    } as Response)

    await expect(getSourceStatus()).resolves.toEqual(aggregate)
    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/settings/semantic-memory/source-status',
      expect.objectContaining({ cache: 'no-store' })
    )
  })

  it('fails closed when the aggregate answer smuggles counts', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ force_partial: false, stale: false, limitations: [], unit_count: 12 }),
    } as Response)

    await expect(getSourceStatus()).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_SEMANTIC_SOURCE_STATUS_RESPONSE',
    })
  })

  it('surfaces the truthful unavailable state instead of inventing one', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({
        code: 'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE',
        error: 'Semantic Memory source status is temporarily unavailable',
      }),
    } as Response)

    await expect(getSourceStatus()).rejects.toMatchObject({
      status: 503,
      code: 'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE',
    })
  })

  it('reads the per-family list from the upcoming sources endpoint', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        schema: 'sara.semantic-memory-source-status-list.v1',
        sources: [statusEntry],
      }),
    } as Response)

    await expect(getSourceStatusPerFamily()).resolves.toEqual([statusEntry])
    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/settings/semantic-memory/source-status/sources',
      expect.objectContaining({ cache: 'no-store' })
    )
  })

  it('reports the missing endpoint as an error, never as simulated data', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Not Found' }),
    } as Response)

    const error = await getSourceStatusPerFamily().catch((caught) => caught)
    expect(error).toBeInstanceOf(SemanticMemorySettingsRequestError)
    expect(error).toMatchObject({
      status: 404,
      code: 'SEMANTIC_SOURCE_STATUS_SOURCES_REQUEST_FAILED',
    })
    expect(isForbidden(error)).toBe(false)
  })

  it('drives the forbidden state from 401/403 answers', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ code: 'FORBIDDEN', error: 'Forbidden' }),
    } as Response)

    const error = await getSourceStatusPerFamily().catch((caught) => caught)
    expect(isForbidden(error)).toBe(true)
  })
})
