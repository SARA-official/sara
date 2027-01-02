import { describe, expect, it } from 'vitest'
import {
  parseExplicitRootBoolean,
  parseRuntimeEnvironment,
  parseWorkerReleaseChannel,
  resolveRootManagedRuntimeEnvironment,
} from './runtimeEnvironment'

describe('trusted runtime environment', () => {
  it.each(['production', 'dev', 'demo'] as const)('accepts the trusted %s identity', (value) => {
    expect(parseRuntimeEnvironment(value)).toBe(value)
  })

  it.each([undefined, '', 'development', 'main', 'DEV'])(
    'fails closed for missing or invalid identity %s',
    (value) => {
      expect(() => parseRuntimeEnvironment(value)).toThrow(/SARA_RUNTIME_ENVIRONMENT/)
    }
  )

  it('resolves ownership only from the provided root process snapshot', () => {
    const trusted = resolveRootManagedRuntimeEnvironment({
      SARA_RUNTIME_ENVIRONMENT: 'dev',
      SARA_WORKER_RELEASE_CHANNEL: 'dev',
      SARA_PROCESS_NAME: 'sara-core-worker-dev',
      SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED: 'true',
      SARA_PRODUCTION_WORKER_CUTOVER_ENABLED: 'false',
      host: 'app.hosted-sara.example',
      tenant_id: 'untrusted-tenant-value',
    })

    expect(trusted).toEqual({
      runtimeEnvironment: 'dev',
      workerReleaseChannel: 'dev',
      workerProcessName: 'sara-core-worker-dev',
      legacyGlobalCompatibilityEnabled: true,
      productionWorkerCutoverEnabled: false,
    })
  })

  it('resolves the first-class demo runtime and release identities from the root snapshot', () => {
    const trusted = resolveRootManagedRuntimeEnvironment({
      SARA_RUNTIME_ENVIRONMENT: 'demo',
      SARA_WORKER_RELEASE_CHANNEL: 'demo',
      SARA_PROCESS_NAME: 'sara-core-worker-demo',
      SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED: 'false',
      SARA_PRODUCTION_WORKER_CUTOVER_ENABLED: 'false',
    })

    expect(trusted).toEqual({
      runtimeEnvironment: 'demo',
      workerReleaseChannel: 'demo',
      workerProcessName: 'sara-core-worker-demo',
      legacyGlobalCompatibilityEnabled: false,
      productionWorkerCutoverEnabled: false,
    })
  })

  it('accepts only the three exact worker release-channel identities', () => {
    expect(parseWorkerReleaseChannel('main')).toBe('main')
    expect(parseWorkerReleaseChannel('dev')).toBe('dev')
    expect(parseWorkerReleaseChannel('demo')).toBe('demo')
    expect(parseWorkerReleaseChannel(undefined)).toBeNull()
    expect(() => parseWorkerReleaseChannel('DEMO')).toThrow(/SARA_WORKER_RELEASE_CHANNEL/)
  })

  it('requires exact booleans for root ownership switches', () => {
    expect(parseExplicitRootBoolean('FLAG', undefined)).toBe(false)
    expect(parseExplicitRootBoolean('FLAG', 'true')).toBe(true)
    expect(() => parseExplicitRootBoolean('FLAG', 'yes')).toThrow(/exactly "true" or "false"/)
  })
})
