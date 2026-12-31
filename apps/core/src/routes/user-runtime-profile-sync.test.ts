import { beforeEach, describe, expect, it, vi } from 'vitest'

const updateProfile = vi.fn()
const getProfileByKey = vi.fn().mockResolvedValue({ id: 'profile-1', tool_mode: 'auto' })
const ensureTenantDefaults = vi.fn().mockResolvedValue(undefined)

vi.mock('@fastify/multipart', () => ({ default: vi.fn() }))
vi.mock('@fastify/rate-limit', () => ({ default: vi.fn() }))
vi.mock('sharp', () => ({ default: vi.fn() }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceAiRuntimeManage: vi.fn(),
  requireWorkspaceAiRuntimeRead: vi.fn(),
  requireWorkspaceIntegrationCredentials: vi.fn(),
}))
vi.mock('../ai-runtime/profiles', () => ({
  RuntimeProfileService: class {
    ensureTenantDefaults = ensureTenantDefaults
    getProfileByKey = getProfileByKey
    updateProfile = updateProfile
  },
  RuntimeProfileValidationError: class RuntimeProfileValidationError extends Error {},
  runtimeProfileResolver: { resolve: vi.fn() },
}))
vi.mock('../ai-runtime/capabilities', () => ({
  getCapabilityByModel: (model: string) =>
    model === 'known-model'
      ? { model, provider: 'qwen', protocol: 'openai_chat_completions' }
      : null,
}))

describe('default runtime profile sync failure reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getProfileByKey.mockResolvedValue({ id: 'profile-1', tool_mode: 'auto' })
  })

  async function run(model: string) {
    const { syncDefaultRuntimeProfileFromSettings } = await import('./user')
    const log = { warn: vi.fn(), error: vi.fn() }
    const warnings = await syncDefaultRuntimeProfileFromSettings({
      tenantId: 'tenant-1',
      defaultModel: model,
      log: log as never,
    })
    return { log, warnings }
  }

  it('logs a registry miss and returns its warning', async () => {
    const { log, warnings } = await run('unknown-model')
    expect(warnings[0]?.code).toBe('MODEL_NOT_IN_CAPABILITY_REGISTRY')
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        profileKey: 'default.fast_chat',
        attemptedModel: 'unknown-model',
        errorCode: 'MODEL_NOT_IN_CAPABILITY_REGISTRY',
      }),
      expect.any(String)
    )
  }, 20_000)

  it('logs validation failures and returns the warning', async () => {
    const { RuntimeProfileValidationError } = await import('../ai-runtime/profiles')
    const validationIssue = { code: 'INVALID', severity: 'error' as const, message: 'invalid' }
    updateProfile.mockRejectedValueOnce(
      new RuntimeProfileValidationError({
        capability: null,
        normalized: {
          provider: 'qwen',
          model: 'known-model',
          protocol: 'openai_chat_completions',
          tool_mode: 'auto',
        },
        issues: [validationIssue],
        warnings: [],
        errors: [validationIssue],
        disabled_parameters: [],
        valid: false,
      })
    )
    const { log, warnings } = await run('known-model')

    expect(warnings[0]?.code).toBe('RUNTIME_PROFILE_VALIDATION_FAILED')
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        profileKey: 'default.fast_chat',
        attemptedModel: 'known-model',
        errorCode: 'RUNTIME_PROFILE_VALIDATION_FAILED',
      }),
      expect.any(String)
    )
  })

  it('logs generic update failures and returns the warning', async () => {
    updateProfile.mockRejectedValueOnce(new Error('database unavailable'))
    const { log, warnings } = await run('known-model')
    expect(warnings[0]?.code).toBe('RUNTIME_PROFILE_SYNC_FAILED')
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        profileKey: 'default.fast_chat',
        attemptedModel: 'known-model',
        errorCode: 'RUNTIME_PROFILE_SYNC_FAILED',
      }),
      expect.any(String)
    )
  })
})
