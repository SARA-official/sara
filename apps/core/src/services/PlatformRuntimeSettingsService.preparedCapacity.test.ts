import { afterEach, describe, expect, it, vi } from 'vitest'
import { env } from '../config/env'
import * as runtimeIdentity from '../config/runtimeEnvironment'
import {
  applyWorkerRuntimeEffectiveEnv,
  buildWorkerRuntimeSettingsState,
  normalizeWorkerRuntimePatch,
} from './PlatformRuntimeSettingsService'
import {
  getPreparationConcurrencyConfigured,
  getPreparationLaneOperationalPolicy,
  PREPARATION_LANE_REGISTRY_HASH,
  preparationConcurrencySettingKeys,
} from './prepared-work/PreparationLaneRegistry'

const previousEnv = Object.fromEntries(preparationConcurrencySettingKeys.map(key => [key, process.env[key]]))
const previousTyped = Object.fromEntries(preparationConcurrencySettingKeys.map(key => [key, (env as Record<string, unknown>)[key]]))

afterEach(() => {
  for (const key of preparationConcurrencySettingKeys) {
    const previous = previousEnv[key]
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    if (previousTyped[key] === undefined) delete (env as Record<string, unknown>)[key]
    else (env as Record<string, unknown>)[key] = previousTyped[key]
  }
  vi.restoreAllMocks()
})

function applyCapacity(state: ReturnType<typeof buildWorkerRuntimeSettingsState>) {
  applyWorkerRuntimeEffectiveEnv({ ...state, effective_env: Object.fromEntries(
    preparationConcurrencySettingKeys.map(key => [key, state.effective_env[key]])
  ) })
}

describe('editable prepared-work concurrency', () => {
  it('shows the legacy App/Dev defaults and the four physical Demo slots through the existing fields', () => {
    const dev = buildWorkerRuntimeSettingsState({ envSource: { SARA_RUNTIME_ENVIRONMENT: 'dev' } })
    const demo = buildWorkerRuntimeSettingsState({ envSource: { SARA_RUNTIME_ENVIRONMENT: 'demo' } })
    expect(preparationConcurrencySettingKeys.map(key => dev.effective_settings[key])).toEqual([2, 4, 1, 2])
    expect(preparationConcurrencySettingKeys.map(key => demo.effective_settings[key])).toEqual([4, 4, 4, 4])
    expect(demo.fields.filter(field => preparationConcurrencySettingKeys.includes(field.key as never)))
      .toEqual(preparationConcurrencySettingKeys.map(key => expect.objectContaining({
        key, category: 'heavy_lanes', type: 'number', restart_target: 'worker',
        source: 'default', default_value: 4, effective_value: 4, min: 1,
      })))
  })

  it('keeps explicit edits above environment, rejects invalid edits, and applies the same limits to admission policy', () => {
    vi.spyOn(runtimeIdentity, 'getCapturedRuntimeEnvironmentIfPresent').mockReturnValue('demo')
    const before = PREPARATION_LANE_REGISTRY_HASH
    const patch = normalizeWorkerRuntimePatch({
      PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT: 2,
      PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL: 2,
    })
    const state = buildWorkerRuntimeSettingsState({ overrides: patch as never, envSource: {
      SARA_RUNTIME_ENVIRONMENT: 'demo', PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT: '3',
    } })
    applyCapacity(state)
    expect(getPreparationLaneOperationalPolicy('prepared.refresh').admission)
      .toMatchObject({ maxConcurrentPerTenant: 2, maxConcurrentGlobal: 4 })
    expect(getPreparationLaneOperationalPolicy('prepared.object_wiki').admission)
      .toMatchObject({ maxConcurrentPerTenant: 4, maxConcurrentGlobal: 2 })
    expect(getPreparationConcurrencyConfigured('prepared.refresh')).toEqual({ tenant: true, global: true })
    expect(PREPARATION_LANE_REGISTRY_HASH).toBe(before)
    for (const invalid of [0, -1, 1.5, '2']) expect(() => normalizeWorkerRuntimePatch({
      PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL: invalid,
    })).toThrow()
  })

  it('retains unconfigured App/Dev dedicated-job allowances while exposing an explicit lower bound', () => {
    vi.spyOn(runtimeIdentity, 'getCapturedRuntimeEnvironmentIfPresent').mockReturnValue('dev')
    const state = buildWorkerRuntimeSettingsState({ envSource: { SARA_RUNTIME_ENVIRONMENT: 'dev' } })
    applyCapacity(state)
    expect(getPreparationConcurrencyConfigured('prepared.object_enrich')).toEqual({ tenant: false, global: false })
    expect(getPreparationLaneOperationalPolicy('prepared.chunk').admission)
      .toMatchObject({ maxConcurrentPerTenant: 2, maxConcurrentGlobal: 4 })
    const edited = buildWorkerRuntimeSettingsState({ envSource: { SARA_RUNTIME_ENVIRONMENT: 'dev' }, overrides: {
      PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT: 1,
    } })
    applyCapacity(edited)
    expect(getPreparationConcurrencyConfigured('prepared.object_enrich')).toEqual({ tenant: true, global: false })
    expect(getPreparationLaneOperationalPolicy('prepared.object_enrich').admission.maxConcurrentPerTenant).toBe(1)
  })

  it('uses the same Demo fallback for invalid raw environment values without parsing a fractional cap as one', () => {
    vi.spyOn(runtimeIdentity, 'getCapturedRuntimeEnvironmentIfPresent').mockReturnValue('demo')
    process.env.PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT = '1.5'
    const state = buildWorkerRuntimeSettingsState({ envSource: {
      SARA_RUNTIME_ENVIRONMENT: 'demo', PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT: '1.5',
    } })
    expect(state.effective_settings.PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT).toBe(4)
    expect(getPreparationLaneOperationalPolicy('prepared.refresh').admission.maxConcurrentPerTenant).toBe(4)
  })
})
