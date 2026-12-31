import { describe, expect, it } from 'vitest'

import {
  RUNNER_ENV_KEYS,
  RunnerConfigError,
  forbiddenCredentialKeys,
  loadRunnerConfig,
} from '../../src/config'

const TOKEN = 'A'.repeat(43)
const VALID = {
  PLUGIN_RUNNER_ID: '00000000-0000-4000-8000-00000000d012',
  PLUGIN_RUNNER_CORE_BASE_URL: 'http://127.0.0.1:3041',
  PLUGIN_RUNNER_CORE_TOKEN: TOKEN,
  PLUGIN_RUNNER_BUNDLE_ROOT: '/srv/release/plugins',
}

const problemsOf = (env: Record<string, string | undefined>): readonly string[] => {
  try {
    loadRunnerConfig(env)
  } catch (error) {
    expect(error).toBeInstanceOf(RunnerConfigError)
    return (error as RunnerConfigError).problems
  }
  return []
}

describe('runner service environment contract (TD-046 S3)', () => {
  it('accepts the minimal environment with the documented defaults', () => {
    const config = loadRunnerConfig(VALID)
    expect(config).toMatchObject({
      runnerId: VALID.PLUGIN_RUNNER_ID,
      coreBaseUrl: 'http://127.0.0.1:3041',
      coreToken: TOKEN,
      bundleRoot: '/srv/release/plugins',
      maxConcurrentInvocations: 2,
      idlePollMs: 1_000,
      drainTimeoutMs: 25_000,
      cancelGraceMs: 10_000,
      leaseDurationMs: 30_000,
      leaseRenewalMs: 5_000,
      memoryLimitMb: undefined,
      containment: { mode: 'none' },
    })
    expect(config.containment.ownerKey).toMatch(/^r[0-9a-f]{12}$/u)
  })

  it.each([
    'DATABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_URL',
    'PGPASSWORD',
    'REDIS_URL',
    'JWT_SECRET',
    'SESSION_SECRET',
    'SARA_PLUGIN_RUNNER_CORE_TOKEN',
    'SARA_PLUGIN_GATEWAY_CORE_TOKEN',
    'PLUGIN_GATEWAY_CORE_TOKEN',
    'OPENAI_API_KEY',
    'SARA_ENCRYPTION_KEYRING',
    'AWS_ACCESS_KEY_ID',
  ])('refuses %s by name and never echoes its value', (key) => {
    const value = `leak-${key.toLowerCase()}-value`
    let error: unknown
    try {
      loadRunnerConfig({ ...VALID, [key]: value })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(RunnerConfigError)
    const message = (error as Error).message
    expect(message).toContain(key)
    expect(message).not.toContain(value)
    expect(message).not.toContain(TOKEN)
  })

  it('refuses a credential embedded in a URL value under any key', () => {
    expect(forbiddenCredentialKeys({ HARMLESS: 'postgres://user:pw@db/x' })).toEqual(['HARMLESS'])
    expect(forbiddenCredentialKeys({ HARMLESS: 'https://example.invalid/x' })).toEqual([])
  })

  it('exempts only its own keys, including its own token', () => {
    expect(forbiddenCredentialKeys(VALID)).toEqual([])
    const own = Object.fromEntries(RUNNER_ENV_KEYS.map((key) => [key, 'x']))
    expect(forbiddenCredentialKeys(own)).toEqual([])
  })

  it('refuses unknown runner keys, non-loopback Core, short tokens and relative paths', () => {
    const problems = problemsOf({
      PLUGIN_RUNNER_ID: 'not-a-uuid',
      PLUGIN_RUNNER_CORE_BASE_URL: 'http://localhost:3041',
      PLUGIN_RUNNER_CORE_TOKEN: 'short',
      PLUGIN_RUNNER_BUNDLE_ROOT: 'plugins',
      PLUGIN_RUNNER_SCRATCH_ROOT: 'tmp',
      PLUGIN_RUNNER_TYPO: '1',
    })
    expect(problems.join('\n')).toMatch(/unknown runner keys: PLUGIN_RUNNER_TYPO/u)
    for (const key of [
      'PLUGIN_RUNNER_ID',
      'PLUGIN_RUNNER_CORE_BASE_URL',
      'PLUGIN_RUNNER_CORE_TOKEN',
      'PLUGIN_RUNNER_BUNDLE_ROOT',
      'PLUGIN_RUNNER_SCRATCH_ROOT',
    ]) {
      expect(problems.some((problem) => problem.startsWith(key))).toBe(true)
    }
    expect(
      problemsOf({ ...VALID, PLUGIN_RUNNER_CORE_BASE_URL: 'http://10.0.0.1:3041' })
    ).toHaveLength(1)
    expect(problemsOf({ ...VALID, PLUGIN_RUNNER_CORE_BASE_URL: 'http://127.0.0.1' })).toHaveLength(
      1
    )
  })

  it('bounds concurrency, timings and the lease relation', () => {
    expect(problemsOf({ ...VALID, PLUGIN_RUNNER_MAX_CONCURRENT_INVOCATIONS: '0' })).toHaveLength(1)
    expect(problemsOf({ ...VALID, PLUGIN_RUNNER_MAX_CONCURRENT_INVOCATIONS: '17' })).toHaveLength(1)
    expect(problemsOf({ ...VALID, PLUGIN_RUNNER_IDLE_POLL_MS: 'fast' })).toHaveLength(1)
    expect(
      problemsOf({
        ...VALID,
        PLUGIN_RUNNER_LEASE_DURATION_MS: '4000',
        PLUGIN_RUNNER_LEASE_RENEWAL_MS: '3000',
      })
    ).toHaveLength(1)
    expect(
      loadRunnerConfig({
        ...VALID,
        PLUGIN_RUNNER_MAX_CONCURRENT_INVOCATIONS: '4',
        PLUGIN_RUNNER_LEASE_DURATION_MS: '3000',
        PLUGIN_RUNNER_LEASE_RENEWAL_MS: '1000',
      })
    ).toMatchObject({ maxConcurrentInvocations: 4, leaseDurationMs: 3000, leaseRenewalMs: 1000 })
  })

  it('takes the S1 containment mode and refuses anything else', () => {
    expect(
      loadRunnerConfig({
        ...VALID,
        SARA_PLUGIN_CHILD_CONTAINMENT: 'systemd-scope',
        SARA_PLUGIN_CHILD_CONTAINMENT_OWNER: 'devrunner',
      }).containment
    ).toEqual({ mode: 'systemd-scope', ownerKey: 'devrunner' })
    expect(problemsOf({ ...VALID, SARA_PLUGIN_CHILD_CONTAINMENT: 'docker' })).toHaveLength(1)
    expect(problemsOf({ ...VALID, SARA_PLUGIN_CHILD_CONTAINMENT_OWNER: 'Bad-Owner' })).toHaveLength(
      1
    )
  })

  it('TD-046 S4: takes a child user only together with delegated-cgroup containment', () => {
    const config = loadRunnerConfig({
      ...VALID,
      SARA_PLUGIN_CHILD_CONTAINMENT: 'delegated-cgroup',
      PLUGIN_RUNNER_CHILD_USER: 'sara-plugin',
    })
    expect(config.containment.mode).toBe('delegated-cgroup')
    expect(config.childUser).toBe('sara-plugin')
    expect(loadRunnerConfig(VALID).childUser).toBeNull()
    for (const mode of [undefined, 'systemd-scope']) {
      expect(
        problemsOf({
          ...VALID,
          SARA_PLUGIN_CHILD_CONTAINMENT: mode,
          PLUGIN_RUNNER_CHILD_USER: 'sara-plugin',
        })
      ).toEqual([
        'PLUGIN_RUNNER_CHILD_USER requires SARA_PLUGIN_CHILD_CONTAINMENT=delegated-cgroup',
      ])
    }
    expect(
      problemsOf({
        ...VALID,
        SARA_PLUGIN_CHILD_CONTAINMENT: 'delegated-cgroup',
        PLUGIN_RUNNER_CHILD_USER: 'Root;x',
      })
    ).toEqual(['PLUGIN_RUNNER_CHILD_USER must match [a-z_][a-z0-9_-]{0,31}'])
  })
})
